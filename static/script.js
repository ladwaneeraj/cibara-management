// ── Disable mouse-wheel value change on number inputs ────────────────────────
// Browser default for <input type="number">: when the input is focused and
// the user scrolls over it, the value increments/decrements. This causes
// silent edits to amounts (rent, payment, GST, etc.) when the user means to
// scroll the page. We block the default only when the wheel event is fired
// directly on a focused number input — page scrolling and arrow-key changes
// are unaffected. A single document-level listener covers every number
// input currently in the DOM and any rendered later (including dynamically-
// generated ones in bills.js, register.js, laundry.js, etc.).
//
// passive:false is required because preventDefault() is a no-op on the
// default-passive wheel listener.
document.addEventListener(
  "wheel",
  function (e) {
    const t = e.target;
    if (
      t &&
      t.tagName === "INPUT" &&
      t.type === "number" &&
      document.activeElement === t
    ) {
      e.preventDefault();
    }
  },
  { passive: false },
);

// Global variables
let rooms = {};
let dailyCounters = {}; // today's check-in serial counter, keyed by date string
// Upcoming bookings map: roomNumber (string) → booking info object
let upcomingBookings = {};
// Blocks (see "Room blocks" section): {room: blockId} in force right now, and
// the full list of current/upcoming blocks for the Blocks modal.
// Hydrate the "in force now" map from the last session so blocked rooms show
// their state on the very first paint after a refresh — loadBlocks() runs in
// the background (see loadData), so without this the grid flashes un-blocked
// until /blocks returns (or stays wrong if that early fetch fails).
let blockedNowMap = (function () {
  try { return JSON.parse(localStorage.getItem("cibara_blocked_now") || "{}") || {}; }
  catch (_) { return {}; }
})();
let blocksList = [];

// Keep logs and totals variables as they're used throughout the app
let logs = {
  cash: [],
  online: [],
  balance: [],
  add_ons: [],
  refunds: [],
  renewals: [],
  expenses: [], // Added expenses array
  discounts: [], // Added discounts array
};
let totals = { cash: 0, online: 0, balance: 0, refunds: 0 };

// ═══════════════════════════════════════════════════════════════════════════
// CibaraState — the bridge between the Firestore listeners and this file.
// ═══════════════════════════════════════════════════════════════════════════
// `rooms`, `logs`, `totals`, `upcomingBookings` and `dailyCounters` above are
// top-level `let` bindings. static/google_sync.js is an ES MODULE, so it can
// read and mutate them but must not rebind them (an assignment from module
// scope is easy to get subtly wrong, and `window.logs = x` provably does not
// swap a `let` — see the note at transaction-tracking.js:2829). This object is
// the single, explicit way for the listener layer to hand state to the render
// layer.
//
// It also mirrors each binding onto `window`, which fixes two latent bugs:
// script.js's cleaning-modal header and maintenance.js's room picker both read
// `window.rooms`, which was never assigned and so was always undefined.
//
// LISTENER-FIRST MODE (settings/ui_config.listener_first):
//   off → legacy. fetchData() paints from /get_data; listeners skip their
//         first snapshot because that HTTP call already delivered the data.
//   on  → the listeners ARE the source of truth. The boot HTTP calls are
//         skipped, the first paint comes from the SDK's IndexedDB cache
//         (instant, zero billed reads), and we stop paying twice for the
//         same documents.
// A device can override the server flag for testing without affecting anyone
// else: localStorage.cibara_listener_first = "1" (force on) or "0" (force off).
window.CibaraState = (function () {
  function _resolveListenerFirst() {
    try {
      const override = localStorage.getItem("cibara_listener_first");
      if (override === "1") return true;
      if (override === "0") return false;
    } catch (_) {
      /* localStorage may be disabled — fall through to the server flag */
    }
    return !!(window.__initialUIConfig && window.__initialUIConfig.listener_first);
  }

  // Payment `type` values that represent money going OUT. Kept in lockstep
  // with _refund_types in routes/rooms.py :: get_data().
  const REFUND_TYPES = [
    "refund", "checkout_refund", "manual_refund", "booking_cancel_refund",
  ];
  // Methods that land in the "cash" column. `pay_later` is a settle-later
  // check-in (₹0 tendered) and `already_paid` is a fully-prepaid booking
  // conversion; both are real check-in events staff expect to see.
  const CASH_METHODS = ["cash", "pay_later", "already_paid"];
  const HIDDEN_TYPES = ["expense", "discount"];

  function _has(list, v) { return list.indexOf(v) !== -1; }

  // ── Migration-duplicate suppression ───────────────────────────────────
  // Port of _dedup_payments() in services/payment_service.py, which the
  // legacy /get_data path runs before bucketing. A one-off data migration
  // left some transactions present twice under different doc IDs; those
  // carry migrated === true.
  //
  // The rule is deliberately narrow: only collapse a fingerprint collision
  // when at least one side is a migration artifact. Two LIVE payments that
  // share a fingerprint are both kept, because two genuine UPI payments can
  // land in the same HH:MM minute and the minute-grained fingerprint cannot
  // tell them apart from a retry. Collapsing those would hide real money.
  function dedupPayments(payments) {
    const firstIdxByFp = Object.create(null);
    const out = [];
    for (let i = 0; i < payments.length; i++) {
      const p = payments[i];
      const fp = [
        String(p.room ?? ""), String(p.name ?? ""), String(p.amount ?? ""),
        String(p.date ?? ""), String(p.time ?? ""), String(p.type ?? ""),
      ].join("\u0000");

      if (!(fp in firstIdxByFp)) {
        firstIdxByFp[fp] = out.length;
        out.push(p);
        continue;
      }
      const existingIdx = firstIdxByFp[fp];
      const existingIsMigrated = out[existingIdx].migrated === true;
      const newIsMigrated = p.migrated === true;

      if (existingIsMigrated && !newIsMigrated) out[existingIdx] = p; // live wins
      else if (!existingIsMigrated && newIsMigrated) continue;        // drop migrated
      else if (existingIsMigrated && newIsMigrated) continue;         // keep the first
      else out.push(p);                                              // live vs live
    }
    return out;
  }

  // ── Today's transaction log ───────────────────────────────────────────
  // Faithful port of the bucketing in routes/rooms.py :: get_data(). The two
  // MUST stay in step: legacy mode uses the Python version, listener-first
  // uses this one. If you change one, change the other.
  //
  // The listeners feed us the full current set of today's payments and
  // expenses on every snapshot, so this rebuilds `logs` wholesale rather than
  // patching incrementally. A full rebuild of one day's rows is cheap and it
  // removes an entire class of drift bugs.
  function buildLogs(payments, expenses) {
    // Dedup FIRST, exactly like the server does, so every bucket below sees
    // the same list the legacy path would have bucketed.
    payments = dedupPayments(payments || []);
    const renewals = [];
    for (let i = 0; i < payments.length; i++) {
      const p = payments[i];
      if ((p.type || "") !== "renewal") continue;
      const note = p.note || "";
      renewals.push({
        room: p.room || "",
        name: p.name || "",
        amount: p.amount || 0,
        date: p.date || "",
        time: p.time || "",
        day: note.indexOf("Day ") !== -1
          ? note.split("Day ").pop().split(" ")[0]
          : "",
        note: note,
        transaction_type: "rent_renewal",
      });
    }
    const visible = function (p) {
      return !_has(REFUND_TYPES, p.type) && !_has(HIDDEN_TYPES, p.type);
    };
    return {
      cash:      payments.filter((p) => _has(CASH_METHODS, p.method) && visible(p)),
      online:    payments.filter((p) => p.method === "online" && visible(p)),
      balance:   [],
      add_ons:   [],
      refunds:   payments.filter((p) => _has(REFUND_TYPES, p.type)),
      settlements: payments.filter((p) => (p.type || "") === "settlement"),
      renewals:  renewals,
      booking_payments: [],
      discounts: [],
      expenses:  expenses || [],
      room_shifts: [],
    };
  }

  // ── Upcoming-arrival dots ─────────────────────────────────────────────
  // Faithful port of routes/bookings.py :: get_upcoming_bookings(). Same
  // lockstep rule as buildLogs above.
  //
  // Timezone: the Python side localises to IST explicitly. Here we rely on the
  // browser's local timezone being IST, which is the same assumption
  // _localYMD() in google_sync.js already makes for every date-scoped
  // listener. Staff devices are on IST; a device on another timezone would
  // shift the dots, not the money.
  const UPCOMING_WINDOW_HOURS = 24;
  function buildUpcoming(bookingDocs, now) {
    const upcoming = {};
    now = now || new Date();
    for (let i = 0; i < bookingDocs.length; i++) {
      const b = bookingDocs[i].data || {};
      const status = String(b.status || "").toLowerCase();
      // Only genuinely pending arrivals get a dot. Skip fulfilled (checked_in),
      // gone (checked_out / cancelled / no_show) and abandoned web holds
      // (pending_payment / expired — hidden everywhere else), so a checked-in
      // guest or a lapsed hold can't leave a phantom arrival dot.
      if (["cancelled", "checked_out", "checked_in", "no_show",
           "pending_payment", "expired"].includes(status)) continue;

      const room = String(b.room || "");
      if (!room) continue;

      const cd = String(b.check_in_date || "").trim();
      if (!cd) continue;
      let ct = String(b.check_in_time || "").trim();
      // Time is optional in the schema; default to noon so "today" is not
      // treated as midnight. Accept "HH:MM" and "HH:MM:SS".
      if (!ct) ct = "12:00";
      if (ct.length === 5) ct += ":00";
      const ci = new Date(cd + "T" + ct);
      if (isNaN(ci.getTime())) continue;   // malformed — no dot beats a wrong dot

      const hoursUntil = (ci.getTime() - now.getTime()) / 3600000;
      // Allow modestly negative values so a missed arrival still shows,
      // but drop anything older than a day as abandoned.
      if (hoursUntil > UPCOMING_WINDOW_HOURS || hoursUntil < -UPCOMING_WINDOW_HOURS) {
        continue;
      }

      const row = {
        booking_id:     bookingDocs[i].id,
        guest_name:     b.guest_name || "",
        name:           b.guest_name || "",
        check_in_date:  cd,
        check_in_time:  String(b.check_in_time || "").trim(),
        check_out_date: b.check_out_date || "",
        status:         status,
        paid_amount:    b.paid_amount || 0,
        total_amount:   b.total_amount || 0,
        hours_until:    Math.round(hoursUntil * 100) / 100,
      };

      // Closest booking per room wins, measured on ABSOLUTE hours, so an
      // overdue arrival outranks a future one.
      const existing = upcoming[room];
      if (!existing || Math.abs(row.hours_until) < Math.abs(existing.hours_until)) {
        upcoming[room] = row;
      }
    }
    return upcoming;
  }

  // ── Repaint ───────────────────────────────────────────────────────────
  // Coalesced: several listeners can land in the same tick at boot, and there
  // is no point rendering the grid three times.
  let _paintTimer = null;
  const _pending = { rooms: false, stats: false, txns: false };
  function paint(what) {
    if (what.rooms) _pending.rooms = true;
    if (what.stats) _pending.stats = true;
    if (what.txns)  _pending.txns  = true;
    if (_paintTimer) return;
    _paintTimer = setTimeout(function () {
      _paintTimer = null;
      const p = { rooms: _pending.rooms, stats: _pending.stats, txns: _pending.txns };
      _pending.rooms = _pending.stats = _pending.txns = false;
      try {
        // renderRooms() calls updateStats() itself, so avoid doing it twice.
        if (p.rooms && typeof renderRooms === "function") renderRooms();
        else if (p.stats && typeof updateStats === "function") updateStats();
        if (p.txns && typeof renderEnhancedLogs === "function") renderEnhancedLogs();
      } catch (e) {
        console.error("CibaraState.paint failed:", e);
      }
    }, 0);
  }

  return {
    listenerFirst: _resolveListenerFirst(),
    buildLogs: buildLogs,
    dedupPayments: dedupPayments,
    buildUpcoming: buildUpcoming,
    paint: paint,

    setRooms: function (next) { rooms = next || {}; window.rooms = rooms; },
    patchRoom: function (id, data) {
      rooms[id] = Object.assign({}, rooms[id], data);
      window.rooms = rooms;
    },
    removeRoom: function (id) { delete rooms[id]; window.rooms = rooms; },
    setTotals: function (next) { totals = next || {}; window.totals = totals; },
    mergeTotals: function (next) { Object.assign(totals, next || {}); },
    setLogs: function (next) { logs = next || {}; window.logs = logs; },
    setDailyCounters: function (next) { dailyCounters = next || {}; },
    setUpcoming: function (next) {
      upcomingBookings = next || {};
      window.upcomingBookings = upcomingBookings;
    },
  };
})();

let activePaymentMethod = "cash";
let currentFilter = "all";
let searchTerm = "";
let capturedPhotoData = null; // For storing camera photo
let uploadedPhotoUrl = null; // For storing uploaded photo URL
let mediaStream = null; // For camera access
let selectedService = null; // For tracking selected service
let servicePaymentMethod = "cash"; // Default payment method for services
let isAccommodationCharge = false; // Whether the selected service is an accommodation charge (AC/Extra Bed)

// DOM Elements - with null checks
const roomsGrid = document.getElementById("rooms-grid");
const vacantCount = document.getElementById("vacant-count");
const occupiedCount = document.getElementById("occupied-count");
const pendingBalance = document.getElementById("pending-balance");
const todayRevenue = document.getElementById("today-revenue");
const cashTotal = document.getElementById("cash-total");
const onlineTotal = document.getElementById("online-total");
const refundTotal = document.getElementById("refund-total");
const totalRevenue = document.getElementById("total-revenue");
const transactionLog = document.getElementById("transaction-log");
const roomSearch = document.getElementById("room-search");
const refreshBtn = document.getElementById("refresh-btn");
const settingsBtn = document.getElementById("settings-btn");
const fullscreenBtn = document.getElementById("fullscreen-btn");
const paymentOrRefundSection = document.getElementById(
  "payment-or-refund-section",
);
const notificationContainer = document.getElementById("notification-container");

// Initialize modals
const checkinModal = document.getElementById("checkin-modal");
const checkoutModal = document.getElementById("checkout-modal");
const editTimeModal = document.getElementById("edit-time-modal");
const rentRenewalModal = document.getElementById("rent-renewal-modal");
const roomDetailsModal = document.getElementById("room-details-modal");
const addRoomModal = document.getElementById("add-room-modal");

// Service form elements
const serviceForm = document.getElementById("service-form");
const serviceName = document.getElementById("service-name");
const servicePrice = document.getElementById("service-price");
const servicePaymentMethodInput = document.getElementById(
  "service-payment-method",
);

// Camera functionality
function initCamera() {
  const cameraBtn = document.getElementById("camera-btn");
  const cameraContainer = document.getElementById("camera-container");
  const cameraFeed = document.getElementById("camera-feed");
  const captureBtn = document.getElementById("capture-photo-btn");
  const cancelCameraBtn = document.getElementById("cancel-camera-btn");
  const photoPreviewContainer = document.getElementById(
    "photo-preview-container",
  );
  const photoPreview = document.getElementById("photo-preview");
  const retakePhotoBtn = document.getElementById("retake-photo-btn");
  const fileInput = document.getElementById("guest-photo");

  if (!cameraBtn || !fileInput) {
    debugLog("Camera elements not found");
    return;
  }

  // File input change event
  fileInput.addEventListener("change", function (event) {
    const file = event.target.files[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = function (e) {
        if (photoPreview && photoPreviewContainer) {
          photoPreview.src = e.target.result;
          photoPreviewContainer.style.display = "block";
          capturedPhotoData = e.target.result;
        }

        // Upload the photo to server
        uploadPhoto(file);
      };
      reader.readAsDataURL(file);
    }
  });

  // Camera button click event
  cameraBtn.addEventListener("click", async function () {
    try {
      // Close camera first if it's already open
      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
      }

      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user" },
        audio: false,
      });

      if (cameraFeed && cameraContainer) {
        cameraFeed.srcObject = mediaStream;
        cameraContainer.style.display = "block";
        if (photoPreviewContainer) {
          photoPreviewContainer.style.display = "none";
        }
      }
    } catch (error) {
      console.error("Error accessing camera:", error);
      showNotification(
        "Error accessing camera. Please check permissions.",
        "error",
      );
    }
  });

  // Capture photo button click event
  if (captureBtn) {
    captureBtn.addEventListener("click", function () {
      if (!cameraFeed) {
        debugLog("Camera feed element not found");
        return;
      }

      const canvas = document.createElement("canvas");
      canvas.width = cameraFeed.videoWidth;
      canvas.height = cameraFeed.videoHeight;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(cameraFeed, 0, 0, canvas.width, canvas.height);

      capturedPhotoData = canvas.toDataURL("image/jpeg");

      if (photoPreview && photoPreviewContainer && cameraContainer) {
        photoPreview.src = capturedPhotoData;
        photoPreviewContainer.style.display = "block";
        cameraContainer.style.display = "none";
      }

      // Convert data URL to Blob
      const byteString = atob(capturedPhotoData.split(",")[1]);
      const mimeString = capturedPhotoData
        .split(",")[0]
        .split(":")[1]
        .split(";")[0];
      const ab = new ArrayBuffer(byteString.length);
      const ia = new Uint8Array(ab);
      for (let i = 0; i < byteString.length; i++) {
        ia[i] = byteString.charCodeAt(i);
      }
      const blob = new Blob([ab], { type: mimeString });

      // Create a File from the Blob
      const file = new File([blob], "camera-capture.jpg", {
        type: "image/jpeg",
      });

      // Upload the photo
      uploadPhoto(file);

      // Stop camera stream
      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
        mediaStream = null;
      }
    });
  }

  // Cancel camera button click event
  if (cancelCameraBtn) {
    cancelCameraBtn.addEventListener("click", function () {
      if (cameraContainer) {
        cameraContainer.style.display = "none";
      }

      // Stop camera stream
      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
        mediaStream = null;
      }
    });
  }

  // Retake photo button click event
  if (retakePhotoBtn) {
    retakePhotoBtn.addEventListener("click", function () {
      if (photoPreviewContainer) {
        photoPreviewContainer.style.display = "none";
      }
      capturedPhotoData = null;
      uploadedPhotoUrl = null;

      // Clear file input
      if (fileInput) {
        fileInput.value = "";
      }
    });
  }
}

// Debug log function
function debugLog(message) {
  console.log("[DEBUG] " + message);
}

// Notification system
function showNotification(message, type = "info", duration = 5000) {
  if (!notificationContainer) {
    debugLog("Notification container not found");
    console.error(message);
    return null;
  }

  const notification = document.createElement("div");
  notification.className = `notification ${type}`;

  // Create icon based on notification type
  let icon = "";
  switch (type) {
    case "success":
      icon = '<i class="fas fa-check-circle"></i>';
      break;
    case "error":
      icon = '<i class="fas fa-exclamation-circle"></i>';
      break;
    case "warning":
      icon = '<i class="fas fa-exclamation-triangle"></i>';
      break;
    default:
      icon = '<i class="fas fa-info-circle"></i>';
  }

  notification.innerHTML = `
    <div class="notification-icon">${icon}</div>
    <div class="notification-content">
      <div class="notification-message">${message}</div>
    </div>
    <button class="notification-dismiss">&times;</button>
    <div class="notification-progress">
      <div class="notification-progress-bar"></div>
    </div>
  `;

  // Add notification to container
  notificationContainer.appendChild(notification);

  // Set up dismiss button
  const dismissBtn = notification.querySelector(".notification-dismiss");
  dismissBtn.addEventListener("click", () => {
    closeNotification(notification);
  });

  // Auto-close after duration
  setTimeout(() => {
    closeNotification(notification);
  }, duration);

  return notification;
}

function closeNotification(notification) {
  if (!notificationContainer) return;
  if (!notification || !notification.classList) return;

  if (!notification.classList.contains("closing")) {
    notification.classList.add("closing");
    setTimeout(() => {
      if (notificationContainer.contains(notification)) {
        notificationContainer.removeChild(notification);
      }
    }, 300);
  }
}

// Function to render room cards

// ── Vacant-card accountability ────────────────────────────────────────────
// Who cleaned this room and who signed it off, for the CURRENT prep cycle
// only, as two quiet initials in the card's top corners: left is the cleaner,
// right (teal) is the inspector. A step nobody marked in this cycle shows
// nothing at all, so an unprepped room reads as empty rather than as broken.
//
// Source is the room's `stay_timeline`, NOT the flat cleanedBy / inspectedBy
// fields. Those two hold only the most recent value of each action and the
// room document outlives the cycle, so a room whose last release predates the
// clearing logic still carries a cleaner from weeks earlier — and because
// /mark_room_ready_for_checkin stamps an inspector even when the cleaning step
// was skipped, the two halves could come from different cycles entirely. The
// card then read as though the room had been prepped when only half of it had.
//
// stay_timeline is emptied at checkout and at transfer (services/stay_timeline.py)
// and only appended to afterwards, so whatever prep records it holds belong to
// the cycle in progress and to nothing before it.
//
// Names come from the event's own `byName`, captured when the action happened.
// That renders in one pass — no users-directory lookup, and no second pass to
// correct a raw userId that beat the directory to the screen.
const RM_CLEAN_ACTION   = "room.cleaning.complete";
const RM_INSPECT_ACTION = "room.inspection.approve";

function _rmEsc(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Latest record for one action in the current cycle. The array is
// append-ordered, but a retried write can leave two records for the same
// action, so pick by timestamp rather than trusting position.
function _rmPrepEvent(info, action) {
  const timeline = Array.isArray((info || {}).stay_timeline) ? info.stay_timeline : [];
  let best = null;
  timeline.forEach(function (e) {
    if (!e || e.action !== action) return;
    if (!best || String(e.at || "") > String(best.at || "")) best = e;
  });
  return best;
}

// One character, in caps. Two staff sharing a first initial therefore share
// a mark — Neeraj and Nikhil both read "N". That is a deliberate trade: the
// card is a scanning aid, and a ~90px card holding a room number between two
// corners cannot carry more without crowding it. The disambiguation lives one
// long-press away, on the room details view, which spells out the full name
// and the timestamp (see vacantPrepRows) and is the only route to them on a
// phone, where there is no hover.
function _rmInitials(name) {
  const first = String(name || "").trim().charAt(0);
  return first ? first.toUpperCase() : "?";
}

function _rmName(ev) {
  return String((ev && (ev.byName || ev.by)) || "").trim();
}

function vacantAccountability(info) {
  info = info || {};

  // Fixed sides are what make this readable at grid scale: the eye learns one
  // position rather than re-reading an icon on each card.
  function mark(side, verb, ev) {
    if (!ev) return "";               // not done in this cycle → show nothing
    const name = _rmName(ev) || "\u2014";
    const when = ev.at ? String(ev.at).slice(0, 10) : "";
    return '<span class="rm-init rm-init--' + side + '" title="' +
           _rmEsc(verb + ": " + name + (when ? " \u00b7 " + when : "")) + '">' +
           _rmEsc(_rmInitials(name)) + "</span>";
  }

  return (
    mark("l", "Cleaned by",   _rmPrepEvent(info, RM_CLEAN_ACTION)) +
    mark("r", "Inspected by", _rmPrepEvent(info, RM_INSPECT_ACTION))
  );
}

// Full prep attribution for the room-details view. The card can only afford
// two characters per person; this is where the whole name and the timestamp
// live, and it is the only route to them on a phone, where there is no hover.
function vacantPrepRows(info) {
  function fmt(at) {
    if (!at) return "";
    const d = new Date(String(at).replace(" ", "T"));
    if (isNaN(d.getTime())) return String(at);
    return d.toLocaleString("en-IN", {
      day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
    });
  }
  function row(label, ev) {
    const name = ev ? (_rmName(ev) || "\u2014") : "";
    return `
          <div class="summary-row">
            <div class="summary-label">${label}</div>
            <div class="summary-value">${
              ev
                ? `${_rmEsc(name)}<span style="color:var(--gray);font-weight:400"> \u00b7 ${_rmEsc(fmt(ev.at))}</span>`
                : '<span style="color:var(--gray);font-weight:400">Not recorded</span>'
            }</div>
          </div>`;
  }
  return (
    row("Cleaned by",   _rmPrepEvent(info, RM_CLEAN_ACTION)) +
    row("Inspected by", _rmPrepEvent(info, RM_INSPECT_ACTION))
  );
}

// Minimal DOM diff for the room grid, keyed by element id. Walks the freshly
// built cards in order; an existing card with identical markup is kept in
// place, a changed one is swapped for its new node, a missing one is
// inserted, and leftovers are removed. Element count is ~40, so comparing
// outerHTML is cheaper than any smarter scheme and has no edge cases.
function _reconcileRoomGrid(live, next) {
  const wanted = Array.from(next.childNodes);
  const keep = new Set();
  let cursor = live.firstElementChild;
  wanted.forEach((node) => {
    keep.add(node.id);
    const existing = node.id ? document.getElementById(node.id) : null;
    if (existing && existing.parentNode === live) {
      if (existing.outerHTML !== node.outerHTML) {
        live.replaceChild(node, existing);
        cursor = node.nextElementSibling;
      } else if (existing === cursor) {
        cursor = existing.nextElementSibling;
      } else {
        live.insertBefore(existing, cursor);
      }
    } else {
      live.insertBefore(node, cursor);
    }
  });
  Array.from(live.children).forEach((el) => {
    if (!keep.has(el.id)) el.remove();
  });
}

function renderRooms() {
  if (!roomsGrid) {
    debugLog("roomsGrid element not found");
    return;
  }

  // Build the new grid off-screen, then reconcile it into the live grid one
  // card at a time (see _reconcileRoomGrid). A card whose markup did not
  // change is left untouched, so a payment on room 27 repaints room 27 and
  // nothing else: no flash, no lost hover, no scroll jump.
  const nextGrid = document.createDocumentFragment();
  let roomCount = 0;

  Object.entries(rooms).forEach(([roomNumber, info]) => {
    // Initialize cleaning_status if it doesn't exist
    if (!info.hasOwnProperty("cleaning_status")) {
      info.cleaning_status = null;
    }

    // Apply filters
    if (currentFilter === "vacant" && info.status !== "vacant") {
      return;
    }

    if (currentFilter === "occupied" && info.status !== "occupied") {
      return;
    }

    if (currentFilter === "cleaning") {
      const sc = info.service_cleaning || {};
      const hasHkRequest = !!(sc.room || sc.bathroom);
      if (info.status !== "cleaning" && !hasHkRequest) return;
    }

    if (
      currentFilter === "balances" &&
      (info.status !== "occupied" || info.balance <= 0 || _isMmtPrepaidRoom(info))
    ) {
      return;
    }

    if (
      searchTerm &&
      !roomNumber.toLowerCase().includes(searchTerm) &&
      !(info.guest && info.guest.name.toLowerCase().includes(searchTerm))
    ) {
      return;
    }

    roomCount++;

    const roomCard = document.createElement("div");
    roomCard.className = "room-card";
    roomCard.id = `room-card-${roomNumber}`;

    // Determine display status
    let displayStatus = info.status;
    if (info.status === "cleaning") {
      displayStatus = "cleaning";
    }

    roomCard.setAttribute(
      "aria-label",
      `Room ${roomNumber} - ${displayStatus}`,
    );

    // Create basic room structure
    let roomContent = `
      <div class="room-status ${displayStatus}"></div>
      <div class="room-content">
    `;

    // For cleaning rooms, show ONE role-aware action button:
    //   • Housekeeping:
    //       - state "in_progress"     → button "Cleaned"  (→ ready_to_inspect)
    //       - state "ready_to_inspect" → no button (their job is done; waiting on inspector)
    //   • Admin / Manager:
    //       - either state → button "Ready for Check-in"  (→ vacant)
    //         (this skips housekeeping verification when called from in_progress)
    if (info.status === "cleaning") {
      const cleaningTime = getCleaningTime(roomNumber);
      const isReadyToInspect = info.cleaning_status === "ready_to_inspect";

      const _auth = window.CibaraAuth;
      const _canApprove = _auth && _auth.userCan && _auth.userCan("room.inspection.approve");
      const _canMarkClean = _auth && _auth.userCan && _auth.userCan("room.cleaning.complete");

      // Header / badge — tells the staff what state the room is in.
      const headerLabel = isReadyToInspect
        ? `<div class="guest-name" style="color: #2563eb; font-weight: bold;">✅ Ready to Inspect</div>`
        : `<div class="guest-name" style="color: #f39c12; font-weight: bold;">🧹 Cleaning</div>`;

      roomContent += `
        <div class="room-number">${roomNumber}</div>
        ${headerLabel}
        <div style="font-size: 12px; color: #666; margin-top: 4px;">${cleaningTime}</div>
      `;

      // Single action button — chosen by role precedence:
      //   admin/manager (can approve) > housekeeping (can mark cleaned only)
      // Always at most ONE button on a card.
      if (_canApprove) {
        // Admin / Manager. Same single button regardless of cleaning_status.
        // It always sends the room to "vacant" via /mark_room_ready_for_checkin.
        // Reuses .cleaned-btn styling so admin/manager and housekeeping
        // see the same visual treatment — only the label and handler differ.
        roomContent += `
          <button class="cleaned-btn" data-perm="room.inspection.approve"
                  data-qc-room="${roomNumber}"
                  title="Mark room ready for next check-in">
            <i class="fas fa-check"></i> Ready
          </button>
        `;
      } else if (_canMarkClean && !isReadyToInspect) {
        // Housekeeping, room still needs cleaning. After click it becomes
        // "ready_to_inspect" — the button disappears from their view because
        // there's nothing left for them to do on this room.
        roomContent += `
          <button class="cleaned-btn" data-perm="room.cleaning.complete" data-qc-room="${roomNumber}">
            <i class="fas fa-check"></i> Cleaned
          </button>
        `;
      }
      // Housekeeping + state="ready_to_inspect" intentionally has no button.

      // ── Revert mistake-checkout icon (top-right of the card) ─────────────
      // Subtle undo symbol. Visible only while inside the server-side 3-hour
      // window. The server re-validates on submit, so this is just a hint;
      // device clock skew cannot extend the window.
      // RBAC: only admin (booking.revert) ever sees this icon.
      const _canRevert = window.CibaraAuth
        && window.CibaraAuth.userCan
        && window.CibaraAuth.userCan("booking.revert");
      if (_canRevert
          && typeof isRevertEligible === "function"
          && isRevertEligible(info)) {
        const tip = (typeof formatRevertTimeLeft === "function")
          ? `Revert checkout — ${formatRevertTimeLeft(info)}`
          : "Revert checkout";
        roomContent += `
          <button class="revert-checkout-icon"
                  data-perm="booking.revert"
                  onclick="handleRevertCheckoutClick(event, '${roomNumber}')"
                  title="${tip.replace(/"/g, '&quot;')}"
                  aria-label="Revert mistake checkout">
            <i class="fas fa-undo"></i>
          </button>
        `;
      }
    }
    // For occupied rooms, add AC indicator and guest count
    else if (info.status === "occupied" && info.guest) {
      const guestCount = info.guest.guests || 1;
      const roomNum = parseInt(roomNumber);
      const isPremiumACRoom = roomNum >= 200 && roomNum <= 206;
      const isAcRoom = isPremiumACRoom && info.guest.isAC === true;

      const isMmtRoom = info.guest.payment === "ota";
      roomContent += `
        <div class="room-number-row">
          ${
            isAcRoom
              ? '<span class="ac-indicator">❄️</span>'
              : '<span class="ac-indicator-placeholder"></span>'
          }
          <div class="room-number">${roomNumber}</div>
          <span class="guest-count-indicator" data-guests="${guestCount}">
            <i class="fas fa-user" style="font-size: 0.7rem; margin-right: 2px;"></i>${guestCount}
          </span>
        </div>
        <div class="guest-name">
          ${isMmtRoom ? '<span style="background:#0c6fcd;color:#fff;font-size:0.6rem;font-weight:700;padding:1px 5px;border-radius:4px;margin-right:4px;letter-spacing:0.03em;vertical-align:middle;">MMT</span>' : ''}${escHtml(info.guest.name)}
        </div>
      `;

      const renewalStatus = getRoomRenewalStatus(info);

      if (renewalStatus.dayNumber > 1) {
        roomContent += `<div class="day-indicator">D${renewalStatus.dayNumber}</div>`;
      }

      roomContent += `
        <div class="enhanced-footer">
          <div>₹${info.guest.price}</div>
          <div>${info.checkin_time ? info.checkin_time.split(" ")[1] : ""}</div>
        </div>
      `;

      // Compute the renewal due-time as an epoch (ms). The client-side
      // ticker reads this off the DOM every 30s and updates the displayed
      // text — so the timer ticks without any server poll, Firestore
      // read, or billing impact.
      const _checkinDt = info.checkin_time ? new Date(info.checkin_time) : null;
      let _renewalDueMs = null;
      if (_checkinDt && !isNaN(_checkinDt.getTime())) {
        const _due = new Date(_checkinDt);
        _due.setDate(_checkinDt.getDate() + renewalStatus.dayNumber);
        _renewalDueMs = _due.getTime();
      }

      if (renewalStatus.expired) {
        roomContent += `
          <div class="renewal-badge"
               id="renewal-badge-${roomNumber}"
               data-room="${roomNumber}"
               ${_renewalDueMs != null ? `data-renewal-due="${_renewalDueMs}"` : ""}>
            Renewal Due
          </div>
        `;
      } else if (renewalStatus.hoursLeft <= 2) {
        const isWarning = renewalStatus.hoursLeft < 2;
        let timerText = `${renewalStatus.hoursLeft}h ${renewalStatus.minutesLeft}m left`;

        if (renewalStatus.hoursLeft === 0 && renewalStatus.minutesLeft <= 30) {
          timerText = `<strong>⚠️ ${renewalStatus.minutesLeft}m left</strong>`;
        }

        roomContent += `
          <div class="room-timer ${isWarning ? "warning" : ""}"
               id="timer-${roomNumber}"
               data-room="${roomNumber}"
               ${_renewalDueMs != null ? `data-renewal-due="${_renewalDueMs}"` : ""}>
            ${timerText}
          </div>
        `;
      }

      if (info.balance > 0 && !_isMmtPrepaidRoom(info)) {
        roomContent += `<div class="badge" style="background-color:#ff9191;">₹${info.balance}</div>`;
      } else if (info.balance < 0) {
        roomContent += `<div class="badge" style="background-color: var(--success);">₹${Math.abs(
          info.balance,
        )}</div>`;
      }

      // Mid-stay housekeeping — one clear amber "needs cleaning" pill the desk
      // taps when the work is done. Both pending → a single combined pill (one
      // confirm, both photos together on 200-series rooms).
      const sc = info.service_cleaning || {};
      if (sc.room || sc.bathroom) {
        const both = sc.room && sc.bathroom;
        const type = both ? "both" : sc.room ? "room" : "bathroom";
        // One icon keeps the pill small enough for a ~70px card; the label and
        // the tooltip carry the room/bath/both distinction.
        const icon = (!sc.room && sc.bathroom) ? `<i class="fas fa-shower"></i>` : `<i class="fas fa-broom"></i>`;
        const full = both ? "Room & bathroom" : sc.room ? "Room" : "Bathroom";
        const short = both ? "Both" : sc.room ? "Room" : "Bath";
        roomContent += `<div class="hk-card-icons">
          <button type="button" class="hk-chip" onclick="markHousekeepingDone(event,'${roomNumber}','${type}')" title="Cleaning requested: ${full} — tap when done">
            <span class="hk-chip-ic">${icon}</span><span class="hk-chip-tx">Clean ${short}</span></button></div>`;
      }
    } else {
      // For vacant rooms.
      // The "Available" footer is load-bearing for LAYOUT, not just for
      // information: without it a vacant card is ~16px shorter than an
      // occupied one, and since grid rows size to their tallest card, an
      // all-vacant row visibly collapsed against its neighbours. Keep the
      // row here even if its wording changes.
      //
      // The accountability rings are absolutely positioned in the card's top
      // corners, so they cost no height and do not disturb the row above.
      roomContent += `
        <div class="room-number">${roomNumber}</div>
        <div class="guest-name">Vacant</div>
        <div class="room-footer">
          <div>Available</div>
        </div>
        ${vacantAccountability(info)}
      `;
    }

    roomContent += `</div>`; // close room-content

    // Blocks: an occupied room that's been taken off-sale (e.g. a long-stay
    // guest held for the month) keeps its normal occupied look — only the
    // "Blocked · Unblock" chip marks the hold. A vacant/off-sale room still
    // gets the grey hatch, because it really is out of sale.
    const _blockedBy = blockedNowMap[roomNumber];
    if (_blockedBy && info.status !== "occupied") roomCard.classList.add("room-blocked");
    roomContent += roomBlockMarkup(roomNumber, _blockedBy, info.status === "occupied");

    // ── Upcoming booking indicator dot ──────────────────────────────────────
    // Shown on any room with a booking arriving within 24 hrs (not cancelled/checked_in)
    const upcoming = upcomingBookings[roomNumber];
    if (upcoming) {
      const hrs = upcoming.hours_until;
      let dotColor, pulseClass, urgency;
      // Colour escalates as check-in APPROACHES (countdown), not after it
      // passes. An overdue arrival (hrs <= 0) stays red — still the most
      // urgent state — but red now also appears in the final 3-hour window
      // BEFORE check-in, which is when staff actually need to act.
      //   blue   : > 6 hrs out (up to the 24-hr backend window)
      //   yellow : <= 6 hrs out  — arrival approaching
      //   red    : <= 3 hrs out (incl. overdue) — imminent / now
      if (hrs <= 3) {
        dotColor = "#f44336"; pulseClass = "pulse-red"; urgency = "imminent";  // <=3 hrs (incl. overdue)
      } else if (hrs <= 6) {
        dotColor = "#ffc107"; pulseClass = "pulse-amber"; urgency = "soon";    // <=6 hrs — approaching
      } else {
        dotColor = "#2196F3"; pulseClass = "pulse-blue"; urgency = "upcoming"; // <=24 hrs — upcoming
      }
      // Backend returns `name`; tolerate `guest_name` for forward-compat.
      const guestName = upcoming.name || upcoming.guest_name || "Guest";
      const checkInTime = upcoming.check_in_time || "";
      const arrivalLabel = hrs <= 0
        ? `Overdue — ${guestName}`
        : `${guestName} arriving${checkInTime ? " at " + checkInTime : ""}`;
      // Escape double quotes so the title attribute can't be broken by guest names.
      const safeLabel = arrivalLabel.replace(/"/g, "&quot;");
      roomContent += `<div class="booking-indicator-dot ${pulseClass}" style="background:${dotColor};" title="${safeLabel}"></div>`;

      // Visible on-card tag: a live countdown ("in 6h 12m", updated every 30 s by
      // the renewal ticker) plus the guest's name, so staff see WHO is due and
      // HOW SOON without tapping — tablets have no hover, which is how a room got
      // given away before. Full date/time stays in the tooltip + warning dialog.
      const firstName = String(guestName).trim().split(/\s+/)[0] || "Guest";
      const _t = /^\d{1,2}:\d{2}/.test(checkInTime) ? checkInTime.slice(0, 5) : "12:00";
      const dueMs = new Date(`${upcoming.check_in_date}T${_t}:00`).getTime();
      const etaInit = isNaN(dueMs)
        ? _arrivalChipText(upcoming.check_in_date, checkInTime, hrs)
        : _arrivalCountdownText(dueMs - Date.now());
      const dueAttr = isNaN(dueMs) ? "" : ` data-arrival-due="${dueMs}"`;
      roomContent += `<div class="room-arrival-chip arr-${urgency}"${dueAttr} title="${safeLabel}">` +
        `<span class="rac-line"><i class="far fa-clock"></i><span class="rac-eta">${escapeHtmlInline(etaInit)}</span></span>` +
        `<span class="rac-name">${escapeHtmlInline(firstName)}</span>` +
        `</div>`;
    }

    roomCard.innerHTML = roomContent;

    // Housekeeping role: the card body is read-only. The only way to act on
    // a room is via the explicit broom icons (mid-stay HK requests) or the
    // "Cleaned" button (post-checkout cleaning) — both of which call
    // event.stopPropagation() so they bypass this card-level handler.
    // Without this guard housekeeping can tap a room marked for cleaning and
    // accidentally land on the check-in / checkout modal.
    const _authHK = window.CibaraAuth;
    const _isHousekeepingUser = !!(
      _authHK && _authHK.isHousekeeping && _authHK.isHousekeeping()
    );

    // Setup click handlers
    roomCard.addEventListener("click", () => {
      // Housekeeping users never open modals from a card tap.
      if (_isHousekeepingUser) return;

      // Read the room at click time: a card whose markup did not change is
      // kept across renders (see _reconcileRoomGrid), so `info` may be stale.
      const live = rooms[roomNumber] || info;

      // Prevent interaction with cleaning rooms
      if (live.status === "cleaning") {
        showNotification("Room is being cleaned", "info");
        return;
      }

      if (live.status === "vacant") {
        // Collision guard: this room looks free but has a booking due soon.
        // Staff have given away a room reading the dot as "arriving late tonight"
        // when the booking was 4 AM the NEXT day — so spell out the date + time
        // in a styled dialog and make them confirm before a walk-in check-in.
        const up = upcomingBookings[roomNumber];
        if (up) _confirmWalkInOverBooking(roomNumber, up, () => showCheckinModal(roomNumber));
        else showCheckinModal(roomNumber);
      } else if (live.status === "occupied") {
        // Prefetch payment history as soon as user taps the room card
        // so data is ready (or loading) by the time the modal opens.
        if (typeof prefetchPaymentLogs === "function") prefetchPaymentLogs(roomNumber);
        showCheckoutModal(roomNumber);
      }
    });

    // Setup long-press for detailed view
    let longPressTimer;
    const longPressThreshold = 500;

    roomCard.addEventListener("mousedown", function (e) {
      if (_isHousekeepingUser) return;
      if (info.status !== "cleaning") {
        longPressTimer = setTimeout(() => {
          showRoomDetailsModal(roomNumber);
        }, longPressThreshold);
      }
    });

    roomCard.addEventListener("mouseup", function () {
      clearTimeout(longPressTimer);
    });

    roomCard.addEventListener("mouseleave", function () {
      clearTimeout(longPressTimer);
    });

    roomCard.addEventListener("touchstart", function (e) {
      if (_isHousekeepingUser) return;
      if (info.status !== "cleaning") {
        longPressTimer = setTimeout(() => {
          showRoomDetailsModal(roomNumber);
        }, longPressThreshold);
      }
    });

    roomCard.addEventListener("touchend", function () {
      clearTimeout(longPressTimer);
    });

    roomCard.addEventListener("touchcancel", function () {
      clearTimeout(longPressTimer);
    });

    // (Attribution chip on the room card was removed. Per-row history
    // remains accessible from the Register tab via the history icon.)

    nextGrid.appendChild(roomCard);
  });

  if (roomCount === 0) {
    const emptyState = document.createElement("div");
    emptyState.className = "empty-state";
    emptyState.id = "room-grid-empty";
    emptyState.innerHTML = `
      <i class="fas fa-search fa-3x"></i>
      <p>No rooms match your filter criteria</p>
    `;
    nextGrid.appendChild(emptyState);
  }

  _reconcileRoomGrid(roomsGrid, nextGrid);
  roomsGrid.removeAttribute("aria-busy"); // clear the first-paint skeleton state

  // Keep the Vacant/Occupied/Cleaning/Balances filter counts in lock-step
  // with the grid. updateStats() only recomputes from the in-memory
  // `rooms` object already sitting in this tab — no network call — so this
  // is free. Previously it only ran inside fetchData(), i.e. after the
  // full /get_data round trip; every optimistic local update (checkout,
  // check-in, add-on, ...) calls renderRooms() immediately but that full
  // refetch is debounced by seconds, so the room grid flipped instantly
  // while the counts sat stale until the background fetch caught up.
  if (typeof updateStats === "function") updateStats();

  // Calendar view (static/room-calendar.js) draws from the same `rooms`
  // map; nudge it so both views stay in step with every live update.
  if (window.RoomCalendar) window.RoomCalendar.onRoomsChanged();
}

// Skeleton placeholders for the room grid's first paint — shown before the
// first renderRooms() (i.e. before /get_data or the Firestore cache resolves).
// The cards carry no id, so _reconcileRoomGrid() drops them the instant real
// cards arrive; same dimensions as a real card → no reflow on swap.
function showRoomGridSkeleton(n = 8) {
  if (!roomsGrid || roomsGrid.childElementCount > 0) return;
  roomsGrid.setAttribute("aria-busy", "true");
  roomsGrid.innerHTML = Array.from({ length: n }, () => `
    <div class="room-card skeleton-card" aria-hidden="true">
      <div class="room-status skeleton"></div>
      <div class="room-content">
        <div class="skeleton sk-line sk-line-lg"></div>
        <div class="skeleton sk-line"></div>
      </div>
    </div>`).join("");
}
window.showRoomGridSkeleton = showRoomGridSkeleton;

// Handle cleaned button click (housekeeping → ready_to_inspect)
function handleCleanedClick(event, roomNumber) {
  event.stopPropagation();
  markRoomAsCleaned(roomNumber);
}

// Handle "Ready" — admin/manager only. Reuses the SAME existing quality
// check modal that housekeeping sees (premium / standard / regular,
// chosen by room-cleaning.js based on room number). The completion path
// in completeRoomCleaning() detects the user's role and routes to
// /mark_room_ready_for_checkin (admin/manager) instead of the
// housekeeping /mark_room_cleaned endpoint.
function handleReadyClick(event, roomNumber) {
  event.stopPropagation();
  if (typeof markRoomAsCleaned === "function") {
    markRoomAsCleaned(String(roomNumber));
  } else {
    console.warn("markRoomAsCleaned not loaded — cannot open QC modal");
  }
}

// DEPRECATED — replaced by the existing room-cleaning.js QC modals which
// admin/manager and housekeeping now share. Kept as a stub so any cached
// inline call doesn't NPE.
function _openQualityCheckModal_DEAD(roomNumber) {
  _injectQualityCheckStyles();

  // Resolve current cleaning state for the header pill.
  let stateLabel = "Cleaning";
  let stateColor = "#f39c12";
  try {
    const r = (window.rooms || {})[roomNumber] || {};
    if (r.cleaning_status === "ready_to_inspect") {
      stateLabel = "Ready to Inspect";
      stateColor = "#2563eb";
    }
  } catch (_) { /* keep defaults */ }

  const old = document.getElementById("qc-modal");
  if (old) old.remove();

  const overlay = document.createElement("div");
  overlay.id = "qc-modal";
  overlay.className = "qc-modal-overlay";
  overlay.innerHTML = `
    <div class="qc-modal-card" role="dialog" aria-modal="true" aria-labelledby="qc-title">
      <div class="qc-modal-header">
        <div class="qc-modal-title-wrap">
          <h3 id="qc-title">Quality Check — Room ${escapeHtmlInline(roomNumber)}</h3>
          <span class="qc-state-pill" style="background:${stateColor}1a;color:${stateColor};">${stateLabel}</span>
        </div>
        <button type="button" class="qc-close-btn" id="qc-close-btn" aria-label="Close">&times;</button>
      </div>
      <div class="qc-modal-body">
        <p class="qc-help">Confirm the room is ready for the next guest.</p>
        <label class="qc-notes-wrap">
          <span class="qc-notes-label">Notes (optional)</span>
          <textarea id="qc-notes" rows="2" placeholder="Anything to flag?"></textarea>
        </label>
        <div class="qc-actions">
          <div class="qc-actions-buttons">
            <button type="button" class="qc-btn qc-btn-ghost" id="qc-cancel">Cancel</button>
            <button type="button" class="qc-btn qc-btn-primary" id="qc-confirm">
              <i class="fas fa-check"></i> Mark Ready for Check-in
            </button>
          </div>
        </div>
        <div id="qc-error" class="qc-error" hidden></div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const confirmBtn = overlay.querySelector("#qc-confirm");
  const cancelBtn = overlay.querySelector("#qc-cancel");
  const closeBtn = overlay.querySelector("#qc-close-btn");
  const notesEl = overlay.querySelector("#qc-notes");
  const errEl = overlay.querySelector("#qc-error");

  function close() {
    document.removeEventListener("keydown", onKey);
    overlay.remove();
  }
  function onKey(ev) { if (ev.key === "Escape") close(); }
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("click", function (ev) { if (ev.target === overlay) close(); });
  closeBtn.addEventListener("click", close);
  cancelBtn.addEventListener("click", close);

  confirmBtn.addEventListener("click", async function () {
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Marking…';
    errEl.hidden = true;

    try {
      const res = await apiFetch("/mark_room_ready_for_checkin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          room: roomNumber,
          notes: (notesEl.value || "").trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        confirmBtn.disabled = false;
        confirmBtn.innerHTML = '<i class="fas fa-check"></i> Mark Ready for Check-in';
        errEl.textContent = data.message || "Could not mark room ready.";
        errEl.hidden = false;
        return;
      }
      close();
      if (typeof loadAllData === "function") loadAllData();
      else if (typeof refreshRooms === "function") refreshRooms();
    } catch (err) {
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = '<i class="fas fa-check"></i> Mark Ready for Check-in';
      errEl.textContent = "Network error. Please retry.";
      errEl.hidden = false;
    }
  });

  setTimeout(function () { confirmBtn.focus(); }, 100);
}

function escapeHtmlInline(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// Compact chip text for the room tile: relative day + time, e.g.
// "Today · 10:00 AM", "Tomorrow · 4:00 AM", "Thu 4 Dec · 2:00 PM", "Overdue · 10:00 AM".
// Relative day is the key fix — "Tomorrow 4 AM" can't be misread as "tonight".
function _arrivalChipText(dateStr, timeStr, hrs) {
  const t = /^\d{1,2}:\d{2}/.test(timeStr || "") ? timeStr.slice(0, 5) : "";
  let timePart = "";
  if (t) {
    const d = new Date(`${dateStr}T${t}:00`);
    if (!isNaN(d.getTime())) {
      timePart = d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true })
        .toUpperCase().replace(/\s+/g, " ");
    }
  }
  let dayPart;
  if (hrs != null && hrs <= 0) {
    dayPart = "Overdue";
  } else {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const that = new Date(`${dateStr}T00:00:00`);
    const diff = isNaN(that.getTime()) ? null : Math.round((that - today) / 86400000);
    if (diff === 0) dayPart = "Today";
    else if (diff === 1) dayPart = "Tomorrow";
    else dayPart = isNaN(that.getTime())
      ? (dateStr || "")
      : that.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });
  }
  return timePart ? `${dayPart} · ${timePart}` : dayPart;
}

// Live countdown for the room-tile pill, e.g. "in 6h 12m", "in 45m",
// "Overdue 2h 05m". Re-rendered every 30 s by the renewal ticker so the number
// changes while staff watch.
function _arrivalCountdownText(ms) {
  if (ms == null || isNaN(ms)) return "";
  if (ms <= 0) {
    const over = Math.round(-ms / 60000);
    if (over < 60) return `Overdue ${over}m`;
    const h = Math.floor(over / 60), m = over % 60;
    return `Overdue ${h}h${m ? " " + String(m).padStart(2, "0") + "m" : ""}`;
  }
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `in ${mins}m`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return `in ${h}h ${String(m).padStart(2, "0")}m`;
}

// Human arrival line, e.g. "Wed, 2 Dec, 4:00 am" — always shows the DATE so a
// next-morning booking can't be mistaken for "later tonight".
function _fmtArrival(date, time) {
  if (!date) return "soon";
  const t = /^\d{1,2}:\d{2}/.test(time || "") ? time.slice(0, 5) : "12:00";
  const d = new Date(`${date}T${t}:00`);
  if (isNaN(d.getTime())) return date + (time ? " " + time : "");
  return d.toLocaleString("en-IN", {
    weekday: "short", day: "numeric", month: "short",
    hour: "numeric", minute: "2-digit", hour12: true,
  });
}

// Styled warning before checking a walk-in into a room that already has a
// booking due within the arrival window. Calls onProceed() only if confirmed.
function _confirmWalkInOverBooking(room, up, onProceed) {
  const guest = up.name || up.guest_name || "a guest";
  const when = _fmtArrival(up.check_in_date, up.check_in_time);
  const hrs = up.hours_until;
  let rel = "";
  if (hrs != null) {
    if (hrs <= 0) rel = " — now overdue";
    else if (hrs < 1) rel = ` — in about ${Math.max(1, Math.round(hrs * 60))} min`;
    else rel = ` — in about ${Math.round(hrs)} hr`;
  }
  const opts = {
    title: `Room ${room} is already booked`,
    message: `${guest} is due ${when}${rel}. Checking a walk-in in here will clash with that booking.`,
    iconClass: "fa-exclamation-triangle",
    iconColor: "#f59e0b",
    confirmLabel: "Check in anyway",
    bgColor: "#c62828",
  };
  if (typeof window._showConfirmDialog === "function") {
    window._showConfirmDialog(opts, onProceed);
  } else if (window.confirm(`${opts.title}\n\n${opts.message}\n\nContinue anyway?`)) {
    onProceed();
  }
}

function _injectQualityCheckStyles() {
  if (document.getElementById("qc-modal-style")) return;
  const s = document.createElement("style");
  s.id = "qc-modal-style";
  s.textContent = `
    .qc-modal-overlay {
      position: fixed; inset: 0; z-index: 99999;
      display: grid; place-items: center;
      background: rgba(8, 12, 30, 0.55);
      backdrop-filter: blur(4px);
      padding: 16px;
      animation: qc-fade .15s ease-out;
      font-family: 'Inter', system-ui, -apple-system, sans-serif;
    }
    @keyframes qc-fade { from { opacity: 0; } to { opacity: 1; } }
    .qc-modal-card {
      width: 100%; max-width: 440px;
      background: #fff; color: #1e293b;
      border-radius: 14px;
      box-shadow: 0 30px 60px -20px rgba(0,0,0,0.4);
      overflow: hidden;
      animation: qc-slide .2s ease-out;
    }
    @keyframes qc-slide { from { transform: translateY(-6px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
    .qc-modal-header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 18px; border-bottom: 1px solid #eef2f7;
    }
    .qc-modal-title-wrap { display: flex; align-items: center; gap: 10px; }
    .qc-modal-title-wrap h3 {
      margin: 0; font-size: 1rem; font-weight: 700; letter-spacing: -.01em;
    }
    .qc-state-pill {
      padding: 3px 8px; border-radius: 999px;
      font-size: .7rem; font-weight: 700;
      text-transform: uppercase; letter-spacing: .03em;
    }
    .qc-close-btn {
      background: transparent; border: 0; cursor: pointer; color: #64748b;
      padding: 4px 8px; border-radius: 6px; font-size: 22px; line-height: 1;
    }
    .qc-close-btn:hover { background: #f1f5f9; color: #1e293b; }
    .qc-modal-body { padding: 16px 18px 18px; }
    .qc-help {
      margin: 0 0 12px; font-size: .85rem; color: #475569;
    }
    .qc-notes-wrap {
      display: flex; flex-direction: column; gap: 4px;
      margin: 6px 0 14px;
    }
    .qc-notes-label {
      font: 500 .68rem 'Inter', sans-serif;
      color: #64748b; text-transform: uppercase; letter-spacing: .04em;
    }
    .qc-notes-wrap textarea {
      padding: 8px 10px; border: 1px solid #e2e8f0; border-radius: 8px;
      font: 400 .85rem 'Inter', sans-serif; color: #1e293b;
      outline: none; resize: vertical; min-height: 50px;
      transition: border-color .12s, box-shadow .12s;
    }
    .qc-notes-wrap textarea:focus {
      border-color: #6366f1; box-shadow: 0 0 0 3px rgba(99,102,241,.12);
    }
    .qc-actions {
      display: flex; flex-direction: column; gap: 10px;
      border-top: 1px dashed #e2e8f0;
      padding-top: 12px;
    }
    .qc-actions-buttons {
      display: flex; gap: 8px; justify-content: flex-end;
    }
    .qc-btn {
      padding: 9px 14px; border-radius: 8px; cursor: pointer;
      font: 600 .85rem 'Inter', sans-serif;
      display: inline-flex; align-items: center; gap: 6px;
      border: 1px solid transparent;
      transition: all .12s;
    }
    .qc-btn-ghost {
      background: #fff; color: #475569; border-color: #e2e8f0;
    }
    .qc-btn-ghost:hover { background: #f8fafc; border-color: #cbd5e1; }
    .qc-btn-primary {
      background: linear-gradient(135deg, #2563eb 0%, #3b82f6 100%);
      color: #fff;
      box-shadow: 0 4px 12px -4px rgba(37,99,235,.5);
    }
    .qc-btn-primary:hover:not(:disabled) {
      filter: brightness(1.06);
      box-shadow: 0 6px 14px -4px rgba(37,99,235,.6);
    }
    .qc-btn-primary:disabled {
      background: #cbd5e1; box-shadow: none; cursor: not-allowed;
    }
    .qc-error {
      margin-top: 10px;
      padding: 8px 10px; border-radius: 6px;
      background: #fef2f2; border: 1px solid #fecaca;
      color: #b91c1c; font-size: .82rem;
    }
  `;
  document.head.appendChild(s);
}

// ─────────────────────────────────────────────────────────────────────────────
// Mid-stay Housekeeping logic
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Called when staff taps a 🧹 or 🚿 icon on the room card.
 * Shows a minimal confirmation before marking done.
 */
function markHousekeepingDone(event, roomNumber, type) {
  event.stopPropagation();
  showHkConfirm(roomNumber, type);
}

/**
 * Shows the mini confirmation overlay for a housekeeping task.
 */
function showHkConfirm(roomNumber, type) {
  const overlay   = document.getElementById("hk-confirm-overlay");
  const emojiEl   = document.getElementById("hk-confirm-emoji");
  const titleEl   = document.getElementById("hk-confirm-title");
  if (!overlay) return;

  if (emojiEl) emojiEl.textContent = type === "room" ? "🧹" : type === "bathroom" ? "🚿" : "🧹🚿";
  if (titleEl) titleEl.textContent = type === "room" ? "Room cleaned?" : type === "bathroom" ? "Bathroom cleaned?" : "Room & bathroom cleaned?";

  overlay.style.display = "flex";

  // Tap the dark backdrop → dismiss
  overlay.onclick = (e) => { if (e.target === overlay) overlay.style.display = "none"; };

  // Clone buttons to drop any stale listeners
  ["hk-confirm-yes", "hk-confirm-no"].forEach(id => {
    const old = document.getElementById(id);
    if (!old) return;
    const fresh = old.cloneNode(true);
    old.parentNode.replaceChild(fresh, old);
  });

  document.getElementById("hk-confirm-no").addEventListener("click", () => {
    overlay.style.display = "none";
  });

  document.getElementById("hk-confirm-yes").addEventListener("click", async () => {
    overlay.style.display = "none";
    await _applyHousekeepingDone(roomNumber, type);
  });
}

/** Actually clears the flag and saves to server.
 *
 * On a 200-block room the person marking it done may have to attach a photo
 * of what was cleaned (static/room-photos.js, per their Settings switch).
 * `extra` carries {photos, notes} from that modal; when it is absent and a
 * photo is required, the modal opens and calls back here with it. The
 * server enforces the same rule, so this is UX rather than the gate. */
async function _applyHousekeepingDone(roomNumber, type, extra) {
  if (!rooms[roomNumber]) return false;
  if (!extra && window.RoomPhotos && RoomPhotos.wantsPhotoCheck(roomNumber, "service")) {
    RoomPhotos.open({
      room: roomNumber, context: "service", serviceType: type,
      onApprove: (payload) => _applyHousekeepingDone(roomNumber, type, payload),
    });
    return false;
  }

  const body = Object.assign({ room: roomNumber }, extra || {});
  if (type === "room" || type === "both") body.room_clean = false;
  if (type === "bathroom" || type === "both") body.bathroom_clean = false;
  const label = type === "room" ? "Room cleaning" : type === "bathroom" ? "Bathroom cleaning" : "Room & bathroom cleaning";

  try {
    const res = await apiFetch("/toggle_housekeeping", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      showNotification(data.message || `Could not mark ${label.toLowerCase()} done`, "error");
      return false;
    }
  } catch (e) {
    console.error("_applyHousekeepingDone error:", e);
    showNotification("Network error, please try again", "error");
    return false;
  }

  if (!rooms[roomNumber].service_cleaning) rooms[roomNumber].service_cleaning = {};
  if (type === "room" || type === "both") rooms[roomNumber].service_cleaning.room = false;
  if (type === "bathroom" || type === "both") rooms[roomNumber].service_cleaning.bathroom = false;
  renderRooms();
  showNotification(`${label} marked as done ✓`, "success");
  return true;
}

/**
 * Updates the visual state of one housekeeping toggle in the checkout modal.
 * toggleId  — the .hk-toggle-item element ID
 * dotId     — the .hk-dot element ID inside it
 * active    — boolean
 */
function updateHousekeepingToggleUI(toggleId, _dotId, active) {
  // _dotId kept for call-site compatibility but unused — new design uses
  // a single .co-hk-pill button where active state is a CSS class.
  const toggle = document.getElementById(toggleId);
  if (!toggle) return;
  toggle.classList.toggle("active", !!active);
}

/**
 * Wires click handler on a housekeeping toggle inside the checkout modal.
 * Clones the element to remove old listeners before adding the new one.
 */
function setupHousekeepingToggle(roomNumber, toggleId, dotId, type) {
  const oldEl = document.getElementById(toggleId);
  if (!oldEl) return;

  // Clone to drop stale event listeners
  const el = oldEl.cloneNode(true);
  oldEl.parentNode.replaceChild(el, oldEl);

  el.addEventListener("click", async () => {
    if (!rooms[roomNumber]) return;
    if (!rooms[roomNumber].service_cleaning) rooms[roomNumber].service_cleaning = {};

    const isActive = !rooms[roomNumber].service_cleaning[type];
    rooms[roomNumber].service_cleaning[type] = isActive;

    updateHousekeepingToggleUI(toggleId, dotId, isActive);
    renderRooms(); // update card icons live

    try {
      const body = { room: roomNumber };
      if (type === "room") body.room_clean = isActive;
      else body.bathroom_clean = isActive;

      await apiFetch("/toggle_housekeeping", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (e) {
      console.error("setupHousekeepingToggle error:", e);
    }
  });
}

/**
 * Sets up the HK chip in the checkout modal.
 * Updates chip appearance (active = any HK requested) and wires click to open overlay.
 */
function setupHkChip(roomNumber, sc) {
  const chip = document.getElementById("hk-chip-btn");
  if (!chip) return;

  // Show active state if any HK is requested
  const anyActive = !!(sc.room || sc.bathroom);
  chip.classList.toggle("hk-active", anyActive);

  // Clone to remove stale listeners
  const newChip = chip.cloneNode(true);
  chip.parentNode.replaceChild(newChip, chip);

  newChip.addEventListener("click", (e) => {
    e.stopPropagation();
    openHkRequestModal(roomNumber);
  });
}

/**
 * Opens the HK request overlay for a room.
 * Shows current room/bathroom state and lets staff toggle + save.
 */
function openHkRequestModal(roomNumber) {
  const overlay = document.getElementById("hk-request-overlay");
  if (!overlay) return;

  const roomBtn     = document.getElementById("hk-req-room-btn");
  const bathroomBtn = document.getElementById("hk-req-bathroom-btn");
  const saveBtn     = document.getElementById("hk-req-save");
  const cancelBtn   = document.getElementById("hk-req-cancel");

  if (!roomBtn || !bathroomBtn || !saveBtn || !cancelBtn) return;

  // Read current state
  const sc = (rooms[roomNumber] && rooms[roomNumber].service_cleaning) || {};
  let roomActive     = !!sc.room;
  let bathroomActive = !!sc.bathroom;

  const refresh = () => {
    roomBtn.classList.toggle("active", roomActive);
    bathroomBtn.classList.toggle("active", bathroomActive);
  };
  refresh();

  // Clone buttons to drop stale listeners
  const newRoomBtn     = roomBtn.cloneNode(true);
  const newBathroomBtn = bathroomBtn.cloneNode(true);
  const newSaveBtn     = saveBtn.cloneNode(true);
  const newCancelBtn   = cancelBtn.cloneNode(true);

  roomBtn.replaceWith(newRoomBtn);
  bathroomBtn.replaceWith(newBathroomBtn);
  saveBtn.replaceWith(newSaveBtn);
  cancelBtn.replaceWith(newCancelBtn);

  // Re-apply active classes after clone
  newRoomBtn.classList.toggle("active", roomActive);
  newBathroomBtn.classList.toggle("active", bathroomActive);

  newRoomBtn.addEventListener("click", () => {
    roomActive = !roomActive;
    newRoomBtn.classList.toggle("active", roomActive);
  });
  newBathroomBtn.addEventListener("click", () => {
    bathroomActive = !bathroomActive;
    newBathroomBtn.classList.toggle("active", bathroomActive);
  });

  const close = () => { overlay.style.display = "none"; };

  newCancelBtn.addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); }, { once: true });

  newSaveBtn.addEventListener("click", async () => {
    close();

    // Update local state
    if (!rooms[roomNumber]) return;
    if (!rooms[roomNumber].service_cleaning) rooms[roomNumber].service_cleaning = {};
    rooms[roomNumber].service_cleaning.room     = roomActive;
    rooms[roomNumber].service_cleaning.bathroom = bathroomActive;

    // Update chip appearance
    const chip = document.getElementById("hk-chip-btn");
    if (chip) chip.classList.toggle("hk-active", roomActive || bathroomActive);

    renderRooms(); // update card icons live

    try {
      await apiFetch("/toggle_housekeeping", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          room: roomNumber,
          room_clean:     roomActive,
          bathroom_clean: bathroomActive,
        }),
      });
    } catch (e) {
      console.error("openHkRequestModal save error:", e);
    }
  });

  overlay.style.display = "flex";
}

// Debounced background sync — prevents 3 rapid actions (e.g. add service ×3)
// from each firing a full Firestore reload. Only the LAST call within 2 s runs.
let _fetchDebounceTimer = null;
function debouncedFetchData(delay = 2000, roomNumber = null) {
  // Invalidate payment history cache for this room so the next modal
  // open fetches fresh data instead of showing stale history.
  if (roomNumber && typeof invalidatePayHistoryCache === "function") {
    invalidatePayHistoryCache(roomNumber);
  }
  // Listener-first: the write we just made lands on the Firestore listeners
  // in google_sync.js within a few hundred ms and they patch rooms, totals
  // and today's transactions themselves. The /get_data round trip (2-3 s
  // server time, then a full repaint) was the visible "wobble" after every
  // action, and it re-read documents the listeners already paid for.
  if (window.CibaraState && CibaraState.listenerFirst) return;
  clearTimeout(_fetchDebounceTimer);
  _fetchDebounceTimer = setTimeout(fetchData, delay);
}

// Fetch data from the server
async function fetchData() {
  try {
    debugLog("Fetching data from server...");

    // Fire all requests in parallel — cuts sequential wait
    const [response, metadataResponse, upcomingResponse] = await Promise.all([
      apiFetch("/get_data"),
      apiFetch("/get_transaction_metadata").catch(() => null),
      apiFetch("/get_upcoming_bookings").catch(() => null),
    ]);

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const data = await response.json();
    debugLog("Data fetched successfully");

    // Routed through CibaraState so the window mirrors stay consistent
    // whichever mode we are in.
    CibaraState.setRooms(data.rooms);
    CibaraState.setLogs(data.logs);
    CibaraState.setTotals(data.totals);

    // Load today's daily counter (single-doc read — serial number for today)
    try {
      if (metadataResponse && metadataResponse.ok) {
        const metadataData = await metadataResponse.json();
        if (metadataData.success) {
          CibaraState.setDailyCounters(metadataData.daily_counters || {});
        }
      }
    } catch (error) {
      console.warn("Could not fetch daily counters:", error);
    }

    // Process upcoming bookings from parallel response
    try {
      if (upcomingResponse && upcomingResponse.ok) {
        const upcomingData = await upcomingResponse.json();
        if (upcomingData.success) {
          CibaraState.setUpcoming(upcomingData.upcoming || {});
        }
      }
    } catch (error) {
      console.warn("Could not fetch upcoming bookings:", error);
    }

    // Blocks load in the background; renderRooms() is re-run only if they changed.
    if (typeof loadBlocks === "function") loadBlocks();

    // Process rooms to ensure they have renewal data
    Object.entries(rooms).forEach(([roomNumber, roomInfo]) => {
      if (roomInfo.status === "occupied") {
        // Ensure renewal count exists
        if (roomInfo.renewal_count === undefined) {
          roomInfo.renewal_count = 0;
        }

        // Make sure last_renewal_time is defined if it should be
        if (roomInfo.renewal_count > 0 && !roomInfo.last_renewal_time) {
          // Estimate a last renewal time if missing
          const checkinDate = new Date(roomInfo.checkin_time);
          const estimatedLastRenewal = new Date(
            checkinDate.getTime() +
              roomInfo.renewal_count * 24 * 60 * 60 * 1000,
          );
          roomInfo.last_renewal_time = formatDateTime(estimatedLastRenewal);
        }
      }
    });

    // Make sure all log types exist
    const requiredLogTypes = [
      "cash",
      "online",
      "balance",
      "add_ons",
      "refunds",
      "renewals",
    ];
    requiredLogTypes.forEach((type) => {
      if (!logs[type]) logs[type] = [];
    });

    renderRooms();

    // If the checkout modal is open, re-sync it with the fresh server data.
    // This prevents a stale balance (e.g. a spurious "Refund" UI) from
    // persisting in the modal after the background fetchData corrects rooms[].
    try {
      const _checkoutModal = document.getElementById("checkout-modal");
      const _checkoutRoomEl = document.getElementById("checkout-room-number");
      if (
        _checkoutModal && _checkoutModal.classList.contains("show") &&
        _checkoutRoomEl
      ) {
        const _openRoom = _checkoutRoomEl.textContent.trim();
        if (_openRoom && rooms[_openRoom] && typeof updateCheckoutModal === "function") {
          updateCheckoutModal(_openRoom);
        }
      }
    } catch (_e) { /* non-fatal — never break the fetch cycle */ }

    // Use transaction log manager for rendering logs
    if (typeof renderEnhancedLogs === "function") {
      renderEnhancedLogs();
    }

    updateStats();
    updateStatsToggleBadge();

    return true;
  } catch (error) {
    console.error("Error fetching data:", error);
    showNotification(`Error fetching data: ${error.message}`, "error");
    return false;
  }
}

// MMT/OTA rooms are prepaid (settled with the OTA later), so any non-zero
// `balance` on them is not money owed by the guest and must be excluded from
// the Balances filter, its count, and the total. Matches the room-card badge
// logic, which already hides the balance badge for these rooms.
function _isMmtPrepaidRoom(room) {
  // An MMT/OTA room's ROOM RENT is prepaid, so a zero-balance OTA room shows no
  // balance. BUT a pay-later service (water, AC, etc.) adds a real balance the
  // guest owes — in that case the room is NOT fully prepaid and its balance must
  // surface in the card badge, the Balances filter, and the totals. So only
  // treat it as prepaid when there is no outstanding balance.
  return !!(
    room && room.guest && room.guest.payment === "ota"
    && (room.balance || 0) <= 0
  );
}

function updateFilterCounts() {
  let counts = { vacant: 0, occupied: 0, cleaning: 0, balances: 0 };
  let balanceTotal = 0;

  Object.values(rooms).forEach((room) => {
    if (room.status === "vacant") counts.vacant++;
    else if (room.status === "occupied") counts.occupied++;
    else if (room.status === "cleaning") counts.cleaning++;

    // Count occupied rooms with active HK requests in the cleaning badge
    if (room.status === "occupied") {
      const sc = room.service_cleaning || {};
      if (sc.room || sc.bathroom) counts.cleaning++;
    }

    if (room.status === "occupied" && room.balance > 0 && !_isMmtPrepaidRoom(room)) {
      counts.balances++;
      balanceTotal += room.balance;
    }
  });

  const elVacant   = document.getElementById("count-filter-vacant");
  const elOccupied = document.getElementById("count-filter-occupied");
  const elCleaning = document.getElementById("count-filter-cleaning");
  const elBalances = document.getElementById("count-filter-balances");
  const elAmount   = document.getElementById("amount-filter-balances");

  if (elVacant)   elVacant.textContent   = counts.vacant;
  if (elOccupied) elOccupied.textContent = counts.occupied;
  if (elCleaning) elCleaning.textContent = counts.cleaning;
  if (elBalances) elBalances.textContent = counts.balances;
  if (elAmount)   elAmount.textContent   = balanceTotal > 0 ? `₹${balanceTotal.toLocaleString("en-IN")}` : "";
}

function updateStats() {
  let counts = { vacant: 0, occupied: 0, cleaning: 0, balances: 0 };
  let balanceTotal = 0;

  Object.values(rooms).forEach((room) => {
    if (room.status === "vacant") counts.vacant++;
    else if (room.status === "occupied") {
      counts.occupied++;
      if (room.balance > 0 && !_isMmtPrepaidRoom(room)) { counts.balances++; balanceTotal += room.balance; }
      // Count occupied rooms with active HK requests in cleaning badge
      const sc = room.service_cleaning || {};
      if (sc.room || sc.bathroom) counts.cleaning++;
    } else if (room.status === "cleaning") counts.cleaning++;
  });

  const elVacant   = document.getElementById("count-filter-vacant");
  const elOccupied = document.getElementById("count-filter-occupied");
  const elCleaning = document.getElementById("count-filter-cleaning");
  const elBalances = document.getElementById("count-filter-balances");
  const elAmount   = document.getElementById("amount-filter-balances");

  if (elVacant)   elVacant.textContent   = counts.vacant;
  if (elOccupied) elOccupied.textContent = counts.occupied;
  if (elCleaning) elCleaning.textContent = counts.cleaning;
  if (elBalances) elBalances.textContent = counts.balances;
  if (elAmount)   elAmount.textContent   = balanceTotal > 0 ? `₹${balanceTotal.toLocaleString("en-IN")}` : "";

  // Keep the quick action badge logic if you still use the floating bolt menu
  const renewalsDue = Object.values(rooms).filter(
    (r) => r.status === "occupied" && getRoomRenewalStatus(r).canRenew,
  ).length;

  const quickRenewBtn = document.getElementById("quick-renew-btn");
  if (quickRenewBtn) {
    quickRenewBtn.innerHTML =
      renewalsDue > 0
        ? `<i class="fas fa-sync-alt"></i> <span>Renewals Due <span class="badge-mini">${renewalsDue}</span></span>`
        : `<i class="fas fa-sync-alt"></i> <span>Renewals Due</span>`;
  }
}

// Calculate room renewal status
function getRoomRenewalStatus(roomInfo) {
  if (!roomInfo || !roomInfo.checkin_time) {
    return {
      hoursLeft: 0,
      minutesLeft: 0,
      expired: true,
      canRenew: false,
      renewalCount: 0,
      dayNumber: 1,
      nextRenewalTime: null,
      status: "unknown",
    };
  }

  // Get basic room info
  const renewalCount = roomInfo.renewal_count || 0;
  const dayNumber = renewalCount + 1; // Day 1, 2, 3, etc.

  // Parse the original check-in time
  const checkinDate = new Date(roomInfo.checkin_time);

  // Calculate when the next renewal is due
  const nextRenewalTime = new Date(checkinDate);

  // For day 1 (just checked in): next renewal is check-in time + 1 day
  // For day 2 (after first renewal): next renewal is check-in time + 2 days
  // For day 3: next renewal is check-in time + 3 days, etc.
  nextRenewalTime.setDate(checkinDate.getDate() + dayNumber);

  // Calculate time left until next renewal
  const now = new Date();
  const timeLeft = nextRenewalTime - now;

  // Convert milliseconds to hours and minutes
  const hoursLeft = Math.floor(timeLeft / (1000 * 60 * 60));
  const minutesLeft = Math.floor((timeLeft % (1000 * 60 * 60)) / (1000 * 60));

  // Determine if time has expired (time to renew)
  const expired = timeLeft <= 0;

  // Can only renew if time has expired
  const canRenew = expired;

  // How long ago the renewal became available (for sorting overdue rooms)
  const timeSinceExpiry = expired ? Math.abs(timeLeft) : 0;

  // Format next renewal time for display
  const formattedNextRenewal = formatDateTime(nextRenewalTime);

  // Determine status for UI display
  let status;
  if (expired) {
    status = "renewable"; // Can be renewed now
  } else if (hoursLeft < 1) {
    status = "expiring-soon"; // Less than 1 hour left
  } else {
    status = "waiting"; // More than 1 hour left
  }

  return {
    hoursLeft,
    minutesLeft,
    expired,
    canRenew,
    renewalCount,
    dayNumber,
    nextRenewalTime: formattedNextRenewal,
    timeSinceExpiry,
    status,
  };
}

// Format date-time for display — uses LOCAL time (not UTC) so IST staff see correct times
function formatDateTime(date) {
  if (!(date instanceof Date)) date = new Date(date);
  const pad = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
         `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// Process rent renewal for a room
async function triggerRentRenewal(roomNumber) {
  try {
    const roomInfo = rooms[roomNumber];
    if (!roomInfo) return false;

    // Get renewal status
    const renewalStatus = getRoomRenewalStatus(roomInfo);

    // Check if renewal is allowed (must be expired)
    if (!renewalStatus.canRenew) {
      const hoursMinutesStr = `${renewalStatus.hoursLeft}h ${renewalStatus.minutesLeft}m`;
      showNotification(
        `Cannot renew yet. Please wait ${hoursMinutesStr} more.`,
        "error",
      );
      return false;
    }

    // New renewal count - this is the key value for calculating future renewals
    const newRenewalCount = (roomInfo.renewal_count || 0) + 1;

    debugLog(
      "Processing renewal for room " +
        roomNumber +
        ", new day: " +
        (newRenewalCount + 1),
    );

    const response = await apiFetch("/renew_rent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        room: roomNumber,
        renewal_count: newRenewalCount,
      }),
    });

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();
    if (result.success) {
      // Update the room object locally
      roomInfo.renewal_count = newRenewalCount;

      // Remove last_renewal_time if it exists (we don't use it anymore)
      if (roomInfo.last_renewal_time) {
        delete roomInfo.last_renewal_time;
      }

      // Add to renewal logs
      if (!logs.renewals) logs.renewals = [];

      // Get current date and time
      const now = new Date();
      const currentDate = now.toISOString().split("T")[0];
      const currentTime = now.toTimeString().split(" ")[0].slice(0, 5);

      logs.renewals.push({
        room: roomNumber,
        name: roomInfo.guest?.name || "Unknown",
        date: currentDate,
        time: currentTime,
        day: newRenewalCount + 1,
      });

      // Update room grid immediately with local data, then sync totals in background
      renderRooms();
      debouncedFetchData(); // background refresh for totals

      showNotification(
        `Room ${roomNumber} rent renewed for Day ${newRenewalCount + 1}!`,
        "success",
      );

      return true;
    } else {
      showNotification(result.message || "Failed to renew rent", "error");
      return false;
    }
  } catch (error) {
    console.error("Error renewing rent:", error);
    showNotification(`Error renewing rent: ${error.message}`, "error");
    return false;
  }
}

// Show the renewal modal with rooms due for renewal
function showRenewalModal() {
  const renewalList = document.getElementById("renewal-list");
  if (!renewalList) {
    debugLog("Renewal list element not found");
    return;
  }

  if (!rentRenewalModal) {
    debugLog("Rent renewal modal not found");
    return;
  }

  // Clear previous content
  renewalList.innerHTML = `
    <div class="loading-indicator">
      <span class="loader"></span>
      <p>Checking for renewals...</p>
    </div>
  `;

  // Find rooms due for renewal
  const dueRooms = [];

  Object.entries(rooms).forEach(([roomNumber, info]) => {
    if (info.status === "occupied") {
      const renewalStatus = getRoomRenewalStatus(info);
      if (renewalStatus.canRenew) {
        dueRooms.push({
          room: roomNumber,
          info: info,
          status: renewalStatus,
          timeSinceExpiry: renewalStatus.timeSinceExpiry,
        });
      }
    }
  });

  setTimeout(() => {
    if (dueRooms.length === 0) {
      renewalList.innerHTML = `
        <div style="text-align: center; padding: 20px;">
          <i class="fas fa-check-circle" style="color: var(--success); font-size: 2rem;"></i>
          <p style="margin-top: 10px;">All rooms are up to date!</p>
        </div>
      `;

      // Hide the renew all button
      const renewAllBtn = document.getElementById("renew-all-btn");
      if (renewAllBtn) {
        renewAllBtn.style.display = "none";
      }
    } else {
      // Sort rooms by how long they've been overdue
      dueRooms.sort((a, b) => b.timeSinceExpiry - a.timeSinceExpiry);

      // Show the renew all button
      const renewAllBtn = document.getElementById("renew-all-btn");
      if (renewAllBtn) {
        renewAllBtn.style.display = "block";
      }

      // Create list of rooms due for renewal
      renewalList.innerHTML = "";
      dueRooms.forEach(({ room, info, status }) => {
        // Calculate how long ago renewal became due
        const hoursOverdue = Math.floor(
          status.timeSinceExpiry / (1000 * 60 * 60),
        );
        const minutesOverdue = Math.floor(
          (status.timeSinceExpiry % (1000 * 60 * 60)) / (1000 * 60),
        );

        let overdueText;
        if (hoursOverdue > 0) {
          overdueText = `Overdue by ${hoursOverdue}h ${minutesOverdue}m`;
        } else {
          overdueText = `Overdue by ${minutesOverdue}m`;
        }

        const renewalItem = document.createElement("div");
        renewalItem.className = "renewal-item";
        renewalItem.dataset.room = room;

        renewalItem.innerHTML = `
          <div class="renewal-info">
            <div class="renewal-room">Room ${room} <span class="status-tag renewable">Day ${
              status.dayNumber
            }</span></div>
            <div class="renewal-guest">${info.guest?.name || "Unknown"}</div>
            <div class="renewal-overdue">${overdueText}</div>
          </div>
          <div class="renewal-price">₹${info.guest?.price || 0}</div>
          <div class="renewal-action">
            <button class="action-btn btn-sm btn-warning renew-single-btn">Renew</button>
          </div>
        `;

        renewalList.appendChild(renewalItem);

        // Add event listener to renew button
        const renewButton = renewalItem.querySelector(".renew-single-btn");
        if (renewButton) {
          renewButton.addEventListener("click", function () {
            this.disabled = true;
            this.innerHTML =
              '<span class="loader" style="width: 10px; height: 10px;"></span>';

            triggerRentRenewal(room)
              .then((success) => {
                if (success) {
                  // Update UI to show this room is processed
                  renewalItem.style.backgroundColor = "#e8f4e5";
                  this.innerHTML = "Renewed";
                } else {
                  // Reset button on failure
                  this.disabled = false;
                  this.innerHTML = "Retry";
                }
              })
              .catch(() => {
                this.disabled = false;
                this.innerHTML = "Retry";
              });
          });
        }
      });
    }
  }, 500);

  // Show the modal
  rentRenewalModal.classList.add("show");
}

// Filter rooms by balance - now used by filter button
function filterRoomsByBalance() {
  currentFilter = "balances";

  // Update active button visual
  document.querySelectorAll(".filter-btn").forEach((btn) => {
    btn.classList.remove("active");
  });

  const balancesFilterBtn = document.querySelector(
    '.filter-btn[data-filter="balances"]',
  );
  if (balancesFilterBtn) {
    balancesFilterBtn.classList.add("active");
  }

  renderRooms();
}

// Show check-in modal
function showCheckinModal(roomNumber) {
  if (!checkinModal) {
    debugLog("Check-in modal not found");
    return;
  }

  const roomNumberElement = document.getElementById("checkin-room-number");
  if (roomNumberElement) {
    roomNumberElement.textContent = roomNumber;
  }

  // Reset form fields
  const checkinForm = document.getElementById("checkin-form");
  if (checkinForm) {
    checkinForm.reset();
  }

  const paymentMethodInput = document.getElementById("payment-method");
  if (paymentMethodInput) {
    paymentMethodInput.value = "cash";
  }

  const photoPreviewContainer = document.getElementById(
    "photo-preview-container",
  );
  if (photoPreviewContainer) {
    photoPreviewContainer.style.display = "none";
  }

  const cameraContainer = document.getElementById("camera-container");
  if (cameraContainer) {
    cameraContainer.style.display = "none";
  }

  // Make sure cash is the default active payment method
  document.querySelectorAll(".payment-btn").forEach((btn) => {
    btn.classList.remove("active");
  });

  const cashBtn = document.querySelector('.payment-btn[data-payment="cash"]');
  if (cashBtn) {
    cashBtn.classList.add("active");
  }

  // Reset captured photo data
  capturedPhotoData = null;
  uploadedPhotoUrl = null;

  checkinModal.classList.add("show");
}

// ── Checkout-modal profile avatar helpers ───────────────────────────────────
// Same rules as customer-manager.js's _initials()/_avatarStyle() (kept as a
// small local copy since that file wraps its helpers in a closure and
// doesn't expose them on window) — so a guest gets the same initials and
// the same colour whether you're looking at the checkout modal or the
// Customer Records list.
function _checkoutInitials(name) {
  if (!name) return "?";
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
}
const _CHECKOUT_AVATAR_GRADIENTS = [
  "linear-gradient(135deg,#2563eb,#3b82f6)",
  "linear-gradient(135deg,#7c3aed,#a78bfa)",
  "linear-gradient(135deg,#0d9488,#2dd4bf)",
  "linear-gradient(135deg,#d97706,#fbbf24)",
  "linear-gradient(135deg,#db2777,#f472b6)",
  "linear-gradient(135deg,#4f46e5,#818cf8)",
  "linear-gradient(135deg,#059669,#34d399)",
  "linear-gradient(135deg,#b91c1c,#f87171)",
];
function _checkoutAvatarGradient(seed) {
  let h = 0;
  const s = String(seed || "");
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return _CHECKOUT_AVATAR_GRADIENTS[h % _CHECKOUT_AVATAR_GRADIENTS.length];
}

// checkin_time is always stored/sent as "YYYY-MM-DD HH:MM" (see
// formatDateTime() and the edit-checkin-time form) — this only reformats
// it for display as "DD-MM-YYYY HH:MM"; the stored value/data model is
// untouched, so parsing elsewhere (new Date(roomInfo.checkin_time), etc.)
// keeps working.
function _formatCheckinDisplay(raw) {
  if (!raw) return "N/A";
  const [datePart, ...rest] = String(raw).split(" ");
  const dateBits = datePart.split("-");
  if (dateBits.length !== 3) return raw; // unexpected shape — show as-is
  const [y, m, d] = dateBits;
  return `${d}-${m}-${y}${rest.length ? " " + rest.join(" ") : ""}`;
}

// Update checkout modal to refresh all information
// ── Checkout: "Housekeeping this stay" audit ────────────────────────────────
// Lists every mid-stay cleaning for this stay (newest first) from the room's
// stay_timeline — what was cleaned, when, by whom, with photo thumbnails on the
// 200-series rooms that capture them. Especially useful for long stays, where a
// guest's room is cleaned several times before they leave. Reads existing data
// only; the lightbox is reused from room-photos.js.
var _coHkSets = {}, _coHkSeq = 0;
window._coHkOpen = function (id, i) {
  if (window.RoomPhotos && RoomPhotos.openLightbox) RoomPhotos.openLightbox(_coHkSets[id], i);
};
function _coHkTime(at) {
  const d = new Date(String(at || "").replace(" ", "T"));
  if (isNaN(d.getTime())) return String(at || "");
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}
function _coHkPhotos(photos, caption) {
  const p = photos || {};
  const list = [["bed", "Room & bed"], ["washroom", "Washroom"]]
    .filter((k) => p[k[0]])
    .map((k) => ({ url: p[k[0]], thumb: p[k[0] + "_thumb"] || "", label: k[1], caption: caption }));
  if (!list.length) return "";
  const id = "cohk" + (_coHkSeq++);
  _coHkSets[id] = list;
  return '<span class="co-hk-thumbs">' + list.map((ph, i) =>
    `<img class="co-hk-thumb" src="${escHtml(ph.thumb || ph.url)}" alt="${escHtml(ph.label)}" loading="lazy" onclick="_coHkOpen('${id}',${i})">`
  ).join("") + "</span>";
}
function _renderCheckoutHousekeeping(roomNumber) {
  const host = document.getElementById("checkout-housekeeping");
  if (!host) return;
  const info = rooms[roomNumber] || {};
  const tl = Array.isArray(info.stay_timeline) ? info.stay_timeline : [];
  const cleans = tl
    .filter((e) => e && e.action === "room.service_cleaning.done")
    .sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
  if (!cleans.length) { host.hidden = true; host.innerHTML = ""; return; }
  host.hidden = false;
  const anyPhotos = cleans.some((e) => e.photos && (e.photos.bed || e.photos.washroom));
  const rows = cleans.map((ev) => {
    // service is a comma list ("room", "bathroom", "room,bathroom"). Split on
    // comma — "bathroom".includes("room") is true, so substring checks lie.
    const parts = String(ev.service || "").split(",").map((s) => s.trim());
    const hasBath = parts.indexOf("bathroom") >= 0;
    const both = parts.indexOf("room") >= 0 && hasBath;
    const label = both ? "Room & bathroom" : hasBath ? "Bathroom" : "Room";
    const icon = both ? '<i class="fas fa-broom"></i><i class="fas fa-shower"></i>'
      : hasBath ? '<i class="fas fa-shower"></i>' : '<i class="fas fa-broom"></i>';
    const by = String(ev.byName || ev.by || "").trim();
    const when = _coHkTime(ev.at);
    const pics = _coHkPhotos(ev.photos, label + " · " + when + (by ? " · " + by : ""));
    return `<div class="co-hk-row">
      <span class="co-hk-ic">${icon}</span>
      <span class="co-hk-main"><span class="co-hk-what">${escHtml(label)}</span>
        <span class="co-hk-meta">${escHtml(when)}${by ? " · " + escHtml(by) : ""}</span></span>
      ${pics}</div>`;
  }).join("");
  const n = cleans.length;
  // Collapsed by default — a one-line summary that opens to the date-wise list
  // with photos, so a long stay's cleaning history doesn't dominate the modal.
  host.innerHTML =
    `<button type="button" class="co-hk-toggle" aria-expanded="false" onclick="_coHkToggle(this)">` +
      `<i class="fas fa-broom co-hk-blead"></i>` +
      `<span class="co-hk-title2">Cleaned ${n} time${n === 1 ? "" : "s"} this stay</span>` +
      (anyPhotos ? `<i class="fas fa-camera co-hk-cam" title="Photos on file"></i>` : "") +
      `<i class="fas fa-chevron-down co-hk-caret"></i></button>` +
    `<div class="co-hk-body" hidden>${rows}</div>`;
}
window._coHkToggle = function (btn) {
  const body = btn.parentElement.querySelector(".co-hk-body");
  if (!body) return;
  const open = body.hidden;
  body.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
  btn.classList.toggle("open", open);
};

function updateCheckoutModal(roomNumber) {
  if (!checkoutModal) {
    debugLog("Checkout modal not found");
    return;
  }

  const roomInfo = rooms[roomNumber];
  if (!roomInfo || !roomInfo.guest) {
    showNotification("Error loading room data", "error");
    return;
  }

  const checkoutRoomNumber = document.getElementById("checkout-room-number");
  if (checkoutRoomNumber) {
    checkoutRoomNumber.textContent = roomNumber;
  }
  if (window.RoomPhotos) RoomPhotos.renderStrip("checkout-room-photos", roomInfo, roomNumber);
  _renderCheckoutHousekeeping(roomNumber);

  // The payment buttons are shared DOM — sync them to THIS room's own
  // pending-write state, so another room's in-flight payment/checkout can
  // never freeze this room's buttons on "Processing…".
  if (typeof _syncPaymentBtnsForRoom === "function") {
    _syncPaymentBtnsForRoom(roomNumber);
  }

  const checkoutGuestName = document.getElementById("checkout-guest-name");
  if (checkoutGuestName) {
    const isMmtCheckout = roomInfo.guest && roomInfo.guest.payment === "ota";
    if (isMmtCheckout) {
      checkoutGuestName.innerHTML =
        '<span style="background:#0c6fcd;color:#fff;font-size:0.65rem;font-weight:700;padding:1px 6px;border-radius:4px;margin-right:5px;vertical-align:middle;letter-spacing:0.03em;">MMT</span>' +
        escHtml(roomInfo.guest.name);
    } else {
      checkoutGuestName.textContent = roomInfo.guest.name;
    }
  }

  const checkoutMobileNumber = document.getElementById(
    "checkout-mobile-number",
  );
  if (checkoutMobileNumber) {
    checkoutMobileNumber.textContent = roomInfo.guest.mobile || "N/A";
  }

  const checkoutGuestMobile = document.getElementById("checkout-guest-mobile");
  if (checkoutGuestMobile) {
    checkoutGuestMobile.href = `tel:${roomInfo.guest.mobile || ""}`;
  }

  // ── Edit-mobile button (admin / manager) ────────────────────────────────
  // OTA/MMT stays often arrive with no phone (shows "N/A"); let staff capture
  // or correct it right here in the checkout view.
  const checkoutEditMobileBtn = document.getElementById("checkout-edit-mobile");
  if (checkoutEditMobileBtn) {
    const _canEdit = _canEditGuestMobile() && _isOtaStay(roomInfo);
    checkoutEditMobileBtn.style.display = _canEdit ? "" : "none";
    checkoutEditMobileBtn.onclick = _canEdit
      ? () => startEditCheckoutMobile(roomNumber)
      : null;
  }

  // ── Profile avatar (photo or coloured initials) ─────────────────────────
  // Same initials + deterministic gradient logic as the Customer Records
  // list, so a given guest gets the same avatar colour everywhere.
  const checkoutAvatarInitialsEl = document.getElementById("checkout-avatar-initials");
  if (checkoutAvatarInitialsEl) {
    checkoutAvatarInitialsEl.textContent = _checkoutInitials(roomInfo.guest.name);
  }
  const checkoutAvatarEl = document.getElementById("checkout-avatar");
  if (checkoutAvatarEl) {
    checkoutAvatarEl.style.background = _checkoutAvatarGradient(
      roomInfo.guest.name || roomInfo.guest.mobile || roomNumber,
    );
  }

  // ── "View guest profile" (admin-only) ───────────────────────────────────
  // Opens the same Customer Records detail panel used elsewhere in the app
  // (photo, stats, and the collapsible past-stay history) — reusing
  // openCustomerDetail() from customer-manager.js rather than building a
  // second view. Gated on customer.manage, which is admin-only (managers and
  // housekeeping never get it — see permissions.js).
  const checkoutAvatarClickEl = document.getElementById("checkout-avatar");
  const checkoutViewProfileBtn = document.getElementById("checkout-view-profile-btn");
  if (checkoutAvatarClickEl && checkoutViewProfileBtn) {
    const _guestMobile = roomInfo.guest.mobile;
    const _canViewProfile = !!(
      _guestMobile &&
      window.CibaraAuth &&
      window.CibaraAuth.userCan &&
      window.CibaraAuth.userCan("customer.manage")
    );
    const _openGuestProfile = () => {
      if (typeof window.openCustomerDetail === "function") {
        window.openCustomerDetail(_guestMobile);
      }
    };
    checkoutViewProfileBtn.style.display = _canViewProfile ? "" : "none";
    checkoutAvatarClickEl.classList.toggle("checkout-avatar-clickable", _canViewProfile);
    checkoutAvatarClickEl.title = _canViewProfile ? "View guest profile & stay history" : "";
    checkoutAvatarClickEl.onclick = _canViewProfile ? _openGuestProfile : null;
    checkoutViewProfileBtn.onclick = _canViewProfile ? _openGuestProfile : null;
  }

  const checkoutCheckinTime = document.getElementById("checkout-checkin-time");
  if (checkoutCheckinTime) {
    checkoutCheckinTime.textContent = _formatCheckinDisplay(roomInfo.checkin_time);
  }

  // ── Edit-checkin-time visibility (RBAC) ─────────────────────────────────
  // Manager gets ONE edit per stay. Admin always sees the button (no cap).
  // Housekeeping never sees it (the button is on the checkout modal which
  // their UI doesn't reach, but we hide it defensively anyway).
  {
    const _auth = window.CibaraAuth;
    const role = _auth && _auth.currentUser ? (_auth.currentUser() || {}).role : null;
    const editCount = parseInt(roomInfo.checkin_time_edit_count || 0, 10) || 0;
    let canEdit = false;
    if (role === "admin") {
      canEdit = true;
    } else if (role === "manager") {
      canEdit = editCount < 1;   // first edit only
    }
    _setTileAction(
      "checkout-tile-checkin", canEdit, "Edit check-in time",
      function () { openCheckinTimeEditor(roomNumber); },
      "You've already edited this once. Ask an admin if you need to change it again."
    );
  }

  // (The checkout-modal History icon was removed. Per-stay attribution
  // is reachable from the Register tab via the row-level history icon.)
  const _existingFooter = document.getElementById("checkout-attribution");
  if (_existingFooter) _existingFooter.remove();

  const checkoutRoomPrice = document.getElementById("checkout-room-price");
  if (checkoutRoomPrice) {
    checkoutRoomPrice.textContent = "₹" + roomInfo.guest.price;
    // A price set "from tomorrow" has not reached tonight yet. Say where it
    // starts, or the tile shows a rate tonight is not being charged at.
    const RC = window.CibaraRateChange;
    const segs = roomInfo.guest.pre_transfer_charges || [];
    const lastSeg = segs[segs.length - 1];
    const frozenTo = parseInt(roomInfo.guest.transfer_day_offset, 10) || 0;
    const charged = (parseInt(roomInfo.renewal_count, 10) || 0) + 1;
    if (lastSeg && lastSeg.kind === RC.RATE_CHANGE_KIND && frozenTo >= charged) {
      const from = document.createElement("span");
      // inline-block: its own line, and clear of the tile's dotted
      // "editable" underline, which does not reach atomic inline boxes.
      from.style.cssText = "display:inline-block; width:100%; font-size:0.68rem;" +
        " font-weight:500; color:#94a3b8;";
      from.textContent = "from night " + (frozenTo + 1);
      checkoutRoomPrice.appendChild(from);
      const night = RC.currentNight(roomInfo.checkin_time, RC.istNow());
      checkoutRoomPrice.title = (night === frozenTo ? "Tonight" : "Night " + frozenTo) +
        " stays at \u20b9" + lastSeg.price;
    } else {
      checkoutRoomPrice.removeAttribute("title");
    }
  }

  // Tariff correction — admin only. The server gates on payment.edit as well;
  // this just avoids offering a button that would come back 403. Wired per
  // open rather than once at load because the tile is re-rendered each time
  // and the room it refers to changes.
  const mayEditPrice = window.CibaraAuth
    && typeof window.CibaraAuth.userCan === "function"
    && window.CibaraAuth.userCan("payment.edit");
  _setTileAction("checkout-tile-price", mayEditPrice, "Edit room price",
                 function () { startEditRoomPrice(roomNumber); });

  // ── Guest photo ─────────────────────────────────────────────────────────
  const guestPhotoContainer = document.getElementById("checkout-photo-container");
  const guestPhotoEl        = document.getElementById("checkout-guest-photo");
  if (guestPhotoContainer && guestPhotoEl) {
    if (roomInfo.guest.photo) {
      guestPhotoEl.src = roomInfo.guest.photo;
      guestPhotoContainer.style.display = "block";
    } else {
      guestPhotoContainer.style.display = "none";
    }
  }

  // ── Balance row ──────────────────────────────────────────────────────────
  // Balance Due is the one number that matters most at checkout, so besides
  // the text colour it also gets a tinted "hero" background on its row
  // (red = owed, green = credit, neutral = settled) via these state classes.
  const balanceEl  = document.getElementById("checkout-balance");
  const isOtaRoom  = roomInfo.guest && roomInfo.guest.payment === "ota";
  const balanceRow = balanceEl ? balanceEl.closest(".balance-hero") : null;
  if (balanceEl) {
    if (balanceRow) {
      balanceRow.classList.remove(
        "balance-state-due",
        "balance-state-credit",
        "balance-state-zero",
      );
    }
    if (isOtaRoom) {
      // MMT prepaid — hide balance row (not applicable)
      if (balanceRow) balanceRow.style.display = "none";
    } else {
      if (balanceRow) balanceRow.style.display = "";
      if (roomInfo.balance < 0) {
        balanceEl.textContent = "−₹" + Math.abs(roomInfo.balance);
        balanceEl.style.color = "var(--success)";
        if (balanceRow) balanceRow.classList.add("balance-state-credit");
      } else if (roomInfo.balance > 0) {
        balanceEl.textContent = "₹" + roomInfo.balance;
        balanceEl.style.color = "var(--danger)";
        if (balanceRow) balanceRow.classList.add("balance-state-due");
      } else {
        balanceEl.textContent = "₹0";
        balanceEl.style.color = "";
        if (balanceRow) balanceRow.classList.add("balance-state-zero");
      }
    }
  }

  // ── Renewal / stay status ────────────────────────────────────────────────
  const renewalStatus   = getRoomRenewalStatus(roomInfo);
  const dayCountEl      = document.getElementById("checkout-day-count");
  const renewalStatusEl = document.getElementById("checkout-renewal-status");

  if (dayCountEl) {
    dayCountEl.textContent = `Day ${renewalStatus.dayNumber}`;
  }

  if (renewalStatusEl) {
    renewalStatusEl.className = "status-tag";
    renewalStatusEl.style.color = "";
    if (renewalStatus.expired) {
      renewalStatusEl.classList.add("warning");
      renewalStatusEl.textContent = "Overdue";
    } else if (renewalStatus.hoursLeft <= 2) {
      renewalStatusEl.classList.add("warning");
      renewalStatusEl.textContent = renewalStatus.hoursLeft < 1
        ? `${renewalStatus.minutesLeft}m left`
        : `${renewalStatus.hoursLeft}h ${renewalStatus.minutesLeft}m left`;
    } else {
      renewalStatusEl.classList.add("renewable");
      renewalStatusEl.textContent = `${renewalStatus.hoursLeft}h ${renewalStatus.minutesLeft}m left`;
    }
  }

  // Populate checkout ID doc viewer button
  if (typeof window.populateCheckoutDocView === "function") {
    window.populateCheckoutDocView(roomInfo.guest.mobile || "");
  }

  // Init checkout doc attach section
  if (typeof window.initCheckoutDocAttach === "function") {
    window.initCheckoutDocAttach(roomInfo.guest.mobile || "");
  }

  // Reset the service form
  resetServiceForm();

  // ── Revert renewal (admin only) ──────────────────────────────────────────
  // Renewing is a one-tap action and is easy to fire by mistake, or to fire
  // and then not check the guest out. Each renewal adds a night's rent to the
  // balance AND pushes the stay window forward 24h, so an accidental one
  // silently overcharges and keeps the room looking occupied.
  //
  // The backend already existed — POST /shorten_stay, gated on discount.apply
  // (admin-only; managers are explicitly excluded in services/permissions.py)
  // — but nothing in the UI ever called it. This wires it to the Stay Status
  // tile, one day per tap, so a 4-5 night stay unwinds a night at a time.
  //
  // The confirm spells out the resulting stay end, because that is what the
  // operator is actually reasoning about. It falls out of the arithmetic
  // rather than being set: the window is always
  // check-in + (renewal_count + 1) x 24h, so dropping the count by one moves
  // the end back exactly one day. Check-in yesterday 06:00, renewed today
  // 09:00 by mistake, undo -> the stay ends today 06:00.
  renderRevertRenewalControl(roomNumber, roomInfo);

  // Show the AC service button for AC-capable rooms (200–206).
  //
  // It used to also require `guest.isAC === false`, on the assumption that
  // adding AC is a one-time upgrade for the stay. It is not: AC is charged
  // PER NIGHT — the add-on carries an applied_on_day / applied_on_date stamp
  // and the bill shows it against a specific date ("AC ₹400 · For 18-08-2026").
  // So the first add flipped guest.isAC to true server-side and the chip
  // vanished on the next refresh, leaving no way to bill AC for night two.
  //
  // guest.isAC still does its real job — it drives the ❄️ marker on the room
  // card — it just no longer doubles as a "already charged, hide the control"
  // flag. Adding AC again does not raise the nightly rate: /add_on only bumps
  // guest.price when apply_to_all_nights is explicitly set, and it defaults
  // to false, so each tap is a single charge against one day.
  //
  // The label changes to "AC" once the room is already on AC, since "Add AC"
  // reads like an upgrade prompt when the upgrade has already happened.
  const acServiceBtn = document.getElementById("ac-service-btn");
  if (acServiceBtn) {
    const roomNum = parseInt(roomNumber, 10);
    const isAcCapableRoom = roomNum >= 200 && roomNum <= 206;
    const guestHasAc = !!(roomInfo.guest && roomInfo.guest.isAC === true);
    acServiceBtn.style.display = isAcCapableRoom ? "" : "none";
    const acLabel = acServiceBtn.querySelector(".svc-chip-label");
    if (acLabel) acLabel.textContent = guestHasAc ? "AC" : "Add AC";
  }

  // ── Housekeeping chip ────────────────────────────────────────────────────
  const sc = roomInfo.service_cleaning || {};
  setupHkChip(roomNumber, sc);

  // Update renewal history
  updateRenewalHistory(roomNumber);

  // Update payment or refund UI
  updatePaymentOrRefundUI(roomNumber);

  // Update payment logs using transaction log manager
  if (typeof updatePaymentLogs === "function") {
    updatePaymentLogs(roomNumber);
  }
}



// A real dialog rather than window.confirm(). The native box cannot show the
// before/after times as anything but a wall of text, is unstyled on every
// platform, and on some mobile browsers is suppressed entirely — which would
// make the button silently do nothing. This is also the only place the
// operator sees what the undo will actually do, so it earns the space.
//
// Returns a Promise<boolean>. Resolves false on Cancel, Escape or a click on
// the backdrop, so every dismissal path is a "no".
function _confirmUndoRenewal(o) {
  return new Promise((resolve) => {
    document.getElementById("undo-renewal-backdrop")?.remove();

    const wrap = document.createElement("div");
    wrap.id = "undo-renewal-backdrop";
    wrap.className = "undo-renewal-backdrop";
    wrap.innerHTML = `
      <div class="undo-renewal-box" role="dialog" aria-modal="true"
           aria-labelledby="undo-renewal-title">
        <div class="undo-renewal-head">
          <span class="undo-renewal-icon"><i class="fas fa-rotate-left"></i></span>
          <div>
            <div class="undo-renewal-title" id="undo-renewal-title">Undo renewal</div>
            <div class="undo-renewal-sub">Room ${o.room}</div>
          </div>
        </div>

        <div class="undo-renewal-rows">
          <div class="undo-renewal-row">
            <span>Stay length</span>
            <strong>Day ${o.dayFrom} <i class="fas fa-arrow-right"></i> Day ${o.dayTo}</strong>
          </div>
          <div class="undo-renewal-row">
            <span>Balance</span>
            <strong class="undo-renewal-money">&minus; &#8377;${o.price}</strong>
          </div>
          <div class="undo-renewal-row undo-renewal-row--stack">
            <span>Stay ends</span>
            <strong>
              <span class="undo-renewal-was">${o.before}</span>
              <i class="fas fa-arrow-right"></i>
              <span class="undo-renewal-now">${o.after}</span>
            </strong>
          </div>
        </div>

        <div class="undo-renewal-note">
          This reverses one night's rent and the charge for it. The checkout
          time is not changed — the guest is still checked out when you check
          them out.
        </div>

        <div class="undo-renewal-actions">
          <button type="button" class="undo-renewal-cancel">Cancel</button>
          <button type="button" class="undo-renewal-ok">Undo renewal</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);

    const done = (v) => {
      document.removeEventListener("keydown", onKey);
      wrap.remove();
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === "Escape") done(false);
      if (e.key === "Enter") done(true);
    };
    document.addEventListener("keydown", onKey);
    wrap.addEventListener("click", (e) => { if (e.target === wrap) done(false); });
    wrap.querySelector(".undo-renewal-cancel").addEventListener("click", () => done(false));
    wrap.querySelector(".undo-renewal-ok").addEventListener("click", () => done(true));
    setTimeout(() => wrap.querySelector(".undo-renewal-ok")?.focus(), 40);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Undo renewal — admin-only reversal of an accidental rent renewal
// ═══════════════════════════════════════════════════════════════════════════

// Stay window end = check-in + (renewal_count + 1) x 24h. One renewal funds
// one 24h cycle, and cycle 1 is funded by the check-in itself, hence the +1.
function _stayEndAfter(checkinTime, renewalCount) {
  if (!checkinTime) return null;
  const d = new Date(String(checkinTime).replace(" ", "T"));
  if (isNaN(d.getTime())) return null;
  d.setHours(d.getHours() + 24 * ((Number(renewalCount) || 0) + 1));
  return d;
}

function _fmtStayEnd(d) {
  if (!d) return "unknown";
  const p = (n) => String(n).padStart(2, "0");
  return p(d.getDate()) + "-" + p(d.getMonth() + 1) + "-" + d.getFullYear() +
         " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

function renderRevertRenewalControl(roomNumber, roomInfo) {
  const tile = document.getElementById("checkout-stay-status");
  if (!tile) return;

  const existing = document.getElementById("checkout-revert-renewal");
  const count = Number((roomInfo && roomInfo.renewal_count) || 0);

  // Admin only, and only when there is a renewal to take back. At count 0 the
  // guest is still on the night their check-in paid for, so there is nothing
  // to reverse and /shorten_stay would refuse anyway.
  const canRevert = !!(
    window.CibaraAuth &&
    typeof window.CibaraAuth.userCan === "function" &&
    window.CibaraAuth.userCan("discount.apply")
  ) && count >= 1;

  if (existing) existing.remove();   // rebuilt per render, never stacked
  if (!canRevert) return;

  const btn = document.createElement("button");
  btn.id = "checkout-revert-renewal";
  btn.type = "button";
  btn.className = "checkout-revert-renewal-btn";
  btn.innerHTML = '<i class="fas fa-rotate-left"></i> Undo renewal';
  tile.appendChild(btn);

  btn.addEventListener("click", async () => {
    const price = Number((roomInfo.guest && roomInfo.guest.price) || 0);
    const ci = roomInfo.checkin_time;
    const before = _fmtStayEnd(_stayEndAfter(ci, count));
    const after = _fmtStayEnd(_stayEndAfter(ci, count - 1));

    const proceed = await _confirmUndoRenewal({
      room: roomNumber, dayFrom: count + 1, dayTo: count,
      price, before, after,
    });
    if (!proceed) return;

    btn.disabled = true;
    const original = btn.innerHTML;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Undoing…';
    try {
      const res = await apiFetch("/shorten_stay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ room: String(roomNumber), days_to_reverse: 1 }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        // The server covers cases this UI cannot know, e.g. trying to reverse
        // more cycles than were actually accrued.
        alert(data.message || ("Could not undo the renewal (error " + res.status + ")."));
        btn.disabled = false;
        btn.innerHTML = original;
        return;
      }
      if (typeof showNotification === "function") {
        showNotification(data.message || "Renewal undone.", "success");
      }
      // Re-read rather than patch: the server owns the new balance and count,
      // and the payment history now carries a rent_reversal row to show.
      if (typeof window.invalidatePayHistoryCache === "function") {
        window.invalidatePayHistoryCache(roomNumber);
      }
      if (typeof fetchData === "function") await fetchData();
      if (typeof updateCheckoutModal === "function") updateCheckoutModal(roomNumber);
    } catch (e) {
      alert("Network problem — the renewal was not undone. Try again.");
      btn.disabled = false;
      btn.innerHTML = original;
    }
  });
}

// Show checkout modal with detailed info
// ═══════════════════════════════════════════════════════════════════════════
// Company billing (GST) at checkout
// ═══════════════════════════════════════════════════════════════════════════
// Offers the GST details this guest was last invoiced under, if any. Answered
// here rather than at check-in because this is where the bill is made: the
// amount is final, and the answer travels straight into the /checkout request
// instead of sitting on the room document for the length of the stay.
//
// Always a question. The same person stays on company business one week and
// privately the next, and a company GSTIN on a personal invoice is a GSTR-1
// error that surfaces months later.
//
// Cost: one customer document read per checkout modal open, and only for
// rooms that have a guest mobile. Checkouts are a handful a day.
const _checkoutGst = {
  room: null,      // which room the answer belongs to
  profile: null,   // the stored profile, or null
  applied: false,  // operator said "bill to this company"
  touched: false,  // operator actually tapped one of the two buttons
};

function _resetCheckoutGst() {
  _checkoutGst.room = null;
  _checkoutGst.profile = null;
  _checkoutGst.applied = false;
  _checkoutGst.touched = false;
  const card = document.getElementById("checkout-gst-card");
  if (card) card.style.display = "none";
}

// The answer for the /checkout payload — a TRI-STATE the server relies on:
//   profile object → bill to this company
//   "personal"     → operator explicitly declined at checkout (clears any
//                    check-in stamp server-side)
//   null           → no explicit answer here; the server falls back to the
//                    profile /checkin stamped on the room doc. This is what
//                    makes the flow survive lost card state in the browser.
// Scoped to the room it was given for, so an answer for room 201 can never
// ride along with a checkout of 202.
function _checkoutGstPayload(roomNumber) {
  if (String(_checkoutGst.room) !== String(roomNumber)) return null;
  if (_checkoutGst.applied && _checkoutGst.profile) return _checkoutGst.profile;
  if (_checkoutGst.touched && _checkoutGst.profile) return "personal";
  return null;
}

function _renderCheckoutGstCard() {
  const card = document.getElementById("checkout-gst-card");
  if (!card) return;
  const p = _checkoutGst.profile;
  if (!p || !p.gstin) { card.style.display = "none"; return; }

  const set = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };
  set("checkout-gst-company", (p.legal_name || p.trade_name || "Company").trim());
  set("checkout-gst-gstin", p.gstin);
  set(
    "checkout-gst-meta",
    p.last_used_at ? "Last billed to this company on " + _fmtGstDate(p.last_used_at) : "",
  );

  const status = document.getElementById("checkout-gst-status");
  const applyBtn = document.getElementById("checkout-gst-apply");
  const skipBtn = document.getElementById("checkout-gst-skip");
  if (status) {
    if (_checkoutGst.applied) {
      status.textContent = "Applied";
      status.style.background = "#dcfce7";
      status.style.color = "#166534";
    } else {
      status.textContent = "Not applied";
      status.style.background = "#f3f4f6";
      status.style.color = "#6b7280";
    }
  }
  // Selected state on the two buttons, so the current answer is obvious at a
  // glance rather than being spelled out in the body text.
  if (applyBtn) {
    applyBtn.style.background = _checkoutGst.applied ? "#111827" : "#fff";
    applyBtn.style.color = _checkoutGst.applied ? "#fff" : "#374151";
    applyBtn.style.border = _checkoutGst.applied ? "none" : "1px solid #e5e7eb";
  }
  if (skipBtn) {
    skipBtn.style.background = _checkoutGst.applied ? "#fff" : "#111827";
    skipBtn.style.color = _checkoutGst.applied ? "#6b7280" : "#fff";
    skipBtn.style.border = _checkoutGst.applied ? "1px solid #e5e7eb" : "none";
  }
  card.style.display = "block";
}

function _fmtGstDate(raw) {
  try {
    const d = new Date(raw);
    if (isNaN(d.getTime())) return "";
    return (
      String(d.getDate()).padStart(2, "0") + " " +
      d.toLocaleString("en-IN", { month: "short" }) + " " + d.getFullYear()
    );
  } catch (e) { return ""; }
}

async function _loadCheckoutGst(roomNumber) {
  _resetCheckoutGst();
  const _info = rooms[roomNumber] || {};
  const mobile = (_info.guest || {}).mobile || "";
  _checkoutGst.room = roomNumber;

  // Stay-level profile stamped at CHECK-IN wins: the operator already
  // answered "bill to this company" for THIS stay on the check-in form.
  // Pre-select Applied so the answer carries through to the invoice —
  // the card still offers the flip to Personal right up to checkout.
  // (Without this, an absent gst_profile in the /checkout payload would
  // silently CLEAR the check-in answer server-side.)
  const _stayP = _info.gst_profile;
  if (_stayP && _stayP.gstin) {
    _checkoutGst.profile = _stayP;
    _checkoutGst.applied = true;
    _renderCheckoutGstCard();
    return;
  }

  if (!mobile) return;
  try {
    const res = await apiFetch(`/get_customer/${mobile}?docs_only=1`);
    if (!res.ok) return;
    const data = await res.json();
    const p = data && data.success && data.customer && data.customer.gst_profile;
    if (!p || !p.gstin) return;
    // The modal may have moved to another room while this was in flight.
    if (String(_checkoutGst.room) !== String(roomNumber)) return;
    _checkoutGst.profile = p;
    _renderCheckoutGstCard();
  } catch (e) {
    console.warn("[checkout] GST profile lookup failed:", e);
  }
}

document.addEventListener("click", function (e) {
  const t = e.target && e.target.closest && e.target.closest("#checkout-gst-apply, #checkout-gst-skip");
  if (!t) return;
  _checkoutGst.applied = t.id === "checkout-gst-apply";
  _checkoutGst.touched = true;   // an explicit choice — see _checkoutGstPayload
  _renderCheckoutGstCard();
});

function showCheckoutModal(roomNumber) {
  if (!checkoutModal) {
    debugLog("Checkout modal not found");
    return;
  }

  updateCheckoutModal(roomNumber);
  _loadCheckoutGst(roomNumber);
  checkoutModal.classList.add("show");

  // NOTE: the proceed-checkout click handler lives in
  // setupCheckoutConfirmation() (single addEventListener registration).
  // A legacy duplicate used to be (re)assigned here via .onclick on every
  // modal open — one click then fired BOTH handlers, double-POSTing
  // /checkout, racing the optimistic UI flip, and leaving the shared
  // checkoutInProgress flag wedged ("Processing…" frozen on every room).
}

// Update renewal history
function updateRenewalHistory(roomNumber) {
  const roomInfo = rooms[roomNumber];
  const renewalHistoryContainer = document.getElementById(
    "renewal-history-container",
  );
  const renewalHistoryContent = document.getElementById(
    "renewal-history-content",
  );
  const nextRenewalTime = document.getElementById("next-renewal-time");

  if (!renewalHistoryContainer || !renewalHistoryContent || !nextRenewalTime) {
    debugLog("Renewal history elements not found");
    return;
  }

  // If no renewal history, hide the container
  const renewalCount = roomInfo.renewal_count || 0;
  if (renewalCount === 0) {
    renewalHistoryContainer.style.display = "none";
    return;
  }

  // Show the container
  renewalHistoryContainer.style.display = "block";

  // Get renewal status
  const renewalStatus = getRoomRenewalStatus(roomInfo);

  // Clear previous content
  renewalHistoryContent.innerHTML = "";

  // Add initial check-in
  renewalHistoryContent.innerHTML += `
    <div class="renewal-history-item">
      <div>Initial Check-in</div>
      <div>${_formatCheckinDisplay(roomInfo.checkin_time)}</div>
    </div>
  `;

  // Add renewal history from logs
  const roomRenewals = logs.renewals
    ? logs.renewals
        .filter((log) => log.room === roomNumber)
        .sort((a, b) => {
          // Sort by date and time
          const dateA = new Date(`${a.date} ${a.time}`);
          const dateB = new Date(`${b.date} ${b.time}`);
          return dateA - dateB;
        })
    : [];

  roomRenewals.forEach((log, index) => {
    renewalHistoryContent.innerHTML += `
      <div class="renewal-history-item">
        <div>Renewal for Day ${index + 2}</div>
        <div>${log.date} ${log.time}</div>
      </div>
    `;
  });

  // Show next renewal time
  const nextRenewalStr = renewalStatus.expired
    ? "Renewal is due now"
    : `Next renewal in ${renewalStatus.hoursLeft}h ${renewalStatus.minutesLeft}m`;

  nextRenewalTime.innerHTML = `<i class="fas fa-clock"></i> ${nextRenewalStr}`;
}

// Reset service form
function resetServiceForm() {
  if (!serviceForm) {
    debugLog("Service form not found");
    return;
  }

  serviceForm.classList.add("hidden");
  selectedService = null;
  isAccommodationCharge = false;

  // Deselect all service chips
  document.querySelectorAll(".svc-chip").forEach((btn) => {
    btn.classList.remove("selected");
  });

  // Hide custom name row and clear it
  const svcNameRow = document.getElementById("svc-name-row");
  if (svcNameRow) svcNameRow.style.display = "none";
  const svcNameInput = document.getElementById("service-name");
  if (svcNameInput) { svcNameInput.value = ""; svcNameInput.readOnly = false; }

  // Reset payment method
  document.querySelectorAll(".payment-options .payment-btn").forEach((btn) => {
    btn.classList.remove("active");
  });

  const cashBtn = document.querySelector("#service-form .payment-btn.cash");
  if (cashBtn) {
    cashBtn.classList.add("active");
  }

  // Reset quantity to 1
  const quantityInput = document.getElementById("service-quantity");
  if (quantityInput) {
    quantityInput.value = 1;
  }

  // Reset total price
  const totalPriceElement = document.getElementById("service-total-price");
  if (totalPriceElement) {
    totalPriceElement.textContent = "₹0";
  }

  servicePaymentMethod = "cash";
  if (servicePaymentMethodInput) servicePaymentMethodInput.value = "cash";
}

// Initialize service buttons
function initServiceButtons() {
  debugLog("Initializing service buttons");
  // Service chips
  const serviceButtons = document.querySelectorAll(".svc-chip");
  if (serviceButtons.length === 0) {
    debugLog("No service chips found");
  }

  serviceButtons.forEach((btn) => {
    btn.addEventListener("click", function () {
      const isCustom = this.dataset.custom === "true";
      const service = isCustom ? "" : this.dataset.service;
      const price = this.dataset.price;

      debugLog(`Service chip clicked: ${service || "(custom)"}, price: ${price}`);

      // Clear previous selection
      document.querySelectorAll(".svc-chip").forEach((b) => {
        b.classList.remove("selected");
      });

      // Select this chip
      this.classList.add("selected");
      selectedService = service;

      // Track accommodation charge flag
      isAccommodationCharge = this.dataset.accommodation === "true";

      // Name row: show for custom chip, hide for presets
      const svcNameRow = document.getElementById("svc-name-row");
      const svcNameInput = document.getElementById("service-name");

      if (svcNameRow) {
        if (isCustom) {
          svcNameRow.style.display = "flex";
          if (svcNameInput) {
            svcNameInput.value = "";
            svcNameInput.readOnly = false;
            setTimeout(() => svcNameInput.focus(), 50);
          }
        } else {
          svcNameRow.style.display = "none";
          if (svcNameInput) {
            svcNameInput.value = service;
            svcNameInput.readOnly = true;
          }
        }
      }

      // Populate service form
      if (serviceForm && servicePrice) {
        servicePrice.value = price;

        // Reset quantity to 1
        const quantityInput = document.getElementById("service-quantity");
        if (quantityInput) {
          quantityInput.value = 1;
        }

        if (price) {
          servicePrice.readOnly = true;
        } else {
          servicePrice.readOnly = false;
          if (!isCustom) servicePrice.focus();
        }

        // Update total price
        updateServiceTotalPrice();

        // Populate the "Apply to night" dropdown based on the current
        // stay's check-in time. The 24h boundary anchors to check-in so
        // a guest who checked in at 3:41 PM today is on Day 1 until 3:41
        // PM tomorrow. The dropdown shows past + current days so the
        // operator can retroactively bill (e.g. AC was used Day 1 but
        // forgot to record it until Day 2). Only shown when the stay has
        // progressed past Day 1; for fresh stays the field is hidden and
        // the backend silently defaults to Day 1.
        populateApplyDayDropdown();
        // Show service form
        serviceForm.classList.remove("hidden");
      } else {
        debugLog("Service form elements not found");
        if (!serviceForm) debugLog("- serviceForm not found");
        if (!servicePrice) debugLog("- servicePrice not found");
      }
    });
  });

  // Add event listeners for price and quantity changes
  const servicePriceInput = document.getElementById("service-price");
  const serviceQuantityInput = document.getElementById("service-quantity");

  if (servicePriceInput) {
    servicePriceInput.addEventListener("input", updateServiceTotalPrice);
  }

  if (serviceQuantityInput) {
    serviceQuantityInput.addEventListener("input", updateServiceTotalPrice);
  }

  // Service payment method selection
  const servicePaymentBtns = document.querySelectorAll(
    "#service-form .payment-btn",
  );
  if (servicePaymentBtns.length === 0) {
    debugLog("No payment buttons found in service form");
  }

  servicePaymentBtns.forEach((btn) => {
    btn.addEventListener("click", function () {
      debugLog(`Service payment method clicked: ${this.dataset.payment}`);

      // Clear previous selections
      document.querySelectorAll("#service-form .payment-btn").forEach((b) => {
        b.classList.remove("active");
      });

      // Set this as active
      this.classList.add("active");
      servicePaymentMethod = this.dataset.payment;
      if (servicePaymentMethodInput) {
        servicePaymentMethodInput.value = servicePaymentMethod;
      }
    });
  });

  // Cancel service button
  const cancelServiceBtn = document.getElementById("cancel-service-btn");
  if (cancelServiceBtn) {
    cancelServiceBtn.addEventListener("click", resetServiceForm);
  } else {
    debugLog("Cancel service button not found");
  }

  // Add service button
  const addServiceBtn = document.getElementById("add-service-btn");
  if (addServiceBtn) {
    addServiceBtn.addEventListener("click", addService);
  } else {
    debugLog("Add service button not found");
  }
}

// Populate the "Apply to night" dropdown in the Add Service form.
// Uses the currently-open checkout room's checkin_time to compute the
// current stay-day (1-based, 24h windows from check-in). The dropdown
// is hidden on Day 1 — there's only one option, so we silently default.
// On Day 2+, the operator can pick today (default) or any earlier day
// to retroactively bill a service to that night.
function populateApplyDayDropdown() {
  try {
    const sel = document.getElementById("service-apply-day");
    const row = document.getElementById("svc-apply-day-row");
    if (!sel || !row) return;

    const roomNumberEl = document.getElementById("checkout-room-number");
    const roomNumber = roomNumberEl ? roomNumberEl.textContent : null;
    if (!roomNumber || !rooms[roomNumber]) {
      row.style.display = "none";
      return;
    }
    const checkinStr = rooms[roomNumber].checkin_time;
    if (!checkinStr) {
      row.style.display = "none";
      return;
    }

    // Parse "YYYY-MM-DD HH:MM" as IST. The server is on IST and the
    // operator's browser typically is too; we treat the string as local
    // for the elapsed-hours math, which is correct as long as both ends
    // share the timezone.
    const parts = checkinStr.split(" ");
    if (parts.length !== 2) {
      row.style.display = "none";
      return;
    }
    const [d, t] = parts;
    const [y, m, dd] = d.split("-").map((n) => parseInt(n, 10));
    const [hh, mm] = t.split(":").map((n) => parseInt(n, 10));
    const checkinDt = new Date(y, (m || 1) - 1, dd || 1, hh || 0, mm || 0);
    if (isNaN(checkinDt.getTime())) {
      row.style.display = "none";
      return;
    }

    const elapsedHours = (Date.now() - checkinDt.getTime()) / (1000 * 3600);
    const currentDay = Math.max(1, Math.floor(elapsedHours / 24) + 1);

    // Single-day stay: hide the dropdown entirely. Backend defaults to Day 1.
    if (currentDay <= 1) {
      sel.innerHTML = "";
      row.style.display = "none";
      return;
    }

    // Build options for Day 1..currentDay. Mark the current day with "(today)".
    //
    // The label now includes the calendar date that the 24h "Day i"
    // window starts on (checkinDt + (i-1) days). Operators sometimes
    // shift the check-in date after recording a service, which makes a
    // bare "Day 3" label ambiguous; the date next to it removes the
    // doubt. Format: "Day 3 — 13-05 (today)".
    //
    // We compute the date by adding (i-1) full days to the check-in
    // datetime. Using a fresh Date() for each iteration so DST/edge
    // cases don't accumulate (Asia/Kolkata has no DST so this is
    // strictly safety; still good practice).
    const DAY_MS = 24 * 60 * 60 * 1000;
    // DD-MM, matching the numeric DD-MM-YYYY used everywhere else. Pure
    // arithmetic on the local Date — no Intl, so the try/catch that guarded
    // the old toLocaleDateString call is gone with it.
    const _fmtDate = (d) =>
      String(d.getDate()).padStart(2, "0") + "-" +
      String(d.getMonth() + 1).padStart(2, "0");
    let html = "";
    for (let i = 1; i <= currentDay; i++) {
      const dayDate = new Date(checkinDt.getTime() + (i - 1) * DAY_MS);
      const dateStr = _fmtDate(dayDate);
      const suffix  = i === currentDay ? " (today)" : "";
      const label   = `Day ${i} — ${dateStr}${suffix}`;
      const selected = i === currentDay ? " selected" : "";
      html += `<option value="${i}"${selected}>${label}</option>`;
    }
    sel.innerHTML = html;
    row.style.display = "";
  } catch (e) {
    // On any error, hide the dropdown and let the backend pick the default day.
    try {
      const row = document.getElementById("svc-apply-day-row");
      if (row) row.style.display = "none";
    } catch (_) {}
  }
}

// Add service/add-on to room
async function addService() {
  try {
    const roomNumberElement = document.getElementById("checkout-room-number");

    const roomNumber = roomNumberElement.textContent;

    if (!serviceName || !servicePrice) {
      showNotification("Error: Service form fields not found", "error");
      return;
    }

    const service = serviceName.value;
    const price = parseInt(servicePrice.value);

    // Get quantity from the input
    const quantityInput = document.getElementById("service-quantity");
    const quantity = quantityInput ? parseInt(quantityInput.value) || 1 : 1;

    if (!service) {
      showNotification("Please select a service", "error");
      return;
    }

    if (!price || price <= 0) {
      showNotification("Please enter a valid price", "error");
      return;
    }

    if (quantity <= 0) {
      showNotification("Please enter a valid quantity", "error");
      return;
    }

    // Disable button during processing
    const addServiceBtn = document.getElementById("add-service-btn");
    if (!addServiceBtn) {
      showNotification("Error: Add service button not found", "error");
      return;
    }

    addServiceBtn.disabled = true;
    addServiceBtn.innerHTML =
      '<span class="loader" style="width: 14px; height: 14px;"></span> Adding...';

    // Calculate total price
    const totalPrice = price * quantity;

    // Display-only label for the toast. It must NOT be stored as the item
    // name: the quantity already travels in its own field, so baking "× N"
    // into the name printed it twice on the invoice ("Water 2L × 2" in a row
    // whose Qty column already said 2) and split the item into two different
    // names, so repeat sales of the same thing never consolidated.
    const serviceWithQuantity =
      quantity > 1 ? `${service} × ${quantity}` : service;

    // ── Daily folio: which stay-day does this service apply to ──────────
    // For accommodation charges (AC, Extra Bed) the slab is determined
    // per night, so picking the right day matters for GST. The dropdown
    // is populated by `populateApplyDayDropdown()` whenever the service
    // form opens; if the dropdown isn't visible (single-day stay), we
    // omit applied_on_day and the backend defaults to "today".
    let appliedOnDay = null;
    try {
      const _daySel = document.getElementById("service-apply-day");
      if (_daySel && _daySel.value) {
        appliedOnDay = parseInt(_daySel.value, 10) || null;
      }
    } catch (_) {
      appliedOnDay = null;
    }

    const _addOnBody = {
      room: roomNumber,
      item: service,
      price: totalPrice,
      unit_price: price,
      quantity: quantity,
      payment_method: servicePaymentMethod,
      accommodation_charge: isAccommodationCharge,
    };
    if (appliedOnDay !== null) _addOnBody.applied_on_day = appliedOnDay;

    // Re-enable helper. The trigger button stays disabled until the
    // background write settles, so an accidental double-click can't post the
    // same service twice (money safety) — while the modal/grid update instantly.
    const _reenableServiceBtn = () => {
      const b = document.getElementById("add-service-btn");
      if (b) { b.disabled = false; b.innerHTML = "Add Service"; }
    };

    // Defensive fallback: if optimistic.js failed to load, use the old flow.
    if (typeof window.optimisticWrite !== "function") {
      try {
        const response = await apiFetch("/add_on", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(_addOnBody),
        });
        if (!response.ok) throw new Error(`Server responded with status: ${response.status}`);
        const result = await response.json();
        if (result.success) {
          if (rooms[roomNumber]) {
            if (!rooms[roomNumber].add_ons) rooms[roomNumber].add_ons = [];
            const nowDt = new Date();
            rooms[roomNumber].add_ons.push({
              room: roomNumber, item: service, price: totalPrice,
              unit_price: price, quantity: quantity, time: nowDt.toTimeString().slice(0, 5),
              date: nowDt.toISOString().split("T")[0], payment_method: servicePaymentMethod,
              transaction_type: "service", accommodation_charge: isAccommodationCharge,
              applied_on_day: appliedOnDay || 1,
            });
            if (servicePaymentMethod === "balance") {
              rooms[roomNumber].balance = (rooms[roomNumber].balance || 0) + totalPrice;
            }
          }
          updateCheckoutModal(roomNumber);
          renderRooms();
          debouncedFetchData(2000, roomNumber);
          showNotification(
            servicePaymentMethod === "balance"
              ? `Added ${serviceWithQuantity} (₹${totalPrice}) to balance`
              : `Added ${serviceWithQuantity} (₹${totalPrice}) - paid by ${servicePaymentMethod}`,
            "success",
          );
          resetServiceForm();
        } else {
          showNotification(result.message || "Error adding service", "error");
        }
      } catch (error) {
        console.error("Error adding service:", error);
        showNotification(`Error adding service: ${error.message}`, "error");
      } finally {
        _reenableServiceBtn();
      }
      return;
    }

    // ── Optimistic path: update the modal + grid NOW, persist in background ──
    window.optimisticWrite({
      key: roomNumber,
      label: "service",
      apply() {
        const snap = {
          add_ons: (rooms[roomNumber] && rooms[roomNumber].add_ons)
            ? rooms[roomNumber].add_ons.slice() : [],
          balance: rooms[roomNumber] ? (rooms[roomNumber].balance || 0) : 0,
        };
        if (rooms[roomNumber]) {
          if (!rooms[roomNumber].add_ons) rooms[roomNumber].add_ons = [];
          const nowDt = new Date();
          rooms[roomNumber].add_ons.push({
            room: roomNumber, item: service, price: totalPrice,
            unit_price: price, quantity: quantity, time: nowDt.toTimeString().slice(0, 5),
            date: nowDt.toISOString().split("T")[0], payment_method: servicePaymentMethod,
            transaction_type: "service", accommodation_charge: isAccommodationCharge,
            applied_on_day: appliedOnDay || 1,
          });
          // Balance increases only when service is billed to room (not paid now)
          if (servicePaymentMethod === "balance") {
            rooms[roomNumber].balance = (rooms[roomNumber].balance || 0) + totalPrice;
          }
        }
        updateCheckoutModal(roomNumber);
        renderRooms();
        resetServiceForm();
        showNotification(
          servicePaymentMethod === "balance"
            ? `Added ${serviceWithQuantity} (₹${totalPrice}) to balance`
            : `Added ${serviceWithQuantity} (₹${totalPrice}) - paid by ${servicePaymentMethod}`,
          "success",
        );
        return snap;
      },
      rollback(snap) {
        if (rooms[roomNumber]) {
          rooms[roomNumber].add_ons = snap.add_ons;
          rooms[roomNumber].balance = snap.balance;
        }
        updateCheckoutModal(roomNumber);
        renderRooms();
      },
      request(opId) {
        return apiFetch("/add_on", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(Object.assign({}, _addOnBody, { op_id: opId })),
        });
      },
      onSuccess() {
        debouncedFetchData(2000, roomNumber); // authoritative background re-sync
      },
    }).then(_reenableServiceBtn, _reenableServiceBtn);
  } catch (error) {
    console.error("Error adding service:", error);
    showNotification(`Error adding service: ${error.message}`, "error");
    const b = document.getElementById("add-service-btn");
    if (b) { b.disabled = false; b.innerHTML = "Add Service"; }
  }
}

// Show edit time modal
// `options` (optional):
//   - onConfirm(newCheckInTime): if provided, the form-submit handler calls
//     this callback with the new "YYYY-MM-DD HH:MM" string and closes the
//     modal, INSTEAD OF hitting /update_checkin_time. Used by the check-in
//     modal to set the initial check-in time on a not-yet-checked-in room.
//   - title: optional header label (defaults to "Edit Check-in Time").
//   - submitLabel: optional submit-button label.
//
// When `options.onConfirm` is omitted, the legacy behaviour runs: server
// API call to update an already checked-in room, plus local state patch.
function showEditTimeModal(roomNumber, currentCheckInTime, options) {
  if (!editTimeModal) {
    debugLog("Edit time modal not found");
    return;
  }
  options = options || {};
  const _isCallbackMode = typeof options.onConfirm === "function";

  // Update header / submit label if the caller provided one.
  const _hdr = editTimeModal.querySelector(".modal-header h2");
  if (_hdr) _hdr.textContent = options.title || "Edit Check-in Time";

  // Parse the current check-in time
  let date = new Date();
  let time = "00:00";

  if (currentCheckInTime) {
    const parts = currentCheckInTime.split(" ");
    if (parts.length === 2) {
      date = new Date(parts[0]);
      time = parts[1];
    }
  }

  // Format date for the input field (YYYY-MM-DD)
  const formattedDate = date.toISOString().split("T")[0];

  // Set the values in the form
  const newCheckinDate = document.getElementById("new-checkin-date");
  const newCheckinTime = document.getElementById("new-checkin-time");

  // Compute today's date and current time for max constraints
  const nowForMax = new Date();
  const todayForMax = nowForMax.toISOString().split("T")[0];
  const currentHHMM = String(nowForMax.getHours()).padStart(2, "0") + ":" +
                      String(nowForMax.getMinutes()).padStart(2, "0");

  if (newCheckinDate) {
    newCheckinDate.value = formattedDate;
    newCheckinDate.max = todayForMax; // cannot pick a future date
  }
  if (newCheckinTime) {
    newCheckinTime.value = time;
    // If the current check-in date is today, cap time to now
    newCheckinTime.max = (formattedDate === todayForMax) ? currentHHMM : "23:59";
  }

  // When the date changes, update the time's max accordingly
  if (newCheckinDate) {
    newCheckinDate.onchange = function () {
      if (!newCheckinTime) return;
      const now2 = new Date();
      const today2 = now2.toISOString().split("T")[0];
      const nowHHMM2 = String(now2.getHours()).padStart(2, "0") + ":" +
                       String(now2.getMinutes()).padStart(2, "0");
      if (newCheckinDate.value === today2) {
        newCheckinTime.max = nowHHMM2;
        if (newCheckinTime.value > nowHHMM2) newCheckinTime.value = nowHHMM2;
      } else {
        newCheckinTime.max = "23:59";
      }
    };
  }

  // Setup the form submission
  const form = document.getElementById("edit-time-form");
  if (!form) {
    debugLog("Edit time form not found");
    return;
  }

  // Update the submit-button label if provided.
  const _submitBtnEarly = form.querySelector("button[type=submit]");
  if (_submitBtnEarly && options.submitLabel) {
    _submitBtnEarly.innerHTML = options.submitLabel;
  } else if (_submitBtnEarly && !options.submitLabel) {
    // Restore default label in case a previous open changed it.
    _submitBtnEarly.innerHTML = "Update Check-in Time";
  }

  form.onsubmit = async (e) => {
    e.preventDefault();

    try {
      const newDate = document.getElementById("new-checkin-date").value;
      const newTime = document.getElementById("new-checkin-time").value;
      const newCheckInTime = `${newDate} ${newTime}`;

      // Validate: check-in time must not be in the future
      const selectedDt = new Date(`${newDate}T${newTime}`);
      if (selectedDt > new Date()) {
        showNotification("Check-in time cannot be set to a future time.", "error");
        return;
      }

      // Callback mode — used by the check-in modal. The room isn't
      // checked in yet, so there's no /update_checkin_time call to make.
      // The callback returns true on accept, false on reject. We only
      // close the modal on accept so the user can correct rejected input
      // (e.g. picked a previous day) without reopening the picker.
      if (_isCallbackMode) {
        let accepted = false;
        try {
          const ret = options.onConfirm(newCheckInTime);
          accepted = ret !== false; // undefined / true → accept; false → reject
        } catch (cbErr) {
          console.error("onConfirm callback threw:", cbErr);
          accepted = false;
        }
        if (accepted) {
          editTimeModal.classList.remove("show");
        }
        return;
      }

      // Disable submit button and show loading state
      const submitBtn = form.querySelector("button[type=submit]");
      if (!submitBtn) {
        debugLog("Submit button not found in edit time form");
        return;
      }

      const originalContent = submitBtn.innerHTML;
      submitBtn.disabled = true;
      submitBtn.innerHTML =
        '<span class="loader" style="width: 20px; height: 20px;"></span> Updating...';

      const response = await apiFetch("/update_checkin_time", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          room: roomNumber,
          checkin_time: newCheckInTime,
        }),
      });

      if (!response.ok) {
        throw new Error(`Server responded with status: ${response.status}`);
      }

      const result = await response.json();
      if (result.success) {
        editTimeModal.classList.remove("show");

        // If the date portion changed, fix the serial number counter so the
        // old date slot is released and the new date gets a fresh serial.
        const oldCheckinTime = rooms[roomNumber] && rooms[roomNumber].checkin_time;
        if (oldCheckinTime && window.transactionTracker) {
          const oldDate = oldCheckinTime.split(" ")[0];
          const newDate = newCheckInTime.split(" ")[0];
          if (oldDate !== newDate) {
            window.transactionTracker.reassignCheckinDate(roomNumber, oldDate, newDate);
          }
        }

        // Patch local state — preserve renewal_count unless the DATE changed
        if (rooms[roomNumber]) {
          const oldDatePart = (rooms[roomNumber].checkin_time || "").split(" ")[0];
          const newDatePart = newCheckInTime.split(" ")[0];
          rooms[roomNumber].checkin_time = newCheckInTime;
          if (oldDatePart !== newDatePart) {
            // Date changed — reset renewal cycle (backend does the same)
            rooms[roomNumber].renewal_count     = 0;
            rooms[roomNumber].last_renewal_date = null;
          }
          // Track edit count locally
          rooms[roomNumber].checkin_time_edit_count =
            (rooms[roomNumber].checkin_time_edit_count || 0) + 1;
        }
        renderRooms();

        // Update the checkout modal with new data
        const checkoutCheckinTime = document.getElementById(
          "checkout-checkin-time",
        );
        if (checkoutCheckinTime) {
          checkoutCheckinTime.textContent = _formatCheckinDisplay(newCheckInTime);
        }

        showNotification("Check-in time updated successfully!", "success");

        // Notify register & bills modules to refresh their data
        window.dispatchEvent(new CustomEvent("cibaraRoomUpdate", { detail: { type: "checkin_time_edit" } }));
      } else {
        showNotification(
          result.message || "Error updating check-in time",
          "error",
        );
      }
    } catch (error) {
      console.error("Error updating check-in time:", error);
      showNotification(
        `Error updating check-in time: ${error.message}`,
        "error",
      );
    } finally {
      // Re-enable submit button
      const submitBtn = form.querySelector("button[type=submit]");
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = "Update Check-in Time";
      }
    }
  };

  // Show the modal
  editTimeModal.classList.add("show");
}

// Show detailed room info modal
// ── Guest mobile editing (room details modal) ───────────────────────────────
// OTA bookings (esp. MakeMyTrip) arrive with the guest phone masked, so an
// auto-ingested stay checks in with an empty mobile. These helpers let an
// admin / manager capture or correct the number after check-in. The backend
// (/update_guest_mobile) re-validates the role and the 10-digit format.
function _canEditGuestMobile() {
  const a = window.CibaraAuth;
  return !!(
    a &&
    ((a.isAdmin && a.isAdmin()) || (a.isManager && a.isManager()))
  );
}

// ── Clickable checkout tiles ──────────────────────────────────────────────
// The Room Price and Check-in tiles are their own edit affordance. Each used
// to carry a pencil button beside its value, which spent a line of a tile with
// ~95px of interior and gave two hit targets for one action — on a phone the
// pencil was also the smaller of the two.
//
// Permission still decides whether the tile does anything; when it does not,
// the tile keeps its normal appearance and simply ignores clicks, so a
// non-admin never sees an affordance that would only return 403.
function _setTileAction(tileId, enabled, title, handler, disabledTitle) {
  const tile = document.getElementById(tileId);
  if (!tile) return;
  tile.classList.toggle("is-actionable", !!enabled);
  if (enabled) {
    tile.setAttribute("role", "button");
    tile.setAttribute("tabindex", "0");
    tile.setAttribute("title", title);
    tile.onclick = handler;
    // Keyboard parity: a div acting as a button has to answer Enter and Space.
    tile.onkeydown = function (ev) {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); handler(); }
    };
  } else {
    tile.removeAttribute("role");
    tile.removeAttribute("tabindex");
    tile.onclick = null;
    tile.onkeydown = null;
    // A locked-out tile can still explain itself on hover — that is why the
    // manager who has spent their one edit gets told so rather than finding a
    // tile that silently does nothing.
    if (disabledTitle) tile.setAttribute("title", disabledTitle);
    else tile.removeAttribute("title");
  }
}

// Opens the check-in time editor for a room, gated behind the manager-password
// prompt on any edit after the first. Lifted out of a DOMContentLoaded click
// listener on the old pencil so the tile can call the same flow.
function openCheckinTimeEditor(roomNumber) {
  if (!roomNumber || !rooms[roomNumber]) {
    showNotification("Could not determine the room to edit.", "error");
    return;
  }
  const currentCheckInTime = rooms[roomNumber].checkin_time || "";
  const editCount = rooms[roomNumber].checkin_time_edit_count || 0;
  const open = () => showEditTimeModal(roomNumber, currentCheckInTime);

  if (editCount === 0) {
    open();
  } else if (typeof openMgrAccessModal === "function") {
    openMgrAccessModal(
      "Edit Check-in Time",
      "This stay's check-in time has already been edited. Manager password required.",
      "fa-clock",
      open
    );
  } else {
    open();   // dev fallback if the mgr-access modal isn't available
  }
}
window.openCheckinTimeEditor = openCheckinTimeEditor;

// ── Mid-stay price change planner (twin of services/rate_segments.py) ─────
// The Edit Room Price modal previews exactly what /edit_room_price will do:
// the night the new price starts, the balance change, or the reason the
// server will refuse. It is a line-for-line port so the preview cannot
// promise one thing while the server writes another. The server stays
// authoritative; its answer is what gets written.
//
// Pure and DOM-free, so tests/test_state_ports.js runs it straight out of
// this file against tests/rate_change_cases.json, the same cases the Python
// runs. Change both sides, and add a case, in the same commit.
window.CibaraRateChange = (function () {
  const EFFECTIVE_CHOICES = ["today", "tomorrow"];
  const RATE_CHANGE_KIND = "rate_change";

  function _int(v) {
    return parseInt(v, 10) || 0;
  }

  // "YYYY-MM-DD HH:MM" (anything after the minutes is ignored) as minutes on
  // a naive clock, or null. Accepts what the server's
  // strptime(s[:16], "%Y-%m-%d %H:%M") accepts for every stamp this app
  // writes, including rejecting impossible dates such as 2026-02-30.
  function _stampMinutes(s) {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})$/
      .exec(String(s || "").slice(0, 16));
    if (!m) return null;
    const y = +m[1], mo = +m[2] - 1, d = +m[3], h = +m[4], mi = +m[5];
    if (h > 23 || mi > 59) return null;
    const at = new Date(Date.UTC(y, mo, d, h, mi));
    if (at.getUTCMonth() !== mo || at.getUTCDate() !== d) return null;
    return at.getTime() / 60000;
  }

  // IST wall clock as a stamp. The server counts nights on IST, so the
  // preview must too, whatever timezone this device is set to.
  function istNow() {
    return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 16).replace("T", " ");
  }

  // The night the clock is in, 1-based: floor((now - check-in) / 24h) + 1.
  // null when the check-in time is unreadable.
  function currentNight(checkinTime, now) {
    const ci = _stampMinutes(checkinTime);
    const at = _stampMinutes(now);
    if (ci === null || at === null) return null;
    return Math.max(1, Math.floor((at - ci) / 1440) + 1);
  }

  function _copySegments(guest) {
    return (guest.pre_transfer_charges || []).map(function (s) {
      return Object.assign({}, s);
    });
  }

  function _closeAt(guest, room, boundary, kind) {
    const price = _int(guest.price);
    const offset = _int(guest.transfer_day_offset);
    const segments = _copySegments(guest);
    const days = boundary - offset;
    if (days > 0) {
      const segment = { days: days, price: price, total: price * days, from_room: room };
      if (kind) segment.kind = kind;
      segments.push(segment);
    }
    return segments;
  }

  // Returns the plan, or { error } carrying the server's refusal wording.
  function plan(room, guest, renewalCount, newPrice, effective, night) {
    if (EFFECTIVE_CHOICES.indexOf(effective) === -1) {
      throw new Error("effective must be one of " + EFFECTIVE_CHOICES.join(", "));
    }
    guest = guest || {};
    const oldPrice = _int(guest.price);
    const offset = _int(guest.transfer_day_offset);
    let segments = _copySegments(guest);
    const accrued = _int(renewalCount) + 1;
    const clock = night || accrued;
    const boundary = effective === "today" ? clock - 1 : clock;

    const segDays = segments.map(function (s) { return _int(s.days); });
    if (segDays.some(function (d) { return d < 0; }) ||
        segDays.reduce(function (a, b) { return a + b; }, 0) !== offset) {
      return { error: "This stay's earlier price changes do not add up, so the new " +
        "price cannot be placed safely. Correct the tariff from the " +
        "bill's Edit Price after checkout." };
    }
    if (boundary > accrued) {
      if (effective === "tomorrow" && boundary === accrued + 1) {
        return { error: "Tonight's rent (night " + clock + ") has not been renewed yet. " +
          "Renew it first, then set the new price from tomorrow." };
      }
      return { error: "Rent has been charged up to night " + accrued + ", but the stay is " +
        "on night " + clock + ". Renew the pending rent first, then set the " +
        "new price." };
    }
    if (offset > accrued) {
      return { error: "Earlier price changes cover " + offset + " nights, but rent has been " +
        "charged for only " + accrued + ". Renew the pending rent first, then " +
        "set the new price." };
    }

    let delta;
    if (boundary >= offset) {
      if (newPrice === oldPrice) return { error: "That is already the current price." };
      segments = _closeAt(guest, room, boundary, RATE_CHANGE_KIND);
      delta = (newPrice - oldPrice) * (accrued - boundary);
    } else {
      delta = (newPrice - oldPrice) * (accrued - offset);
      let cursor = offset;
      while (cursor > boundary) {
        const seg = segments[segments.length - 1];
        const days = _int(seg.days);
        if (days === 0) {
          segments.pop();
          continue;
        }
        const price = _int(seg.price);
        if (String(seg.from_room) !== String(room)) {
          return { error: "Night " + cursor + " is billed at Room " + seg.from_room + "'s " +
            "rate from the room shift, so the new price can start " +
            "from night " + (cursor + 1) + " at the earliest." };
        }
        if (seg.kind !== RATE_CHANGE_KIND) {
          return { error: "Night " + cursor + " was re-rated when an add-on raised the " +
            "nightly price, so the new price can start from night " +
            (cursor + 1) + " at the earliest." };
        }
        const take = Math.min(days, cursor - boundary);
        delta += (newPrice - price) * take;
        cursor -= take;
        if (take === days) {
          segments.pop();
        } else {
          seg.days = days - take;
          seg.total = price * (days - take);
        }
      }
    }

    return {
      boundary: boundary,
      first_new_night: boundary + 1,
      nights_repriced: accrued - boundary,
      balance_delta: delta,
      segments: segments,
      offset: boundary,
    };
  }

  return {
    RATE_CHANGE_KIND: RATE_CHANGE_KIND,
    istNow: istNow,
    currentNight: currentNight,
    plan: plan,
  };
})();
// ── Admin tariff change on an active stay ─────────────────────────────────
// Drives the #rp-backdrop modal in index.html and POSTs /edit_room_price.
// The operator enters a price and chooses whether it starts today or
// tomorrow; nights before that keep the rate they were charged at.
//
// This was three chained window.prompt()/confirm() dialogs. They carried the
// browser's "127.0.0.1:5000 says" chrome into an operator-facing screen, and
// worse, they could only state the balance impact as text in a confirm the
// operator had already committed to reading past. The modal shows the outcome
// live, from the same planner the server runs (CibaraRateChange above), and
// shows the server's refusal wording before anything is sent.
let _rpRoom = null;

function _rpEffective() {
  const picked = document.querySelector('#rp-backdrop input[name="rp-effective"]:checked');
  return picked ? picked.value : "";
}

// "Nights 1-2 stay at ₹400. " when every night before the new price shares
// one rate (the usual case), otherwise a plain statement that each keeps its
// own. The plan's segments cover exactly nights 1..boundary.
function _rpKeptText(plan) {
  if (plan.boundary < 1) return "";
  const rates = [];
  plan.segments.forEach(function (s) {
    const price = parseInt(s.price, 10) || 0;
    if ((parseInt(s.days, 10) || 0) > 0 && rates.indexOf(price) === -1) rates.push(price);
  });
  if (plan.boundary === 1) return "Night 1 stays at \u20b9" + rates[0] + ". ";
  if (rates.length === 1) return "Nights 1-" + plan.boundary + " stay at \u20b9" + rates[0] + ". ";
  return "Nights 1-" + plan.boundary + " keep the rates they were charged at. ";
}

// Re-derives everything the modal shows from its inputs: the night numbers
// on the two choices, the outcome line, and whether Update is allowed.
function _rpSync() {
  const info = _rpRoom ? rooms[_rpRoom] : null;
  const box = document.getElementById("rp-impact");
  const input = document.getElementById("rp-input");
  const saveBtn = document.getElementById("rp-save");
  if (!info || !info.guest || !box || !input || !saveBtn) return;

  const RC = window.CibaraRateChange;
  const clockNight = RC.currentNight(info.checkin_time, RC.istNow());
  const night = clockNight || (parseInt(info.renewal_count, 10) || 0) + 1;
  const todaySub = document.getElementById("rp-when-today-sub");
  const tomorrowSub = document.getElementById("rp-when-tomorrow-sub");
  if (todaySub) todaySub.textContent = "night " + night;
  if (tomorrowSub) tomorrowSub.textContent = "night " + (night + 1);

  const effective = _rpEffective();
  document.querySelectorAll("#rp-backdrop .rp-when-opt").forEach(function (opt) {
    const radio = opt.querySelector("input");
    opt.classList.toggle("is-selected", !!radio && radio.value === effective);
  });

  const show = function (bg, color, text) {
    box.style.background = bg;
    box.style.color = color;
    box.textContent = text;
  };
  saveBtn.disabled = true;

  const raw = String(input.value).trim();
  const newPrice = parseInt(raw, 10);
  if (!raw || isNaN(newPrice) || newPrice <= 0) {
    show("#f8fafc", "#64748b", "Enter a price to see the balance impact.");
    return;
  }
  if (!effective) {
    show("#f8fafc", "#64748b", "Choose whether the new price starts today or tomorrow.");
    return;
  }

  const plan = RC.plan(String(_rpRoom), info.guest, info.renewal_count,
                       newPrice, effective, clockNight);
  if (plan.error) {
    show("#fffbeb", "#b45309", plan.error);
    return;
  }

  const bal = parseInt(info.balance, 10) || 0;
  const delta = plan.balance_delta;
  show(delta > 0 ? "#fef2f2" : delta < 0 ? "#f0fdf4" : "#f8fafc",
       delta > 0 ? "#b91c1c" : delta < 0 ? "#15803d" : "#334155",
       _rpKeptText(plan) + "Night " + plan.first_new_night + " (" + effective +
       ") onward: \u20b9" + newPrice + ". ");
  const outcome = document.createElement("strong");
  outcome.textContent = delta === 0
    ? "Balance unchanged (\u20b9" + bal + ")."
    : "Balance " + (delta > 0 ? "increases" : "decreases") + " by \u20b9" +
      Math.abs(delta) + " (\u20b9" + bal + " to \u20b9" + (bal + delta) + ").";
  box.appendChild(outcome);
  saveBtn.disabled = false;
}

function _rpClose() {
  const bd = document.getElementById("rp-backdrop");
  if (bd) bd.style.display = "none";
  _rpRoom = null;
}

function startEditRoomPrice(roomNumber) {
  const info = rooms[roomNumber];
  if (!info || !info.guest) return;
  const bd = document.getElementById("rp-backdrop");
  if (!bd) return;

  _rpRoom = roomNumber;
  const oldPrice = parseInt(info.guest.price, 10) || 0;
  const nights = (parseInt(info.renewal_count, 10) || 0) + 1;

  const ctx = document.getElementById("rp-context");
  if (ctx) {
    ctx.innerHTML =
      "<strong>Room " + escapeHtmlInline(roomNumber) + "</strong> \u00b7 " +
      escapeHtmlInline(info.guest.name || "Guest") + "<br>" +
      "Currently \u20b9" + oldPrice + " per night \u00b7 " +
      nights + " night" + (nights === 1 ? "" : "s") + " charged so far";
  }

  const input = document.getElementById("rp-input");
  if (input) input.value = String(oldPrice);
  // No default: today and tomorrow bill different nights, and a preselected
  // answer would be accepted without being read.
  document.querySelectorAll('#rp-backdrop input[name="rp-effective"]').forEach(function (r) {
    r.checked = false;
  });
  const reason = document.getElementById("rp-reason");
  if (reason) reason.value = "";
  const msg = document.getElementById("rp-msg");
  if (msg) msg.textContent = "";

  _rpSync();
  bd.style.display = "flex";
  if (input) { input.focus(); input.select(); }
}
window.startEditRoomPrice = startEditRoomPrice;

async function _rpSave() {
  const info = _rpRoom ? rooms[_rpRoom] : null;
  const input = document.getElementById("rp-input");
  const msg = document.getElementById("rp-msg");
  const saveBtn = document.getElementById("rp-save");
  // Disabled while the preview has nothing valid to send and while a save is
  // in flight. Enter in the price box lands here too, so check it.
  if (!info || !input || !saveBtn || saveBtn.disabled) return;

  const setMsg = (t) => { if (msg) msg.textContent = t || ""; };
  const room = _rpRoom;
  setMsg("");
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving\u2026";

  try {
    const res = await apiFetch("/edit_room_price", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        room: String(room),
        room_price_per_night: parseInt(String(input.value).trim(), 10),
        effective: _rpEffective(),
        reason: (document.getElementById("rp-reason")?.value || "").trim(),
      }),
    });
    const data = await res.json();
    if (!data.success) { setMsg(data.message || "Could not update price."); return; }

    // Reflect locally so the checkout modal behind is correct immediately,
    // then let the background fetch reconcile with the server. The shift
    // date fields go because the server cleared them (see /edit_room_price).
    const guest = info.guest;
    guest.price = data.room_price_per_night;
    guest.pre_transfer_charges = data.pre_transfer_charges;
    guest.transfer_day_offset = data.transfer_day_offset;
    delete guest.last_transfer_date;
    delete guest.transfer_day_prebilled;
    info.balance = data.balance;
    _rpClose();
    showNotification(data.message, "success");
    if (typeof updateCheckoutModal === "function") updateCheckoutModal(room);
    if (typeof renderRooms === "function") renderRooms();
    if (typeof fetchData === "function") fetchData();
  } catch (err) {
    console.error("[Rooms] edit_room_price failed:", err);
    setMsg("Network error \u2014 the price was not changed.");
  } finally {
    saveBtn.textContent = "Update price";
    // Still open means the save did not go through: re-derive the button
    // from the inputs. A closed modal re-derives it when it next opens.
    if (_rpRoom) _rpSync();
  }
}

// Wired once. The modal markup is static in index.html, so there is nothing
// to re-bind when it opens.
document.addEventListener("DOMContentLoaded", function () {
  document.getElementById("rp-input")?.addEventListener("input", _rpSync);
  document.querySelectorAll('#rp-backdrop input[name="rp-effective"]').forEach(function (r) {
    r.addEventListener("change", _rpSync);
  });
  document.getElementById("rp-cancel")?.addEventListener("click", _rpClose);
  document.getElementById("rp-save")?.addEventListener("click", _rpSave);
  document.getElementById("rp-backdrop")?.addEventListener("click", function (ev) {
    if (ev.target === this) _rpClose();      // backdrop click only, not the card
  });
  document.addEventListener("keydown", function (ev) {
    const bd = document.getElementById("rp-backdrop");
    if (!bd || bd.style.display === "none") return;
    if (ev.key === "Escape") _rpClose();
    if (ev.key === "Enter" && document.activeElement
        && document.activeElement.id === "rp-input") _rpSave();
  });
});

// The mobile-edit option is offered ONLY for OTA stays (MakeMyTrip and
// Booking.com), because those vouchers mask the guest phone. Walk-ins capture
// the number at check-in, so they don't get the edit affordance.
// `guest.payment === "ota"` is MMT-only, so we key off booking_source, which
// is carried onto the room for both OTA sources.
function _isOtaStay(roomInfo) {
  const src = roomInfo && roomInfo.booking_source;
  return src === "mmt" || src === "booking.com";
}

function _renderMobileCell(roomNumber, mobile) {
  const canEdit = _canEditGuestMobile() && _isOtaStay(rooms[roomNumber]);
  const hasMobile = mobile && String(mobile).trim();

  if (hasMobile) {
    const editBtn = canEdit
      ? `<button type="button" class="rd-mobile-edit-btn" title="Edit mobile number"
           onclick="startEditGuestMobile('${roomNumber}')"
           style="background:none;border:none;color:var(--primary);cursor:pointer;margin-left:6px;font-size:0.85rem;">
           <i class="fas fa-pen"></i></button>`
      : "";
    return `<a href="tel:${mobile}" class="call-link"><i class="fas fa-phone"></i> ${mobile}</a>${editBtn}`;
  }

  // No number on file — typical for MMT / OTA bookings.
  if (canEdit) {
    return `<button type="button" class="rd-mobile-edit-btn"
        onclick="startEditGuestMobile('${roomNumber}')"
        style="background:none;border:1px solid var(--primary);color:var(--primary);border-radius:6px;padding:2px 8px;cursor:pointer;font-size:0.8rem;">
        <i class="fas fa-plus"></i> Add number</button>`;
  }
  return `<span style="color:var(--gray);">Not provided</span>`;
}

function startEditGuestMobile(roomNumber) {
  const cell = document.getElementById("rd-mobile-cell");
  if (!cell) return;
  const current =
    (rooms[roomNumber] && rooms[roomNumber].guest && rooms[roomNumber].guest.mobile) || "";
  cell.innerHTML = `
    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
      <input type="tel" id="rd-mobile-input" value="${current}" maxlength="10" inputmode="numeric"
        placeholder="10-digit mobile"
        style="padding:4px 8px;border:1px solid var(--border,#ccc);border-radius:6px;width:140px;font-size:0.9rem;" />
      <button type="button" onclick="saveGuestMobile('${roomNumber}')"
        style="background:var(--primary);color:#fff;border:none;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:0.8rem;">Save</button>
      <button type="button" onclick="showRoomDetailsModal('${roomNumber}')"
        style="background:none;border:1px solid var(--gray,#999);color:var(--gray,#666);border-radius:6px;padding:4px 10px;cursor:pointer;font-size:0.8rem;">Cancel</button>
    </div>`;
  const input = document.getElementById("rd-mobile-input");
  if (input) {
    input.focus();
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); saveGuestMobile(roomNumber); }
    });
  }
}

async function saveGuestMobile(roomNumber) {
  const input = document.getElementById("rd-mobile-input");
  if (!input) return;
  // Normalise: digits only, drop a leading 91 country code if 12 digits.
  let digits = (input.value || "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);

  if (digits.length !== 10) {
    if (typeof showNotification === "function")
      showNotification("Enter a valid 10-digit mobile number.", "error");
    input.focus();
    return;
  }

  try {
    const res = await apiFetch("/update_guest_mobile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: roomNumber, mobile: digits }),
    });
    const data = await res.json();
    if (data && data.success) {
      if (rooms[roomNumber] && rooms[roomNumber].guest) {
        rooms[roomNumber].guest.mobile = data.mobile || digits;
      }
      if (typeof showNotification === "function")
        showNotification("Mobile number updated.", "success");
      showRoomDetailsModal(roomNumber); // re-render the modal with the new value
    } else {
      if (typeof showNotification === "function")
        showNotification((data && data.message) || "Could not update mobile.", "error");
    }
  } catch (e) {
    if (typeof showNotification === "function")
      showNotification("Network error updating mobile.", "error");
  }
}

// Expose for the inline onclick handlers in the modal markup.
window.startEditGuestMobile = startEditGuestMobile;
window.saveGuestMobile = saveGuestMobile;

// ── Same capability inside the Checkout modal ───────────────────────────────
// The checkout modal has its own static Mobile row (#checkout-mobile-cell with
// the #checkout-guest-mobile link). Rather than tear down those elements (which
// updateCheckoutModal repopulates), we hide them and append a temporary input
// group, then restore on save/cancel.
function startEditCheckoutMobile(roomNumber) {
  const cell = document.getElementById("checkout-mobile-cell");
  if (!cell) return;

  const link = document.getElementById("checkout-guest-mobile");
  const editBtn = document.getElementById("checkout-edit-mobile");
  if (link) link.style.display = "none";
  if (editBtn) editBtn.style.display = "none";

  // Drop any leftover edit group from a previous open.
  const prior = document.getElementById("checkout-mobile-edit-group");
  if (prior) prior.remove();

  const current =
    (rooms[roomNumber] && rooms[roomNumber].guest && rooms[roomNumber].guest.mobile) || "";
  const group = document.createElement("div");
  group.id = "checkout-mobile-edit-group";
  group.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
  group.innerHTML =
    `<input type="tel" id="checkout-mobile-input" value="${current}" maxlength="10" inputmode="numeric"
        placeholder="10-digit mobile"
        style="padding:4px 8px;border:1px solid var(--border,#ccc);border-radius:6px;width:140px;font-size:0.9rem;" />` +
    `<button type="button" id="checkout-mobile-save"
        style="background:var(--primary);color:#fff;border:none;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:0.8rem;">Save</button>` +
    `<button type="button" id="checkout-mobile-cancel"
        style="background:none;border:1px solid var(--gray,#999);color:var(--gray,#666);border-radius:6px;padding:4px 10px;cursor:pointer;font-size:0.8rem;">Cancel</button>`;
  cell.appendChild(group);

  const input = document.getElementById("checkout-mobile-input");
  const saveBtn = document.getElementById("checkout-mobile-save");
  const cancelBtn = document.getElementById("checkout-mobile-cancel");
  if (cancelBtn) cancelBtn.onclick = _closeCheckoutMobileEdit;
  if (saveBtn) saveBtn.onclick = () => saveCheckoutMobile(roomNumber);
  if (input) {
    input.focus();
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); saveCheckoutMobile(roomNumber); }
    });
  }
}

function _closeCheckoutMobileEdit() {
  const group = document.getElementById("checkout-mobile-edit-group");
  if (group) group.remove();
  const link = document.getElementById("checkout-guest-mobile");
  const editBtn = document.getElementById("checkout-edit-mobile");
  if (link) link.style.display = "";
  if (editBtn) editBtn.style.display = "";
}

async function saveCheckoutMobile(roomNumber) {
  const input = document.getElementById("checkout-mobile-input");
  if (!input) return;
  let digits = (input.value || "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);

  if (digits.length !== 10) {
    if (typeof showNotification === "function")
      showNotification("Enter a valid 10-digit mobile number.", "error");
    input.focus();
    return;
  }

  try {
    const res = await apiFetch("/update_guest_mobile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: roomNumber, mobile: digits }),
    });
    const data = await res.json();
    if (data && data.success) {
      const newMobile = data.mobile || digits;
      if (rooms[roomNumber] && rooms[roomNumber].guest) {
        rooms[roomNumber].guest.mobile = newMobile;
      }
      _closeCheckoutMobileEdit();
      // Update the static display in place.
      const span = document.getElementById("checkout-mobile-number");
      const link = document.getElementById("checkout-guest-mobile");
      if (span) span.textContent = newMobile || "N/A";
      if (link) link.href = `tel:${newMobile}`;
      // The ID-photo button and viewer were wired with the number the modal
      // opened with (often none); point them at the new one, or the camera
      // keeps saying "No mobile number for this guest".
      if (typeof window.populateCheckoutDocView === "function") {
        window.populateCheckoutDocView(newMobile);
      }
      if (typeof window.initCheckoutDocAttach === "function") {
        window.initCheckoutDocAttach(newMobile);
      }
      if (typeof showNotification === "function")
        showNotification("Mobile number updated.", "success");
    } else {
      if (typeof showNotification === "function")
        showNotification((data && data.message) || "Could not update mobile.", "error");
    }
  } catch (e) {
    if (typeof showNotification === "function")
      showNotification("Network error updating mobile.", "error");
  }
}

window.startEditCheckoutMobile = startEditCheckoutMobile;
window.saveCheckoutMobile = saveCheckoutMobile;

function showRoomDetailsModal(roomNumber) {
  if (!roomDetailsModal) {
    debugLog("Room details modal not found");
    return;
  }

  const contentDiv = document.getElementById("room-details-content");
  const roomNumberSpan = document.getElementById("detail-room-number");

  if (!contentDiv || !roomNumberSpan) {
    debugLog("Room details elements not found");
    return;
  }

  roomNumberSpan.textContent = roomNumber;

  // Show skeleton rows while the details render (no layout jump vs. a spinner).
  contentDiv.innerHTML = `<div class="skeleton-rows" aria-busy="true">
    <div class="skeleton sk-row"></div>
    <div class="skeleton sk-row"></div>
    <div class="skeleton sk-row"></div>
    <div class="skeleton sk-row"></div>
  </div>`;

  setTimeout(() => {
    const info = rooms[roomNumber];

    if (!info) {
      contentDiv.innerHTML = `
        <div class="empty-state">
          <p>Room information not available</p>
        </div>
      `;
      return;
    }

    let html = "";

    if (info.status === "vacant") {
      html = `
        <div class="summary-card" style="margin-bottom: 0;">
          <div class="summary-title">Room Details</div>
          <div class="summary-row">
            <div class="summary-label">Status</div>
            <div class="summary-value">
              <span style="color: var(--vacant); font-weight: bold;">Vacant</span>
            </div>
          </div>
          <div class="summary-row">
            <div class="summary-label">Floor</div>
            <div class="summary-value">${
              roomNumber.startsWith("2") ? "Second Floor" : "First Floor"
            }</div>
          </div>${vacantPrepRows(info)}${
            window.RoomPhotos ? RoomPhotos.detailRows(info, roomNumber) : ""
          }
        </div>
      `;
    } else if (info.status === "occupied" && info.guest) {
      // Get renewal status
      const renewalStatus = getRoomRenewalStatus(info);

      // Format check-in time
      const checkinDate = new Date(info.checkin_time);
      const formattedCheckin = info.checkin_time;

      // Calculate stay duration
      const now = new Date();
      const duration = Math.floor((now - checkinDate) / (1000 * 60 * 60 * 24));
      const hours = Math.floor(
        ((now - checkinDate) % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60),
      );

      html = `
        <div class="summary-card" style="margin-bottom: 1rem;">
          <div class="summary-title">Room Details</div>
          <div class="summary-row">
            <div class="summary-label">Status</div>
            <div class="summary-value">
              <span style="color: var(--occupied); font-weight: bold;">Occupied</span>
            </div>
          </div>
          <div class="summary-row">
            <div class="summary-label">Guest</div>
            <div class="summary-value">${escHtml(info.guest.name)}</div>
          </div>
          <div class="summary-row">
            <div class="summary-label">Mobile</div>
            <div class="summary-value" id="rd-mobile-cell">
              ${_renderMobileCell(roomNumber, info.guest.mobile)}
            </div>
          </div>
          <div class="summary-row">
            <div class="summary-label">Check-in</div>
            <div class="summary-value">${formattedCheckin}</div>
          </div>
          <div class="summary-row">
            <div class="summary-label">Stay Duration</div>
            <div class="summary-value">${duration} days, ${hours} hours</div>
          </div>
          <div class="summary-row">
            <div class="summary-label">Stay Status</div>
            <div class="summary-value">Day ${renewalStatus.dayNumber}</div>
          </div>
          <div class="summary-row">
            <div class="summary-label">Room Price</div>
            <div class="summary-value">₹${info.guest.price}</div>
          </div>
          <div class="summary-row">
            <div class="summary-label">Balance</div>
            <div class="summary-value" style="${
              info.balance < 0
                ? "color: var(--success)"
                : info.balance > 0
                  ? "color: var(--danger)"
                  : ""
            }">
              ₹${Math.abs(info.balance)}${
                info.balance < 0
                  ? " (refund)"
                  : info.balance > 0
                    ? " (due)"
                    : ""
              }
            </div>
          </div>
        </div>
      `;

      // If there are add-ons, show them
      if (info.add_ons && info.add_ons.length > 0) {
        html += `
          <div class="summary-card" style="margin-bottom: 0;">
            <div class="summary-title">Add-on Services</div>
        `;

        info.add_ons.forEach((addon) => {
          html += `
            <div class="summary-row">
              <div class="summary-label">${addon.item}</div>
              <div class="summary-value">₹${addon.price}</div>
            </div>
          `;
        });

        html += `</div>`;
      }

      // Inspection photos taken before this guest arrived, with who / when.
      // The prep events survive check-in (stay_timeline keeps them), so the
      // trail is visible for the whole stay, not only while the room is empty.
      if (window.RoomPhotos) html += RoomPhotos.detailCard(info, roomNumber);
    }

    contentDiv.innerHTML = html;

    // Configure action buttons
    const checkinBtn = document.getElementById("room-details-checkin-btn");
    const checkoutBtn = document.getElementById("room-details-checkout-btn");

    if (!checkinBtn || !checkoutBtn) {
      debugLog("Room details action buttons not found");
      return;
    }

    if (info.status === "vacant") {
      checkinBtn.style.display = "block";
      checkoutBtn.style.display = "none";

      checkinBtn.onclick = () => {
        roomDetailsModal.classList.remove("show");
        showCheckinModal(roomNumber);
      };
    } else {
      checkinBtn.style.display = "none";
      checkoutBtn.style.display = "block";

      checkoutBtn.onclick = () => {
        roomDetailsModal.classList.remove("show");
        showCheckoutModal(roomNumber);
      };
    }
  }, 300);

  roomDetailsModal.classList.add("show");
}

async function generateReport() {
  // Just call the enhanced report function in analytics.js
  if (typeof generateEnhancedReport === "function") {
    generateEnhancedReport();
  } else {
    console.error("Enhanced report generation function not found");
    showNotification("Error: Analytics module not loaded properly", "error");
  }
}

// Function to populate room dropdown
async function populateRoomDropdown() {
  const dropdown = document.getElementById("checkin-room-dropdown");
  if (!dropdown) {
    debugLog("Room dropdown not found");
    return;
  }

  try {
    // Get all room numbers. A hard timeout keeps a rare hung request (bad
    // wifi, a slow token-refresh retry in apiFetch) from leaving the
    // dropdown stuck on stale data indefinitely — showEnhancedCheckinModal
    // no longer waits on this call to show the modal, but this still
    // guards the dropdown/price fields refreshing themselves reasonably
    // promptly either way.
    const fetchOpts = (typeof AbortSignal !== "undefined" && AbortSignal.timeout)
      ? { signal: AbortSignal.timeout(8000) }
      : undefined;
    const response = await apiFetch("/get_room_numbers", fetchOpts);
    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const data = await response.json();
    if (data.success) {
      // Build the fresh list first, then swap it in one shot — clearing
      // immediately (before the fetch even started) used to leave the
      // dropdown visibly empty for however long the request took.
      dropdown.innerHTML = "";
      data.rooms.forEach((roomNumber) => {
        // Skip occupied rooms
        if (rooms[roomNumber] && rooms[roomNumber].status === "occupied") {
          return;
        }

        const option = document.createElement("option");
        option.value = roomNumber;
        option.textContent = roomNumber;
        dropdown.appendChild(option);
      });
    } else {
      debugLog("Failed to get room numbers: " + data.message);
    }
  } catch (error) {
    // Leave whatever the dropdown already had (e.g. the seeded room from
    // showEnhancedCheckinModal) rather than clearing it on failure.
    console.error("Error fetching room numbers:", error);
  }
}

// Update the showCheckinModal function to use the dropdown
function showCheckinModal(selectedRoomNumber) {
  if (!checkinModal) {
    debugLog("Check-in modal not found");
    return;
  }

  // Populate room dropdown first
  populateRoomDropdown().then(() => {
    // Set the selected room number
    const dropdown = document.getElementById("checkin-room-dropdown");
    if (dropdown) {
      // Find the option with the matching room number
      const option = Array.from(dropdown.options).find(
        (opt) => opt.value === selectedRoomNumber,
      );

      if (option) {
        dropdown.value = selectedRoomNumber;
      } else if (dropdown.options.length > 0) {
        // If the room isn't in the list (might be occupied), select the first available
        dropdown.selectedIndex = 0;
      }
      if (window.RoomPhotos) {
        RoomPhotos.renderStrip("checkin-room-photos", rooms[dropdown.value], dropdown.value);
      }
    }

    // Reset form fields
    const checkinForm = document.getElementById("checkin-form");
    if (checkinForm) {
      checkinForm.reset();
    }

    // Reset the check-in time row to "Now" each time the modal opens.
    // The hidden input stays empty until staff clicks the edit icon and
    // picks a different time — at which point we store "YYYY-MM-DD HH:MM".
    // An empty hidden input means "use server-side now()".
    const _ctHidden  = document.getElementById("checkin-time-input");
    const _ctDisplay = document.getElementById("checkin-time-display");
    if (_ctHidden)  _ctHidden.value = "";
    if (_ctDisplay) {
      const _n = new Date();
      const _pad = (x) => String(x).padStart(2, "0");
      _ctDisplay.textContent =
        `Now (${_pad(_n.getHours())}:${_pad(_n.getMinutes())})`;
      _ctDisplay.style.color = "#1a202c";
    }

    const paymentMethodInput = document.getElementById("payment-method");
    if (paymentMethodInput) {
      paymentMethodInput.value = "cash";
    }

    const photoPreviewContainer = document.getElementById(
      "photo-preview-container",
    );
    if (photoPreviewContainer) {
      photoPreviewContainer.style.display = "none";
    }

    const cameraContainer = document.getElementById("camera-container");
    if (cameraContainer) {
      cameraContainer.style.display = "none";
    }

    // Make sure cash is the default active payment method
    document.querySelectorAll(".payment-btn").forEach((btn) => {
      btn.classList.remove("active");
    });

    const cashBtn = document.querySelector('.payment-btn[data-payment="cash"]');
    if (cashBtn) {
      cashBtn.classList.add("active");
    }

    // Reset captured photo data
    capturedPhotoData = null;
    uploadedPhotoUrl = null;

    // Announce the open so customer-docs.js can wipe ALL returning-guest
    // state (last-stay card, flag alert, stored-doc preview, indicator,
    // _currentCheckinCustomer). Without this, reopening the modal showed
    // the previous guest's details until a new search overwrote them.
    document.dispatchEvent(new Event("checkinModalOpened"));

    checkinModal.classList.add("show");
  });
}

// ── Checkout: payment / refund section ───────────────────────────────────
// Design "A": no card. A small label line, then ONE row: amount ·
// Cash|Online · action. A refund shows the same row in amber, with an
// "or add payment" row under it. Element ids are load-bearing (addPayment,
// processRefund, _syncPaymentBtnsForRoom and settle-later-fix.js look them
// up), so keep them when restyling.
const _PAY_MODES = {
  pay: {
    title: "Add payment", verb: "Add", icon: "fa-plus", cls: "pay-strip--pay",
    amountId: "checkout-payment-amount", cashId: "checkout-cash-btn",
    onlineId: "checkout-online-btn", submitId: "add-payment-btn",
  },
  refund: {
    title: "Refund to guest", verb: "Refund", icon: "fa-undo",
    cls: "pay-strip--refund refund-container",
    amountId: "refund-amount-input", cashId: "refund-cash-btn",
    onlineId: "refund-online-btn", submitId: "process-refund-btn",
  },
};

function _payModeOf(submitId) {
  return submitId === "process-refund-btn" ? _PAY_MODES.refund : _PAY_MODES.pay;
}

function _payActionLabel(mode) {
  return `<i class="fas ${mode.icon}"></i> ${mode.verb}`;
}

function _payStripHTML(mode, { amount = "", max = null, hint = "", title = mode.title } = {}) {
  return `
    <div class="pay-strip ${mode.cls}">
      <div class="pay-strip-head">
        <span class="pay-strip-title">${title}</span>
        ${hint ? `<span class="pay-strip-hint">${hint}</span>` : ""}
      </div>
      <div class="pay-strip-row">
        <label class="pay-amount">
          <span class="pay-amount-cur">₹</span>
          <input type="number" inputmode="numeric" id="${mode.amountId}"
                 placeholder="0" min="1" ${max != null ? `max="${max}"` : ""} value="${amount}" />
        </label>
        <div class="pay-seg" role="group" aria-label="Payment method">
          <button type="button" class="payment-btn cash active" id="${mode.cashId}">
            <i class="fas fa-money-bill"></i> Cash
          </button>
          <button type="button" class="payment-btn online" id="${mode.onlineId}">
            <i class="fas fa-mobile-alt"></i> Online
          </button>
        </div>
        <button type="button" class="pay-submit ${mode.verb === "Refund" ? "pay-submit--refund" : ""}"
                id="${mode.submitId}">${_payActionLabel(mode)}</button>
      </div>
      <div class="pay-error" id="${mode.verb === "Refund" ? "refund-error-message" : "add-payment-error"}" style="display:none"></div>
    </div>`;
}

function _wirePayStrip(mode, onSubmit) {
  const cash = document.getElementById(mode.cashId);
  const online = document.getElementById(mode.onlineId);
  const amount = document.getElementById(mode.amountId);
  const submit = document.getElementById(mode.submitId);
  if (!cash || !online || !amount || !submit) return;
  const pick = (on, off) => () => {
    off.classList.remove("active");
    on.classList.add("active");
  };
  cash.addEventListener("click", pick(cash, online));
  online.addEventListener("click", pick(online, cash));
  amount.addEventListener("keydown", (e) => { if (e.key === "Enter") onSubmit(); });
  submit.addEventListener("click", onSubmit);
}

function _renderAddPayment(balance, { append = false, title } = {}) {
  const html = _payStripHTML(_PAY_MODES.pay, {
    amount: balance > 0 ? balance : "",
    hint: balance > 0 ? `Due ₹${balance}` : "",
    title,
  });
  if (append) paymentOrRefundSection.insertAdjacentHTML("beforeend", html);
  else paymentOrRefundSection.innerHTML = html;
  _wirePayStrip(_PAY_MODES.pay, () => {
    const cash = document.getElementById("checkout-cash-btn");
    addPayment(cash && cash.classList.contains("active") ? "cash" : "online");
  });
}

// Overpaid stay: refund row first (the expected action), then the same
// row again as "or add payment" for the rare money-in case.
function _renderRefund(refundAmount) {
  paymentOrRefundSection.innerHTML = _payStripHTML(_PAY_MODES.refund, {
    amount: refundAmount, max: refundAmount, hint: `Up to ₹${refundAmount}`,
  });
  _wirePayStrip(_PAY_MODES.refund, processRefund);

  const input = document.getElementById("refund-amount-input");
  const error = document.getElementById("refund-error-message");
  input.addEventListener("input", function () {
    const value = parseInt(this.value, 10) || 0;
    let msg = "";
    if (value <= 0) msg = "Enter an amount greater than 0";
    else if (value > refundAmount) msg = `Maximum refund is ₹${refundAmount}`;
    error.textContent = msg;
    error.style.display = msg ? "block" : "none";
  });

  _renderAddPayment(0, { append: true, title: "or add payment" });
}

function updatePaymentOrRefundUI(roomNumber) {
  if (!paymentOrRefundSection) {
    debugLog("Payment or refund section not found");
    return;
  }

  const roomInfo = rooms[roomNumber];
  const balance = roomInfo.balance;

  // MMT/OTA bookings: no payment to collect at hotel — settlement comes from OTA
  const isOtaGuest = roomInfo.guest && roomInfo.guest.payment === "ota";
  if (isOtaGuest) {
    paymentOrRefundSection.innerHTML = `
      <div class="pay-ota-note">
        <i class="fas fa-info-circle"></i>&nbsp;MMT Prepaid — Settlement will be received from MMT directly.
      </div>`;
    return;
  }

  if (balance >= 0) _renderAddPayment(balance);
  else _renderRefund(Math.abs(balance));

  // The section was just re-rendered from scratch, so freshly created
  // buttons must inherit this room's in-flight lock. Without this line the
  // optimistic apply() re-render handed the operator a live "Add" button
  // while the first write was still settling — the double-payment bug.
  _syncPaymentBtnsForRoom(roomNumber);
}

async function processRefund() {
  const roomNumber = _checkoutModalRoom();
  // Same per-room lock as addPayment: a refund is money out, so the
  // buttons stay frozen until the write settles, even across re-renders.
  if (!roomNumber || _pendingPaymentRooms.has(roomNumber)) return;
  _pendingPaymentRooms.add(roomNumber);
  _syncPaymentBtnsForRoom(roomNumber);
  try {

    // Get guest information for logging
    const guestName =
      document.getElementById("checkout-guest-name")?.textContent || "Unknown";

    // Get refund amount from input
    const refundAmountInput = document.getElementById("refund-amount-input");
    if (!refundAmountInput) {
      showNotification("Error: Refund amount input not found", "error");
      return;
    }

    // Parse and validate refund amount
    const refundAmount = parseInt(refundAmountInput.value) || 0;
    const maxRefundAmount = Math.abs(rooms[roomNumber].balance);

    // Validate the refund amount
    if (refundAmount <= 0) {
      showNotification(
        "Please enter a valid refund amount greater than 0",
        "error",
      );
      return;
    }

    if (refundAmount > maxRefundAmount) {
      showNotification(
        `Refund amount cannot exceed ₹${maxRefundAmount}`,
        "error",
      );
      return;
    }

    // Get refund method
    const refundMethod =
      document.querySelector(".refund-container .payment-btn.active")?.id ===
      "refund-cash-btn"
        ? "cash"
        : "online";


    // Clear any previous error messages
    const errorElement = document.getElementById("refund-error-message");
    if (errorElement) {
      errorElement.style.display = "none";
    }

    debugLog(
      `Processing refund of ₹${refundAmount} via ${refundMethod} for room ${roomNumber}`,
    );

    // Make API request with all necessary information
    const response = await apiFetch("/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        room: roomNumber,
        name: guestName, // Include guest name for proper logging
        payment_mode: refundMethod,
        amount: refundAmount,
        is_refund: true,
        process_refund: true,
        time: new Date().toTimeString().split(" ")[0].slice(0, 5), // Current time in HH:MM format
        date: new Date().toISOString().split("T")[0], // Current date in YYYY-MM-DD format
      }),
    });

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();

    if (result.success) {
      // Refund was successful
      debugLog(`Refund processed successfully: ${JSON.stringify(result)}`);

      // Patch local balance immediately (refund increases balance back toward 0)
      if (rooms[roomNumber]) {
        rooms[roomNumber].balance = (rooms[roomNumber].balance || 0) + refundAmount;
      }
      _payHistoryOptimistic(roomNumber, refundAmount, refundMethod, "manual_refund");
      debouncedFetchData(2000, roomNumber); // background sync + bust pay history cache

      // Update the checkout modal with new data
      updateCheckoutModal(roomNumber);

      // Show success notification
      showNotification(
        `Refund of ₹${refundAmount} processed successfully via ${refundMethod}!`,
        "success",
      );
    } else {
      // Show error from server
      if (errorElement) {
        errorElement.textContent =
          result.message || "Error processing refund. Please try again.";
        errorElement.style.display = "block";
      }

      showNotification(result.message || "Error processing refund", "error");
    }
  } catch (error) {
    console.error("Error processing refund:", error);

    // Show error in the form
    const errorElement = document.getElementById("refund-error-message");
    if (errorElement) {
      errorElement.textContent = `Error: ${error.message}`;
      errorElement.style.display = "block";
    }

    showNotification(`Error processing refund: ${error.message}`, "error");
  } finally {
    _pendingPaymentRooms.delete(roomNumber);
    _syncPaymentBtnsForRoom(_checkoutModalRoom());
  }
}

// ── Per-room pending-payment lock ───────────────────────────────────────────
// The checkout modal's payment buttons are SHARED DOM across every room.
// They must stay disabled while THAT room's payment write is in flight
// (double-post protection), but a different room opened in the meantime
// must get live buttons immediately — previously the buttons stayed frozen
// on "Processing…" until the previous room's write settled (~5s when the
// server was busy generating a bill). The lock is a per-room Set, and the
// shared buttons are re-synced from it whenever the modal points at a room.
const _pendingPaymentRooms = new Set();

function _checkoutModalRoom() {
  const el = document.getElementById("checkout-room-number");
  return el ? el.textContent.trim() : "";
}

function _syncPaymentBtnsForRoom(roomNumber) {
  const pending = _pendingPaymentRooms.has(roomNumber);
  const spinner = '<span class="loader" style="width: 14px; height: 14px;"></span>';
  ["checkout-cash-btn", "checkout-online-btn", "refund-cash-btn", "refund-online-btn"]
    .forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = pending;
    });
  ["add-payment-btn", "process-refund-btn"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.disabled = pending;
    el.innerHTML = pending ? spinner : _payActionLabel(_payModeOf(id));
  });
}

// Build the row /get_history would return for a payment made right now and
// drop it into the cached history (transaction-tracking.js::payHistoryInsert).
// `type` follows routes/rooms.py::checkout: a payment on a later calendar day
// than check-in is a renewal payment.
function _payHistoryOptimistic(roomNumber, amount, method, type) {
  if (typeof window.payHistoryInsert !== "function") return;
  const info = rooms[roomNumber] || {};
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  if (!type) {
    const ci = String(info.checkin_time || "").slice(0, 10);
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    type = ci && today > ci ? "renewal" : "payment";
  }
  const me = window.CibaraAuth && window.CibaraAuth.currentUser && window.CibaraAuth.currentUser();
  window.payHistoryInsert(roomNumber, {
    room: String(roomNumber),
    name: (info.guest && info.guest.name) || "",
    amount: amount,
    method: method,
    type: type,
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    createdBy: me ? me.userId : undefined,
  });
}

async function addPayment(mode) {
  try {
    const roomNumberElement = document.getElementById("checkout-room-number");
    const roomNumber = roomNumberElement.textContent;
    const amountInput = document.getElementById("checkout-payment-amount");

    if (!amountInput) {
      showNotification("Error: Payment amount field not found", "error");
      return;
    }

    const amount = parseInt(amountInput.value);

    if (!amount || amount <= 0) {
      showNotification("Please enter a valid amount", "error");
      return;
    }

    // Lock the payment buttons for THIS room only. If the operator opens
    // another room's checkout while this write is settling, that room's
    // updateCheckoutModal() re-syncs the shared buttons to ITS (unlocked)
    // state, so back-to-back checkouts never wait on each other.
    if (_pendingPaymentRooms.has(roomNumber)) return; // already in flight
    _pendingPaymentRooms.add(roomNumber);
    _syncPaymentBtnsForRoom(roomNumber);

    // ── Capture balance NOW, before the async API call ─────────────────────
    // Firestore onSnapshot (WebSocket) can fire and update rooms[room].balance
    // to the server's new value *before* the HTTP response arrives.  If we
    // read rooms[room].balance after the response we'd be subtracting `amount`
    // from an already-updated balance, producing a spurious negative (refund).
    const balanceBeforePayment = (rooms[roomNumber] && rooms[roomNumber].balance != null)
      ? rooms[roomNumber].balance
      : 0;
    // ────────────────────────────────────────────────────────────────────────

    // Settle helper. For money-in, THIS room stays locked until the
    // background write settles so a double-click can't post the same
    // payment twice. The shared buttons are then re-synced to whichever
    // room the modal is showing NOW (it may have moved on to another room
    // whose state must not be clobbered).
    const _reenablePaymentBtns = () => {
      _pendingPaymentRooms.delete(roomNumber);
      _syncPaymentBtnsForRoom(_checkoutModalRoom());
    };

    // Defensive fallback: if optimistic.js failed to load, use the old flow.
    if (typeof window.optimisticWrite !== "function") {
      try {
        const response = await apiFetch("/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ room: roomNumber, payment_mode: mode, amount: amount, is_refund: false }),
        });
        if (!response.ok) throw new Error(`Server responded with status: ${response.status}`);
        const result = await response.json();
        if (result.success) {
          if (rooms[roomNumber]) rooms[roomNumber].balance = balanceBeforePayment - amount;
          debouncedFetchData(2000, roomNumber);
          updateCheckoutModal(roomNumber);
          showNotification(result.message || `Payment of ₹${amount} added successfully`, "success");
        } else {
          showNotification(result.message || "Error adding payment", "error");
        }
      } catch (error) {
        console.error("Error adding payment:", error);
        showNotification(`Error adding payment: ${error.message}`, "error");
      } finally {
        _reenablePaymentBtns();
      }
      return;
    }

    // ── Optimistic path: reduce balance + update modal NOW, persist in bg ──
    window.optimisticWrite({
      key: roomNumber,
      label: "payment",
      apply() {
        // balanceBeforePayment is the pre-request snapshot (race-condition safe).
        const snap = { balance: balanceBeforePayment };
        if (rooms[roomNumber]) {
          rooms[roomNumber].balance = balanceBeforePayment - amount;
        }
        // The new row goes into the Payment History cache before the modal
        // repaints, so it is on screen with the rest of the list, not after
        // a spinner and a round trip. Mirrors the server's row shape; the
        // listener replaces it with the stored copy a moment later.
        _payHistoryOptimistic(roomNumber, amount, mode);
        updateCheckoutModal(roomNumber);
        showNotification(`Payment of ₹${amount} added`, "success");
        return snap;
      },
      rollback(snap) {
        if (rooms[roomNumber]) {
          rooms[roomNumber].balance = snap.balance;
        }
        if (typeof window.prefetchPayHistory === "function") window.prefetchPayHistory(roomNumber);
        updateCheckoutModal(roomNumber);
      },
      request(opId) {
        return apiFetch("/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            room: roomNumber, payment_mode: mode, amount: amount,
            is_refund: false, op_id: opId,
          }),
        });
      },
      onSuccess() {
        debouncedFetchData(2000, roomNumber); // authoritative background re-sync
      },
    }).then(_reenablePaymentBtns, _reenablePaymentBtns);
  } catch (error) {
    console.error("Error adding payment:", error);
    showNotification(`Error adding payment: ${error.message}`, "error");
    // A synchronous throw means no write is in flight for the shown room —
    // clear any lock it holds and restore the buttons.
    _pendingPaymentRooms.delete(_checkoutModalRoom());
    _syncPaymentBtnsForRoom(_checkoutModalRoom());
  }
}

// Upload photo to server
async function uploadPhoto(file) {
  try {
    const formData = new FormData();
    formData.append("photo", file);

    const response = await apiFetch("/upload_photo", {
      method: "POST",
      body: formData,
    });

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();
    if (result.success) {
      uploadedPhotoUrl = result.path;
    } else {
      showNotification(result.message || "Error uploading photo", "error");
    }
  } catch (error) {
    console.error("Error uploading photo:", error);
    showNotification(`Error uploading photo: ${error.message}`, "error");
  }
}

function updateServiceTotalPrice() {
  const priceInput = document.getElementById("service-price");
  const quantityInput = document.getElementById("service-quantity");
  const totalPriceElement = document.getElementById("service-total-price");

  if (priceInput && quantityInput && totalPriceElement) {
    const price = parseInt(priceInput.value) || 0;
    const quantity = parseInt(quantityInput.value) || 1;
    const totalPrice = price * quantity;

    totalPriceElement.textContent = `₹${totalPrice}`;
  }
}

// ── Room → category source of truth ──────────────────────────────────────────
// Canonical mapping used by BOTH calculatePrice() and getRoomCategory().
// Adding or moving a room only requires editing this one map.
//
// Notes on AC handling:
//   • 200–206 are returned here as base category "premium". The AC-aware
//     variant ("premium-ac") is computed at call-time by
//     getRoomCategoryWithAC(roomNumber, isAC). This keeps the source of
//     truth simple and prevents "Premium AC Room" labels from being
//     applied to non-AC stays.
//   • Rooms not in this map (e.g., 6–12, 21, 22 — not part of the
//     property's published room list) fall back to category "other" /
//     label "Other" / fallback price.
const _ROOM_CATEGORY_MAP = (function () {
  const m = new Map();
  // First-floor: Single Non-Attach (1, 2, 3, 4, 5, 13–20)
  [1, 2, 3, 4, 5].forEach((n) => m.set(String(n), "single-non-attach"));
  for (let n = 13; n <= 20; n++) m.set(String(n), "single-non-attach");
  // First-floor: Double Non-Attach (23–27)
  for (let n = 23; n <= 27; n++) m.set(String(n), "double-non-attach");
  // Second-floor: Premium (200–206 — AC toggle elsewhere)
  for (let n = 200; n <= 206; n++) m.set(String(n), "premium");
  // Second-floor: Regular (207, 208–211, 215, 220–222)
  m.set("207", "regular");
  for (let n = 208; n <= 211; n++) m.set(String(n), "regular");
  m.set("215", "regular");
  for (let n = 220; n <= 222; n++) m.set(String(n), "regular");
  // Second-floor: Deluxe (223–227)
  for (let n = 223; n <= 227; n++) m.set(String(n), "deluxe");
  // Second-floor: Single Attach (212–214, 216–219)
  for (let n = 212; n <= 214; n++) m.set(String(n), "single-attach");
  for (let n = 216; n <= 219; n++) m.set(String(n), "single-attach");
  // Party Hall (228)
  m.set("228", "party-hall");
  return m;
})();

const _CATEGORY_LABELS = {
  "single-non-attach": "Single Non-Attach",
  "double-non-attach": "Double Non-Attach",
  "premium":           "Premium Room",
  "premium-ac":        "Premium AC Room",
  "regular":           "Regular Room",
  "deluxe":            "Deluxe Room",
  "single-attach":     "Single Attach",
  "party-hall":        "Party Hall",
  "other":             "Other",
};

// Display order used by analytics (left-to-right when not sorted by value).
const _CATEGORY_DISPLAY_ORDER = [
  "premium",
  "premium-ac",
  "regular",
  "deluxe",
  "single-attach",
  "single-non-attach",
  "double-non-attach",
  "party-hall",
];

// Room pricing configuration
const roomPricing = {
  // Compute the per-night base price for a room + guest count.
  // The AC surcharge (+₹600 for premium with AC toggle on) is layered on
  // separately by updateRoomPrice() — this function returns the non-AC base.
  calculatePrice: function (roomNumber, guestCount) {
    const key    = String(roomNumber);
    const guests = parseInt(guestCount) || 1;
    const cat    = _ROOM_CATEGORY_MAP.get(key) || "other";

    switch (cat) {
      case "single-non-attach":
        // 1, 2, 3, 4, 5, 13–20: ₹250 (single-occupancy rooms)
        return 250;
      case "double-non-attach":
        // 23–27: ₹350 for 1 guest, ₹500 for 2+
        return guests === 1 ? 350 : 500;
      case "premium":
        // 200–206: ₹1200 base for 2 guests, +₹300 per extra guest.
        // AC surcharge applied later by updateRoomPrice when toggle is on.
        return 1200 + Math.max(0, guests - 2) * 300;
      case "regular":
        // 207, 208–211, 215, 220–222: ₹450 for 1 guest, ₹700 for 2 guests,
        // +₹300 per extra guest beyond 2. (207 was previously priced as
        // Premium, and 220–222 as "Regular+" — both now plain Regular.)
        return guests === 1 ? 450 : 700 + Math.max(0, guests - 2) * 300;
      case "deluxe":
        // 223–227: ₹900 base for 2 guests, +₹300 per extra guest.
        return 900 + Math.max(0, guests - 2) * 300;
      case "single-attach":
        // 212–214, 216–219: ₹450 for 1, ₹700 for 2+ (no per-guest extra).
        return guests === 1 ? 450 : 700;
      case "party-hall":
      case "other":
      default:
        // Party hall (228) and any out-of-list room — keep prior default.
        return 500;
    }
  },

  // Return the BASE category (no AC awareness). Used by the check-in
  // form badge and other UI surfaces. For an AC-aware variant (used by
  // the analytics revenue-by-room-type chart), call
  // getRoomCategoryWithAC(roomNumber, isAC) instead.
  getRoomCategory: function (roomNumber) {
    const key = String(roomNumber);
    const cat = _ROOM_CATEGORY_MAP.get(key) || "other";
    return {
      category: cat,
      label:    _CATEGORY_LABELS[cat] || _CATEGORY_LABELS["other"],
      analytics: { type: cat },
    };
  },

  // AC-aware variant. Returns "premium-ac" only when the room is in the
  // premium range AND the guest's isAC flag is true. Anywhere else it
  // delegates to getRoomCategory().
  getRoomCategoryWithAC: function (roomNumber, isAC) {
    const base = this.getRoomCategory(roomNumber);
    if (base.category === "premium" && isAC) {
      return {
        category: "premium-ac",
        label:    _CATEGORY_LABELS["premium-ac"],
        analytics: { type: "premium-ac", isAC: true },
      };
    }
    return base;
  },

  // Expose the canonical display order so analytics can render bars in a
  // consistent left-to-right sequence when not sorted by value.
  CATEGORY_DISPLAY_ORDER: _CATEGORY_DISPLAY_ORDER,
  CATEGORY_LABELS:        _CATEGORY_LABELS,
};

// Initialize enhanced check-in form functionality
function initEnhancedCheckinForm() {
  const roomDropdown = document.getElementById("checkin-room-dropdown");
  const guestCountInput = document.getElementById("guest-count");
  const roomPriceInput = document.getElementById("room-price");
  const amountPaidInput = document.getElementById("amount-paid");
  const roomCategoryIndicator = document.getElementById("room-category");
  const acToggleContainer = document.getElementById("ac-toggle-container");
  const acToggle = document.getElementById("ac-toggle");

  // Handle room selection change
  if (roomDropdown) {
    roomDropdown.addEventListener("change", updateRoomInfo);
  }

  // Handle guest count change
  if (guestCountInput) {
    guestCountInput.addEventListener("change", updateRoomPrice);
    guestCountInput.addEventListener("input", updateRoomPrice);
  }

  // Handle AC toggle change
  if (acToggle) {
    acToggle.addEventListener("change", updateRoomPrice);
  }

  // Track when the user manually edits amount-paid or room-price
  // so auto-fill does not silently overwrite their values.
  if (amountPaidInput) {
    amountPaidInput.addEventListener("input", () => {
      amountPaidInput.dataset.userEdited = "true";
    });
  }
  if (roomPriceInput) {
    roomPriceInput.addEventListener("input", () => {
      // When price changes manually, also reset the amount to match
      // unless the user has already set a custom amount.
      if (amountPaidInput && amountPaidInput.dataset.userEdited !== "true") {
        amountPaidInput.value = roomPriceInput.value || 0;
      }
    });
  }

  // Update price when the form is first loaded
  function updateRoomInfo() {
    const selectedRoom = roomDropdown.value;

    // Update room category indicator
    if (roomCategoryIndicator && selectedRoom) {
      const category = roomPricing.getRoomCategory(selectedRoom);
      roomCategoryIndicator.textContent = category.label;
      roomCategoryIndicator.className =
        "room-category-indicator room-category-" + category.category;

      // Show AC toggle for premium rooms (200-206). 207 is now categorized
      // as Regular and uses the regular pricing bracket — no AC option.
      // This matches the room card AC indicator, the mid-stay "Add AC"
      // button, and the transfer-modal AC toggle (all already 200-206).
      if (acToggleContainer) {
        if (
          ["200", "201", "202", "203", "204", "205", "206"].includes(
            selectedRoom,
          )
        ) {
          acToggleContainer.style.display = "block";
          if (acToggle) {
            acToggle.checked = false; // AC toggle OFF by default

            // Update the room category label to "Premium Room" when AC is off by default
            if (roomCategoryIndicator) {
              roomCategoryIndicator.textContent = "Premium Room";
              roomCategoryIndicator.className =
                "room-category-indicator room-category-premium";
            }
          }
        } else {
          acToggleContainer.style.display = "none";
        }
      }

      // Store category data for analytics
      if (roomDropdown.dataset) {
        roomDropdown.dataset.roomCategory = category.analytics.type;
        roomDropdown.dataset.isAc = category.analytics.isAC || false;
      }

      // Set default guest count based on room number
      if (guestCountInput) {
        // Set default to 2 guests for specified rooms (double occupancy)
        if (
          (selectedRoom >= 200 && selectedRoom <= 211) ||
          selectedRoom == 215 ||
          (selectedRoom >= 223 && selectedRoom <= 227) ||
          (selectedRoom >= 23 && selectedRoom <= 27)
        ) {
          guestCountInput.value = 2;
        } else {
          // Default to 1 guest for other rooms
          guestCountInput.value = 1;
        }
      }
    }

    updateRoomPrice();
  }

  // Calculate and update room price based on room number and guest count
  function updateRoomPrice() {
    if (!roomDropdown || !guestCountInput || !roomPriceInput) return;

    const selectedRoom = roomDropdown.value;
    const guestCount = parseInt(guestCountInput.value) || 1;

    if (selectedRoom) {
      let price = roomPricing.calculatePrice(selectedRoom, guestCount);

      // For premium rooms (200-207)
      if (
        ["200", "201", "202", "203", "204", "205", "206", "207"].includes(
          selectedRoom,
        )
      ) {
        // Apply price adjustment based on AC toggle
        if (acToggle && acToggle.checked) {
          // Add 600 if AC is turned ON (1200 + 600 = 1800)
          price += 600;

          // Update the room category label to "Premium AC Room" when AC is on
          if (roomCategoryIndicator) {
            roomCategoryIndicator.textContent = "Premium AC Room";
            roomCategoryIndicator.className =
              "room-category-indicator room-category-premium-ac";
          }
        } else if (acToggle && !acToggle.checked) {
          // Keep base price (1200) when AC is off

          // Update the room category label to "Premium Room" when AC is off
          if (roomCategoryIndicator) {
            roomCategoryIndicator.textContent = "Premium Room";
            roomCategoryIndicator.className =
              "room-category-indicator room-category-premium";
          }
        }
      }

      roomPriceInput.value = price;

      // Update amount paid based on current payment method,
      // but only if the user has not manually changed the amount field.
      if (amountPaidInput) {
        const paymentMethodInput = document.getElementById("payment-method");
        const currentPaymentMethod = paymentMethodInput
          ? paymentMethodInput.value
          : "cash";
        const userEdited = amountPaidInput.dataset.userEdited === "true";

        if (currentPaymentMethod === "balance") {
          // Always keep amount as 0 for Pay Later
          amountPaidInput.value = 0;
        } else if (!userEdited) {
          // Only auto-fill if user hasn't typed a custom amount
          amountPaidInput.value = price;
        }
      }
    }
  }

  // Call this when the form is first opened
  document.addEventListener("checkinModalOpened", updateRoomInfo);
}

// Function to trigger when check-in modal is shown
function showEnhancedCheckinModal(roomNumber) {
  if (!checkinModal) {
    console.log("Check-in modal not found");
    return;
  }

  // Everything below that DOESN'T depend on the fetched room list runs
  // synchronously and the modal is shown immediately — it used to wait on
  // populateRoomDropdown()'s /get_room_numbers fetch before showing
  // anything at all, so a slow connection (or apiFetch's 401 token-refresh
  // retry, which alone adds a network round trip + a deliberate 250ms
  // delay) made the modal appear to "not open" or open late. The room
  // dropdown/price fields still refresh, just in the background below.

  // Reset form fields
  const checkinForm = document.getElementById("checkin-form");
  if (checkinForm) {
    checkinForm.reset();
  }

  // form.reset() only restores real <input>/<select> controls to their
  // HTML default value — #checkin-time-input (hidden) IS one of those, so
  // it's correctly cleared back to "" above. But #checkin-time-display is a
  // plain <span> the "Edit check-in time" click handler overwrites with
  // "HH:MM" (and an orange color) once a custom time is picked; reset()
  // never touches it. Without this, that stale time+color from the last
  // room checked in kept showing on every subsequent room's check-in modal
  // even though the actual value being submitted was already back to "now".
  const checkinTimeDisplayReset = document.getElementById("checkin-time-display");
  if (checkinTimeDisplayReset) {
    checkinTimeDisplayReset.textContent = "Now";
    checkinTimeDisplayReset.style.color = "#4a5568";
  }

  // Reset photo elements
  const photoPreviewContainer = document.getElementById(
    "photo-preview-container",
  );
  if (photoPreviewContainer) {
    photoPreviewContainer.style.display = "none";
  }

  const cameraContainer = document.getElementById("camera-container");
  if (cameraContainer) {
    cameraContainer.style.display = "none";
  }

  // Reset captured photo data
  capturedPhotoData = null;
  uploadedPhotoUrl = null;

  // Make sure cash is the default active payment method
  document.querySelectorAll(".payment-btn").forEach((btn) => {
    btn.classList.remove("active");
  });

  const cashBtn = document.querySelector('.payment-btn[data-payment="cash"]');
  if (cashBtn) {
    cashBtn.classList.add("active");
  }

  const paymentMethodInput = document.getElementById("payment-method");
  if (paymentMethodInput) {
    paymentMethodInput.value = "cash";
  }

  // Reset user-edited flags so auto-fill works fresh on each modal open
  const amountPaidInputReset = document.getElementById("amount-paid");
  if (amountPaidInputReset) {
    amountPaidInputReset.dataset.userEdited = "false";
  }
  const roomPriceInputReset = document.getElementById("room-price");
  if (roomPriceInputReset) {
    roomPriceInputReset.dataset.userEdited = "false";
  }

  // The dropdown is the same <select> reused across every open. If it
  // already has options from a previous visit, select this room right now
  // and run the price/category calc immediately. populateRoomDropdown()
  // clears and rebuilds it from scratch, so if it's currently empty (very
  // first open), seed it with just the room being checked in first — that
  // way the control is never visibly blank while the background fetch is
  // still in flight, it just gains the rest of the room list a moment later.
  const dropdownNow = document.getElementById("checkin-room-dropdown");
  if (dropdownNow) {
    if (dropdownNow.options.length === 0) {
      const seedOption = document.createElement("option");
      seedOption.value = roomNumber;
      seedOption.textContent = roomNumber;
      dropdownNow.appendChild(seedOption);
    }
    const optionNow = Array.from(dropdownNow.options).find(
      (opt) => opt.value === roomNumber,
    );
    if (optionNow) {
      dropdownNow.value = roomNumber;
    } else if (dropdownNow.options.length > 0) {
      dropdownNow.selectedIndex = 0;
    }
    document.dispatchEvent(new Event("checkinModalOpened"));
  }

  // Show the modal right away — nothing above waited on the network.
  checkinModal.classList.add("show");

  // Refresh the room dropdown in the background (picks up any status
  // changes since it was last loaded) and re-sync the selection once it's
  // done. If this is the very first open (dropdown was empty above), this
  // is also what fills in the price/category fields for the first time.
  populateRoomDropdown().then(() => {
    const dropdown = document.getElementById("checkin-room-dropdown");
    if (dropdown) {
      const option = Array.from(dropdown.options).find(
        (opt) => opt.value === roomNumber,
      );

      if (option) {
        dropdown.value = roomNumber;
      } else if (dropdown.options.length > 0) {
        // If the room isn't in the list (might be occupied), select the first available
        dropdown.selectedIndex = 0;
      }
    }

    document.dispatchEvent(new Event("checkinModalOpened"));
  });
}

// Initialize collapsible stats functionality
function initCollapsibleStats() {
  const statsToggle = document.getElementById("stats-toggle");
  const statsContainer = document.getElementById("stats-container");

  if (!statsToggle || !statsContainer) {
    console.log("Stats toggle elements not found");
    return;
  }

  // Add click event to toggle stats visibility
  statsToggle.addEventListener("click", function () {
    // Toggle active class on the button
    this.classList.toggle("active");

    // Toggle hidden class on the stats container
    statsContainer.classList.toggle("hidden");

    // Save state to localStorage
    const isVisible = !statsContainer.classList.contains("hidden");
    localStorage.setItem("statsVisible", isVisible ? "true" : "false");
  });
}

// Function to restore stats visibility from localStorage
function restoreStatsVisibility() {
  const statsToggle = document.getElementById("stats-toggle");
  const statsContainer = document.getElementById("stats-container");

  if (!statsToggle || !statsContainer) return;

  // Get saved preference (default to hidden if not set)
  const isVisible = localStorage.getItem("statsVisible") === "true";

  if (isVisible) {
    statsToggle.classList.add("active");
    statsContainer.classList.remove("hidden");
  } else {
    statsToggle.classList.remove("active");
    statsContainer.classList.add("hidden");
  }
}

// Update stats toggle badge to show important information
function updateStatsToggleBadge() {
  const statsToggle = document.getElementById("stats-toggle");
  const statsContainer = document.getElementById("stats-container");

  if (
    !statsToggle ||
    !statsContainer ||
    !statsContainer.classList.contains("hidden")
  ) {
    return; // Only add badge when stats are hidden
  }

  let renewalsDue = 0;

  // Count rooms due for renewal
  Object.values(rooms).forEach((room) => {
    if (room.status === "occupied") {
      const renewalStatus = getRoomRenewalStatus(room);
      if (renewalStatus.canRenew) {
        renewalsDue++;
      }
    }
  });
}

function displayDailyStatistics() {
  const today = new Date().toISOString().split("T")[0];
  const todayCount = dailyCounters[today] || 0;

  console.log(`Today's fresh check-ins: ${todayCount}`);

  // You can add this to your dashboard if needed
  const statsElement = document.getElementById("daily-checkin-count");
  if (statsElement) {
    statsElement.textContent = todayCount;
  }
}

// ── Manager Access Modal — REPLACED BY ROLE-BASED ACCESS ─────────────────────
// The legacy "ask for the manager password" modal has been replaced by RBAC.
// openMgrAccessModal(...) is kept as a compatibility shim so we don't have to
// touch every call site at once: it now consults the user's role via
// window.CibaraAuth.userCan(...) and either runs the callback immediately
// (admin / authorised user) or shows a toast saying access is denied.
//
// Each call site passes a `permKey` as the 5th arg when migrated. Until then
// we infer the permission from the title (best-effort fallback) so the app
// still functions during the migration window.
let reportPasswordVerified = true;     // legacy flag — always true; gating is by role now
let _mgrAccessCallback = null;         // unused; kept so other files don't NPE

const _LEGACY_TITLE_TO_PERM = {
  "Reports Access":     "analytics.view",
  "Settings Access":    "settings.view",
  "Discount Access":    "discount.apply",
  "Discount Approval":  "discount.apply",
  "Revert Checkout":    "booking.revert",
  "Edit Payment":       "payment.edit",
  "Edit Bill":          "payment.edit",
  "Laundry Prices":     "laundry.price.edit",
  "Settle Later":       "settle_later.use",
  "Transactions":       "transaction.history.full",
};

function _resolvePerm(title, explicitPerm) {
  if (explicitPerm) return explicitPerm;
  // Best-effort match — falls back to admin-only "*" via "user.manage"
  // (a perm that only admin has) so non-admins are denied by default.
  return _LEGACY_TITLE_TO_PERM[title] || "user.manage";
}

function _accessDeniedToast(actionLabel) {
  // Lightweight inline toast — avoids a hard dependency on toast.js
  try {
    if (window.showToast) {
      window.showToast(
        `Access denied${actionLabel ? " — " + actionLabel : ""}. ` +
        `Your role is not permitted to perform this action.`,
        "error",
      );
      return;
    }
  } catch (_) { /* fall through */ }
  alert(`Access denied. You do not have permission to perform this action.`);
}

/**
 * Compatibility shim. Old call:
 *    openMgrAccessModal(title, sub, icon, onSuccess)
 * New (preferred) call:
 *    openMgrAccessModal(title, sub, icon, onSuccess, permKey)
 *
 * Behaviour: if userCan(perm), run onSuccess() immediately; otherwise show
 * an "access denied" toast.
 */
function openMgrAccessModal(title, sub, icon, onSuccess, permKey) {
  const auth = window.CibaraAuth;
  const perm = _resolvePerm(title, permKey);

  if (!auth || !auth.currentUser()) {
    // Not signed in yet — bounce to login. Should be rare because auth.js
    // already redirects unauthenticated users.
    window.location.replace("/login");
    return;
  }

  if (auth.userCan(perm)) {
    if (typeof onSuccess === "function") onSuccess();
    return;
  }

  _accessDeniedToast(title);
}

// Old modal close / submit handlers — neutered. Buttons that called them
// are deleted from the DOM by the role-gating pass; these keep any inline
// onclick="submitMgrAccessPassword()" from throwing if it slips through.
function closeMgrAccessModal() { /* no-op */ }
function submitMgrAccessPassword() { /* no-op */ }

// ── Settings Modal ─────────────────────────────────────────────────────────────
// All button wiring is done via inline onclick in HTML — these are pure logic functions.

function openSettingsModal() {
  // Ask for manager password before opening settings
  openMgrAccessModal(
    "Settings Access",
    "Enter the manager password to open Settings.",
    "fa-cog",
    function () {
      const modal = document.getElementById("settings-modal");
      if (modal) modal.classList.add("show");
      // Refresh toggle state every time the modal opens — covers the case
      // where the flag was changed on another device.
      loadBillingConfig();
      loadUIConfig();
      loadWebConfig();
    }
  );
}

// ── Bill-generation toggle ────────────────────────────────────────────────────
// The Settings modal exposes a single boolean: always_generate_bill.
//   ON  → every stay generates a bill regardless of payment mode.
//   OFF → entirely-cash stays (room + every service paid in cash) skip the bill.
// State lives on the server (settings/billing_config). We always read from the
// server when the modal opens so multiple devices stay consistent.

let _billGenState = false;   // last known always_generate_bill (server truth)

function _setBillGenToggleUI(enabled) {
  _billGenState = !!enabled;
  const toggle = document.getElementById("settings-billgen-toggle");
  const slider = document.getElementById("settings-billgen-slider");
  const knob   = document.getElementById("settings-billgen-knob");
  const sub    = document.getElementById("settings-billgen-sub");
  if (toggle) toggle.checked = !!enabled;
  if (slider) slider.style.background = enabled ? "var(--primary)" : "#cbd5e1";
  if (knob)   knob.style.transform   = enabled ? "translateX(20px)" : "translateX(0)";
  if (sub) {
    // Incognito force-enables bill generation on the server regardless of
    // this flag — say so instead of showing a misleading "skip" caption.
    const incognitoOn = !!(typeof _uiConfigState === "object" &&
                           _uiConfigState && _uiConfigState.incognito_mode);
    if (incognitoOn && !enabled) {
      sub.textContent =
        "Forced ON while Incognito is enabled";
    } else {
      sub.textContent = enabled
        ? "Every stay gets a bill, cash or online"
        : "Entirely-cash stays skip the bill";
    }
  }
}

async function loadBillingConfig() {
  // Show a neutral "loading" state while we fetch, but don't disable the
  // toggle — if the user clicks during the fetch we just overwrite below.
  const sub = document.getElementById("settings-billgen-sub");
  if (sub) sub.textContent = "Loading…";
  try {
    const res = await apiFetch("/settings/billing_config");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Failed to load");
    _setBillGenToggleUI(!!(data.config && data.config.always_generate_bill));
  } catch (err) {
    console.warn("[billing_config] load failed:", err);
    if (sub) sub.textContent = "Could not load — tap to retry";
    // Leave the toggle unchecked as a safe default; user can flip to retry.
    const toggle = document.getElementById("settings-billgen-toggle");
    if (toggle) toggle.checked = false;
  }
}

async function toggleAlwaysGenerateBill(inputEl) {
  // Optimistic UI: paint the new state immediately, then POST. If the POST
  // fails, revert and show a notification.
  const desired = !!(inputEl && inputEl.checked);
  _setBillGenToggleUI(desired);

  // Guard against rapid toggling — disable until the round-trip resolves.
  if (inputEl) inputEl.disabled = true;
  try {
    const res = await apiFetch("/settings/billing_config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ always_generate_bill: desired }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Save failed");
    // Re-paint from the server's authoritative response in case the server
    // coerced or sanitised anything.
    _setBillGenToggleUI(!!(data.config && data.config.always_generate_bill));
    if (typeof showNotification === "function") {
      showNotification(
        desired ? "Bills will be generated for all stays."
                : "Bills will be skipped for entirely-cash stays.",
        "success",
      );
    }
  } catch (err) {
    console.error("[billing_config] save failed:", err);
    // Revert UI to the previous (server-side) state.
    _setBillGenToggleUI(!desired);
    if (typeof showNotification === "function") {
      showNotification(
        "Could not save setting: " + (err.message || "network error"),
        "error",
      );
    } else {
      alert("Could not save setting: " + (err.message || "network error"));
    }
  } finally {
    if (inputEl) inputEl.disabled = false;
  }
}

// ── UI config (tab visibility) ────────────────────────────────────────────────
// Currently one flag: hide_register_tab. State lives in settings/ui_config and
// propagates via a Firestore onSnapshot listener in google_sync.js, which
// dispatches a `cibaraUIConfigChanged` event picked up here.
//
// The first paint already has the correct visibility (Jinja-rendered from
// app.py). applyUIConfig() is called once on init for symmetry — it's a no-op
// when the DOM is already in the right state.

function _setHideRegisterToggleUI(enabled) {
  const toggle = document.getElementById("settings-hidereg-toggle");
  const slider = document.getElementById("settings-hidereg-slider");
  const knob   = document.getElementById("settings-hidereg-knob");
  const sub    = document.getElementById("settings-hidereg-sub");
  if (toggle) toggle.checked = !!enabled;
  if (slider) slider.style.background = enabled ? "var(--primary)" : "#cbd5e1";
  if (knob)   knob.style.transform   = enabled ? "translateX(20px)" : "translateX(0)";
  if (sub) {
    sub.textContent = enabled
      ? "Register tab is hidden on all devices"
      : "Register tab is visible";
  }
}

// Paint the Incognito toggle (single master switch) inside Settings.
function _setIncognitoToggleUI(enabled) {
  const toggle = document.getElementById("settings-incognito-toggle");
  const slider = document.getElementById("settings-incognito-slider");
  const knob   = document.getElementById("settings-incognito-knob");
  const sub    = document.getElementById("settings-incognito-sub");
  if (toggle) toggle.checked = !!enabled;
  if (slider) slider.style.background = enabled ? "var(--primary)" : "#cbd5e1";
  if (knob)   knob.style.transform   = enabled ? "translateX(20px)" : "translateX(0)";
  if (sub) {
    sub.textContent = enabled
      ? "Transactions & Register hidden · every stay billed · price locked"
      : "Off — standard mode";
  }
}

// Persistent merged view of the UI config. applyUIConfig() is called both with
// full server configs and with partial objects (e.g. { incognito_mode: true }
// from a toggle handler). Merging into one object means effective visibility is
// always computed from the complete picture, so a partial call never silently
// clears an unrelated flag. Seeded with defaults; the server-rendered
// window.__initialUIConfig is merged in by the initial applyUIConfig() call.
let _uiConfigState = { hide_register_tab: false, incognito_mode: false, inspection_photos: true, cleaning_photos: false };

// Apply the UI config to the DOM. Idempotent. Incognito is a superset: it hides
// the Register AND Transactions tabs plus the bill "Edit Price" button (the last
// via a body class consumed by CSS). If the user is sitting on a tab that just
// became hidden — e.g. another device flipped the toggle — we bounce them to
// Rooms so they aren't stuck on a hidden tab.
function applyUIConfig(cfg) {
  Object.assign(_uiConfigState, cfg || {});

  const incognito = !!_uiConfigState.incognito_mode;
  const hideReg   = !!_uiConfigState.hide_register_tab || incognito;
  const hideTxn   = incognito;

  const regNav = document.getElementById("nav-item-register");
  if (regNav) regNav.style.display = hideReg ? "none" : "";
  const txnNav = document.getElementById("nav-item-transactions");
  if (txnNav) txnNav.style.display = hideTxn ? "none" : "";

  // Edit-Price visibility is CSS-driven (body.incognito-mode) so it applies to
  // the bill modal whether it's already rendered or built later, and to reprints.
  if (document.body) document.body.classList.toggle("incognito-mode", incognito);

  // Hide the Settings gear directly here too — not only via the
  // body.incognito-mode stylesheet rule — so it disappears reliably even if
  // style.css is served stale from cache. Mirrors the direct nav-tab hiding
  // above. opacity:0 (not display:none) keeps its spot clickable for the
  // triple-tap that reopens Settings while incognito.
  const gearBtn = document.getElementById("profile-menu-settings");
  if (gearBtn) {
    gearBtn.style.opacity = incognito ? "0" : "";
    gearBtn.style.cursor  = incognito ? "default" : "pointer";
  }

  // Bounce off a now-hidden tab → Rooms. Reuses the normal tab-switch wiring by
  // synthesising a click on the Rooms nav (active/hidden classes, etc.).
  const bounceToRooms = () => {
    const roomsNav = document.querySelector('.nav-item[data-tab="rooms"]');
    if (roomsNav) {
      roomsNav.click();
    } else {
      document.querySelectorAll(".tab-content").forEach((c) =>
        c.classList.add("hidden"),
      );
      const roomsTab = document.getElementById("rooms-tab");
      if (roomsTab) roomsTab.classList.remove("hidden");
    }
  };

  const onHiddenTab = (navEl, contentId) => {
    const content   = document.getElementById(contentId);
    const navActive = navEl && navEl.classList.contains("active");
    const visible   = content && !content.classList.contains("hidden");
    return !!(navActive || visible);
  };

  if ((hideReg && onHiddenTab(regNav, "register-tab")) ||
      (hideTxn && onHiddenTab(txnNav, "transactions-tab"))) {
    bounceToRooms();
  }

  // Keep the Settings toggle UIs in sync if the modal is open or will open.
  _setHideRegisterToggleUI(!!_uiConfigState.hide_register_tab);
  _setIncognitoToggleUI(incognito);
  _setPhotoToggleUI("photos", _uiConfigState.inspection_photos !== false,
    "On · managers must photograph washroom + room for 200-228",
    "Off · managers use the checklist");
  _setPhotoToggleUI("hk-photos", !!_uiConfigState.cleaning_photos,
    "On · housekeeping must photograph washroom + room for 200-228",
    "Off · housekeeping uses the checklist");
  // Re-paint the Bill-generation caption too — Incognito overrides it
  // server-side, and the caption explains that while Incognito is on.
  if (typeof _setBillGenToggleUI === "function") {
    _setBillGenToggleUI(_billGenState);
  }
}

async function loadUIConfig() {
  // The register card is hidden (folded into Incognito); drive the visible
  // Incognito card's subtitle for loading/error feedback instead.
  const sub = document.getElementById("settings-incognito-sub");
  if (sub) sub.textContent = "Loading…";
  try {
    const res = await apiFetch("/settings/ui_config");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Failed to load");
    applyUIConfig(data.config || {});
  } catch (err) {
    console.warn("[ui_config] load failed:", err);
    if (sub) sub.textContent = "Could not load — tap to retry";
    const toggle = document.getElementById("settings-incognito-toggle");
    if (toggle) toggle.checked = false;
  }
}

async function toggleHideRegisterTab(inputEl) {
  const desired = !!(inputEl && inputEl.checked);
  // Optimistic UI: apply locally first, then persist.
  applyUIConfig({ hide_register_tab: desired });
  if (inputEl) inputEl.disabled = true;
  try {
    const res = await apiFetch("/settings/ui_config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hide_register_tab: desired }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Save failed");
    // Re-paint from server's authoritative response.
    applyUIConfig(data.config || {});
    if (typeof showNotification === "function") {
      showNotification(
        desired ? "Register tab hidden on all devices."
                : "Register tab is now visible.",
        "success",
      );
    }
  } catch (err) {
    console.error("[ui_config] save failed:", err);
    // Revert.
    applyUIConfig({ hide_register_tab: !desired });
    if (typeof showNotification === "function") {
      showNotification(
        "Could not save setting: " + (err.message || "network error"),
        "error",
      );
    } else {
      alert("Could not save setting: " + (err.message || "network error"));
    }
  } finally {
    if (inputEl) inputEl.disabled = false;
  }
}

// Settings switches for the cleaning / inspection photo rules (rooms 200-228).
// `id` is the element-id stem: "photos" (inspection_photos, managers) or
// "hk-photos" (cleaning_photos, housekeeping). Same optimistic save / revert
// shape as the toggles above; the server enforces the flags.
function _setPhotoToggleUI(id, enabled, onText, offText) {
  const toggle = document.getElementById("settings-" + id + "-toggle");
  const slider = document.getElementById("settings-" + id + "-slider");
  const knob   = document.getElementById("settings-" + id + "-knob");
  const sub    = document.getElementById("settings-" + id + "-sub");
  if (toggle) toggle.checked = !!enabled;
  if (slider) slider.style.background = enabled ? "var(--primary)" : "#cbd5e1";
  if (knob)   knob.style.transform   = enabled ? "translateX(20px)" : "translateX(0)";
  if (sub)    sub.textContent = enabled ? onText : offText;
}

async function _savePhotoFlag(key, inputEl, onMsg, offMsg) {
  const desired = !!(inputEl && inputEl.checked);
  const patch = {}; patch[key] = desired;
  applyUIConfig(patch);
  if (inputEl) inputEl.disabled = true;
  try {
    const res = await apiFetch("/settings/ui_config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Save failed");
    applyUIConfig(data.config || {});
    if (typeof showNotification === "function") showNotification(desired ? onMsg : offMsg, "success");
  } catch (err) {
    console.error("[ui_config] " + key + " save failed:", err);
    patch[key] = !desired;
    applyUIConfig(patch);
    if (typeof showNotification === "function") {
      showNotification("Could not save setting: " + (err.message || "network error"), "error");
    }
  } finally {
    if (inputEl) inputEl.disabled = false;
  }
}

function toggleInspectionPhotos(inputEl) {
  return _savePhotoFlag("inspection_photos", inputEl,
    "Photo check ON for managers (rooms 200-228).",
    "Photo check OFF. Managers use the checklist.");
}

function toggleCleaningPhotos(inputEl) {
  return _savePhotoFlag("cleaning_photos", inputEl,
    "Cleaning photos ON for housekeeping (rooms 200-228).",
    "Cleaning photos OFF. Housekeeping uses the checklist.");
}

// ── Web config (online bookings switch) ───────────────────────────────────────
// settings/web_config.online_bookings_enabled — CLOSED by default. Same
// optimistic save / revert shape as the ui_config toggles above, but against
// /settings/web_config (the website reads the public GET /web/config).
function _setOnlineBookingsToggleUI(enabled) {
  _setPhotoToggleUI("webbook", enabled,
    "On · guests can book online on the website",
    "Off · online booking is closed");
  // Mirror onto the Bookings-tab toolbar toggle (same setting, second entry point).
  const t = document.getElementById("bk-webbook-toggle");
  const sl = document.getElementById("bk-webbook-slider");
  const kn = document.getElementById("bk-webbook-knob");
  const sub = document.getElementById("bk-webbook-sub");
  if (t) t.checked = !!enabled;
  if (sl) sl.style.background = enabled ? "var(--primary)" : "#cbd5e1";
  if (kn) kn.style.transform = enabled ? "translateX(20px)" : "translateX(0)";
  if (sub) sub.textContent = enabled ? "On" : "Off";
}

async function loadWebConfig() {
  const sub = document.getElementById("settings-webbook-sub");
  if (sub) sub.textContent = "Loading…";
  try {
    const res = await apiFetch("/settings/web_config");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Failed to load");
    _setOnlineBookingsToggleUI(!!(data.config || {}).online_bookings_enabled);
  } catch (err) {
    console.warn("[web_config] load failed:", err);
    if (sub) sub.textContent = "Could not load — reopen Settings to retry";
    const toggle = document.getElementById("settings-webbook-toggle");
    if (toggle) toggle.checked = false;
    const bkToggle = document.getElementById("bk-webbook-toggle");
    if (bkToggle) bkToggle.checked = false;
    const bkSub = document.getElementById("bk-webbook-sub");
    if (bkSub) bkSub.textContent = "—";
  }
}

async function toggleOnlineBookings(inputEl) {
  const desired = !!(inputEl && inputEl.checked);
  _setOnlineBookingsToggleUI(desired);
  if (inputEl) inputEl.disabled = true;
  try {
    const res = await apiFetch("/settings/web_config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ online_bookings_enabled: desired }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Save failed");
    _setOnlineBookingsToggleUI(!!(data.config || {}).online_bookings_enabled);
    if (typeof showNotification === "function") {
      showNotification(
        desired ? "Online bookings ON." : "Online bookings OFF.",
        "success",
      );
    }
  } catch (err) {
    console.error("[web_config] save failed:", err);
    _setOnlineBookingsToggleUI(!desired);
    if (typeof showNotification === "function") {
      showNotification(
        "Could not save setting: " + (err.message || "network error"),
        "error",
      );
    }
  } finally {
    if (inputEl) inputEl.disabled = false;
  }
}

async function toggleIncognitoMode(inputEl) {
  const desired = !!(inputEl && inputEl.checked);
  // Optimistic UI: apply locally first, then persist.
  applyUIConfig({ incognito_mode: desired });
  if (inputEl) inputEl.disabled = true;
  try {
    const res = await apiFetch("/settings/ui_config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ incognito_mode: desired }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Save failed");
    // Re-paint from the server's authoritative response.
    applyUIConfig(data.config || {});
    if (typeof showNotification === "function") {
      showNotification(
        desired ? "Incognito mode ON." : "Incognito mode OFF.",
        "success",
      );
    }
  } catch (err) {
    console.error("[ui_config] incognito save failed:", err);
    // Revert to the previous state.
    applyUIConfig({ incognito_mode: !desired });
    if (typeof showNotification === "function") {
      showNotification(
        "Could not save setting: " + (err.message || "network error"),
        "error",
      );
    } else {
      alert("Could not save setting: " + (err.message || "network error"));
    }
  } finally {
    if (inputEl) inputEl.disabled = false;
  }
}

// Initial apply: window.__initialUIConfig is server-rendered. Re-applying it
// in JS is idempotent and ensures the toggle UI inside Settings reflects the
// current state when the modal first opens.
(function _initUIConfigOnce() {
  try {
    applyUIConfig(window.__initialUIConfig || {});
  } catch (e) {
    console.warn("[ui_config] initial apply failed:", e);
  }
})();

// React to remote flips (another device toggled the flag). The event is
// dispatched by the onSnapshot listener in google_sync.js.
window.addEventListener("cibaraUIConfigChanged", (e) => {
  applyUIConfig((e && e.detail) || {});
});

// ── Incognito: hidden Settings gear, triple-click to open ─────────────────────
// In incognito mode the Settings gear in the profile-menu head is made invisible
// but kept in place and clickable (CSS: opacity:0 on body.incognito-mode — NOT
// display:none, which would remove it from the layout and make it unclickable).
// It opens only after THREE quick clicks on its spot, so it isn't usable at a
// glance. Outside incognito the gear is visible and auth.js opens it on a single
// click, so this handler stays out of the way then.
//
// Registered in the CAPTURE phase so it runs before auth.js's (bubble-phase)
// click handler; in incognito it swallows each click with stopImmediatePropagation()
// so auth.js can't open on the first one. The counter resets 800ms after a click.
(function _wireIncognitoGearTripleClick() {
  const gear = document.getElementById("profile-menu-settings");
  if (!gear) return;
  let clicks = 0;
  let timer = null;
  gear.addEventListener(
    "click",
    function (e) {
      // Normal mode: let auth.js handle the single click (open immediately).
      if (!document.body.classList.contains("incognito-mode")) return;
      // Incognito: block auth.js's immediate open; require three quick clicks.
      e.stopImmediatePropagation();
      e.preventDefault();
      clicks += 1;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { clicks = 0; timer = null; }, 800);
      if (clicks >= 3) {
        clicks = 0;
        clearTimeout(timer);
        timer = null;
        // Close the menu. auth.js tracks open state purely via menu.hidden, so
        // setting it here stays consistent with its openMenu/closeMenu.
        const menu = document.getElementById("profile-menu");
        const pbtn = document.getElementById("profile-btn");
        if (menu) menu.hidden = true;
        if (pbtn) pbtn.setAttribute("aria-expanded", "false");
        if (typeof window.openSettingsModal === "function") {
          window.openSettingsModal();
        }
      }
    },
    true,
  );
})();

function closeSettingsModal() {
  const modal = document.getElementById("settings-modal");
  if (modal) modal.classList.remove("show");
}

function handleSettingsReportsClick() {
  // Open the classic in-page Analytics & Reports (it carries the full set:
  // revenue/expense charts, expense breakdown + trend, insights and guest
  // demographics). We used to navigate to the React page at /analytics/, but
  // in the classic UI build that route redirects back to "/" (bounce), so the
  // analytics screen never opened. Staying in-page is reliable and matches
  // the classic-UI decision.
  closeSettingsModal();
  reportPasswordVerified = true;
  if (typeof showReportsTab === "function") showReportsTab();
}

// No initMgrAccessModal / initSettingsModal needed — all wired via inline onclick in HTML.

// Deep link "/?view=reports" opens the classic GST Reports & Excel view. The
// old /analytics URL (the removed React page) now redirects here too.
document.addEventListener("DOMContentLoaded", function () {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("view") !== "reports") return;
    const open = function () {
      if (typeof showReportsTab !== "function") return;
      reportPasswordVerified = true;
      showReportsTab();
      setTimeout(function () {
        const btn = document.querySelector('.view-btn[data-view="reports"]');
        if (btn) btn.click();
      }, 150);
    };
    if (window.CibaraAuth && typeof window.CibaraAuth.ready === "function") {
      window.CibaraAuth.ready().then(open).catch(open);
    } else {
      setTimeout(open, 250);
    }
  } catch (e) {
    /* deep link is best-effort; never block boot */
  }
});

// Deep link from a push notification's "Renew now" button: "/?room=213" opens
// that room's modal (Renew / Checkout live inside it) so the alert lands in one
// tap. Best-effort and self-retrying until the room grid is ready.
document.addEventListener("DOMContentLoaded", function () {
  try {
    const room = new URLSearchParams(window.location.search).get("room");
    if (!room) return;
    let tries = 0;
    const open = function () {
      if (typeof showRoomDetailsModal !== "function" && tries++ < 20) {
        setTimeout(open, 300);
        return;
      }
      if (typeof showRoomDetailsModal === "function") showRoomDetailsModal(room);
    };
    if (window.CibaraAuth && typeof window.CibaraAuth.ready === "function") {
      window.CibaraAuth.ready().then(open).catch(open);
    } else {
      setTimeout(open, 400);
    }
  } catch (e) {
    /* deep link is best-effort; never block boot */
  }
});

// Function to handle reports tab access (kept for legacy compatibility)
function handleReportsTabAccess() {
  if (reportPasswordVerified) {
    showReportsTab();
    return;
  }
  openMgrAccessModal(
    "Reports Access",
    "Enter the manager password to view Analytics & Reports.",
    "fa-chart-bar",
    () => {
      reportPasswordVerified = true;
      showReportsTab();
      showNotification("Access granted to Analytics & Reports", "success");
    }
  );
}

// Create password modal if it doesn't exist
function createPasswordModal() {
  const modalHtml = `
    <div class="modal-backdrop" id="password-modal">
      <div class="modal-content" style="max-width: 400px;">
        <div class="modal-header">
          <h2>Reports Access</h2>
          <button class="close-btn" id="password-close-btn" aria-label="Close">&times;</button>
        </div>
        <div class="modal-body">
          <div class="form-group">
            <label class="form-label" for="report-password">Enter Password:</label>
            <input 
              type="password" 
              class="form-control" 
              id="report-password" 
              placeholder="Password"
              autocomplete="off"
            />
            <div id="password-error" style="color: var(--danger); margin-top: 0.5rem; display: none;">
              Incorrect password. Please try again.
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="action-btn btn-secondary" id="password-cancel-btn">
            Cancel
          </button>
          <button type="button" class="action-btn btn-primary" id="password-submit-btn">
            Submit
          </button>
        </div>
      </div>
    </div>
  `;

  // Add modal to document body
  document.body.insertAdjacentHTML("beforeend", modalHtml);

  // Show the modal immediately
  const passwordModal = document.getElementById("password-modal");
  if (passwordModal) {
    passwordModal.classList.add("show");
    const passwordInput = document.getElementById("report-password");
    if (passwordInput) {
      setTimeout(() => passwordInput.focus(), 100);
    }
  }
}

// Use event delegation for password modal (more reliable for dynamic content)
document.addEventListener("click", function (e) {
  // Handle password submit button
  if (e.target && e.target.id === "password-submit-btn") {
    console.log("Password submit clicked via delegation");
    e.preventDefault();
    e.stopPropagation();
    verifyReportPassword();
    return;
  }

  // Handle password cancel button
  if (e.target && e.target.id === "password-cancel-btn") {
    console.log("Password cancel clicked via delegation");
    e.preventDefault();
    e.stopPropagation();
    const passwordModal = document.getElementById("password-modal");
    if (passwordModal) {
      passwordModal.classList.remove("show");
    }
    return;
  }

  // Handle password close button
  if (e.target && e.target.id === "password-close-btn") {
    console.log("Password close clicked via delegation");
    e.preventDefault();
    e.stopPropagation();
    const passwordModal = document.getElementById("password-modal");
    if (passwordModal) {
      passwordModal.classList.remove("show");
    }
    return;
  }

  // Handle click outside modal
  if (e.target && e.target.id === "password-modal") {
    console.log("Clicked outside password modal");
    const passwordModal = document.getElementById("password-modal");
    if (passwordModal) {
      passwordModal.classList.remove("show");
    }
    return;
  }
});

// Handle Enter key in password field using event delegation
document.addEventListener("keyup", function (e) {
  if (e.target && e.target.id === "report-password" && e.key === "Enter") {
    console.log("Enter key pressed in password field");
    verifyReportPassword();
  }
});

// Simplified setup function (no longer needed but keeping for compatibility)
function setupPasswordModalListeners() {
  console.log("Event delegation already set up globally");
}

// Legacy verifyReportPassword — now delegates to the manager access modal flow
function verifyReportPassword() {
  handleReportsTabAccess();
}

// Function to show reports tab (no nav item to highlight — Reports moved to Settings)
function showReportsTab() {
  document.querySelectorAll(".tab-content").forEach((content) => {
    content.classList.add("hidden");
  });
  const reportsTab = document.getElementById("reports-tab");
  if (reportsTab) reportsTab.classList.remove("hidden");

  // Clear any active nav highlight (reports has no footer tab)
  document.querySelectorAll(".nav-item").forEach((navItem) => {
    navItem.classList.remove("active");
  });

  // Auto-load analytics data so charts appear without needing to click Apply Filter
  setTimeout(function () {
    if (typeof generateEnhancedReport === "function") {
      generateEnhancedReport();
    }
  }, 50);
}

// Add discount field to checkout modal for existing stays
function addDiscountToCheckoutModal() {
  // Anchored on the stat grid itself (not a specific sibling tile) — robust
  // to the guest-details section being reordered/restructured, e.g. when
  // the Name/Mobile rows moved out into their own profile card.
  const statGrid = document.getElementById("checkout-stat-grid");
  if (!statGrid) return;
  if (document.getElementById("checkout-discount")) return; // already added

  // RBAC: only render the "Add Discount" + button for users with the
  // discount.apply permission (admin only). For everyone else, render
  // a plain Discount tile with no add control so the layout stays
  // consistent. The data-perm attribute is also a defensive hide for
  // any future code path that bypasses this check.
  const _canDiscount = window.CibaraAuth
    && window.CibaraAuth.userCan
    && window.CibaraAuth.userCan("discount.apply");

  const discountTile = document.createElement("div");
  discountTile.className = "stat-tile";
  discountTile.innerHTML = _canDiscount ? `
    <div class="stat-tile-head">
      <span class="stat-icon stat-icon-amber"><i class="fas fa-percent"></i></span>
      <span class="stat-label">Discount</span>
      <button id="add-discount-btn" data-perm="discount.apply" class="discount-add-btn">
        <i class="fas fa-plus-circle"></i>
      </button>
    </div>
    <div class="stat-value" id="checkout-discount">₹0</div>
  ` : `
    <div class="stat-tile-head">
      <span class="stat-icon stat-icon-amber"><i class="fas fa-percent"></i></span>
      <span class="stat-label">Discount</span>
    </div>
    <div class="stat-value" id="checkout-discount">₹0</div>
  `;

  statGrid.appendChild(discountTile);
}

// Discount dialog for existing stays
function createDiscountDialog() {
  const dialog = document.createElement("div");
  dialog.className = "modal-backdrop";
  dialog.id = "discount-modal";
  dialog.style.zIndex = "1100";   // above checkout modal (1000)
  dialog.innerHTML = `
    <div class="modal-content" style="max-width: 400px">
      <div class="modal-header">
        <h2>Apply Discount</h2>
        <button class="close-btn" aria-label="Close">&times;</button>
      </div>
      <div class="form-group">
        <label class="form-label" for="discount-amount">Discount Amount (₹)</label>
        <input type="number" class="form-control" id="discount-amount" min="0" value="0" />
      </div>
      <div class="form-group">
        <label class="form-label">Discount Reason</label>
        <select class="form-control" id="discount-reason">
          <option value="Regular Customer">Regular Customer</option>
          <option value="Special Offer">Special Offer</option>
          <option value="Long Stay">Long Stay</option>
          <option value="Complaint Resolution">Complaint Resolution</option>
          <option value="Other">Other</option>
        </select>
      </div>
      <div class="form-group" id="other-reason-container" style="display: none;">
        <label class="form-label" for="other-discount-reason">Specify Reason</label>
        <input type="text" class="form-control" id="other-discount-reason" />
      </div>
      <button id="apply-discount-btn" class="action-btn btn-primary">Apply Discount</button>
    </div>
  `;

  document.body.appendChild(dialog);

  // Event handlers for discount dialog
  document
    .querySelector("#discount-modal .close-btn")
    .addEventListener("click", () => {
      document.getElementById("discount-modal").classList.remove("show");
    });

  document
    .getElementById("discount-reason")
    .addEventListener("change", function () {
      if (this.value === "Other") {
        document.getElementById("other-reason-container").style.display =
          "block";
      } else {
        document.getElementById("other-reason-container").style.display =
          "none";
      }
    });

  document
    .getElementById("apply-discount-btn")
    .addEventListener("click", applyDiscount);
}

// Apply discount function
async function applyDiscount() {
  const roomNumber = document.getElementById(
    "checkout-room-number",
  ).textContent;
  const discountAmount =
    parseInt(document.getElementById("discount-amount").value) || 0;
  const discountReason = document.getElementById("discount-reason").value;

  // Get actual reason text (handle the "Other" case)
  let reason = discountReason;
  if (discountReason === "Other") {
    reason = document.getElementById("other-discount-reason").value || "Other";
  }

  // Validation
  if (discountAmount <= 0) {
    showNotification("Please enter a valid discount amount", "error");
    return;
  }

  try {
    const submitBtn = document.getElementById("apply-discount-btn");
    submitBtn.disabled = true;
    submitBtn.innerHTML =
      '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';

    const response = await apiFetch("/apply_discount", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        room: roomNumber,
        amount: discountAmount,
        reason: reason,
      }),
    });

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();
    if (result.success) {
      // Close discount modal
      document.getElementById("discount-modal").classList.remove("show");

      // Patch local room state immediately
      if (rooms[roomNumber]) {
        if (!rooms[roomNumber].discounts) rooms[roomNumber].discounts = [];
        const nowDt = new Date();
        rooms[roomNumber].discounts.push({
          amount: discountAmount,
          reason: reason,
          date: nowDt.toISOString().split("T")[0],
          time: nowDt.toTimeString().slice(0, 5),
        });
        // Reduce balance (discount applies against outstanding balance first)
        const currentBalance = rooms[roomNumber].balance || 0;
        if (currentBalance > 0) {
          rooms[roomNumber].balance = Math.max(0, currentBalance - discountAmount);
        } else {
          rooms[roomNumber].balance = currentBalance - discountAmount;
        }
      }
      debouncedFetchData(2000, roomNumber); // background sync + bust pay history cache

      // Update checkout modal UI
      updateCheckoutModal(roomNumber);

      showNotification(
        `Discount of ₹${discountAmount} applied successfully`,
        "success",
      );
    } else {
      showNotification(result.message || "Failed to apply discount", "error");
    }
  } catch (error) {
    console.error("Error applying discount:", error);
    showNotification(`Error applying discount: ${error.message}`, "error");
  } finally {
    const submitBtn = document.getElementById("apply-discount-btn");
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = "Apply Discount";
    }
  }
}

// Update checkout modal to include discount
function updateCheckoutModalWithDiscount(roomNumber) {
  const roomInfo = rooms[roomNumber];
  if (!roomInfo || !roomInfo.guest) return;

  // Update discount display
  const discountEl = document.getElementById("checkout-discount");
  if (discountEl) {
    let totalDiscount = 0;

    // Sum up all discounts from logs
    if (roomInfo.discounts && Array.isArray(roomInfo.discounts)) {
      totalDiscount = roomInfo.discounts.reduce(
        (sum, discount) => sum + discount.amount,
        0,
      );
    }

    discountEl.textContent = "₹" + totalDiscount;

    // Change color if discount exists
    if (totalDiscount > 0) {
      discountEl.style.color = "var(--success)";
    } else {
      discountEl.style.color = "";
    }
  }

  // Add discount event listener — password-protected
  const addDiscountBtn = document.getElementById("add-discount-btn");
  if (addDiscountBtn) {
    addDiscountBtn.onclick = function () {
      openMgrAccessModal(
        "Apply Discount",
        "Enter the manager password to apply a discount.",
        "fa-tag",
        () => {
          document.getElementById("discount-modal").classList.add("show");
          document.getElementById("discount-amount").value = "";
          document.getElementById("discount-amount").focus();
        }
      );
    };
  }
}

// Initialize discount functionality
function initializeDiscountFeature() {
  addDiscountToCheckoutModal();
  createDiscountDialog();

  // Update the original updateCheckoutModal function to include discount info
  const originalUpdateCheckoutModal = updateCheckoutModal;
  window.updateCheckoutModal = function (roomNumber) {
    // Call the original function first
    originalUpdateCheckoutModal(roomNumber);

    // Then add our discount updates
    updateCheckoutModalWithDiscount(roomNumber);
  };
}

// Global checkout handling variables
let checkoutHandlersInitialized = false;
let checkoutInProgress = false;

// This function will be called when the DOM is fully loaded
function setupCheckoutConfirmation() {
  if (checkoutHandlersInitialized) {
    console.log("Checkout handlers already initialized, skipping setup");
    return;
  }

  const confirmCheckoutBtn = document.getElementById("confirm-checkout-btn");
  if (!confirmCheckoutBtn) {
    console.error("Checkout button not found!");
    return;
  }

  // Add the event listener to the checkout button
  confirmCheckoutBtn.addEventListener("click", function (event) {
    event.preventDefault();

    // Prevent multiple calls
    if (checkoutInProgress) {
      console.log("Checkout already in progress, ignoring click");
      return;
    }

    const roomNumberElement = document.getElementById("checkout-room-number");
    const guestNameElement = document.getElementById("checkout-guest-name");

    if (!roomNumberElement) {
      showNotification("Room number element not found", "error");
      console.error("Room number element not found");
      return;
    }

    const roomNumber = roomNumberElement.textContent.trim();
    const guestName = guestNameElement
      ? guestNameElement.textContent
      : "Unknown";
    if (!rooms[roomNumber]) {
      showNotification(`Room ${roomNumber} not loaded — refresh and retry.`, "error");
      return;
    }
    const balance = rooms[roomNumber].balance;

    // If balance is positive, show warning and don't proceed.
    // MMT/OTA rooms are exempt — their balance is settled via the settlement modal, not at checkout.
    const isOtaCheckout = rooms[roomNumber]?.guest?.payment === "ota";
    if (balance > 0 && !isOtaCheckout) {
      console.log("Checkout blocked - positive balance");
      showNotification("Please clear the balance before checkout", "error");
      return;
    }

    // If balance is negative, show warning about pending refund and don't proceed
    if (balance < 0) {
      return;
    }

    // Set the room and guest name in the confirmation modal
    const confirmRoomElement = document.getElementById("confirm-checkout-room");
    const confirmGuestElement = document.getElementById(
      "confirm-checkout-guest",
    );

    if (confirmRoomElement) confirmRoomElement.textContent = roomNumber;
    if (confirmGuestElement) confirmGuestElement.textContent = guestName;

    // Show the confirmation modal
    const checkoutConfirmModal = document.getElementById(
      "checkout-confirm-modal",
    );
    if (checkoutConfirmModal) {
      // Reset flag section each time the confirmation modal opens
      const flagCb = document.getElementById("checkout-flag-customer");
      const flagNotesCtr = document.getElementById("checkout-flag-notes-container");
      const flagNotes = document.getElementById("checkout-flag-notes");
      if (flagCb) flagCb.checked = false;
      if (flagNotesCtr) flagNotesCtr.style.display = "none";
      if (flagNotes) flagNotes.value = "";

      checkoutConfirmModal.classList.add("show");
      console.log("Confirmation modal displayed");
    } else {
      console.error("Confirmation modal element not found");
      showNotification("Error: Confirmation modal not found", "error");
    }
  });

  // ── Flag checkbox: show/hide notes textarea ────────────────────────────────
  const flagCheckbox = document.getElementById("checkout-flag-customer");
  const flagNotesContainer = document.getElementById("checkout-flag-notes-container");
  if (flagCheckbox && flagNotesContainer) {
    flagCheckbox.addEventListener("change", function () {
      flagNotesContainer.style.display = this.checked ? "block" : "none";
      if (!this.checked) {
        const notesInput = document.getElementById("checkout-flag-notes");
        if (notesInput) notesInput.value = "";
      }
    });
  }

  // Handle the proceed button in the confirmation modal
  const proceedCheckoutBtn = document.getElementById("proceed-checkout-btn");
  if (proceedCheckoutBtn) {
    proceedCheckoutBtn.addEventListener("click", async function () {
      console.log("Proceed checkout clicked");

      // Prevent multiple calls
      if (checkoutInProgress) {
        console.log("Checkout already in progress, ignoring proceed click");
        return;
      }

      checkoutInProgress = true;

      // Disable only to prevent double-clicks — no "Processing..." text;
      // the room grid flips to cleaning immediately below for instant feedback.
      this.disabled = true;

      const roomNumberElement = document.getElementById("checkout-room-number");
      if (!roomNumberElement) {
        showNotification("Room number element not found", "error");
        console.error("Room number element not found during checkout");
        checkoutInProgress = false;
        this.disabled = false;
        this.innerHTML = "Yes, Checkout";
        return;
      }

      const roomNumber = roomNumberElement.textContent.trim();
      // Guard: a missing/stale room entry must never wedge the shared
      // checkoutInProgress flag (a throw here froze every later checkout
      // on "Processing…").
      if (!rooms[roomNumber]) {
        showNotification(`Room ${roomNumber} not loaded — refresh and retry.`, "error");
        checkoutInProgress = false;
        this.disabled = false;
        return;
      }
      const balance = rooms[roomNumber].balance;
      const isOta2 = rooms[roomNumber]?.guest?.payment === "ota";

      // Block checkout if there's still a positive balance (OTA/MMT rooms exempt)
      if (balance > 0 && !isOta2) {
        console.log("Checkout blocked in proceed step - positive balance");
        showNotification("Please clear the balance before checkout", "error");
        checkoutInProgress = false;
        this.disabled = false;
        this.innerHTML = "Yes, Checkout";

        // Close the confirmation modal
        const checkoutConfirmModal = document.getElementById(
          "checkout-confirm-modal",
        );
        if (checkoutConfirmModal) {
          checkoutConfirmModal.classList.remove("show");
        }
        return;
      }

      // Block checkout if there's a pending refund
      if (balance < 0) {
        checkoutInProgress = false;
        this.disabled = false;
        this.innerHTML = "Yes, Checkout";

        // Close the confirmation modal
        const checkoutConfirmModal = document.getElementById(
          "checkout-confirm-modal",
        );
        if (checkoutConfirmModal) {
          checkoutConfirmModal.classList.remove("show");
        }
        return;
      }

      // ── Optimistic checkout — close modals and update room grid immediately ──
      // Bill generation takes 5-8s on the server. Don't block the UI for that.
      // Close everything now, flip the room to "cleaning", then let the server
      // finish in the background. If it fails, roll back and show an error.

      const checkoutConfirmModal = document.getElementById("checkout-confirm-modal");
      if (checkoutConfirmModal) checkoutConfirmModal.classList.remove("show");
      const checkoutModal = document.getElementById("checkout-modal");
      if (checkoutModal) checkoutModal.classList.remove("show");

      // Snapshot current room state for rollback if server returns an error
      const prevRoomState = rooms[roomNumber] ? { ...rooms[roomNumber] } : null;

      // Immediately flip room to cleaning in local state
      if (rooms[roomNumber]) {
        rooms[roomNumber].status = "cleaning";
        rooms[roomNumber].guest  = null;
      }
      renderRooms();

      // Reset button so it's ready for the next use
      checkoutInProgress = false;
      this.disabled = false;
      this.innerHTML = "Yes, Checkout";

      // ── Capture flag state before modals close ────────────────────────────
      const flagCbEl = document.getElementById("checkout-flag-customer");
      const flagNotesEl = document.getElementById("checkout-flag-notes");
      const shouldFlag = !!(flagCbEl && flagCbEl.checked);
      const flagNotesValue = flagNotesEl ? flagNotesEl.value.trim() : "";
      const checkoutMobile = prevRoomState?.guest?.mobile || "";


      // Fire request in background — no await. Routed through the per-room
      // queue so it waits for any pending add-service / add-payment writes for
      // this room; otherwise the bill could be computed before they land.
      const _doCheckout = () => apiFetch("/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          room: roomNumber,
          final_checkout: true,
          room_data: prevRoomState, // pass to server so it can skip a Firestore read
          // Company-billing answer from the checkout modal. null unless the
          // operator chose "Bill to this company" for THIS room. The server
          // re-validates the GSTIN before it reaches the invoice.
          gst_profile: _checkoutGstPayload(roomNumber),
        }),
      });
      (window.cibaraWrites && typeof window.cibaraWrites.enqueue === "function"
        ? window.cibaraWrites.enqueue(roomNumber, _doCheckout)
        : _doCheckout())
        .then((r) => r.json())
        .then((result) => {
          if (result.success) {
            showNotification(result.message || "Checkout successful!", "success");
            debouncedFetchData(3000, roomNumber);
            // Auto-generate & store PDF in background (non-blocking)
            if (result.bill_id && typeof window._cibaraBillsAutoGenerate === "function") {
              window._cibaraBillsAutoGenerate(result.bill_id);
            }
            // Save customer flag if the checkbox was ticked at checkout
            if (shouldFlag && checkoutMobile) {
              apiFetch("/toggle_customer_flag", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  mobile: checkoutMobile,
                  is_flagged: true,
                  flag_notes: flagNotesValue,
                }),
              })
                .then((r) => r.json())
                .then((flagResult) => {
                  if (flagResult.success) {
                    console.log("[flag] Customer flagged successfully:", checkoutMobile);
                  } else {
                    console.warn("[flag] Flag API returned error:", flagResult.message);
                    showNotification("⚠️ Checkout done, but customer flag could not be saved: " + (flagResult.message || "unknown error"), "error");
                  }
                })
                .catch((err) =>
                  console.warn("[flag] Could not save customer flag:", err)
                );
            } else if (shouldFlag && !checkoutMobile) {
              console.warn("[flag] Flag checkbox was ticked but no mobile number found for this guest — flag not saved.");
            }
          } else {
            // Rollback local state and show error
            console.error("Checkout failed:", result.message);
            if (prevRoomState) rooms[roomNumber] = prevRoomState;
            renderRooms();
            showNotification(result.message || "Checkout failed — please try again.", "error");
            checkoutInProgress = false;
          }
        })
        .catch((err) => {
          console.error("Checkout network error:", err);
          if (prevRoomState) rooms[roomNumber] = prevRoomState;
          renderRooms();
          showNotification("Network error during checkout — please try again.", "error");
          checkoutInProgress = false;
        });
    });
  } else {
    console.error("Proceed checkout button not found");
  }

  // Handle cancel and close buttons
  const cancelConfirmBtn = document.getElementById(
    "cancel-confirm-checkout-btn",
  );
  if (cancelConfirmBtn) {
    cancelConfirmBtn.addEventListener("click", function () {
      console.log("Cancel confirmation clicked");
      const checkoutConfirmModal = document.getElementById(
        "checkout-confirm-modal",
      );
      if (checkoutConfirmModal) {
        checkoutConfirmModal.classList.remove("show");
      }
      checkoutInProgress = false; // Reset flag
    });
  }

  const confirmModalCloseBtn = document.querySelector(
    "#checkout-confirm-modal .close-btn",
  );
  if (confirmModalCloseBtn) {
    confirmModalCloseBtn.addEventListener("click", function () {
      console.log("Close confirmation modal clicked");
      const checkoutConfirmModal = document.getElementById(
        "checkout-confirm-modal",
      );
      if (checkoutConfirmModal) {
        checkoutConfirmModal.classList.remove("show");
      }
      checkoutInProgress = false; // Reset flag
    });
  }

  checkoutHandlersInitialized = true;
}

// Event Listeners
document.addEventListener("DOMContentLoaded", function () {
  debugLog("DOM loaded, initializing...");

  // Check for key elements
  if (!roomsGrid) debugLog("WARNING: roomsGrid element missing");
  if (!checkinModal) debugLog("WARNING: checkinModal element missing");
  if (!checkoutModal) debugLog("WARNING: checkoutModal element missing");
  if (!serviceForm) debugLog("WARNING: serviceForm element missing");

  // Re-render rooms once auth resolves. The "Ready" button (and other
  // role-gated controls) only renders when CibaraAuth.userCan(...) is
  // truthy. If the room grid renders before the Firebase token claims
  // are loaded, _user is null and userCan() returns false, so the button
  // is omitted entirely. After auth becomes ready, fire a single
  // re-render so the button appears without forcing a page refresh.
  let _authRerenderDone = false;
  window.addEventListener("cibaraAuthReady", function () {
    if (_authRerenderDone) return;
    _authRerenderDone = true;
    if (typeof renderRooms === "function") renderRooms();
  });

  // Initialize camera functionality
  initCamera();

  // Initialize service buttons
  initServiceButtons();

  // Paint skeleton cards until the first real render (fetchData or the
  // Firestore listener) replaces them.
  showRoomGridSkeleton();

  // Fetch initial data.
  //
  // In listener-first mode we deliberately do NOT call fetchData() here. The
  // onSnapshot listeners in google_sync.js paint the grid, the stats bar and
  // today's transactions themselves — from the SDK's IndexedDB cache first
  // (instant, zero billed reads), then from the server delta. Calling
  // fetchData() as well would re-download over HTTP exactly the documents the
  // listeners are already paying for, which is the duplication this mode
  // exists to remove.
  //
  // fetchData() itself is untouched and still used by: the manual refresh
  // button, debouncedFetchData() after local mutations, and the remote
  // expense/revision handlers in transaction-tracking.js.
  if (!CibaraState.listenerFirst) {
    fetchData();
  } else {
    debugLog("listener-first mode: skipping boot fetchData()");
  }

  // Room grid and totals are kept in sync by Firestore onSnapshot listeners
  // in google_sync.js — no polling interval needed here.

  // Initialize the stats toggle functionality
  initCollapsibleStats();

  // Call function to update stats visibility from localStorage
  restoreStatsVisibility();

  initializeCleaningFeature();

  // Initialize enhanced check-in form
  initEnhancedCheckinForm();

  // Override the original showCheckinModal function
  window.showCheckinModal = showEnhancedCheckinModal;

  // Setup checkout confirmation
  setTimeout(setupCheckoutConfirmation, 500);

  // Initialize discount functionality.
  // Must wait for CibaraAuth to resolve the user role — otherwise
  // addDiscountToCheckoutModal() runs while _user is still null, userCan()
  // returns false, and the "+ Add Discount" button is silently dropped for
  // admin users. Previously gated only on a 1s setTimeout, which lost the
  // race on slower auth-token loads (the symptom: discount option
  // disappears for admin in the checkout modal).
  if (window.CibaraAuth && typeof window.CibaraAuth.ready === "function") {
    window.CibaraAuth.ready().then(initializeDiscountFeature);
  } else {
    // Fallback if auth shim isn't loaded for some reason — keep the old
    // delayed init so the feature degrades to its prior behaviour rather
    // than disappearing entirely.
    setTimeout(initializeDiscountFeature, 1000);
  }

  // Initialize bookings if available
  if (typeof initBookings === "function") {
    initBookings();
  }

  // Bottom navigation
  document.querySelectorAll(".nav-item").forEach((item) => {
    item.addEventListener("click", () => {
      const tabName = item.dataset.tab;
      debugLog(`Tab clicked: ${tabName}`);

      // Special handling for reports tab — reached via a manager password
      // gate, doesn't participate in normal tab switching.
      if (tabName === "reports") {
        handleReportsTabAccess();
        return;
      }

      // Laundry and Staff are full tabs (this is what they were converted
      // from a modal to), switched exactly like Rooms/Bills/... below.
      // Staff's content div follows the usual `${tabName}-tab` id pattern
      // (#staff-tab — see index.html / staff.js's ensureModal()). Laundry
      // kept its pre-existing id (#laundry-modal) instead of being renamed
      // to #laundry-tab, so laundry.js's many getElementById() calls didn't
      // need touching when it moved out of the old modal markup.
      const contentId = tabName === "laundry" ? "laundry-modal" : `${tabName}-tab`;

      // Update nav items
      document.querySelectorAll(".nav-item").forEach((navItem) => {
        navItem.classList.remove("active");
      });
      item.classList.add("active");

      // Update tabs content
      document.querySelectorAll(".tab-content").forEach((content) => {
        content.classList.add("hidden");
      });

      const tabContent = document.getElementById(contentId);
      if (tabContent) {
        tabContent.classList.remove("hidden");
      } else {
        debugLog(`Tab content for ${tabName} not found`);
      }

      // Laundry / Staff refresh their data every time you switch to them
      // (mirrors the old "reopening the modal always loads fresh" behaviour)
      // instead of loading once and going stale while you're on another tab.
      if (tabName === "laundry" && typeof openLaundryModal === "function") {
        openLaundryModal();
      }
      if (tabName === "staff" && typeof openStaffModal === "function") {
        openStaffModal();
      }
    });
  });

  // Filters
  document.querySelectorAll(".filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document
        .querySelectorAll(".filter-btn")
        .forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      currentFilter = btn.dataset.filter;
      debugLog(`Filter changed to: ${currentFilter}`);
      renderRooms();
    });
  });


  // Search functionality
  if (roomSearch) {
    roomSearch.addEventListener("input", (e) => {
      searchTerm = e.target.value.toLowerCase();
      renderRooms();
    });
  }

  // Re-pull data for the view currently on screen, in place (no page reload).
  // Analytics/Reports is gated (not a nav-item), so detect it by visibility;
  // otherwise dispatch by the active bottom-nav tab. fetchData() refreshes the
  // shared room/stat/today-logs core that most tabs read.
  window.refreshCurrentView = function () {
    const reportsTab = document.getElementById("reports-tab");
    if (reportsTab && !reportsTab.classList.contains("hidden")) {
      if (typeof generateEnhancedReport === "function") generateEnhancedReport();
      return;
    }
    const active = document.querySelector(".nav-item.active");
    const tab = active ? active.dataset.tab : "rooms";
    if (typeof fetchData === "function") fetchData();
    switch (tab) {
      case "transactions":
        if (typeof window.refreshTransactionsView === "function") window.refreshTransactionsView();
        break;
      case "register": { const b = document.getElementById("reg-refresh-btn"); if (b) b.click(); break; }
      case "bills":     { const b = document.getElementById("bl-refresh-btn");  if (b) b.click(); break; }
      case "bookings":  if (typeof fetchBookings === "function") fetchBookings(); break;
      case "laundry":   if (typeof openLaundryModal === "function") openLaundryModal(); break;
      case "staff":     if (typeof openStaffModal === "function") openStaffModal(); break;
      // rooms: fetchData() above already repainted the grid.
    }
  };

  // Refresh button — refreshes the current view in place (see refreshCurrentView).
  // Previously a full page reload. This re-fetches index.html, every script (asset_url's
  // mtime-versioned URLs pull newly deployed code immediately) and every
  // data payload from scratch. The old in-place refresh kept the view but
  // could not pick up code changes and left tab caches to invalidate by
  // hand; a real reload is the behaviour operators expect from the icon.
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      if (refreshBtn.dataset.busy === "1") return;
      refreshBtn.dataset.busy = "1";
      refreshBtn.innerHTML =
        '<span class="loader" style="width: 20px; height: 20px;"></span>';
      // In-place refresh of whatever view is on screen — keeps the current
      // tab, its filters and fullscreen (a full reload dropped all three and
      // bounced back to Rooms). Newly deployed code is picked up by the SW +
      // versioned assets on the next natural load, not here.
      try { window.refreshCurrentView(); } catch (e) { console.warn("refresh failed", e); }
      setTimeout(() => {
        refreshBtn.innerHTML = '<i class="fas fa-sync-alt"></i>';
        refreshBtn.dataset.busy = "0";
      }, 800);
    });
  }

  // Fullscreen toggle button
  if (fullscreenBtn) {
    function updateFullscreenIcon() {
      const isFs = !!(
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement
      );
      fullscreenBtn.innerHTML = isFs
        ? '<i class="fas fa-compress"></i>'
        : '<i class="fas fa-expand"></i>';
      fullscreenBtn.title = isFs ? "Exit fullscreen" : "Enter fullscreen";
    }

    fullscreenBtn.addEventListener("click", () => {
      const isFs = !!(
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement
      );
      if (!isFs) {
        const el = document.documentElement;
        (el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen).call(el);
      } else {
        (document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen).call(document);
      }
    });

    document.addEventListener("fullscreenchange", updateFullscreenIcon);
    document.addEventListener("webkitfullscreenchange", updateFullscreenIcon);
    document.addEventListener("mozfullscreenchange", updateFullscreenIcon);
  }

  // Handle payment method selection for check-in
  document.querySelectorAll(".payment-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (
        btn.parentElement &&
        btn.parentElement.classList.contains("payment-options")
      ) {
        const paymentOptions = btn.parentElement;
        paymentOptions
          .querySelectorAll(".payment-btn")
          .forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");

        if (btn.dataset.payment) {
          activePaymentMethod = btn.dataset.payment;
          const paymentMethodInput = document.getElementById("payment-method");
          if (paymentMethodInput) {
            paymentMethodInput.value = activePaymentMethod;
          }

          // Auto-adjust amount paid based on payment method
          // Only override if the user has NOT manually entered a custom amount.
          // We track whether the amount field was user-edited via the data-user-edited attribute.
          const amountPaidInput = document.getElementById("amount-paid");
          const roomPriceInput = document.getElementById("room-price");

          if (amountPaidInput && roomPriceInput) {
            const userEdited = amountPaidInput.dataset.userEdited === "true";
            if (activePaymentMethod === "balance") {
              // Always set to 0 for Pay Later (user can't pay anything in advance)
              amountPaidInput.value = 0;
              amountPaidInput.dataset.userEdited = "false";
            } else if (!userEdited) {
              // Only auto-fill if user has not manually changed the amount
              amountPaidInput.value = roomPriceInput.value || 0;
            }
          }
        }
      }
    });
  });

  // Check-in form validation and submission
  const checkinForm = document.getElementById("checkin-form");
  if (checkinForm) {
    checkinForm.addEventListener("submit", async (e) => {
      e.preventDefault();

      // Get room number from dropdown or fallback to span
      let roomNumber = "";
      const roomDropdown = document.getElementById("checkin-room-dropdown");
      if (roomDropdown && roomDropdown.value) {
        roomNumber = roomDropdown.value;
      } else {
        const roomNumberElement = document.getElementById(
          "checkin-room-number",
        );
        if (roomNumberElement) {
          roomNumber = roomNumberElement.textContent;
        }
      }

      if (!roomNumber) {
        showNotification("Please select a room number", "error");
        return;
      }

      // Get form values with null checks
      const guestNameInput = document.getElementById("guest-name");
      const guestMobileInput = document.getElementById("guest-mobile");
      const roomPriceInput = document.getElementById("room-price");
      const guestCountInput = document.getElementById("guest-count");
      const amountPaidInput = document.getElementById("amount-paid");
      const paymentMethodInput = document.getElementById("payment-method");

      // Get AC toggle state for AC rooms
      const acToggle = document.getElementById("ac-toggle");
      const isAC = acToggle && acToggle.checked;

      if (
        !guestNameInput ||
        !guestMobileInput ||
        !roomPriceInput ||
        !guestCountInput ||
        !amountPaidInput ||
        !paymentMethodInput
      ) {
        showNotification("Required form fields are missing", "error");
        return;
      }

      const guestName = guestNameInput.value;
      const guestMobile = guestMobileInput.value;
      const roomPrice = roomPriceInput.value;
      const guestCount = guestCountInput.value;
      const amountPaid = parseInt(amountPaidInput.value || "0");
      const paymentMethod = paymentMethodInput.value;

      if (!guestName || !guestMobile || !roomPrice || !guestCount) {
        showNotification("Please fill all required fields", "error");
        return;
      }

      // ── Check-in time override ───────────────────────────────────────────
      // The hidden input holds either an empty string (= "use server now()")
      // or "YYYY-MM-DD HH:MM" (set by the edit-time icon → showEditTimeModal
      // callback). The server re-validates; these checks just give a clearer
      // error message before the network call.
      let checkinTimeOverride = null;
      const _ctInput = document.getElementById("checkin-time-input");
      const _raw = _ctInput && _ctInput.value ? _ctInput.value.trim() : "";
      if (_raw) {
        const [_d, _t] = _raw.split(" ");
        const picked = _d && _t ? new Date(`${_d}T${_t}`) : new Date(NaN);
        const now = new Date();
        if (Number.isNaN(picked.getTime())) {
          showNotification("Invalid check-in time", "error");
          return;
        }
        if (picked.getTime() > now.getTime() + 60 * 1000) {
          showNotification("Check-in time cannot be in the future", "error");
          return;
        }
        const sameDay =
          picked.getFullYear() === now.getFullYear() &&
          picked.getMonth() === now.getMonth() &&
          picked.getDate() === now.getDate();
        if (!sameDay) {
          showNotification(
            "Check-in time must be today. Backdating to a previous day is not supported here.",
            "error"
          );
          return;
        }
        checkinTimeOverride = _raw;
      }

      // Don't allow amount paid > 0 when payment method is "balance"
      if (amountPaid > 0 && paymentMethod === "balance") {
        showNotification(
          'Cannot select "Pay Later" when amount is provided. Please select Cash or Online payment method.',
          "error",
        );
        return;
      }

      // Disable submit button and show loading state
      const submitBtn = e.target.querySelector("button[type=submit]");
      if (!submitBtn) {
        showNotification("Submit button not found", "error");
        return;
      }

      const originalContent = submitBtn.innerHTML;
      submitBtn.disabled = true;
      submitBtn.innerHTML =
        '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';

      // Capture form values + kick the parallel ID-doc upload BEFORE we
      // optimistically close the modal (the form may reset on close).
      const guestAddressInput = document.getElementById("guest-address");
      const guestAddress = guestAddressInput ? guestAddressInput.value.trim() : "";

      // ID-doc upload runs IN PARALLEL with the check-in request and never
      // blocks it. Keyed by mobile, it attaches to the customer record
      // independently of /checkin, so ordering doesn't matter. If it fails the
      // check-in still stands; staff get an explicit warning afterwards.
      let _docUploadPromise = Promise.resolve(true);
      if (typeof window.uploadPendingDocIfAny === 'function') {
        _docUploadPromise = window.uploadPendingDocIfAny(guestMobile, roomNumber);
      }

      const _checkinBody = {
        room: roomNumber, name: guestName, mobile: guestMobile, address: guestAddress,
        price: roomPrice, guests: guestCount, payment: paymentMethod,
        amountPaid: amountPaid, photoPath: uploadedPhotoUrl, isAC: isAC,
        // Optional override; server falls back to now() if absent/invalid.
        checkin_time: checkinTimeOverride,
        // Company billing answer from the check-in GST card (customer-docs.js).
        // Null = personal stay. Captured HERE, before the modal closes and the
        // card resets. The server re-validates the GSTIN before stamping.
        gst_profile: (typeof window.getCheckinGstProfile === "function")
          ? window.getCheckinGstProfile() : null,
      };

      // Surface ID-doc upload failures without ever blocking the check-in UX.
      const _surfaceDocResult = async () => {
        try {
          const _docOk = await _docUploadPromise;
          if (!_docOk) {
            showNotification(
              "Check-in saved, but the ID photo upload failed — re-attach it from the customer's document manager.",
              "error",
            );
          }
        } catch (_) { /* upload errors are non-fatal to check-in */ }
      };

      // Patch the room card to "occupied" in local state. Returns a snapshot
      // for rollback. Shared by the optimistic and fallback paths.
      const _applyCheckinPatch = () => {
        const snap = { room: rooms[roomNumber] ? { ...rooms[roomNumber] } : null };
        if (rooms[roomNumber]) {
          const _nb = roomPrice - amountPaid;
          const _now = new Date();
          const _p2 = (n) => String(n).padStart(2, "0");
          const _nowStr =
            `${_now.getFullYear()}-${_p2(_now.getMonth() + 1)}-` +
            `${_p2(_now.getDate())} ${_p2(_now.getHours())}:${_p2(_now.getMinutes())}`;
          rooms[roomNumber] = {
            ...rooms[roomNumber],
            status: "occupied",
            guest: {
              name: guestName, mobile: guestMobile, price: roomPrice,
              guests: guestCount, payment: paymentMethod, balance: _nb, isAC: isAC,
            },
            balance: _nb,
            checkin_time: checkinTimeOverride || _nowStr,
            add_ons: [],
            renewal_count: 0,
            // Carry the check-in GST answer into local state so a checkout
            // opened before the next server hydrate still pre-selects the
            // company on the checkout card.
            gst_profile: _checkinBody.gst_profile || null,
          };
          if (typeof renderRooms === "function") renderRooms();
          if (typeof updateStats === "function") updateStats();
        }
        return snap;
      };

      // Defensive fallback: if optimistic.js failed to load, use the old flow.
      if (typeof window.optimisticWrite !== "function") {
        try {
          const response = await apiFetch("/checkin", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(_checkinBody),
          });
          if (!response.ok) throw new Error(`Server responded with status: ${response.status}`);
          const result = await response.json();
          if (result.success) {
            checkinModal.classList.remove("show");
            submitBtn.disabled = false;
            submitBtn.innerHTML = originalContent;
            let message = result.message || "Check-in successful!";
            if (result.serial_number) message += ` (Serial #${result.serial_number})`;
            showNotification(message, "success");
            _applyCheckinPatch();
            debouncedFetchData();
            window.dispatchEvent(new CustomEvent("cibaraRoomUpdate", { detail: { type: "checkin" } }));
            _surfaceDocResult();
          } else {
            showNotification(result.message || "Error during check-in", "error");
            submitBtn.disabled = false;
            submitBtn.innerHTML = originalContent;
          }
        } catch (error) {
          console.error("Error during check-in:", error);
          showNotification(`Error during check-in: ${error.message}`, "error");
          submitBtn.disabled = false;
          submitBtn.innerHTML = originalContent;
        }
        return;
      }

      // ── Optimistic path: close modal + flip room to occupied NOW ──────────
      // The bill/serial come back from the server; we show them on success.
      // On failure we revert the card and the helper shows a loud error.
      window.optimisticWrite({
        key: roomNumber,
        label: "check-in",
        apply() {
          checkinModal.classList.remove("show");
          submitBtn.disabled = false;
          submitBtn.innerHTML = originalContent;
          const snap = _applyCheckinPatch();
          window.dispatchEvent(new CustomEvent("cibaraRoomUpdate", { detail: { type: "checkin" } }));
          return snap;
        },
        rollback(snap) {
          if (snap && snap.room) {
            rooms[roomNumber] = snap.room;
          } else if (rooms[roomNumber]) {
            rooms[roomNumber] = { ...rooms[roomNumber], status: "vacant", guest: null };
          }
          if (typeof renderRooms === "function") renderRooms();
          if (typeof updateStats === "function") updateStats();
          window.dispatchEvent(new CustomEvent("cibaraRoomUpdate", { detail: { type: "checkin" } }));
        },
        request(opId) {
          return apiFetch("/checkin", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(Object.assign({}, _checkinBody, { op_id: opId })),
          });
        },
        onSuccess(result) {
          let message = result.message || "Check-in successful!";
          if (result.serial_number) message += ` (Serial #${result.serial_number})`;
          showNotification(message, "success");
          debouncedFetchData(); // authoritative background hydrate
          _surfaceDocResult();
        },
      });
    });
  } else {
    debugLog("Check-in form not found");
  }

  // Cancel checkout
  const cancelCheckoutBtn = document.getElementById("cancel-checkout-btn");
  if (cancelCheckoutBtn) {
    cancelCheckoutBtn.addEventListener("click", () => {
      checkoutModal.classList.remove("show");
    });
  }

  // ── Edit check-in time (inside the checkout modal) ───────────────────────
  // First edit per stay is free; subsequent edits require the manager
  // password. The counter lives on the room doc as `checkin_time_edit_count`
  // and is incremented server-side by /update_checkin_time.
  // (The check-in pencil's click listener lived here. The pencil is gone —
  // the whole Check-in tile is the target now — and its logic moved into
  // openCheckinTimeEditor(), which updateCheckoutModal() wires to the tile
  // along with the same role/edit-count gate.)

  // ── New-checkin time icon (inside the check-in modal) ────────────────────
  // Opens the shared #edit-time-modal in callback mode. The picked value is
  // stored in #checkin-time-input (hidden) and displayed in
  // #checkin-time-display. The check-in form submit handler reads the
  // hidden input and forwards it to /checkin.
  const editNewCheckinTimeBtn = document.getElementById("edit-new-checkin-time-btn");
  if (editNewCheckinTimeBtn) {
    editNewCheckinTimeBtn.addEventListener("click", () => {
      const hidden  = document.getElementById("checkin-time-input");
      const display = document.getElementById("checkin-time-display");

      // Seed the picker with the currently-stored override (if any),
      // otherwise with "now". Format expected by showEditTimeModal:
      // "YYYY-MM-DD HH:MM".
      let seed = hidden && hidden.value ? hidden.value : "";
      if (!seed) {
        const n = new Date();
        const pad = (x) => String(x).padStart(2, "0");
        seed =
          `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())} ` +
          `${pad(n.getHours())}:${pad(n.getMinutes())}`;
      }

      showEditTimeModal(null, seed, {
        title: "Set Check-in Time",
        submitLabel: "Set Check-in Time",
        // Return false to reject (modal stays open); true/undefined to accept.
        onConfirm: (newCheckInTime) => {
          // Re-validate same-day rule on the client. Server re-validates too.
          const [d, t] = newCheckInTime.split(" ");
          const picked = new Date(`${d}T${t}`);
          const now = new Date();
          const sameDay =
            picked.getFullYear() === now.getFullYear() &&
            picked.getMonth() === now.getMonth() &&
            picked.getDate() === now.getDate();
          if (!sameDay) {
            showNotification(
              "Check-in time must be today. Backdating to a previous day is not supported here.",
              "error"
            );
            return false;
          }
          if (picked.getTime() > now.getTime() + 60 * 1000) {
            showNotification("Check-in time cannot be in the future", "error");
            return false;
          }

          if (hidden) hidden.value = newCheckInTime;
          if (display) {
            // Show "HH:MM" with a hint if it differs from current time.
            const pad = (x) => String(x).padStart(2, "0");
            const hhmm = `${pad(picked.getHours())}:${pad(picked.getMinutes())}`;
            const nowHHMM = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
            display.textContent = hhmm === nowHHMM ? `Now (${hhmm})` : hhmm;
            display.style.color = hhmm === nowHHMM ? "#1a202c" : "#b7791f";
          }
          return true;
        },
      });
    });
  }

  // Apply report filter
  const applyReportFilterBtn = document.getElementById("apply-report-filter");
  if (applyReportFilterBtn) {
    applyReportFilterBtn.addEventListener("click", generateReport);
  }

  // Renew all button
  const renewAllBtn = document.getElementById("renew-all-btn");
  if (renewAllBtn) {
    renewAllBtn.addEventListener("click", async function () {
      const dueRoomElements = document.querySelectorAll(".renewal-item");
      if (dueRoomElements.length === 0) return;

      this.disabled = true;
      this.innerHTML =
        '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';

      const dueRooms = Array.from(dueRoomElements).map((el) => el.dataset.room);

      let successCount = 0;
      let failCount = 0;

      for (const room of dueRooms) {
        try {
          const roomElement = document.querySelector(
            `.renewal-item[data-room="${room}"]`,
          );
          if (!roomElement) continue;

          const buttonElement = roomElement.querySelector(".renew-single-btn");
          if (!buttonElement) continue;

          // Skip already processed rooms
          if (buttonElement.innerHTML === "Renewed" || buttonElement.disabled) {
            continue;
          }

          // Update button UI
          buttonElement.disabled = true;
          buttonElement.innerHTML =
            '<span class="loader" style="width: 10px; height: 10px;"></span>';

          // Try to renew the room
          const success = await triggerRentRenewal(room);

          if (success) {
            successCount++;
            // Update UI to show this room is processed
            roomElement.style.backgroundColor = "#e8f4e5";
            buttonElement.innerHTML = "Renewed";
          } else {
            failCount++;
            buttonElement.disabled = false;
            buttonElement.innerHTML = "Retry";
          }
        } catch (error) {
          console.error(`Error renewing room ${room}:`, error);
          failCount++;
        }
      }

      this.disabled = false;
      this.innerHTML = "Renew All Due Rooms";

      if (successCount > 0) {
        showNotification(
          `Successfully renewed ${successCount} room${
            successCount !== 1 ? "s" : ""
          }`,
          "success",
        );
      }

      if (failCount > 0) {
        showNotification(
          `Failed to renew ${failCount} room${failCount !== 1 ? "s" : ""}`,
          "warning",
        );
      }

      // Close modal if all rooms are successfully processed
      if (failCount === 0) {
        setTimeout(() => {
          if (rentRenewalModal) {
            rentRenewalModal.classList.remove("show");
          }
        }, 1500);
      }
    });
  }

  // Close modals — scope to the nearest backdrop so a nested modal (e.g.
  // the edit-time modal opened from inside the check-in modal) doesn't
  // close every other modal beneath it. Falls back to closing all
  // backdrops if the close button isn't inside one (shouldn't happen,
  // but keeps the old behaviour as a safety net).
  document.querySelectorAll(".close-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const ownBackdrop = e.currentTarget.closest(".modal-backdrop");
      if (ownBackdrop) {
        ownBackdrop.classList.remove("show");
      } else {
        document.querySelectorAll(".modal-backdrop").forEach((modal) => {
          modal.classList.remove("show");
        });
      }

      // Stop camera stream if active
      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
        mediaStream = null;
      }
    });
  });

  // Quick action button toggle
  const quickActionBtn = document.getElementById("quick-action-toggle");
  const quickActionMenu = document.querySelector(".quick-action-menu");

  if (quickActionBtn && quickActionMenu) {
    quickActionBtn.addEventListener("click", function () {
      quickActionMenu.classList.toggle("show");
    });

    // Close menu when clicking outside
    document.addEventListener("click", function (event) {
      if (!event.target.closest(".quick-actions-container")) {
        quickActionMenu.classList.remove("show");
      }
    });
  }

  // Rooms-tab filter bar "more" dropdown — Deep Check / Pending Payments
  // live here. Laundry and Staff live in the floating Quick
  // Actions menu instead — see quick-action-toggle above. Each item's
  // own click handler (maintenance.js / settlements handlers /
  // laundry.js / staff.js) still opens its modal exactly as before; this
  // just handles opening/closing the dropdown itself.
  const roomsMoreBtn = document.getElementById("rooms-filter-more-btn");
  const roomsMoreDropdown = document.getElementById("rooms-filter-more-dropdown");
  if (roomsMoreBtn && roomsMoreDropdown) {
    const _closeRoomsMore = () => {
      roomsMoreDropdown.classList.remove("show");
      roomsMoreBtn.classList.remove("active");
      roomsMoreBtn.setAttribute("aria-expanded", "false");
    };
    roomsMoreBtn.addEventListener("click", function (event) {
      event.stopPropagation();
      const isOpen = roomsMoreDropdown.classList.toggle("show");
      roomsMoreBtn.classList.toggle("active", isOpen);
      roomsMoreBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
    });
    roomsMoreDropdown.addEventListener("click", function (event) {
      if (event.target.closest(".quick-action-item")) {
        _closeRoomsMore();
      }
    });
    document.addEventListener("click", function (event) {
      if (!event.target.closest("#rooms-filter-more")) {
        _closeRoomsMore();
      }
    });
  }

  // Quick renewals button
  const quickRenewBtn = document.getElementById("quick-renew-btn");
  if (quickRenewBtn) {
    quickRenewBtn.addEventListener("click", function () {
      showRenewalModal();
      if (quickActionMenu) {
        quickActionMenu.classList.remove("show");
      }
    });
  }

  // Add Room form submission.
  //
  // `addRoom` was referenced here but defined nowhere (the handler was lost in
  // a refactor), so this line threw "ReferenceError: addRoom is not defined" on
  // EVERY page load — an uncaught error that aborted the rest of this init
  // block — and the Add Room feature did nothing. Defined here now; it posts to
  // the existing /add_room route (routes/rooms.py).
  async function addRoom(event) {
    event.preventDefault();
    const input = document.getElementById("new-room-number");
    const roomNumber = (input ? input.value : "").trim();
    if (!roomNumber) {
      showNotification("Please enter a room number.", "error");
      return;
    }
    const submitBtn = event.target && event.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await apiFetch("/add_room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomNumber }),
      });
      const data = await res.json();
      if (data.success) {
        showNotification(data.message || `Room ${roomNumber} added.`, "success");
        if (input) input.value = "";
        const modal = document.getElementById("add-room-modal");
        if (modal) modal.classList.remove("show");
        if (typeof fetchData === "function") fetchData();
        else if (typeof debouncedFetchData === "function") debouncedFetchData(0);
      } else {
        showNotification(data.message || "Could not add room.", "error");
      }
    } catch (err) {
      console.error("addRoom failed:", err);
      showNotification("Network error while adding room.", "error");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  const addRoomForm = document.getElementById("add-room-form");
  if (addRoomForm) {
    addRoomForm.addEventListener("submit", addRoom);
  }

  // Set default dates for report
  const today = new Date().toISOString().split("T")[0];
  if (document.getElementById("start-date")) {
    document.getElementById("start-date").value = today;
  }
  if (document.getElementById("end-date")) {
    document.getElementById("end-date").value = today;
  }

  // Initialise settings modal + manager access modal.
  // These were called unconditionally but are defined nowhere (removed/renamed
  // in a refactor), so each threw "ReferenceError: … is not defined" and
  // aborted the rest of this init block — the Settings button handler and the
  // cross-device booking listeners below never got wired. `typeof` on an
  // undeclared name is safe (returns "undefined" without throwing), so this
  // runs them if they exist and skips them cleanly if they don't. Settings is
  // separately wired through openSettingsModal where it is opened.
  if (typeof initSettingsModal === "function") initSettingsModal();
  if (typeof initMgrAccessModal === "function") initMgrAccessModal();

  // Settings button in header — query fresh (top-level const may be null at load time)
  const settingsBtnEl = document.getElementById("settings-btn");
  if (settingsBtnEl) {
    settingsBtnEl.addEventListener("click", openSettingsModal);
  }

  // ── Booking added/modified on another device (from google_sync.js) ─────
  // Show a notification AND refresh the upcoming-bookings map so the
  // indicator dot updates without a manual page refresh.
  async function _refreshUpcomingAndRender() {
    // Listener-first: the bookings onSnapshot in google_sync.js already
    // rebuilt `upcomingBookings` from the documents it holds and repainted.
    // An HTTP round trip here would re-read the same bookings server-side for
    // no new information.
    if (CibaraState.listenerFirst) return;
    try {
      const res = await apiFetch("/get_upcoming_bookings");
      if (res && res.ok) {
        const data = await res.json();
        if (data && data.success) {
          CibaraState.setUpcoming(data.upcoming || {});
        }
      }
    } catch (err) {
      console.warn("Failed to refresh upcoming bookings:", err);
      // Fall through and still re-render with whatever we have.
    }
    if (typeof renderRooms === "function") renderRooms();
  }

  // Coalesce rapid bursts (e.g. multi-doc batch writes) into one refresh.
  let _upcomingRefreshTimer = null;
  function _scheduleUpcomingRefresh() {
    if (_upcomingRefreshTimer) return;
    _upcomingRefreshTimer = setTimeout(() => {
      _upcomingRefreshTimer = null;
      _refreshUpcomingAndRender();
    }, 400);
  }

  window.addEventListener("cibaraBookingAdded", function (e) {
    const b = e.detail || {};
    const guestName  = b.name || b.guest_name || "Guest";
    const roomNum    = b.room || b.room_number || "";
    const checkIn    = b.check_in_date || "";
    const todayStr   = new Date().toISOString().split("T")[0];
    const isToday    = checkIn === todayStr;

    const roomInfo   = roomNum ? ` — Room ${roomNum}` : "";
    const whenLabel  = isToday ? "Today" : `Check-in ${checkIn}`;
    const msg        = `📋 New Booking: ${escHtml(guestName)}${roomInfo} (${whenLabel})`;

    if (typeof showNotification === "function") {
      showNotification(msg, "info", 5000);
    }
    _scheduleUpcomingRefresh();
  });

  // Modifications/cancellations may remove or change a dot; refresh too.
  window.addEventListener("cibaraBookingModified", function () {
    _scheduleUpcomingRefresh();
  });

  debugLog("Initialization complete");
});


// ─────────────────────────────────────────────────────────────────────────────
// Live renewal-timer ticker — pure client-side, no polling, no server calls.
//   • Each room-timer / renewal-badge element carries data-renewal-due (epoch ms).
//   • A single setInterval(30s) walks those elements, updates the text, and
//     flips a timer to "Renewal Due" the moment the deadline passes.
//   • A short two-tone beep plays via Web Audio API the first time each room
//     crosses zero in this session — no audio assets, no autoplay friction.
// ─────────────────────────────────────────────────────────────────────────────
(function installRenewalTicker() {
  if (typeof window === "undefined") return;
  if (window.__renewalTickerInstalled) return;
  window.__renewalTickerInstalled = true;

  const TICK_MS = 30 * 1000;          // 30 s — finer than 60 s for cleaner zero-crossing
  const beepedRooms = new Set();      // rooms we've already chimed for this session

  function fmtRemaining(ms) {
    const totalMins = Math.floor(ms / 60000);
    const h = Math.floor(totalMins / 60);
    const m = totalMins % 60;
    if (h === 0 && m <= 30) return `<strong>⚠️ ${m}m left</strong>`;
    return `${h}h ${m}m left`;
  }

  // Two-tone bell using Web Audio. Reuses a single AudioContext across
  // beeps to avoid leaking contexts. Silently no-ops if the browser blocks
  // playback (no user gesture yet) — the visual badge still flips.
  let _audioCtx = null;
  function getAudioCtx() {
    if (_audioCtx) return _audioCtx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try { _audioCtx = new Ctx(); } catch (e) { return null; }
    return _audioCtx;
  }
  function playRenewalBeep() {
    const ctx = getAudioCtx();
    if (!ctx) return;
    try {
      if (ctx.state === "suspended") { ctx.resume().catch(() => {}); }
      const t0 = ctx.currentTime;
      function tone(freq, start, dur) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        osc.connect(gain);
        gain.connect(ctx.destination);
        gain.gain.setValueAtTime(0.0001, t0 + start);
        gain.gain.exponentialRampToValueAtTime(0.20, t0 + start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + start + dur);
        osc.start(t0 + start);
        osc.stop(t0 + start + dur + 0.02);
      }
      tone(880, 0,    0.20);   // higher chime
      tone(660, 0.16, 0.24);   // lower chime, slight overlap for a bell-ish blend
    } catch (e) {
      // Audio failure is non-fatal — visual update is the source of truth.
    }
  }

  function tick() {
    const now = Date.now();

    // Live arrival countdown on the room-grid tiles (data-arrival-due = check-in
    // epoch ms). Only the number text changes; colour is set at render time.
    document.querySelectorAll("[data-arrival-due]").forEach((el) => {
      const due = parseInt(el.getAttribute("data-arrival-due"), 10);
      if (!due || isNaN(due)) return;
      const eta = el.querySelector(".rac-eta");
      if (!eta || typeof _arrivalCountdownText !== "function") return;
      const txt = _arrivalCountdownText(due - now);
      if (eta.textContent !== txt) eta.textContent = txt;
    });

    const nodes = document.querySelectorAll("[data-renewal-due]");
    nodes.forEach((el) => {
      const due = parseInt(el.getAttribute("data-renewal-due"), 10);
      if (!due || isNaN(due)) return;
      const room = el.getAttribute("data-room") || "";
      const remaining = due - now;

      if (remaining <= 0) {
        // Visual flip to the red "Renewal Due" badge, idempotent.
        if (!el.classList.contains("renewal-badge")) {
          el.className = "renewal-badge";
          if (room) el.id = `renewal-badge-${room}`;
          el.innerHTML = "Renewal Due";
        }
        // Beep once per room per session.
        if (room && !beepedRooms.has(room)) {
          beepedRooms.add(room);
          playRenewalBeep();
        }
      } else {
        // If this room had a stale beep mark from a previous expiry that
        // has since been renewed (new due-time in the future), clear it
        // so the next expiry chimes again.
        if (room && beepedRooms.has(room)) beepedRooms.delete(room);

        const txt = fmtRemaining(remaining);
        if (el.innerHTML !== txt) el.innerHTML = txt;
      }
    });
  }

  // Tick immediately so freshly rendered cards reflect the current minute,
  // then every TICK_MS thereafter.
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", tick);
  } else {
    tick();
  }
  setInterval(tick, TICK_MS);
})();

// [perf] optimistic-write UI applied (add-service / add-payment / check-in).
// Kill-switch: window.CIBARA_OPTIMISTIC=false or localStorage CIBARA_OPTIMISTIC=0

// ══════════════════════════════════════════════════════════════════════════════
// Room blocks — take a room (or a whole category) out of sale for a time range
// ══════════════════════════════════════════════════════════════════════════════
// Backend: POST/GET /blocks, DELETE /blocks/<id> (routes/rooms.py). The grid
// shows blocked rooms greyed with a "Blocked · Unblock" chip; blocking a room
// or a category for a date range is done from the Bookings toolbar's Block
// Rooms modal, which also lists and removes active blocks.
function _blkCanManage() {
  const a = window.CibaraAuth;
  return !!(a && a.userCan && a.userCan("room.update"));
}

function roomBlockMarkup(roomNumber, blockId, occupied) {
  if (!blockId) return "";
  const canManage = _blkCanManage();
  if (occupied) {
    // Occupied + held off-sale (a long-stay guest): a compact ban badge in the
    // top-right corner instead of the big bottom pill, so the guest's details
    // stay clear. It sits on the status-bar strip, above the guest-count chip,
    // so the two never overlap (see .room-block-corner).
    if (canManage) {
      return `<button class="room-block-corner room-unblock-btn" data-perm="room.update"
                onclick="handleUnblockClick(event, '${blockId}', '${roomNumber}')"
                title="Blocked — tap to unblock" aria-label="Unblock room ${roomNumber}">
                <i class="fas fa-ban"></i></button>`;
    }
    return `<div class="room-block-corner" title="Blocked — not for sale" aria-label="Room ${roomNumber} blocked"><i class="fas fa-ban"></i></div>`;
  }
  if (!canManage) {
    return `<div class="room-blocked-chip" title="Blocked — not for sale">BLOCKED</div>`;
  }
  if (blockId) {
    return `<button class="room-blocked-chip room-unblock-btn" data-perm="room.update"
              onclick="handleUnblockClick(event, '${blockId}', '${roomNumber}')"
              title="Blocked — tap to remove the block" aria-label="Unblock room ${roomNumber}">
              <i class="fas fa-ban"></i> Blocked · Unblock</button>`;
  }
  // Per-card "Block now" removed — blocking a room/category now lives in the
  // Bookings toolbar (Block Rooms → date-range modal). The grid keeps only the
  // "Blocked · Unblock" chip above for rooms already out of sale.
  return "";
}

async function loadBlocks() {
  try {
    const res = await apiFetch("/blocks");
    if (!res.ok) return;
    const data = await res.json();
    if (!data.success) return;
    const nextMap = data.blocked_now || {};
    const changed = JSON.stringify(nextMap) !== JSON.stringify(blockedNowMap);
    blockedNowMap = nextMap;
    try { localStorage.setItem("cibara_blocked_now", JSON.stringify(nextMap)); } catch (_) { /* storage blocked */ }
    blocksList = data.blocks || [];
    if (changed && typeof renderRooms === "function") renderRooms();
    const modal = document.getElementById("blocks-modal");
    if (modal && modal.classList.contains("show")) { renderBlocksList(); }
  } catch (err) {
    console.warn("[blocks] load failed:", err);
  }
}

async function _blkPost(body) {
  const res = await apiFetch("/blocks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(data.message || `HTTP ${res.status}`);
  return data;
}

async function _blkDelete(blockId) {
  const res = await apiFetch(`/blocks/${encodeURIComponent(blockId)}`, { method: "DELETE" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(data.message || `HTTP ${res.status}`);
}

// Block a room now, asking for a reason so the block carries a trail (who +
// why). The server stamps created_by/created_at; we supply the reason.
async function _blockRoomNow(roomNumber) {
  const reason = prompt(`Block room ${roomNumber} from sale (stays blocked until you unblock it).\n\nReason — who/why (e.g. maintenance, owner use):`);
  if (reason === null) return false;            // cancelled
  const why = reason.trim();
  if (!why) { showNotification("Add a reason so the block has a trail.", "error"); return false; }
  await _blkPost({ scope: "room", room: String(roomNumber), start: new Date().toISOString(), end: null, reason: why });
  showNotification(`Room ${roomNumber} blocked.`, "success");
  await loadBlocks();
  return true;
}

async function handleBlockNowClick(event, roomNumber) {
  event.stopPropagation();
  try {
    await _blockRoomNow(roomNumber);
  } catch (err) {
    showNotification("Could not block room: " + err.message, "error");
  }
}

// Quick-block from the check-in modal: block the room being checked in, then
// close the modal (it can't be checked into while blocked).
async function blockRoomFromCheckin() {
  const sel = document.getElementById("checkin-room-dropdown");
  const room = sel ? sel.value : "";
  if (!room) { showNotification("Select a room first.", "error"); return; }
  try {
    if (await _blockRoomNow(room)) {
      document.getElementById("checkin-modal")?.classList.remove("show");
    }
  } catch (err) {
    showNotification("Could not block room: " + err.message, "error");
  }
}

async function handleUnblockClick(event, blockId, roomNumber) {
  event.stopPropagation();
  if (!confirm(`Remove the block affecting room ${roomNumber}? (If it is a category block, every room in it is released.)`)) return;
  try {
    await _blkDelete(blockId);
    showNotification("Block removed.", "success");
    await loadBlocks();
  } catch (err) {
    showNotification("Could not remove block: " + err.message, "error");
  }
}

function _blkFmt(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const opts = { day: "numeric", month: "short" };
  // Whole-day blocks land on midnight — the "12:00 am" is just noise, so only
  // show a time when the block actually has one.
  if (d.getHours() || d.getMinutes()) { opts.hour = "2-digit"; opts.minute = "2-digit"; }
  return d.toLocaleString("en-IN", opts);
}

function renderBlocksList() {
  const box = document.getElementById("blocks-list");
  if (!box) return;
  if (!blocksList.length) {
    box.innerHTML = `<div style="color:var(--gray);font-size:0.85rem;">No active blocks.</div>`;
    return;
  }
  box.innerHTML = blocksList.map((b) => {
    const what = b.scope === "category" ? `All ${escHtml(b.category)} rooms` : `Room ${escHtml(b.room)}`;
    const span = `${_blkFmt(b.start)} → ${b.end ? _blkFmt(b.end) : "until unblocked"}`;
    // Trail: who blocked, when, and why.
    const who = b.created_by && b.created_by !== "system" ? " · by " + escHtml(b.created_by) : "";
    const when = b.created_at ? " · " + escHtml(_blkFmt(b.created_at)) : "";
    const reason = b.reason ? " · " + escHtml(b.reason) : "";
    return `<div class="blocks-row">
      <div class="blocks-row-text"><strong>${what}</strong>
        <div class="blocks-row-meta">${escHtml(span)}${reason}${who}${when}</div></div>
      <button type="button" class="btn btn-danger blocks-row-del" data-block-id="${escHtml(b.id)}">Unblock</button>
    </div>`;
  }).join("");
}

// Block Rooms: a start date-time and an optional end date-time, each a
// flatpickr picker (the clean light picker used elsewhere in the app). The
// summary echoes the window; blocksList/rooms are globals this section maintains.
function _blkFmtLocalISO(d) {
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes()) + ":00";
}
function _blkFmtPretty(d) {
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: true });
}
function _blkRangeDates() {
  const fp = (document.getElementById("blocks-range") || {})._flatpickr;
  return fp ? fp.selectedDates : [];
}
function _blkInitPickers() {
  if (!window.flatpickr) return;
  const el = document.getElementById("blocks-range");
  if (el && !el._flatpickr) {
    // One range picker: pick the start day+time, then the end day+time. flatpickr
    // keeps each end's own time in selectedDates.
    flatpickr(el, {
      mode: "range", enableTime: true, dateFormat: "d M Y, h:i K",
      minDate: "today", minuteIncrement: 15, disableMobile: true,
      onChange: _renderBlkPicked,
    });
  }
}
function _renderBlkPicked() {
  const el = document.getElementById("blocks-picked");
  if (!el) return;
  const ds = _blkRangeDates();
  if (!ds.length) {
    el.className = "blk-picked";
    el.textContent = "Pick a start date & time, then an end — or pick one and Create block to block until unblocked.";
    return;
  }
  const scope = (document.getElementById("blocks-scope") || {}).value;
  const what = scope === "category"
    ? ((document.getElementById("blocks-category") || {}).selectedOptions || [{}])[0].text || "category"
    : "Room " + (document.getElementById("blocks-room") || {}).value;
  el.className = "blk-picked active";
  el.innerHTML = "<strong>" + escHtml(what) + "</strong> blocked " + escHtml(_blkFmtPretty(ds[0]))
    + " → " + escHtml(ds[1] ? _blkFmtPretty(ds[1]) : "until unblocked");
}

function openBlocksModal() {
  const modal = document.getElementById("blocks-modal");
  if (!modal) return;
  const sel = document.getElementById("blocks-room");
  if (sel) {
    const nums = Object.keys(rooms).sort((a, b) => parseInt(a) - parseInt(b));
    sel.innerHTML = nums.map((n) => `<option value="${escHtml(n)}">${escHtml(n)}</option>`).join("");
  }
  // Reset the range picker (flatpickr); minDate is set in init.
  _blkInitPickers();
  const rangeEl = document.getElementById("blocks-range");
  if (rangeEl && rangeEl._flatpickr) rangeEl._flatpickr.clear(); else if (rangeEl) rangeEl.value = "";
  _renderBlkPicked();
  renderBlocksList();
  modal.classList.add("show");
  loadBlocks();
}

document.addEventListener("DOMContentLoaded", function () {
  // Load the room blocks on every page load so a blocked room shows its state
  // on the grid. loadData also calls loadBlocks(), but that HTTP path doesn't
  // run when the grid renders from the realtime listener (listener-first mode),
  // so without this a blocked room paints un-blocked until the Blocks modal is
  // opened. Gated on CibaraAuth.ready() so apiFetch has a token; independent of
  // the Blocks-modal wiring below (runs even if the modal isn't on the page).
  if (window.CibaraAuth && typeof CibaraAuth.ready === "function") {
    CibaraAuth.ready().then(function () {
      if (typeof loadBlocks === "function") loadBlocks();
    }).catch(function () { /* not signed in — nothing to load */ });
  }
  const modal = document.getElementById("blocks-modal");
  const openBtn = document.getElementById("quick-blocks-btn");
  if (!modal) return;
  const close = () => modal.classList.remove("show");
  if (openBtn) {
    openBtn.addEventListener("click", function () {
      const menu = document.querySelector(".quick-action-menu");
      if (menu) menu.classList.remove("show");
      openBlocksModal();
    });
  }
  // Second entry point: the Bookings-tab toolbar "Block Rooms" button.
  const bkBlocksBtn = document.getElementById("bk-blocks-btn");
  if (bkBlocksBtn) {
    bkBlocksBtn.addEventListener("click", openBlocksModal);
  }
  const closeBtn = modal.querySelector(".close-btn");
  if (closeBtn) closeBtn.addEventListener("click", close);

  const scopeSel = document.getElementById("blocks-scope");
  const syncScope = () => {
    const isRoom = !scopeSel || scopeSel.value === "room";
    document.getElementById("blocks-room-group").style.display = isRoom ? "" : "none";
    document.getElementById("blocks-category-group").style.display = isRoom ? "none" : "";
    _renderBlkPicked(); // scope decides the "what" shown in the summary
  };
  if (scopeSel) { scopeSel.addEventListener("change", syncScope); syncScope(); }
  // Segmented scope buttons drive the hidden <select> (keeps the scope JS as-is).
  document.querySelectorAll(".blk-seg-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll(".blk-seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      if (scopeSel) { scopeSel.value = btn.getAttribute("data-scope"); syncScope(); }
    });
  });
  // Room / category changes refresh the summary; the range picker uses onChange.
  ["blocks-room", "blocks-category"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", _renderBlkPicked);
  });

  const form = document.getElementById("blocks-form");
  if (form) {
    form.addEventListener("submit", async function (e) {
      e.preventDefault();
      const scope = scopeSel.value;
      const ds = _blkRangeDates();
      const sd = ds[0], ed = ds[1] || null;
      if (!sd) { showNotification("Pick a start date & time.", "error"); return; }
      const body = {
        scope,
        start: _blkFmtLocalISO(sd),            // IST, server-side
        end: ed ? _blkFmtLocalISO(ed) : null,  // one date picked = until unblocked
        reason: document.getElementById("blocks-reason").value.trim(),
      };
      if (scope === "room") body.room = document.getElementById("blocks-room").value;
      else body.category = document.getElementById("blocks-category").value;
      try {
        await _blkPost(body);
        showNotification("Block created.", "success");
        form.reset(); syncScope();
        const rp = (document.getElementById("blocks-range") || {})._flatpickr;
        if (rp) rp.clear();
        _renderBlkPicked();
        await loadBlocks();
      } catch (err) {
        showNotification("Could not create block: " + err.message, "error");
      }
    });
  }

  const list = document.getElementById("blocks-list");
  if (list) {
    list.addEventListener("click", async function (e) {
      const btn = e.target.closest(".blocks-row-del");
      if (!btn) return;
      try {
        await _blkDelete(btn.getAttribute("data-block-id"));
        showNotification("Block removed.", "success");
        await loadBlocks();
      } catch (err) {
        showNotification("Could not remove block: " + err.message, "error");
      }
    });
  }
});
