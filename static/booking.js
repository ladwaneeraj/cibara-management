// Booking Module Variables
let bookings = [];
let filteredBookings = [];
let currentBookingFilter = "upcoming";
let _activeBookingForWhatsApp = null; // stores the full booking object currently shown in details modal
let abandonedLeads = null; // follow-up leads (abandoned online bookings); null until first load

// OTA prepaid sources behave identically in the UI (prepaid, settles via OTA,
// no money collected from the guest at the hotel): MMT and Agoda.
const OTA_PREPAID_SOURCES = ["mmt", "agoda"];
function isOtaPrepaid(src) {
  return OTA_PREPAID_SOURCES.includes(src);
}
// Display label for an OTA source badge / details panel.
function otaSourceLabel(src) {
  if (src === "mmt") return "MMT";
  if (src === "agoda") return "Agoda";
  return (src || "").toUpperCase();
}

// --- New-booking in-app cue: a count badge on the Bookings nav + a toast, fed
// by the Firestore booking listener in google_sync.js via the
// "cibara:new-booking" window event. Makes a new online booking visible in the
// ERP at once, even if OS notifications are blocked.
let _newBookingCount = 0;
function _bookingsNavItem() {
  return document.querySelector('.nav-item[data-tab="bookings"]');
}
function _setBookingBadge(n) {
  const nav = _bookingsNavItem();
  if (!nav) return;
  let badge = nav.querySelector(".nav-badge");
  if (!badge) {
    if (getComputedStyle(nav).position === "static") nav.style.position = "relative";
    badge = document.createElement("span");
    badge.className = "nav-badge";
    badge.style.cssText =
      "position:absolute;top:4px;right:12px;min-width:16px;height:16px;padding:0 4px;" +
      "border-radius:8px;background:#e11d48;color:#fff;font-size:10px;line-height:16px;" +
      "text-align:center;font-weight:700;pointer-events:none;";
    nav.appendChild(badge);
  }
  badge.textContent = n > 9 ? "9+" : String(n);
  badge.style.display = n > 0 ? "" : "none";
}
function _clearBookingBadge() {
  _newBookingCount = 0;
  const nav = _bookingsNavItem();
  const badge = nav && nav.querySelector(".nav-badge");
  if (badge) badge.style.display = "none";
}
function _onNewBooking(e) {
  const b = (e && e.detail && e.detail.booking) || {};
  // guest_name is guest-controlled and showNotification writes via innerHTML.
  const esc = window.escHtml || ((s) => s);
  const name = esc(b.guest_name || "Guest");
  const room = b.room ? " · Room " + esc(String(b.room)) : "";
  showNotification("New booking — " + name + room, "success");
  const tab = document.getElementById("bookings-tab");
  if (tab && !tab.classList.contains("hidden")) {
    fetchBookings(); // already on the Bookings screen -> refresh the list
  } else {
    _setBookingBadge(++_newBookingCount); // elsewhere -> flag it on the nav
  }
}

// DOM Elements
document.addEventListener("DOMContentLoaded", function () {
  window.addEventListener("cibara:new-booking", _onNewBooking);
  // Initialize booking tab
  const bookingNavItem = document.querySelector(
    '.nav-item[data-tab="bookings"]',
  );
  if (bookingNavItem) {
    bookingNavItem.addEventListener("click", function () {
      // Update nav items
      document.querySelectorAll(".nav-item").forEach((navItem) => {
        navItem.classList.remove("active");
      });
      this.classList.add("active");

      // Update tabs content
      document.querySelectorAll(".tab-content").forEach((content) => {
        content.classList.add("hidden");
      });

      const bookingsTab = document.getElementById("bookings-tab");
      if (bookingsTab) {
        bookingsTab.classList.remove("hidden");
        fetchBookings(); // Refresh bookings when tab is opened
        _clearBookingBadge(); // seen it — drop the new-booking nav badge
        // Reflect the current online-bookings setting on the toolbar toggle.
        // (loadWebConfig lives in script.js; reach it via window to satisfy
        // the per-file no-undef lint.)
        if (typeof window.loadWebConfig === "function") window.loadWebConfig();
      }
    });
  }

  // New Booking Button
  const newBookingBtn = document.getElementById("new-booking-btn");
  if (newBookingBtn) {
    newBookingBtn.addEventListener("click", showNewBookingModal);
  }

  // MMT Settlements Button
  const mmtSettlementsBtn = document.getElementById("mmt-settlements-btn");
  if (mmtSettlementsBtn) {
    mmtSettlementsBtn.addEventListener("click", showMmtSettlementsModal);
  }

  // Fetch-from-MMT button — manually pull new voucher/settlement emails on
  // demand (instead of waiting for a scheduled poll). Calls /mmt/ingest with
  // the logged-in user's auth, then reloads the bookings list.
  const fetchMmtBtn = document.getElementById("fetch-mmt-btn");
  if (fetchMmtBtn) {
    fetchMmtBtn.addEventListener("click", fetchFromMmt);
  }

  // Close MMT Settlements Modal
  const closeMmtSettlementsBtn = document.getElementById("close-mmt-settlements-btn");
  if (closeMmtSettlementsBtn) {
    closeMmtSettlementsBtn.addEventListener("click", function () {
      const modal = document.getElementById("mmt-settlements-modal");
      if (modal) modal.classList.remove("show");
    });
  }

  // Initialize Booking Form
  initializeBookingForm();

  // Modal close-btn handler is centralized in script.js (scopes to the
  // nearest .modal-backdrop so nested modals don't close their parents).
  // The duplicate handler that used to live here closed every backdrop on
  // the page, which broke the edit-time modal nested inside the check-in
  // modal. Removed intentionally — do not re-add without scoping.

  // Initialize Booking Filters
  document.querySelectorAll(".booking-filter-btn").forEach((btn) => {
    btn.addEventListener("click", function () {
      document.querySelectorAll(".booking-filter-btn").forEach((b) => {
        b.classList.remove("active");
      });
      this.classList.add("active");
      currentBookingFilter = this.dataset.filter;
      renderBookings();
    });
  });

  // Initialize Convert Booking Form
  initializeConvertBookingForm();

  // Initialize Cancel Booking Form
  initializeCancelBookingForm();

  // Initialize Update Booking Form
  initializeUpdateBookingForm();
});

// ── Booking-form price auto-calculator ──────────────────────────────────────
// Returns per-night rate for a room + guest count (mirrors script.js roomPricing)
function getBookingRatePerNight(roomNumber, guestCount) {
  roomNumber = String(roomNumber);
  guestCount = parseInt(guestCount) || 1;
  const n = parseInt(roomNumber);

  if ((n >= 3 && n <= 5) || (n >= 13 && n <= 20)) return 250;
  if (n >= 23 && n <= 27) return guestCount === 1 ? 300 : 500;
  if (["200","201","202","203","204","205","206","207"].includes(roomNumber)) {
    return 1200 + Math.max(0, guestCount - 2) * 300;
  }
  if (n >= 223 && n <= 227) return 900 + Math.max(0, guestCount - 2) * 300;
  if (n >= 220 && n <= 222) return guestCount === 1 ? 450 : 700 + Math.max(0, guestCount - 2) * 300;
  if ((n >= 208 && n <= 211) || n === 215) return guestCount === 1 ? 450 : 700 + Math.max(0, guestCount - 2) * 300;
  if ((n >= 212 && n <= 214) || (n >= 216 && n <= 219)) return guestCount === 1 ? 450 : 700;
  return 500;
}

// Default guest count when a room is first picked — mirrors the room grid /
// check-in rule in script.js (double-occupancy rooms default to 2).
function bookingDefaultGuests(room) {
  var n = parseInt(room, 10);
  if ((n >= 200 && n <= 211) || n === 215 || (n >= 223 && n <= 227) || (n >= 23 && n <= 27)) return 2;
  return 1;
}

// Room category key + short tag for seat tiles / selected rows.
// Reuses script.js's _ROOM_CATEGORY_MAP / _CATEGORY_LABELS (shared globals).
function bookingRoomCat(room) {
  var key = (typeof _ROOM_CATEGORY_MAP !== "undefined" && _ROOM_CATEGORY_MAP.get(String(room))) || "other";
  var full = (typeof _CATEGORY_LABELS !== "undefined" && _CATEGORY_LABELS[key]) || "Room";
  // Short one-word tag for the seat map / selected rows (owner request).
  var tag = { "single-non-attach": "Single", "single-attach": "Single", "double-non-attach": "Double" }[key]
            || full.replace(/ Room$/, "");
  return { key: key, label: full, tag: tag };
}

// "2026-12-12" -> "12 Dec" (for sold-room "booked till" hints).
function mbFmtDate(ymd) {
  var d = new Date(ymd + "T00:00:00");
  if (isNaN(d)) return ymd;
  return d.getDate() + " " + d.toLocaleString("en-US", { month: "short" });
}

// AC rooms in the booking form (200-206, not 207 which has no AC)
const BOOKING_AC_ROOMS = ["200","201","202","203","204","205","206"];
const BOOKING_AC_SURCHARGE = 600;

function updateBookingPriceCalc() {
  const roomSelect   = document.getElementById("booking-room");
  const checkInEl    = document.getElementById("booking-check-in");
  const checkOutEl   = document.getElementById("booking-check-out");
  const guestCountEl = document.getElementById("booking-guest-count");
  const rateEl       = document.getElementById("booking-rate-per-night");
  const totalEl      = document.getElementById("booking-total-amount");
  const nightsEl     = document.getElementById("booking-nights-count");
  const acToggle     = document.getElementById("booking-ac-toggle");
  const acContainer  = document.getElementById("booking-ac-toggle-container");

  const room      = roomSelect ? roomSelect.value : "";
  const checkIn   = checkInEl ? checkInEl.value : "";
  const checkOut  = checkOutEl ? checkOutEl.value : "";
  const guests    = guestCountEl ? parseInt(guestCountEl.value) || 1 : 1;

  // Show/hide AC segmented toggle (only premium rooms have AC)
  const isAcRoom = BOOKING_AC_ROOMS.includes(String(room));
  if (acContainer) acContainer.style.display = isAcRoom ? "" : "none";
  if (!isAcRoom && acToggle) acToggle.checked = false;

  // Sync the AC / Non-AC segmented buttons to the (hidden) checkbox state
  const acSeg = document.getElementById("booking-ac-seg");
  if (acSeg && acToggle) {
    acSeg.querySelectorAll(".bk-acseg-btn").forEach(function (b) {
      b.classList.toggle("active", (b.dataset.ac === "1") === acToggle.checked);
    });
  }

  // Calculate nights
  let nights = 0;
  if (checkIn && checkOut) {
    const ci = new Date(checkIn);
    const co = new Date(checkOut);
    nights = Math.round((co - ci) / (1000 * 60 * 60 * 24));
  }
  if (nightsEl) nightsEl.textContent = nights > 0 ? nights : "0";

  if (!room || nights <= 0) return;

  // Base rate + AC surcharge
  let rate = getBookingRatePerNight(room, guests);
  if (isAcRoom && acToggle && acToggle.checked) rate += BOOKING_AC_SURCHARGE;

  if (rateEl) rateEl.value = rate;
  if (totalEl) {
    totalEl.value = rate * nights;
    // Fire input event so remaining recalculates
    totalEl.dispatchEvent(new Event("input"));
  }
}

// Payment/notes block stays hidden until a room is picked, so the modal opens
// short (dates → room → the rest). Source is always "normal", so the MMT block
// is irrelevant here.
function setBookingDetailVisible(show) {
  var pay = document.getElementById("booking-normal-payment-fields");
  var notes = document.getElementById("booking-notes-group");
  if (pay) pay.style.display = show ? "" : "none";
  if (notes) notes.style.display = show ? "" : "none";
}

// Initialize Booking Form
function initializeBookingForm() {
  const bookingForm = document.getElementById("booking-form");
  if (!bookingForm) return;

  // Handle check dates change
  const checkInDate = document.getElementById("booking-check-in");
  const checkOutDate = document.getElementById("booking-check-out");

  if (checkInDate && checkOutDate) {
    // Update checkout min date when checkin changes
    checkInDate.addEventListener("change", function () {
      checkOutDate.min = this.value;
      if (checkOutDate.value && checkOutDate.value < this.value) {
        checkOutDate.value = this.value;
      }
      checkAvailability();
    });

    checkOutDate.addEventListener("change", function () {
      checkAvailability();
    });
  }

  // Expected check-in time also changes availability (same-day turnover: a room
  // free by the new check-in time should appear once the time is set/changed).
  const checkInTimeEl = document.getElementById("booking-check-in-time");
  if (checkInTimeEl) {
    checkInTimeEl.addEventListener("change", checkAvailability);
  }

  // Rate-per-night field: when manually changed, recalc total
  const ratePerNightEl = document.getElementById("booking-rate-per-night");
  if (ratePerNightEl) {
    ratePerNightEl.addEventListener("input", function () {
      const checkIn  = document.getElementById("booking-check-in")?.value;
      const checkOut = document.getElementById("booking-check-out")?.value;
      if (!checkIn || !checkOut) return;
      const nights = Math.round((new Date(checkOut) - new Date(checkIn)) / (1000 * 60 * 60 * 24));
      const rate   = parseInt(this.value) || 0;
      const totalEl = document.getElementById("booking-total-amount");
      if (totalEl && nights > 0) {
        totalEl.value = rate * nights;
        totalEl.dispatchEvent(new Event("input"));
      }
    });
  }

  // Guest count change → recalc price. Mark it "touched" so picking a room
  // later doesn't overwrite a number the operator set on purpose.
  const guestCountEl = document.getElementById("booking-guest-count");
  if (guestCountEl) {
    const onGuestEdit = () => { guestCountEl.dataset.touched = "1"; updateBookingPriceCalc(); };
    guestCountEl.addEventListener("input", onGuestEdit);
    guestCountEl.addEventListener("change", onGuestEdit);
  }

  // AC toggle change → recalc price. The visible control is the AC / Non-AC
  // segmented toggle, which drives this hidden checkbox.
  const acToggle = document.getElementById("booking-ac-toggle");
  if (acToggle) {
    acToggle.addEventListener("change", updateBookingPriceCalc);
  }
  const acSeg = document.getElementById("booking-ac-seg");
  if (acSeg) {
    acSeg.addEventListener("click", function (e) {
      const b = e.target.closest(".bk-acseg-btn");
      if (!b || !acToggle) return;
      acToggle.checked = b.dataset.ac === "1";
      acToggle.dispatchEvent(new Event("change"));
    });
  }

  // Room selection change → default the guest count to the room grid's default
  // (2 for double-occupancy rooms, else 1 — see bookingDefaultGuests) unless the
  // operator already set it; show/hide AC toggle; recalc price.
  const roomSelect = document.getElementById("booking-room");
  if (roomSelect) {
    roomSelect.addEventListener("change", function () {
      if (roomSelect.value && guestCountEl && guestCountEl.dataset.touched !== "1") {
        guestCountEl.value = bookingDefaultGuests(roomSelect.value);
      }
      setBookingDetailVisible(!!roomSelect.value);
      updateBookingPriceCalc();
    });
  }

  // Clock-style check-in time picker (reuses openClockPicker) for the single form.
  bindTimeButton("booking-check-in-time-btn", "booking-check-in-time", "14:00");

  // Booking Source toggle
  const bookingSourceSelect = document.getElementById("booking-source");
  const normalPaymentFields = document.getElementById("booking-normal-payment-fields");
  const mmtFields = document.getElementById("booking-mmt-fields");

  function handleBookingSourceChange() {
    const source = bookingSourceSelect ? bookingSourceSelect.value : "normal";
    const totalAmountInput = document.getElementById("booking-total-amount");
    const otaTotalInput = document.getElementById("booking-ota-total");
    if (isOtaPrepaid(source)) {
      if (normalPaymentFields) normalPaymentFields.style.display = "none";
      if (mmtFields) mmtFields.style.display = "block";
      // Remove required from hidden field so browser doesn't block submission silently
      if (totalAmountInput) totalAmountInput.removeAttribute("required");
      // Add required to visible MMT field
      if (otaTotalInput) otaTotalInput.setAttribute("required", "");
    } else {
      if (normalPaymentFields) normalPaymentFields.style.display = "block";
      if (mmtFields) mmtFields.style.display = "none";
      // Restore required on total amount for normal/booking.com
      if (totalAmountInput) totalAmountInput.setAttribute("required", "");
      // Remove required from hidden MMT field
      if (otaTotalInput) otaTotalInput.removeAttribute("required");
    }
  }

  if (bookingSourceSelect) {
    bookingSourceSelect.addEventListener("change", handleBookingSourceChange);
    handleBookingSourceChange(); // Apply on load
  }

  // MMT net_receivable auto-calc
  function recalcNetReceivable() {
    const otaTotal = parseFloat(document.getElementById("booking-ota-total")?.value) || 0;
    const otaComm = parseFloat(document.getElementById("booking-ota-commission")?.value) || 0;
    const otaGst = parseFloat(document.getElementById("booking-ota-commission-gst")?.value) || 0;
    const net = otaTotal - otaComm - otaGst;
    const netDisplay = document.getElementById("booking-net-receivable");
    if (netDisplay) netDisplay.textContent = "₹" + (net >= 0 ? net.toFixed(0) : 0);
  }

  ["booking-ota-total", "booking-ota-commission", "booking-ota-commission-gst"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", recalcNetReceivable);
  });

  // Payment Method Selection
  document.querySelectorAll("#booking-form .payment-btn").forEach((btn) => {
    btn.addEventListener("click", function () {
      document.querySelectorAll("#booking-form .payment-btn").forEach((b) => {
        b.classList.remove("active");
      });
      this.classList.add("active");
      const paymentMethod = this.dataset.payment;
      document.getElementById("booking-payment-method").value = paymentMethod;
    });
  });

  // Handle partial payment input
  const totalAmount = document.getElementById("booking-total-amount");
  const partialPayment = document.getElementById("booking-partial-payment");
  const remainingAmount = document.getElementById("booking-remaining-amount");

  if (totalAmount && partialPayment && remainingAmount) {
    // Calculate remaining amount
    const calculateRemaining = () => {
      const total = parseInt(totalAmount.value) || 0;
      const partial = parseInt(partialPayment.value) || 0;
      remainingAmount.textContent = "₹" + (total - partial);
      partialPayment.setCustomValidity(
        partial > total ? "Partial payment cannot exceed total amount" : "");
      // Big computed-total display + "₹rate × N nights" subtext (mockup).
      const disp = document.getElementById("booking-total-display");
      if (disp) disp.textContent = "₹" + total;
      const sub = document.getElementById("booking-total-sub");
      if (sub) {
        const rate = parseInt(document.getElementById("booking-rate-per-night").value) || 0;
        const nights = parseInt(document.getElementById("booking-nights-count").textContent) || 0;
        sub.textContent = (rate && nights) ? ("₹" + rate + " × " + nights + " night" + (nights > 1 ? "s" : "")) : "";
      }
    };

    totalAmount.addEventListener("input", calculateRemaining);
    partialPayment.addEventListener("input", calculateRemaining);
  }

  // OTA Settlement modal wiring
  const otaSettlementForm = document.getElementById("ota-settlement-form");
  if (otaSettlementForm) {
    otaSettlementForm.addEventListener("submit", submitOtaSettlement);
  }

  // ± guest steppers (single + multi, incl. dynamically-added room cards).
  // Delegated once; dispatches input+change so the existing price listeners fire.
  document.addEventListener("click", function (e) {
    const up = e.target.closest(".bk-step-up");
    const dn = e.target.closest(".bk-step-dn");
    if (!up && !dn) return;
    const wrap = (up || dn).closest(".bk-stepper");
    const inp = wrap && wrap.querySelector("input");
    if (!inp) return;
    const min = parseInt(inp.min || "1") || 1;
    let v = (parseInt(inp.value) || min) + (up ? 1 : -1);
    if (v < min) v = min;
    inp.value = v;
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("change", { bubbles: true }));
  });

  // Form submission
  bookingForm.addEventListener("submit", createBooking);
}

// Normalise a typed/pasted Indian mobile to its 10-digit core so the desk can
// enter "+91 98765 43210", "098765 43210" etc. and the booking still goes through.
// Strips everything but digits, then drops a leading 91 (12 digits) or 0 (11).
function cleanMobile(raw) {
  let d = String(raw == null ? "" : raw).replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return d;
}
window.cleanMobile = cleanMobile;

// Create a new booking
async function createBooking(event) {
  event.preventDefault();

  // Get form values
  const room = document.getElementById("booking-room").value;
  const guestName = document.getElementById("booking-guest-name").value;
  const guestMobile = cleanMobile(document.getElementById("booking-guest-mobile").value);
  const checkInDate = document.getElementById("booking-check-in").value;
  const checkInTime = document.getElementById("booking-check-in-time").value; // Get the time
  const checkOutDate = document.getElementById("booking-check-out").value;
  const guestCount = parseInt(
    document.getElementById("booking-guest-count").value,
  );
  const notes = document.getElementById("booking-notes").value;
  const bookingSource = document.getElementById("booking-source")?.value || "normal";

  // AC toggle for rooms 200-206
  const acToggleEl = document.getElementById("booking-ac-toggle");
  const isAc = BOOKING_AC_ROOMS.includes(String(room)) && acToggleEl ? acToggleEl.checked : false;

  // Rate per night (for storage, used in bill calculation reference)
  const ratePerNight = parseInt(document.getElementById("booking-rate-per-night")?.value || 0) || null;

  // OTA vs normal fields (MMT and Agoda are both prepaid OTA sources)
  const isMmt = isOtaPrepaid(bookingSource);
  // For normal bookings, we recompute the total below from rate × nights as a
  // safety net (see "Submit-time recompute"). We still read the form value
  // here so the existing required-field validation works.
  let totalAmount = isMmt
    ? parseInt(document.getElementById("booking-ota-total")?.value || 0)
    : parseInt(document.getElementById("booking-total-amount").value);
  const partialPayment = isMmt ? 0 : parseInt(
    document.getElementById("booking-partial-payment").value || 0,
  );
  const paymentMethod = isMmt ? "ota" : document.getElementById("booking-payment-method").value;

  // OTA-specific fields
  const otaTotal = isMmt ? parseInt(document.getElementById("booking-ota-total")?.value || 0) : null;
  const otaCommission = isMmt ? parseFloat(document.getElementById("booking-ota-commission")?.value || 0) : null;
  const otaCommissionGst = isMmt ? parseFloat(document.getElementById("booking-ota-commission-gst")?.value || 0) : null;

  // Validation checks
  if (
    !room ||
    !guestName ||
    !guestMobile ||
    !checkInDate ||
    !checkInTime || // Validate time is present
    !checkOutDate ||
    !totalAmount
  ) {
    showNotification("Please fill all required fields", "error");
    return;
  }

  if (!isMmt && !/^[0-9]{10}$/.test(guestMobile)) {
    showNotification("Enter a valid 10-digit mobile number", "error");
    return;
  }

  if (isMmt && !otaTotal) {
    showNotification("Please enter OTA total amount for prepaid OTA bookings", "error");
    return;
  }

  // Validate check-in date is not in the past
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const checkIn = new Date(checkInDate);
  checkIn.setHours(0, 0, 0, 0);

  if (checkIn < today) {
    showNotification("Check-in date cannot be in the past", "error");
    return;
  }

  // Validate check-out date is after check-in date
  const checkOut = new Date(checkOutDate);
  checkOut.setHours(0, 0, 0, 0);

  if (checkOut <= checkIn) {
    showNotification("Check-out date must be after check-in date", "error");
    return;
  }

  // ── Submit-time recompute (defence against stale form state) ───────────
  // Several user-reported bugs trace back to the form's `total_amount`
  // field being out of sync with `rate × nights`:
  //
  //   - operator picks a 3-night range, then edits the rate without the
  //     listener firing in the right order
  //   - flatpickr fires onChange twice during range selection and an
  //     intermediate state leaks into the total
  //   - operator types a manual total then changes dates without
  //     re-clicking the rate field
  //
  // We compute the authoritative `nights` from the validated dates above
  // and, for non-MMT bookings where a rate is known, force
  // `totalAmount = ratePerNight × nights`. If the operator deliberately
  // entered a discounted total (e.g. ₹100 off), we still honour it —
  // we only override when the mismatch can't be a deliberate discount
  // (i.e. it's exactly 1× the rate while nights > 1, the classic bug
  // signature).
  if (!isMmt) {
    const computedNights = Math.round(
      (checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60 * 24),
    );
    if (computedNights < 1) {
      showNotification(
        "Check-out must be at least one night after check-in.",
        "error",
      );
      return;
    }

    if (ratePerNight && ratePerNight > 0) {
      const expectedTotal = ratePerNight * computedNights;
      // Classic-bug signature: total equals one night's rate while the
      // stay is multi-night. Force-correct without prompting and let
      // the operator know what we changed.
      if (computedNights > 1 && totalAmount === ratePerNight) {
        totalAmount = expectedTotal;
        const totalEl = document.getElementById("booking-total-amount");
        if (totalEl) totalEl.value = expectedTotal;
        showNotification(
          "Total corrected: ₹" + ratePerNight + " × " + computedNights +
            " nights = ₹" + expectedTotal,
          "info",
        );
      } else if (totalAmount !== expectedTotal) {
        // Any other mismatch — could be a legitimate discount/markup.
        // Ask the operator before changing anything.
        const diff = expectedTotal - totalAmount;
        const direction = diff > 0 ? "less than" : "more than";
        const ok = window.confirm(
          "The total you entered (₹" + totalAmount + ") is " +
            Math.abs(diff) + " " + direction +
            " ₹" + ratePerNight + " × " + computedNights + " nights = ₹" +
            expectedTotal + ".\n\nClick OK to use the computed total (" +
            "₹" + expectedTotal + "), or Cancel to keep ₹" + totalAmount + ".",
        );
        if (ok) {
          totalAmount = expectedTotal;
          const totalEl = document.getElementById("booking-total-amount");
          if (totalEl) totalEl.value = expectedTotal;
        }
        // If not OK, totalAmount stays as the operator entered it.
      }
    }
  }

  // Disable submit button
  const submitBtn = event.target.querySelector("button[type=submit]");
  if (!submitBtn) return;

  const originalContent = submitBtn.innerHTML;
  submitBtn.disabled = true;
  submitBtn.innerHTML =
    '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';

  try {
    // Create booking data
    const bookingData = {
      room,
      guest_name: guestName,
      guest_mobile: guestMobile,
      check_in_date: checkInDate,
      check_in_time: checkInTime, // Include the time
      check_out_date: checkOutDate,
      total_amount: totalAmount,
      paid_amount: partialPayment,
      payment_method: paymentMethod,
      guest_count: guestCount,
      notes,
      photo_path: uploadedPhotoUrl,
      booking_source: bookingSource,
      is_ac: isAc,
      rate_per_night: ratePerNight,
    };

    // Add OTA fields for MMT
    if (isMmt) {
      bookingData.ota_total_amount = otaTotal;
      bookingData.ota_commission = otaCommission;
      bookingData.ota_commission_gst = otaCommissionGst;
      bookingData.net_receivable = otaTotal - otaCommission - otaCommissionGst;
    }

    console.log("Creating booking with data:", bookingData); // Debug log

    // Send request to create booking
    const response = await apiFetch("/create_booking", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bookingData),
    });

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();

    if (result.success) {
      // Close modal and refresh data
      const newBookingModal = document.getElementById("new-booking-modal");
      if (newBookingModal) {
        newBookingModal.classList.remove("show");
      }

      // Reset form
      event.target.reset();

      // Reset AC toggle + price fields
      const acContainer = document.getElementById("booking-ac-toggle-container");
      if (acContainer) acContainer.style.display = "none";
      const acToggleReset = document.getElementById("booking-ac-toggle");
      if (acToggleReset) acToggleReset.checked = false;
      const rateReset = document.getElementById("booking-rate-per-night");
      if (rateReset) rateReset.value = "";
      const nightsReset = document.getElementById("booking-nights-count");
      if (nightsReset) nightsReset.textContent = "0";

      // Reset photo
      uploadedPhotoUrl = null;
      const photoPreviewContainer = document.getElementById(
        "booking-photo-preview-container",
      );
      if (photoPreviewContainer) {
        photoPreviewContainer.style.display = "none";
      }

      // Show success notification
      showNotification("Booking created successfully!", "success");

      // Refresh bookings
      fetchBookings();

      // If we're in calendar view, refresh the calendar
      if (currentCalendarView === "calendar") {
        renderCalendar();
      }
    } else {
      showNotification(result.message || "Error creating booking", "error");
    }
  } catch (error) {
    console.error("Error creating booking:", error);
    showNotification(`Error creating booking: ${error.message}`, "error");
  } finally {
    // Re-enable submit button
    submitBtn.disabled = false;
    submitBtn.innerHTML = originalContent;
  }
}

// ============================================================
// Multi-Room Booking — one submission, several linked room-bookings
// (shared dates/check-in-time, each room its own guest + price). See
// /create_multi_booking in routes/bookings.py for the backend side.
// ============================================================
var _mbPicker = null;

function initMultiBookingModal() {
  var modal = document.getElementById("multi-booking-modal");
  if (!modal) return;

  if (window.flatpickr && !_mbPicker) {
    _mbPicker = flatpickr("#mb-date-range", {
      mode: "range",
      dateFormat: "D, d M",
      minDate: "today",
      disableMobile: true,
      onChange: function (selectedDates) {
        function toYMD(d) {
          return (
            d.getFullYear() + "-" +
            String(d.getMonth() + 1).padStart(2, "0") + "-" +
            String(d.getDate()).padStart(2, "0")
          );
        }
        var ci = document.getElementById("mb-check-in");
        var co = document.getElementById("mb-check-out");
        if (selectedDates.length >= 1 && ci) ci.value = toYMD(selectedDates[0]);
        if (selectedDates.length === 2 && co) {
          co.value = toYMD(selectedDates[1]);
          renderMultiBookingGrid();
        }
      },
    });
  }

  bindTimeButton("mb-check-in-time-btn", "mb-check-in-time", "14:00");

  // Single advance field — re-clamps and re-sums on edit.
  var advTotal = document.getElementById("mb-advance-total");
  if (advTotal) advTotal.addEventListener("input", recalcMultiBookingTotals);

  if (typeof attachMultiBookingMobileLookup === "function") {
    attachMultiBookingMobileLookup(
      document.getElementById("mb-shared-guest-mobile"),
      document.getElementById("mb-shared-guest-name"),
      document.getElementById("mb-shared-mobile-suggestions")
    );
  }

  document.querySelectorAll("#multi-booking-form .payment-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll("#multi-booking-form .payment-btn").forEach(function (b) {
        b.classList.remove("active");
      });
      this.classList.add("active");
      document.getElementById("mb-payment-method").value = this.dataset.payment;
      mbDisarmConfirm();   // summary shows the method → re-confirm after a change
    });
  });

  var closeBtn = modal.querySelector(".close-btn");
  if (closeBtn) {
    closeBtn.addEventListener("click", function () {
      modal.classList.remove("show");
    });
  }

  var form = document.getElementById("multi-booking-form");
  if (form) form.addEventListener("submit", submitMultiBooking);

  // Room map: tap a seat to select/deselect. Delegated so it survives re-paints.
  var grid = document.getElementById("mb-rooms-grid");
  if (grid) {
    grid.addEventListener("click", function (e) {
      // AC pill on an AC-capable seat: toggle AC (selecting the room if needed).
      var acbtn = e.target.closest(".mb-seat-ac");
      if (acbtn) {
        var ar = acbtn.dataset.acroom;
        if (!_mbSelected[ar]) _mbSelected[ar] = { guests: bookingDefaultGuests(ar), ac: true };
        else _mbSelected[ar].ac = !_mbSelected[ar].ac;
        paintMultiGrid();
        return;
      }
      var seat = e.target.closest(".mb-seat");
      if (!seat) return;
      if (seat.classList.contains("booked")) {
        if (seat.dataset.sold) showNotification("Room " + seat.dataset.sold + " is booked till " + mbFmtDate(_mbBookedUntil[seat.dataset.sold]), "info");
        return;
      }
      if (!seat.dataset.room) return;
      var r = seat.dataset.room;
      if (_mbSelected[r]) delete _mbSelected[r];
      else _mbSelected[r] = { guests: bookingDefaultGuests(r), ac: false };
      paintMultiGrid();
    });
  }

  // Selected list: per-room AC toggle, guest stepper, remove. Delegated.
  var selList = document.getElementById("mb-selected-list");
  if (selList) {
    selList.addEventListener("click", function (e) {
      var seg = e.target.closest(".bk-acseg-btn");
      if (seg) {
        var r = seg.dataset.room;
        if (_mbSelected[r]) { _mbSelected[r].ac = (seg.dataset.ac === "1"); paintMultiGrid(); }
        return;
      }
      var up = e.target.closest(".mb-g-up");
      var dn = e.target.closest(".mb-g-dn");
      if (up || dn) {
        var rg = (up || dn).dataset.room;
        if (_mbSelected[rg]) {
          _mbSelected[rg].guests = Math.max(1, (_mbSelected[rg].guests || 1) + (up ? 1 : -1));
          paintMultiGrid();
        }
        return;
      }
      var x = e.target.closest(".mb-sel-x");
      if (x) { delete _mbSelected[x.dataset.room]; paintMultiGrid(); }
    });
  }

  // Booking type switch. Both booking modals carry an identical
  // .bk-mode-switch control; clicking the inactive side swaps modals. This
  // replaced the old "Switch to multi-room booking" text link.
  document.querySelectorAll(".bk-mode-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      setBookingMode(this.dataset.bookingMode);
    });
  });
}

// Reflect the current mode on every .bk-mode-switch on the page. Called by
// the two modal openers so the control is correct however the modal was
// opened (toolbar button, calendar day, or the switch itself).
function syncBookingModeButtons(mode) {
  document.querySelectorAll(".bk-mode-btn").forEach(function (btn) {
    var on = btn.dataset.bookingMode === mode;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  });
}

// Show the booking modal for `mode` ("single" | "multi") and hide the other.
// Each opener resets its own form, so switching always starts clean. That is
// deliberate: the two forms collect different fields (the multi form has no
// OTA commission block, the single form has no per-room rows), and silently
// carrying half the values across would be worse than re-entering them.
function setBookingMode(mode) {
  var single = document.getElementById("new-booking-modal");
  var multi = document.getElementById("multi-booking-modal");
  if (mode === "multi") {
    if (single) single.classList.remove("show");
    openMultiBookingModal();
  } else {
    if (multi) multi.classList.remove("show");
    showNewBookingModal();
  }
}

function multiBookingRoomRowHtml() {
  // Compact grid card: room + guests + per-room price are editable inside each
  // cell. Advance is NOT entered here — it is distributed top-down from the one
  // #mb-advance-total field into each card's hidden .mb-advance (submit reads it).
  return (
    '<div class="mb-room-row">' +
      '<div class="mb-room-row-head">' +
        '<span class="mb-room-badge"><span class="mb-room-num">1</span> Room</span>' +
        '<button type="button" class="mb-remove-room-btn" title="Remove this room">' +
          '<i class="fas fa-times"></i>' +
        '</button>' +
      '</div>' +
      '<div class="mb-card-grid">' +
        '<div class="form-group">' +
          '<label class="form-label">Room</label>' +
          '<select class="form-control mb-room-select" required><option value="">Select dates first</option></select>' +
        '</div>' +
        '<div class="form-group">' +
          '<label class="form-label">Guests</label>' +
          '<div class="bk-stepper">' +
            '<button type="button" class="bk-step-dn" aria-label="Fewer guests">&minus;</button>' +
            '<input type="number" class="form-control bk-step-input mb-guest-count" value="1" min="1" />' +
            '<button type="button" class="bk-step-up" aria-label="More guests">+</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="mb-card-grid mb-room-guest-fields">' +
        '<div class="form-group">' +
          '<label class="form-label">Guest Name</label>' +
          '<input type="text" class="form-control mb-guest-name" placeholder="Full name" required autocomplete="off" />' +
        '</div>' +
        '<div class="form-group" style="position:relative;">' +
          '<label class="form-label">Mobile</label>' +
          '<input type="tel" class="form-control mb-guest-mobile" placeholder="+91 / spaces ok" required inputmode="numeric" autocomplete="off" />' +
          '<div class="mb-mobile-suggestions" style="display:none;"></div>' +
        '</div>' +
      '</div>' +
      '<div class="mb-room-ac-row" style="display:none;align-items:center;justify-content:space-between;background:#f0f9ff;border:1px solid #bae6fd;border-radius:8px;padding:0.4rem 0.6rem;margin-bottom:0.5rem;font-size:0.78rem;">' +
        '<span style="color:#0284c7;font-weight:600;"><i class="fas fa-snowflake"></i> AC Room</span>' +
        '<label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer;margin:0;">' +
          '<input type="checkbox" class="mb-room-ac-toggle" style="width:15px;height:15px;accent-color:#0ea5e9;" />' +
          '<span style="font-size:0.76rem;color:#64748b;">+₹600/night</span>' +
        '</label>' +
      '</div>' +
      '<div class="mb-card-grid">' +
        '<div class="form-group">' +
          '<label class="form-label">Rate/night</label>' +
          '<div class="bk-amt"><span class="bk-amt-cur">₹</span>' +
            '<input type="number" class="form-control mb-rate" placeholder="Rate" min="0" /></div>' +
        '</div>' +
        '<div class="form-group" style="margin-bottom:0;">' +
          '<label class="form-label">Total</label>' +
          '<div class="bk-amt"><span class="bk-amt-cur">₹</span>' +
            '<input type="number" class="form-control mb-total" placeholder="Total" min="0" required /></div>' +
        '</div>' +
      '</div>' +
      '<input type="hidden" class="mb-advance" value="0" />' +
    '</div>'
  );
}

// Distribute the single #mb-advance-total across the room cards, top room first:
// each card is filled up to its own total, the remainder cascades to the next.
// Writes each card's share into its hidden .mb-advance (what submit reads).
function distributeMultiBookingAdvance() {
  var totalEl = document.getElementById("mb-advance-total");
  var pool = totalEl ? (parseInt(totalEl.value) || 0) : 0;
  document.querySelectorAll("#mb-rooms-container .mb-room-row").forEach(function (row) {
    var rowTotal = parseInt(row.querySelector(".mb-total").value || 0);
    var share = Math.max(0, Math.min(pool, rowTotal));
    pool -= share;
    var adv = row.querySelector(".mb-advance");
    if (adv) adv.value = share;
  });
  updateMultiBookingSummary();
}

// Keep each row's "Room N" badge in sync with its position — rows can be
// added/removed in any order, so this just renumbers left to right.
function renumberMultiBookingRooms() {
  document.querySelectorAll("#mb-rooms-container .mb-room-row").forEach(function (row, i) {
    var num = row.querySelector(".mb-room-num");
    if (num) num.textContent = i + 1;
  });
}

function addMultiBookingRoomRow() {
  var container = document.getElementById("mb-rooms-container");
  if (!container) return;
  var wrap = document.createElement("div");
  wrap.innerHTML = multiBookingRoomRowHtml();
  var row = wrap.firstElementChild;
  var sameGuestToggle = document.getElementById("mb-same-guest-toggle");
  if (sameGuestToggle && sameGuestToggle.checked) {
    row.classList.add("mb-same-guest");
    row.querySelector(".mb-guest-name").required = false;
    row.querySelector(".mb-guest-mobile").required = false;
  }
  container.appendChild(row);
  renumberMultiBookingRooms();
  refreshMultiBookingRoomOptions();

  if (typeof attachMultiBookingMobileLookup === "function") {
    attachMultiBookingMobileLookup(
      row.querySelector(".mb-guest-mobile"),
      row.querySelector(".mb-guest-name"),
      row.querySelector(".mb-mobile-suggestions")
    );
  }
  distributeMultiBookingAdvance();
}

function removeMultiBookingRoomRow(rowEl) {
  var container = document.getElementById("mb-rooms-container");
  if (!container || !rowEl) return;
  if (container.children.length <= 1) {
    showNotification("A multi-room booking needs at least one room left — close this modal instead if you want none.", "warning");
    return;
  }
  rowEl.remove();
  renumberMultiBookingRooms();
  refreshMultiBookingRoomOptions();
  distributeMultiBookingAdvance();
}

// "Use the same guest for every room" toggle: hides each row's own
// Guest Name / Mobile fields in favour of one shared pair up top, and
// keeps HTML5 `required` pointed at whichever fields are actually
// visible so the browser doesn't block submission on a hidden field.
function setMultiBookingSameGuestMode(isSame) {
  var sharedFields = document.getElementById("mb-shared-guest-fields");
  var sharedName = document.getElementById("mb-shared-guest-name");
  var sharedMobile = document.getElementById("mb-shared-guest-mobile");
  if (sharedFields) sharedFields.classList.toggle("show", isSame);
  if (sharedName) sharedName.required = isSame;
  if (sharedMobile) sharedMobile.required = isSame;

  document.querySelectorAll("#mb-rooms-container .mb-room-row").forEach(function (row) {
    row.classList.toggle("mb-same-guest", isSame);
    var nameEl = row.querySelector(".mb-guest-name");
    var mobileEl = row.querySelector(".mb-guest-mobile");
    if (nameEl) nameEl.required = !isSame;
    if (mobileEl) mobileEl.required = !isSame;
  });
}

// Rate × nights auto-fill, same idea as the single-room form's calc —
// only while the operator is actively typing in the rate field, so it
// never clobbers a manually-entered total.
function updateMultiBookingRowTotal(rowEl) {
  if (!rowEl) return;
  var rateEl = rowEl.querySelector(".mb-rate");
  var totalEl = rowEl.querySelector(".mb-total");
  var ci = document.getElementById("mb-check-in").value;
  var co = document.getElementById("mb-check-out").value;
  if (!rateEl || !totalEl || !ci || !co) return;
  if (document.activeElement !== rateEl) return;
  var rate = parseInt(rateEl.value || 0);
  if (!rate) return;
  var nights = Math.round((new Date(co) - new Date(ci)) / 86400000);
  if (nights > 0) totalEl.value = rate * nights;
}

// Auto-fills Rate/Night + Total for a room row from its room number and
// guest count, reusing the same per-room pricing table the regular
// booking form uses (getBookingRatePerNight, defined above). Fires when
// the room, guest count, AC toggle, or the shared dates change — NOT on
// every keystroke in the rate field itself, so a manually-typed rate
// (handled by updateMultiBookingRowTotal above) is never overwritten
// mid-edit.
function updateMultiBookingRowRate(rowEl) {
  if (!rowEl) return;
  var roomSelect = rowEl.querySelector(".mb-room-select");
  var guestCountEl = rowEl.querySelector(".mb-guest-count");
  var rateEl = rowEl.querySelector(".mb-rate");
  var totalEl = rowEl.querySelector(".mb-total");
  var acRow = rowEl.querySelector(".mb-room-ac-row");
  var acToggle = rowEl.querySelector(".mb-room-ac-toggle");
  if (!roomSelect || !rateEl || !totalEl) return;

  var room = roomSelect.value;
  if (!room) {
    if (acRow) acRow.style.display = "none";
    return;
  }

  var isAcRoom = ["200", "201", "202", "203", "204", "205", "206"].indexOf(String(room)) !== -1;
  if (acRow) acRow.style.display = isAcRoom ? "flex" : "none";
  if (!isAcRoom && acToggle) acToggle.checked = false;

  var ci = document.getElementById("mb-check-in").value;
  var co = document.getElementById("mb-check-out").value;
  if (!ci || !co) return;
  var nights = Math.round((new Date(co) - new Date(ci)) / 86400000);
  if (nights <= 0) return;

  var guests = parseInt((guestCountEl && guestCountEl.value) || 1) || 1;
  var rate = typeof getBookingRatePerNight === "function" ? getBookingRatePerNight(room, guests) : 0;
  if (isAcRoom && acToggle && acToggle.checked) rate += 600;

  rateEl.value = rate;
  totalEl.value = rate * nights;
  distributeMultiBookingAdvance();
}

function updateAllMultiBookingRowRates() {
  document.querySelectorAll("#mb-rooms-container .mb-room-row").forEach(updateMultiBookingRowRate);
}

function updateMultiBookingSummary() {
  var rows = document.querySelectorAll("#mb-rooms-container .mb-room-row");
  var grandTotal = 0, grandAdvance = 0;
  rows.forEach(function (row) {
    grandTotal += parseInt(row.querySelector(".mb-total").value || 0);
    grandAdvance += parseInt(row.querySelector(".mb-advance").value || 0);
  });
  var totalEl = document.getElementById("mb-grand-total");
  var advEl = document.getElementById("mb-grand-advance");
  var countEl = document.getElementById("mb-grand-room-count");
  if (totalEl) totalEl.textContent = "₹" + grandTotal;
  if (advEl) advEl.textContent = "₹" + grandAdvance;
  if (countEl) countEl.textContent = rows.length;
}

// Re-fetch availability for the shared dates and repopulate every room
// row's dropdown, excluding rooms already picked in OTHER rows so the
// same room can't be selected twice in one submission.
// Wrap a native room <select> in the app's styled, searchable dropdown
// (nice-select.js). Safe to call repeatedly — it re-renders if already wrapped.
function _enhanceRoomSelect(sel) {
  if (sel && window.CibaraSelect) {
    window.CibaraSelect.enhance(sel, {
      search: true, searchPlaceholder: "Search room…",
      noMatchText: "No matching rooms", maxHeight: 300,
    });
  }
}

async function refreshMultiBookingRoomOptions() {
  var ci = document.getElementById("mb-check-in").value;
  var co = document.getElementById("mb-check-out").value;
  var rows = document.querySelectorAll("#mb-rooms-container .mb-room-row");
  if (!ci || !co || !rows.length) return;

  try {
    const response = await apiFetch("/check_availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ check_in_date: ci, check_out_date: co }),
    });
    const result = await response.json();
    if (!result.success) {
      showNotification(result.message || "Error checking availability", "error");
      return;
    }
    // 200s (second floor) first — booked far more often — then 1–27, each ascending.
    var available = (result.available_rooms || []).slice().sort(function (a, b) {
      var a3 = String(a).length >= 3, b3 = String(b).length >= 3;
      if (a3 !== b3) return a3 ? -1 : 1;  // 3-digit rooms (200s) first
      return parseInt(a, 10) - parseInt(b, 10);
    });
    var chosen = Array.prototype.map.call(rows, function (r) {
      return r.querySelector(".mb-room-select").value;
    }).filter(Boolean);

    rows.forEach(function (row) {
      var select = row.querySelector(".mb-room-select");
      var current = select.value;
      var options = available.filter(function (room) {
        return room === current || chosen.indexOf(room) === -1;
      });
      select.innerHTML =
        '<option value="">Select a room</option>' +
        options
          .map(function (room) {
            return (
              '<option value="' + room + '"' +
              (room === current ? " selected" : "") +
              ">Room " + room + "</option>"
            );
          })
          .join("");
      _enhanceRoomSelect(select);
    });
  } catch (error) {
    console.error("Error checking availability for multi-room booking:", error);
  }
}

// ── Multi-room tap grid ─────────────────────────────────────────────────
// Instead of per-room dropdown cards, the operator taps rooms in a grid
// (200s first, then 1–27). Booked rooms (unavailable for the chosen dates)
// are greyed and not selectable. A selected tile expands into a "cube" with
// an AC switch (premium rooms 200–206) and a guest stepper. One shared guest
// name + mobile applies to every room.
var _mbSelected = {};   // room -> { guests, ac }
var _mbAvailable = {};  // room -> true  (selectable for the current dates)
var _mbBookedUntil = {}; // room -> "YYYY-MM-DD" it frees up (sold tiles)
var _mbConfirmArmed = false; // second tap of Create All Bookings actually submits

function _mbRoomOrder(a, b) {
  var a3 = String(a).length >= 3, b3 = String(b).length >= 3;
  if (a3 !== b3) return a3 ? -1 : 1;   // 3-digit rooms (200s) first
  return parseInt(a, 10) - parseInt(b, 10);
}

function mbAllRooms() {
  return Object.keys(window.rooms || {}).sort(_mbRoomOrder);
}

function mbNights() {
  var ci = document.getElementById("mb-check-in").value;
  var co = document.getElementById("mb-check-out").value;
  if (!ci || !co) return 0;
  var n = Math.round((new Date(co) - new Date(ci)) / 86400000);
  return n > 0 ? n : 0;
}

function mbRoomRate(room, sel) {
  var rate = getBookingRatePerNight(room, (sel && sel.guests) || 1);
  if (BOOKING_AC_ROOMS.indexOf(String(room)) !== -1 && sel && sel.ac) {
    rate += BOOKING_AC_SURCHARGE;
  }
  return rate;
}

// One compact row per selected room: AC toggle (premium only) + guest stepper
// + line total + remove. Sorted 200→228 first, then 1→27 (_mbRoomOrder).
function paintSelectedList() {
  var list = document.getElementById("mb-selected-list");
  var cnt = document.getElementById("mb-selected-count");
  if (!list) { recalcMultiBookingTotals(); return; }

  var nights = mbNights();
  var rooms = Object.keys(_mbSelected).sort(_mbRoomOrder);
  if (cnt) cnt.textContent = rooms.length ? "— " + rooms.length + " selected" : "";

  if (!rooms.length) {
    list.innerHTML = '<div class="mb-sel-empty">No rooms yet — tap the map above.</div>';
    recalcMultiBookingTotals();
    return;
  }

  list.innerHTML = rooms.map(function (room) {
    var sel = _mbSelected[room];
    var isAc = BOOKING_AC_ROOMS.indexOf(room) !== -1;
    var line = mbRoomRate(room, sel) * nights;
    var acCtl = isAc
      ? '<div class="bk-acseg bk-acseg-sm" role="group" aria-label="AC">' +
          '<button type="button" class="bk-acseg-btn' + (sel.ac ? "" : " active") + '" data-room="' + room + '" data-ac="0">Non-AC</button>' +
          '<button type="button" class="bk-acseg-btn' + (sel.ac ? " active" : "") + '" data-room="' + room + '" data-ac="1"><i class="fas fa-snowflake"></i> AC</button>' +
        '</div>'
      : '<span class="mb-sel-std">' + bookingRoomCat(room).tag + '</span>';
    return '<div class="mb-sel-row">' +
        '<span class="mb-sel-no">' + room + '</span>' + acCtl +
        '<div class="mb-sel-stp">' +
          '<button type="button" class="mb-g-dn" data-room="' + room + '" aria-label="Fewer guests">&minus;</button>' +
          '<span class="mb-g-val">' + (sel.guests || 1) + '</span>' +
          '<button type="button" class="mb-g-up" data-room="' + room + '" aria-label="More guests">+</button>' +
          '<i class="fas fa-user" aria-hidden="true"></i>' +
        '</div>' +
        '<span class="mb-sel-line">₹' + line + '</span>' +
        '<button type="button" class="mb-sel-x" data-room="' + room + '" aria-label="Remove room"><i class="fas fa-times"></i></button>' +
      '</div>';
  }).join("");

  recalcMultiBookingTotals();
}

// Paint the seat-map from the cached availability (_mbAvailable) + current
// selection — no network. Fetching happens in renderMultiBookingGrid().
function paintMultiGrid() {
  var grid = document.getElementById("mb-rooms-grid");
  var hint = document.getElementById("mb-grid-hint");
  if (!grid) return;

  var all = mbAllRooms();
  if (!all.length) all = Object.keys(_mbAvailable).sort(_mbRoomOrder);
  var second = all.filter(function (r) { return String(r).length >= 3; });
  var first = all.filter(function (r) { return String(r).length < 3; });

  grid.className = "";
  grid.innerHTML = "";
  function section(label, rlist) {
    if (!rlist.length) return;
    var lab = document.createElement("div");
    lab.className = "mb-floor-label";
    lab.textContent = label + " · " + rlist.length + " rooms";
    grid.appendChild(lab);
    var map = document.createElement("div");
    map.className = "mb-seatgrid";
    rlist.forEach(function (room) {
      room = String(room);
      var booked = !_mbAvailable[room];
      var isAc = BOOKING_AC_ROOMS.indexOf(room) !== -1;
      var seld = !!_mbSelected[room];
      var cat = bookingRoomCat(room);
      var seat = document.createElement("div");
      seat.className = "mb-seat cat-" + cat.key + (booked ? " booked" : (seld ? " sel" : ""));
      if (!booked) seat.dataset.room = room;
      var tag;
      if (booked) {
        var until = _mbBookedUntil[room];
        if (until) { seat.dataset.sold = room; seat.title = "Booked till " + mbFmtDate(until); }
        tag = '<span class="mb-seat-tag mb-seat-sold">Sold</span>';
      } else if (isAc) {
        // AC-capable room: tap the pill to toggle AC (its own click target).
        var on = seld && _mbSelected[room].ac;
        tag = '<button type="button" class="mb-seat-ac' + (on ? " on" : "") +
              '" data-acroom="' + room + '"><i class="fas fa-snowflake"></i> AC</button>';
      } else {
        tag = '<span class="mb-seat-tag">' + cat.tag + '</span>';
      }
      seat.innerHTML = '<span class="mb-seat-no">' + room + '</span>' + tag;
      map.appendChild(seat);
    });
    grid.appendChild(map);
  }
  section("Second floor", second);
  section("First floor", first);
  if (hint) hint.textContent = "— tap to select";
  paintSelectedList();
}

// Fetch availability for the chosen dates, then paint the grid.
async function renderMultiBookingGrid() {
  var grid = document.getElementById("mb-rooms-grid");
  var hint = document.getElementById("mb-grid-hint");
  if (!grid) return;
  var ci = document.getElementById("mb-check-in").value;
  var co = document.getElementById("mb-check-out").value;
  if (!ci || !co) {
    grid.className = "mb-grid-empty";
    grid.textContent = "Select dates to see rooms";
    if (hint) hint.textContent = "— select dates first";
    return;
  }
  grid.className = "mb-grid-empty";
  grid.textContent = "Checking availability…";
  try {
    const res = await apiFetch("/check_availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ check_in_date: ci, check_out_date: co }),
    });
    const result = await res.json();
    if (!result.success) {
      showNotification(result.message || "Error checking availability", "error");
      return;
    }
    _mbAvailable = {};
    (result.available_rooms || []).forEach(function (r) { _mbAvailable[String(r)] = true; });
    _mbBookedUntil = result.booked_until || {};
    // Drop any selection that is no longer available for the new dates.
    Object.keys(_mbSelected).forEach(function (r) { if (!_mbAvailable[r]) delete _mbSelected[r]; });
    paintMultiGrid();
  } catch (error) {
    console.error("Error checking availability for multi-room booking:", error);
    grid.className = "mb-grid-empty";
    grid.textContent = "Couldn't load rooms — try again";
  }
}

function mbGrandTotal() {
  var nights = mbNights();
  var total = 0;
  Object.keys(_mbSelected).forEach(function (r) { total += mbRoomRate(r, _mbSelected[r]) * nights; });
  return total;
}

function recalcMultiBookingTotals() {
  var nights = mbNights();
  var rooms = Object.keys(_mbSelected);
  var total = 0, guests = 0;
  rooms.forEach(function (r) {
    total += mbRoomRate(r, _mbSelected[r]) * nights;
    guests += _mbSelected[r].guests || 1;
  });
  var totalEl = document.getElementById("mb-grand-total");
  var subEl = document.getElementById("mb-grand-sub");
  if (totalEl) totalEl.textContent = "₹" + total;
  if (subEl) {
    subEl.textContent = rooms.length
      ? rooms.length + " room" + (rooms.length > 1 ? "s" : "") + " · " +
        guests + " guest" + (guests > 1 ? "s" : "") + " · " + nights + "N"
      : "";
  }
  var adv = document.getElementById("mb-advance-total");
  if (adv && (parseInt(adv.value, 10) || 0) > total) adv.value = total;
  var due = Math.max(0, total - (parseInt(adv && adv.value, 10) || 0));
  var rem = document.getElementById("mb-remaining-amount");
  if (rem) rem.textContent = "₹" + due;
  var foot = document.getElementById("mb-foot-summary");
  if (foot) foot.textContent = rooms.length
    ? rooms.length + " room" + (rooms.length > 1 ? "s" : "") + " · Total ₹" + total + " · Due ₹" + due
    : "Tap rooms on the map to start";
  mbDisarmConfirm();   // any change invalidates a pending confirm
}

// Create All Bookings is a two-tap confirm; this resets it to the first tap.
function mbDisarmConfirm() {
  _mbConfirmArmed = false;
  var bar = document.getElementById("mb-confirm-bar");
  if (bar) { bar.hidden = true; bar.textContent = ""; }
  var btn = document.querySelector("#multi-booking-form button[type=submit]");
  if (btn && !btn.disabled) btn.innerHTML = '<i class="fas fa-check"></i> Create All Bookings';
}

function openMultiBookingModal() {
  var modal = document.getElementById("multi-booking-modal");
  if (!modal) return;

  var form = document.getElementById("multi-booking-form");
  if (form) form.reset();

  _mbSelected = {};
  _mbAvailable = {};

  document.querySelectorAll("#multi-booking-form .payment-btn").forEach(function (btn) {
    btn.classList.remove("active");
  });
  var mbCashBtn = document.querySelector("#multi-booking-form .payment-btn.cash");
  if (mbCashBtn) mbCashBtn.classList.add("active");
  var mbPaymentMethodInput = document.getElementById("mb-payment-method");
  if (mbPaymentMethodInput) mbPaymentMethodInput.value = "cash";

  if (_mbPicker) _mbPicker.clear();
  var ci = document.getElementById("mb-check-in");
  var co = document.getElementById("mb-check-out");
  if (ci) ci.value = "";
  if (co) co.value = "";

  var timeInput = document.getElementById("mb-check-in-time");
  if (timeInput) timeInput.value = "14:00";
  bindTimeButton("mb-check-in-time-btn", "mb-check-in-time", "14:00");

  var advTotal = document.getElementById("mb-advance-total");
  if (advTotal) advTotal.value = 0;

  renderMultiBookingGrid();   // shows the "select dates first" placeholder
  recalcMultiBookingTotals();
  syncBookingModeButtons("multi");
  modal.classList.add("show");
}

async function submitMultiBooking(event) {
  event.preventDefault();

  var checkInDate = document.getElementById("mb-check-in").value;
  var checkOutDate = document.getElementById("mb-check-out").value;
  var checkInTime = document.getElementById("mb-check-in-time").value;
  var bookingSource = document.getElementById("mb-source").value;
  var paymentMethod = document.getElementById("mb-payment-method").value;
  var notes = document.getElementById("mb-notes").value;

  if (!checkInDate || !checkOutDate || !checkInTime) {
    showNotification("Please select check-in/check-out dates and a check-in time", "error");
    return;
  }

  var today = new Date();
  today.setHours(0, 0, 0, 0);
  var checkIn = new Date(checkInDate);
  checkIn.setHours(0, 0, 0, 0);
  if (checkIn < today) {
    showNotification("Check-in date cannot be in the past", "error");
    return;
  }
  var checkOut = new Date(checkOutDate);
  checkOut.setHours(0, 0, 0, 0);
  if (checkOut <= checkIn) {
    showNotification("Check-out date must be after check-in date", "error");
    return;
  }

  var selectedRooms = Object.keys(_mbSelected).sort(_mbRoomOrder);
  if (selectedRooms.length < 2) {
    showNotification("Tap at least 2 rooms — for a single room, use the New Booking form", "error");
    return;
  }

  var sharedGuestName = document.getElementById("mb-shared-guest-name").value.trim();
  var sharedGuestMobile = cleanMobile(document.getElementById("mb-shared-guest-mobile").value);
  if (!sharedGuestName || !sharedGuestMobile) {
    showNotification("Enter the guest name and mobile", "error");
    return;
  }
  if (!/^[0-9]{10}$/.test(sharedGuestMobile)) {
    showNotification("Mobile must be 10 digits", "error");
    return;
  }

  // Advance splits across rooms top-first (200s first), same as before.
  var nights = Math.round((checkOut.getTime() - checkIn.getTime()) / 86400000);
  var advancePool = parseInt(document.getElementById("mb-advance-total").value || 0, 10) || 0;

  // Two-tap confirm: first tap shows the summary, second tap creates.
  if (!_mbConfirmArmed) {
    var gTotal = mbGrandTotal();
    var gDue = Math.max(0, gTotal - advancePool);
    var bar = document.getElementById("mb-confirm-bar");
    if (bar) {
      bar.hidden = false;
      bar.textContent = selectedRooms.length + " rooms · " + mbFmtDate(checkInDate) + "→" + mbFmtDate(checkOutDate) +
        " · ₹" + gTotal + " (₹" + advancePool + " advance, ₹" + gDue + " due) · " +
        (paymentMethod === "online" ? "Online" : "Cash");
    }
    var armBtn = event.target.querySelector("button[type=submit]");
    if (armBtn) armBtn.innerHTML = '<i class="fas fa-check-double"></i> Confirm &amp; Create ₹' + gTotal;
    _mbConfirmArmed = true;
    return;
  }
  _mbConfirmArmed = false;
  var confBar = document.getElementById("mb-confirm-bar");
  if (confBar) confBar.hidden = true;

  var roomsPayload = selectedRooms.map(function (room) {
    var sel = _mbSelected[room];
    var guests = sel.guests || 1;
    var rate = mbRoomRate(room, sel);
    var total = rate * nights;
    var share = Math.max(0, Math.min(advancePool, total));
    advancePool -= share;
    return {
      room: room,
      guest_name: sharedGuestName,
      guest_mobile: sharedGuestMobile,
      guest_count: guests,
      rate_per_night: rate,
      total_amount: total,
      advance: share,
      is_ac: !!(BOOKING_AC_ROOMS.indexOf(String(room)) !== -1 && sel.ac),
    };
  });

  var submitBtn = event.target.querySelector("button[type=submit]");
  var originalContent = '<i class="fas fa-check"></i> Create All Bookings';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';
  }

  try {
    const response = await apiFetch("/create_multi_booking", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        check_in_date: checkInDate,
        check_in_time: checkInTime,
        check_out_date: checkOutDate,
        booking_source: bookingSource,
        payment_method: paymentMethod,
        notes: notes,
        rooms: roomsPayload,
      }),
    });

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();

    if (result.success) {
      document.getElementById("multi-booking-modal").classList.remove("show");
      showNotification(result.message || "Bookings created successfully!", "success");
      fetchBookings();
      if (currentCalendarView === "calendar") renderCalendar();
    } else {
      showNotification(result.message || "Error creating bookings", "error");
    }
  } catch (error) {
    console.error("Error creating multi-room booking:", error);
    showNotification("Error creating bookings: " + error.message, "error");
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = originalContent;
    }
  }
}

document.addEventListener("DOMContentLoaded", initMultiBookingModal);

// Trigger one ingestion pass for a single OTA endpoint. Returns a normalised
// {ok, created, settled, skipped, review, message} result; never throws.
async function _ingestOta(label, endpoint) {
  try {
    const response = await apiFetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.success === false) {
      throw new Error(result.message || `HTTP ${response.status}`);
    }
    return {
      label,
      ok: true,
      created: result.created || 0,
      settled: result.settled || 0,
      skipped: result.skipped_existing || 0,
      review: result.needs_review || 0,
    };
  } catch (error) {
    console.error(`Error fetching from ${label}:`, error);
    return { label, ok: false, message: error.message };
  }
}

// Manually fetch new bookings from BOTH OTA inboxes (MMT + Agoda) in one
// click, then refresh the list. Uses the logged-in user's auth (apiFetch
// attaches the Firebase token), so no ingest secret is needed from the browser.
// The two passes run in parallel and are reported together; a failure in one
// does not abort the other.
async function fetchFromMmt() {
  const btn = document.getElementById("fetch-mmt-btn");
  const original = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-sync-alt fa-spin"></i> Fetching...';
  }
  try {
    // 1) Pull new bookings from both OTA inboxes in parallel.
    const otaResults = await Promise.all([
      _ingestOta("MMT", "/mmt/ingest"),
      _ingestOta("Agoda", "/agoda/ingest"),
    ]);
    // 2) Then reconcile bank payment-advice settlements — runs AFTER booking
    //    ingest so a just-created booking can be matched in the same click.
    const bankResult = await _ingestOta("Settlements", "/bank/settlements/ingest");
    const results = [...otaResults, bankResult];

    const totalCreated = results.reduce((s, r) => s + (r.created || 0), 0);
    const totalSettled = results.reduce((s, r) => s + (r.settled || 0), 0);
    const totalReview = results.reduce((s, r) => s + (r.review || 0), 0);
    const totalSkipped = results.reduce((s, r) => s + (r.skipped || 0), 0);
    const failures = results.filter((r) => !r.ok);

    // Per-source detail for the toast, e.g. "MMT: 2 new · Agoda: 1 new".
    const parts = results
      .filter((r) => r.ok && (r.created > 0 || r.settled > 0))
      .map((r) => {
        let s = `${r.label}: `;
        const bits = [];
        if (r.created > 0) bits.push(`${r.created} new`);
        if (r.settled > 0) bits.push(`${r.settled} settled`);
        return s + bits.join(", ");
      });

    if (totalCreated > 0 || totalSettled > 0) {
      let msg = parts.join(" · ");
      if (totalReview > 0) msg += ` (${totalReview} need review)`;
      showNotification(msg, "success");
    } else if (failures.length === results.length) {
      // Everything failed — surface the first error.
      showNotification(`Fetch failed: ${failures[0].message}`, "error");
    } else if (failures.length > 0) {
      showNotification(
        `${failures.map((f) => f.label).join(", ")} fetch failed; others up to date`,
        "error",
      );
    } else {
      showNotification(
        totalSkipped > 0
          ? "No new bookings (already up to date)"
          : "No new emails found",
        "info",
      );
    }

    // Reload the bookings list so newly-created ones appear.
    await fetchBookings();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  }
}

// Fetch all bookings
async function fetchBookings() {
  try {
    const response = await apiFetch("/get_bookings");
    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();

    if (result.success) {
      bookings = result.bookings;
      renderBookings();
      loadAbandonedLeads(); // refresh the Follow-ups count (and view, if open)
    } else {
      showNotification(result.message || "Error fetching bookings", "error");
    }
  } catch (error) {
    console.error("Error fetching bookings:", error);
    showNotification(`Error fetching bookings: ${error.message}`, "error");
  }
}

// Render bookings based on filter
function renderBookings() {
  const bookingsList = document.getElementById("bookings-list");
  if (!bookingsList) return;

  // Follow-ups is a separate view (abandoned online bookings to recover),
  // not a status filter over `bookings` — it has its own data + cards.
  if (currentBookingFilter === "followups") {
    renderFollowups(bookingsList);
    return;
  }

  // Apply filter
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  filteredBookings = bookings.filter((booking) => {
    const status = booking.status;

    // "All" = every booking, whatever its status (the separate tabs below
    // carve out the subsets). "Cancelled"/"Checked In" each show only their
    // own status.
    if (currentBookingFilter === "all") return true;
    if (currentBookingFilter === "cancelled") return status === "cancelled";
    if (currentBookingFilter === "completed") return status === "checked_in";

    // "Upcoming" = confirmed bookings checking in today or later.
    if (currentBookingFilter === "upcoming") {
      const checkInDate = new Date(booking.check_in_date);
      checkInDate.setHours(0, 0, 0, 0);
      return status === "confirmed" && checkInDate.getTime() >= today.getTime();
    }

    // "Today" = confirmed bookings checking in today.
    if (currentBookingFilter === "today") {
      const checkInDate = new Date(booking.check_in_date);
      checkInDate.setHours(0, 0, 0, 0);
      return status === "confirmed" && checkInDate.getTime() === today.getTime();
    }

    return true;
  });

  // Sort bookings by check-in date AND time
  filteredBookings.sort((a, b) => {
    const dateA = new Date(a.check_in_date);
    const dateB = new Date(b.check_in_date);

    if (
      currentBookingFilter === "completed" ||
      currentBookingFilter === "cancelled"
    ) {
      // Most recent first for past bookings
      if (dateB.getTime() !== dateA.getTime()) {
        return dateB - dateA;
      }
      // If same date, sort by time (most recent first)
      const timeA = a.check_in_time || "23:59";
      const timeB = b.check_in_time || "23:59";
      return timeB.localeCompare(timeA);
    } else {
      // Soonest first for upcoming bookings
      if (dateA.getTime() !== dateB.getTime()) {
        return dateA - dateB;
      }
      // If same date, sort by time (earliest first)
      const timeA = a.check_in_time || "00:00";
      const timeB = b.check_in_time || "00:00";
      return timeA.localeCompare(timeB);
    }
  });

  // Show empty state if no bookings
  if (filteredBookings.length === 0) {
    bookingsList.innerHTML = `
      <div class="empty-state">
        <i class="fas fa-calendar-alt fa-3x"></i>
        <p>No ${currentBookingFilter} bookings found</p>
      </div>
    `;
    return;
  }

  // Render bookings
  let html = "";
  const groupIndex = buildBookingGroupIndex();

  filteredBookings.forEach((booking) => {
    // Format dates for display
    const checkInDate = new Date(booking.check_in_date);
    const checkOutDate = new Date(booking.check_out_date);
    const formattedCheckIn = formatDate(checkInDate);
    const formattedCheckOut = formatDate(checkOutDate);

    // Format check-in time - ALWAYS SHOW IT
    const checkInTime = booking.check_in_time || "14:00"; // Default to 2 PM if not set
    const formattedTime = formatTime(checkInTime);

    // Calculate nights
    const nights = Math.round(
      (checkOutDate - checkInDate) / (1000 * 60 * 60 * 24),
    );

    // Determine status badge color
    let statusBadge = "";
    switch (booking.status) {
      case "confirmed":
        statusBadge = '<span class="status-badge confirmed">Confirmed</span>';
        break;
      case "cancelled":
        statusBadge = '<span class="status-badge cancelled">Cancelled</span>';
        break;
      case "checked_in":
        statusBadge = '<span class="status-badge checked-in">Checked In</span>';
        break;
      default:
        statusBadge = '<span class="status-badge">Unknown</span>';
    }

    // Determine if check-in is today
    const isToday =
      checkInDate.toISOString().split("T")[0] ===
      new Date().toISOString().split("T")[0];
    const todayBadge = isToday ? '<span class="today-badge">Today</span>' : "";

    // Calculate payment status
    const paymentStatus =
      booking.paid_amount === booking.total_amount
        ? '<span class="payment-badge paid">Fully Paid</span>'
        : booking.paid_amount > 0
          ? '<span class="payment-badge partial">Partially Paid</span>'
          : '<span class="payment-badge unpaid">Unpaid</span>';

    // Booking source badge
    const src = booking.booking_source || "normal";
    let sourceBadge = "";
    if (src === "mmt") {
      sourceBadge = '<span class="booking-source-badge src-mmt"><i class="fas fa-globe"></i> MMT</span>';
    } else if (src === "agoda") {
      sourceBadge = '<span class="booking-source-badge src-agoda"><i class="fas fa-globe"></i> Agoda</span>';
    } else if (src === "booking.com") {
      sourceBadge = '<span class="booking-source-badge src-bookingcom"><i class="fas fa-globe"></i> Booking.com</span>';
    } else if (src === "web") {
      sourceBadge = '<span class="booking-source-badge src-web"><i class="fas fa-globe"></i> WEB</span>';
    }
    // Normal (walk-in) bookings: no badge (keeps UI clean)

    // AC badge for rooms 200-206
    const acBadge = booking.is_ac
      ? '<span class="booking-source-badge" style="background:linear-gradient(135deg,#e0f2fe,#bae6fd);color:#0369a1;border:1px solid #7dd3fc;">❄️ AC</span>'
      : "";

    // Multi-room group chip — tells the manager at a glance that this room
    // travels with others (same dates, one group_booking_id).
    const groupSize = booking.group_booking_id
      ? (groupIndex.get(booking.group_booking_id) || []).length
      : 0;
    const groupChip =
      groupSize > 1
        ? `<span class="bk-group-chip"><i class="fas fa-layer-group"></i> Group · ${groupSize}</span>`
        : "";

    // Card accent: cancelled / checked-in / arriving today.
    let stateClass = "";
    if (booking.status === "cancelled") stateClass = "bk-cancelled";
    else if (booking.status === "checked_in") stateClass = "bk-checked-in";
    else if (isToday) stateClass = "bk-arriving-today";

    const balance = booking.balance != null
      ? booking.balance
      : (booking.total_amount || 0) - (booking.paid_amount || 0);
    const balanceNote =
      !isOtaPrepaid(src) && balance > 0
        ? `<span class="bk-balance-note">₹${balance} due</span>`
        : "";

    // A web booking confirms server-side (Razorpay webhook) with no staff action,
    // so it carries a persistent "send the guest their WhatsApp confirmation" cue
    // that stays until staff send it (tracked per device). Walk-in cards keep the
    // plain free wa.me confirmation button.
    const needsWebConfirm =
      src === "web" &&
      booking.status === "confirmed" &&
      !_webConfirmSentSet().has(booking.booking_id);
    const webConfirmCue = needsWebConfirm
      ? `<button type="button" class="bk-web-confirm-btn"
           onclick="event.stopPropagation(); sendWebBookingWhatsApp('${booking.booking_id}')"
           title="Send this guest their booking confirmation on WhatsApp, then mark it done">
           <i class="fab fa-whatsapp" aria-hidden="true"></i> Send WhatsApp confirmation</button>`
      : "";
    // On the Completed tab the stay is over, so the confirmation button gives
    // way to a Review button (opens the guest's WhatsApp with a pre-filled
    // Google-review request for staff to send) plus the invoice number.
    const isCompletedView = currentBookingFilter === "completed";
    const waSent = !!booking.confirm_sent_at || _waConfirmSentSet().has(booking.booking_id);
    const waBtn =
      !isCompletedView && src !== "web" && booking.guest_mobile && booking.status !== "cancelled"
        ? (waSent
            ? `<span class="bk-review-sent"><i class="fas fa-check-circle" aria-hidden="true"></i> Confirmation sent</span>
               <button type="button" class="bk-wa-btn bk-wa-again" title="Send the WhatsApp confirmation to the guest again"
                 onclick="event.stopPropagation(); sendWaConfirmFromCard('${booking.booking_id}')">
                 <i class="fab fa-whatsapp" aria-hidden="true"></i> Send again</button>`
            : `<button type="button" class="bk-wa-btn" title="Send a WhatsApp confirmation to the guest"
                 onclick="event.stopPropagation(); sendWaConfirmFromCard('${booking.booking_id}')">
                 <i class="fab fa-whatsapp" aria-hidden="true"></i> Confirm on WhatsApp</button>`)
        : "";
    const reviewSent = !!booking.review_sent_at || _reviewSentSet().has(booking.booking_id);
    const reviewBtn =
      isCompletedView && booking.guest_mobile
        ? (reviewSent
            ? `<span class="bk-review-sent"><i class="fas fa-check-circle" aria-hidden="true"></i> Review sent</span>
               <button type="button" class="bk-review-btn bk-review-again" title="Ask this guest for a Google review again"
                 onclick="event.stopPropagation(); sendReviewRequest('${booking.booking_id}')">
                 <i class="far fa-star" aria-hidden="true"></i> Send again</button>`
            : `<button type="button" class="bk-review-btn" title="Open WhatsApp to ask this guest for a Google review"
                 onclick="event.stopPropagation(); sendReviewRequest('${booking.booking_id}')">
                 <i class="far fa-star" aria-hidden="true"></i> Ask for review</button>`)
        : "";
    // Bill number is resolved after render (one batched call per Completed view).
    const billNoSlot =
      isCompletedView && booking.stay_id
        ? `<span class="bk-bill-no" data-stay="${escHtml(booking.stay_id)}">Bill …</span>`
        : "";

    // ID-on-file badge: shown once a guest has uploaded (id_collected via the
    // link) or any ID doc is recorded; tap to open the secure viewer.
    const _docMob = String(booking.guest_mobile || "").replace(/\D/g, "");
    const docIcon = (booking.id_collected || booking.id_doc_count > 0)
      ? `<i class="fas fa-id-card" title="ID on file — tap to view" style="color:#059669;margin-left:7px;cursor:pointer;" onclick="event.stopPropagation(); _glViewDocs('${_docMob}')"></i>`
      : "";

    html += `
      <div class="booking-item ${stateClass}" data-id="${booking.booking_id}"
           role="button" tabindex="0">
        <div class="booking-header">
          <div class="booking-room">Room ${booking.room}${booking.is_ac ? ' <span style="font-size:0.7rem;color:#0ea5e9;">❄️</span>' : ''}</div>
          <div class="booking-badges">
            ${statusBadge}
            ${todayBadge}
            ${groupChip}
            ${acBadge}
            ${sourceBadge}
          </div>
        </div>
        <div class="booking-guest">${escHtml(booking.guest_name)}${docIcon}</div>
        <div class="bk-stay-line">
          <i class="fas fa-calendar-check"></i> ${formattedCheckIn}
          <span class="bk-stay-sep">&rarr;</span> ${formattedCheckOut}
          <span class="bk-stay-sep">&middot;</span> ${nights} night${nights !== 1 ? "s" : ""}
          <span class="bk-stay-time"><i class="fas fa-clock"></i> ${formattedTime}</span>
          <span class="bk-stay-sep">&middot;</span>
          <span class="bk-stay-guests"><i class="fas fa-user"></i> ${booking.guest_count || 1} guest${(booking.guest_count || 1) !== 1 ? "s" : ""}</span>
        </div>
        <div class="booking-footer">
          <div class="booking-payment">
            ${paymentStatus}
            ${balanceNote}
            ${billNoSlot}
          </div>
          <div class="booking-amount">${isOtaPrepaid(src) ? "OTA" : "₹" + booking.total_amount}</div>
        </div>
        ${webConfirmCue || ((reviewBtn || waBtn) ? `<div class="booking-actions">${reviewBtn || waBtn}</div>` : "")}
      </div>
    `;
  });

  bookingsList.innerHTML = html;

  // Completed tab: fill in each stay's invoice number (one batched lookup).
  if (currentBookingFilter === "completed") _fillBillNumbers(bookingsList);

  // Notify staff about NEW web bookings so they send the WhatsApp confirmation.
  // Seen ids are tracked per device; on the very first run we seed silently so
  // existing web bookings don't all toast at once — only genuinely new arrivals
  // after that raise a notification.
  try {
    const SEEN_KEY = "cibara_seen_web_bookings";
    const firstRun = localStorage.getItem(SEEN_KEY) === null;
    const seen = new Set(firstRun ? [] : JSON.parse(localStorage.getItem(SEEN_KEY) || "[]"));
    const webConfirmed = bookings.filter((b) => b.booking_source === "web" && b.status === "confirmed");
    const fresh = webConfirmed.filter((b) => !seen.has(b.booking_id));
    webConfirmed.forEach((b) => seen.add(b.booking_id));
    localStorage.setItem(SEEN_KEY, JSON.stringify([...seen]));
    if (!firstRun && fresh.length && typeof showNotification === "function") {
      const f = fresh[0];
      showNotification(
        fresh.length === 1
          ? `🌐 New web booking: ${f.guest_name} (Room ${f.room}) — send the WhatsApp confirmation`
          : `🌐 ${fresh.length} new web bookings — send their WhatsApp confirmations`,
        "info",
      );
    }
  } catch (e) {
    /* localStorage unavailable — the on-card cue still prompts staff */
  }

  // The whole card is the tap target (the old eye-icon button was a 32px
  // target on a 300px card). Keyboard access via role=button + Enter/Space.
  bookingsList.querySelectorAll(".booking-item").forEach((card) => {
    const open = () => showBookingDetails(card.dataset.id);
    card.addEventListener("click", open);
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    });
  });
}

// ── Multi-room booking groups ───────────────────────────────────────────────
// Bookings created through the multi-room flow each get their own document
// but share a group_booking_id (see /create_multi_booking in
// routes/bookings.py). Cancelled rooms are excluded — a cancelled room must
// not appear on a confirmation or arrivals sheet.
function buildBookingGroupIndex(source) {
  const index = new Map();
  (source || bookings).forEach((b) => {
    if (!b.group_booking_id || b.status === "cancelled") return;
    if (!index.has(b.group_booking_id)) index.set(b.group_booking_id, []);
    index.get(b.group_booking_id).push(b);
  });
  index.forEach((list) =>
    list.sort((a, b) => String(a.room).localeCompare(String(b.room), undefined, { numeric: true })),
  );
  return index;
}

// Every non-cancelled room that shares this booking's group. Returns [booking]
// for a plain single-room booking, so callers never need to special-case it.
function getBookingGroupMembers(booking) {
  if (!booking || !booking.group_booking_id || booking.status === "cancelled") {
    return booking ? [booking] : [];
  }
  const members = buildBookingGroupIndex().get(booking.group_booking_id) || [];
  return members.length ? members : [booking];
}

// Helper function to format time
function formatTime(timeStr) {
  if (!timeStr) return "2:00 PM"; // Default display

  // timeStr is in HH:MM format
  const [hours, minutes] = timeStr.split(":");
  const hour = parseInt(hours);
  const ampm = hour >= 12 ? "PM" : "AM";
  const displayHour = hour % 12 || 12;

  return `${displayHour}:${minutes} ${ampm}`;
}

// Format date for display
function formatDate(date) {
  const options = {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  };
  return date.toLocaleDateString("en-US", options);
}

// Format date-time for display
function formatDateTime(dateStr) {
  if (!dateStr) return "N/A";

  const date = new Date(dateStr);
  const options = {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  };

  return date.toLocaleDateString("en-US", options);
}

// Show booking details modal - Updated
function showBookingDetails(bookingId) {
  const booking = bookings.find((b) => b.booking_id === bookingId);
  if (!booking) return;

  // Store for WhatsApp and other actions
  _activeBookingForWhatsApp = booking;

  const detailsModal = document.getElementById("booking-details-modal");
  if (!detailsModal) return;

  // Calculate stay duration
  const checkInDate = new Date(booking.check_in_date);
  const checkOutDate = new Date(booking.check_out_date);
  const nights = Math.round(
    (checkOutDate - checkInDate) / (1000 * 60 * 60 * 24),
  );

  // Format dates
  const formattedCheckIn = formatDate(checkInDate);
  const formattedCheckOut = formatDate(checkOutDate);
  // "Booked On": createdAt carries the real IST time ("YYYY-MM-DD HH:MM:SS");
  // booking_date is date-only, so for legacy rows show just the date rather than
  // a misleading 05:30 AM (date-only parsed as UTC midnight).
  const bookingDate = booking.createdAt
    ? formatDateTime(String(booking.createdAt).replace(" ", "T"))
    : (booking.booking_date ? formatDate(new Date(booking.booking_date)) : "N/A");

  // Format check-in time with default
  const checkInTime = booking.check_in_time || "14:00";
  const formattedTime = formatTime(checkInTime);

  // Set booking details
  document.getElementById("details-booking-id").textContent = bookingId;
  // Room number with AC indicator in details modal
  const roomEl = document.getElementById("details-room-number");
  if (roomEl) {
    roomEl.innerHTML = booking.is_ac
      ? `${booking.room} <span style="font-size:0.7rem;background:#e0f2fe;color:#0369a1;border:1px solid #7dd3fc;border-radius:10px;padding:1px 6px;font-weight:600;">❄️ AC</span>`
      : booking.room;
  }
  const detailsGuestNameEl = document.getElementById("details-guest-name");
  if (detailsGuestNameEl) {
    // Guest name as a safe text node, then prepend a static "WEB" badge for
    // online (website) bookings — mirrors the "MMT" badge used for OTA stays.
    detailsGuestNameEl.textContent = booking.guest_name;
    if (booking.booking_source === "web") {
      detailsGuestNameEl.insertAdjacentHTML(
        "afterbegin",
        '<span style="background:#0c6fcd;color:#fff;font-size:0.65rem;font-weight:700;padding:1px 6px;border-radius:4px;margin-right:5px;vertical-align:middle;letter-spacing:0.03em;">WEB</span>',
      );
    }
  }
  document.getElementById("details-guest-mobile").textContent = booking.guest_mobile;
  document.getElementById("details-guest-mobile-link").href = `tel:${booking.guest_mobile}`;
  document.getElementById("details-check-in").textContent = formattedCheckIn;
  document.getElementById("details-check-in-time").textContent = `Expected at ${formattedTime}`;
  document.getElementById("details-check-out").textContent = formattedCheckOut;
  document.getElementById("details-booking-date").textContent = bookingDate;
  document.getElementById("details-nights").textContent = `${nights} night${nights !== 1 ? "s" : ""}`;
  document.getElementById("details-guests").textContent = `${booking.guest_count || 1} guest${(booking.guest_count || 1) !== 1 ? "s" : ""}`;
  document.getElementById("details-notes").textContent = booking.notes || "—";

  // ── Attribution: "Booked by ..." inline near the booking date ───────────
  // Idempotent — re-uses the same span on re-opens.
  if (window.CibaraUsers) {
    const dateEl = document.getElementById("details-booking-date");
    if (dateEl) {
      let attrEl = document.getElementById("details-booked-by");
      if (!attrEl) {
        attrEl = document.createElement("span");
        attrEl.id = "details-booked-by";
        attrEl.style.cssText =
          "margin-left:8px;font-size:11px;color:#6b7280;";
        dateEl.parentElement && dateEl.parentElement.appendChild(attrEl);
      }
      const who = booking.bookedBy || booking.createdBy;
      if (who) {
        attrEl.innerHTML = "by <strong style=\"color:#1e293b\">" +
          (function (s) { return String(s).replace(/[&<>"']/g, function (c) {
            return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
          }); })(window.CibaraUsers.nameOf(who)) +
          "</strong>";
        attrEl.style.display = "";
      } else {
        attrEl.style.display = "none";
      }
    }
  }

  // Status badge
  const statusEl = document.getElementById("details-status");
  if (statusEl) {
    const statusLabels = { confirmed: "Confirmed", checked_in: "Checked In", cancelled: "Cancelled" };
    const statusColors = { confirmed: "var(--primary)", checked_in: "var(--success)", cancelled: "var(--danger)" };
    const s = booking.status;
    statusEl.innerHTML = `<span style="background:${statusColors[s] || "var(--gray)"};color:#fff;font-size:0.7rem;font-weight:600;padding:2px 8px;border-radius:12px;">${statusLabels[s] || s}</span>`;
  }

  // Display photo if available
  const photoContainer = document.getElementById("details-photo-container");
  if (photoContainer) {
    if (booking.photo_path) {
      const photoImg = document.getElementById("details-guest-photo");
      if (photoImg) photoImg.src = booking.photo_path;
      photoContainer.style.display = "block";
    } else {
      photoContainer.style.display = "none";
    }
  }

  // ── Multi-room group banner + WhatsApp button label ─────────────────────
  // A room booked through the multi-room flow shares a group_booking_id with
  // its siblings. Surfacing that here is what makes the single combined
  // WhatsApp confirmation predictable: the manager can see it will cover all
  // the listed rooms before pressing WA.
  const groupMembers = getBookingGroupMembers(booking);
  const isGroup = groupMembers.length > 1;
  // Warm the ID-upload links so the WhatsApp message can include them without
  // an await between the tap and window.open (pop-up blockers).
  prefetchIdLinks(isGroup ? groupMembers.map((m) => m.booking_id) : [bookingId]);
  // Show any ID the guest has already uploaded (via the link or captured at the
  // desk), so the desk can verify it right here.
  renderBookingIdDocs(booking);
  const groupBanner = document.getElementById("details-group-banner");
  if (groupBanner) {
    if (isGroup) {
      const escRoom = (s) =>
        String(s).replace(/[&<>"']/g, (c) => ({
          "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
        })[c]);
      const groupTotal = groupMembers.reduce((s, m) => s + (m.total_amount || 0), 0);
      const groupPending = groupMembers.reduce(
        (s, m) => s + (m.balance != null ? m.balance : (m.total_amount || 0) - (m.paid_amount || 0)),
        0,
      );
      const pendingBadge =
        groupPending > 0
          ? `<span style="background:#fef2f2;color:#dc2626;font-size:0.72rem;font-weight:700;padding:3px 10px;border-radius:999px;border:1px solid #fecaca;white-space:nowrap;">₹${groupPending} pending</span>`
          : `<span style="background:#ecfdf5;color:#059669;font-size:0.72rem;font-weight:700;padding:3px 10px;border-radius:999px;border:1px solid #a7f3d0;white-space:nowrap;">Fully paid</span>`;
      // Each chip switches the details modal to that room (showBookingDetails
      // repopulates in place). The current room stays highlighted.
      const chips = groupMembers
        .map((m) => {
          const cur = m.booking_id === bookingId;
          return `<button type="button" onclick="showBookingDetails('${escRoom(m.booking_id)}')" ` +
            `title="View Room ${escRoom(m.room)}" style="background:${cur ? "#1d4ed8" : "#fff"};color:${cur ? "#fff" : "#475569"};` +
            `border:1px solid ${cur ? "#1d4ed8" : "#e2e8f0"};border-radius:7px;padding:3px 0;width:38px;text-align:center;` +
            `font-size:0.72rem;font-weight:700;cursor:pointer;line-height:1.3;">${escRoom(m.room)}</button>`;
        })
        .join("");
      // Reset the container's own class styling; the wrapper below owns the look.
      groupBanner.style.cssText = "display:block;padding:0;background:none;border:0;margin-bottom:0.75rem;";
      groupBanner.innerHTML =
        `<div style="background:linear-gradient(135deg,#eff4ff,#f3f0ff);border:1px solid #e2e8f0;border-radius:12px;padding:9px 11px;">` +
          `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:7px;">` +
            `<div style="font-size:0.84rem;font-weight:700;color:#1e293b;"><i class="fas fa-layer-group" style="color:#1d4ed8;"></i> ${groupMembers.length}-room booking</div>` +
            `<div style="display:flex;align-items:center;gap:8px;">` +
              `<span style="font-size:0.76rem;color:#64748b;font-weight:600;">₹${groupTotal}</span>${pendingBadge}` +
            `</div>` +
          `</div>` +
          `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:8px;">${chips}</div>` +
          `<button type="button" onclick="openGuestListEditor('${escRoom(booking.group_booking_id)}')" ` +
            `style="width:100%;background:linear-gradient(135deg,#1d4ed8,#1e3a8a);color:#fff;border:0;border-radius:9px;` +
            `padding:8px;font-size:0.8rem;font-weight:700;cursor:pointer;box-shadow:0 3px 9px rgba(29,78,216,.24);">` +
            `<i class="fas fa-users"></i> Edit guests &amp; send IDs</button>` +
          `<div style="margin-top:6px;font-size:0.68rem;color:#94a3b8;text-align:center;">` +
            `Tap a room to view it · each guest gets their own ID link.</div>` +
        `</div>`;
      groupBanner.style.display = "";
    } else {
      groupBanner.style.display = "none";
      groupBanner.innerHTML = "";
    }
  }
  const waBtnLabel = document.querySelector("#send-whatsapp-btn span");
  if (waBtnLabel) waBtnLabel.textContent = isGroup ? `WA ×${groupMembers.length}` : "WA";

  // For OTA prepaid (MMT / Agoda): hide the payment section (no money
  // collected from the guest at the hotel).
  const isMmt = isOtaPrepaid(booking.booking_source);
  const paymentSection = document.getElementById("details-payment-section");
  if (paymentSection) paymentSection.style.display = isMmt ? "none" : "";

  // Normal bookings: populate payment fields
  if (!isMmt) {
    const totEl = document.getElementById("details-total-amount");
    const paidEl = document.getElementById("details-paid-amount");
    const balEl = document.getElementById("details-balance");
    totEl.textContent = `₹${booking.total_amount}`;
    paidEl.textContent = `₹${booking.paid_amount}`;
    balEl.textContent = `₹${booking.balance}`;
    // In a group the banner already shows the group total, so shrink this
    // per-room money block (it was dominating the modal for multi-room bookings).
    [totEl, paidEl, balEl].forEach((el) => { if (el) el.style.fontSize = isGroup ? "1.05rem" : ""; });
  }

  // OTA Section
  const otaSection = document.getElementById("details-ota-section");
  if (otaSection) {
    if (isMmt) {
      otaSection.style.display = "block";
      const srcEl = document.getElementById("details-booking-source");
      if (srcEl) srcEl.textContent = otaSourceLabel(booking.booking_source) + " Prepaid";
      const otaTotalEl = document.getElementById("details-ota-total");
      const otaCommEl  = document.getElementById("details-ota-commission");
      const netRecvEl  = document.getElementById("details-net-receivable");
      const settlStatusEl = document.getElementById("details-settlement-status");
      if (otaTotalEl) otaTotalEl.textContent = "₹" + (booking.ota_total_amount || 0);
      if (otaCommEl)  otaCommEl.textContent  = "₹" + ((booking.ota_commission || 0) + (booking.ota_commission_gst || 0));
      if (netRecvEl)  netRecvEl.textContent  = "₹" + (booking.net_receivable || 0);
      if (settlStatusEl) {
        const received = booking.settlement_status === "received";
        settlStatusEl.innerHTML = received
          ? '<span style="background:var(--success);color:#fff;font-size:0.7rem;font-weight:600;padding:2px 8px;border-radius:12px;">✓ Received</span>'
          : '<span style="background:#f39c12;color:#fff;font-size:0.7rem;font-weight:600;padding:2px 8px;border-radius:12px;">Pending</span>';
      }
    } else {
      otaSection.style.display = "none";
    }
  }

  // Mark Settlement Button
  const markSettlementBtn = document.getElementById("mark-settlement-btn");
  if (markSettlementBtn) {
    const showSettle = isMmt && booking.settlement_status !== "received";
    markSettlementBtn.style.display = showSettle ? "block" : "none";
    if (showSettle) {
      markSettlementBtn.onclick = () => {
        showOtaSettlementModal(bookingId, booking);
      };
    }
  }

  // Set up action buttons based on booking status
  const updateBtn = document.getElementById("update-booking-btn");
  const convertBtn = document.getElementById("convert-booking-btn");
  const cancelBtn = document.getElementById("cancel-booking-btn");
  const addPaymentBtn = document.getElementById("add-payment-btn");

  if (updateBtn)
    updateBtn.style.display = booking.status === "confirmed" ? "block" : "none";
  if (convertBtn) {
    // Show convert button for confirmed bookings that are today or in the past
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const checkIn = new Date(booking.check_in_date);
    checkIn.setHours(0, 0, 0, 0);

    convertBtn.style.display =
      booking.status === "confirmed" && checkIn <= today ? "block" : "none";
  }
  if (cancelBtn)
    cancelBtn.style.display = booking.status === "confirmed" ? "block" : "none";
  if (addPaymentBtn) {
    // MMT is prepaid — no payment to collect from guest
    addPaymentBtn.style.display =
      booking.status === "confirmed" && booking.balance > 0 && !isMmt
        ? "block" : "none";
  }

  // Set up button event listeners
  if (updateBtn) {
    updateBtn.onclick = () => {
      showUpdateBookingModal(bookingId);
      detailsModal.classList.remove("show");
    };
  }

  if (convertBtn) {
    convertBtn.onclick = () => {
      showConvertBookingModal(bookingId);
      detailsModal.classList.remove("show");
    };
  }

  if (cancelBtn) {
    cancelBtn.onclick = () => {
      showCancelBookingModal(bookingId);
      detailsModal.classList.remove("show");
    };
  }

  if (addPaymentBtn) {
    addPaymentBtn.onclick = () => {
      showAddPaymentModal(bookingId);
      detailsModal.classList.remove("show");
    };
  }

  // Show the modal
  detailsModal.classList.add("show");
}

// Updated checkAvailability function for frontend
async function checkAvailability() {
  const checkInDate = document.getElementById("booking-check-in").value;
  const checkOutDate = document.getElementById("booking-check-out").value;
  const roomSelect = document.getElementById("booking-room");

  if (!roomSelect) return;
  if (!checkInDate || !checkOutDate) {
    // No dates yet → rooms stay locked (they depend on the dates).
    roomSelect.innerHTML = '<option value="">Select dates first</option>';
    roomSelect.disabled = true;
    return;
  }

  try {
    // Show loading indicator
    roomSelect.innerHTML = '<option value="">Checking availability...</option>';

    const response = await apiFetch("/check_availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        check_in_date: checkInDate,
        check_out_date: checkOutDate,
        // Expected check-in time so an occupied room that frees up before it
        // (same-day turnover) is offered, not hidden for the whole day.
        check_in_time: (document.getElementById("booking-check-in-time") || {}).value || "",
      }),
    });

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();

    if (result.success) {
      // Populate room select with available rooms
      const availableRooms = result.available_rooms;

      if (availableRooms.length === 0) {
        roomSelect.innerHTML = '<option value="">No rooms available</option>';
        showNotification(
          "No rooms available for the selected dates",
          "warning",
        );
      } else {
        roomSelect.innerHTML = '<option value="">Select a room</option>';

        // Group by floor: 3-digit rooms (200–228) are second floor, 1–27 first.
        const firstFloor = availableRooms.filter(
          (room) => String(room).length < 3,
        );
        const secondFloor = availableRooms.filter(
          (room) => String(room).length >= 3,
        );

        // Sort rooms numerically within each floor
        firstFloor.sort((a, b) => parseInt(a) - parseInt(b));
        secondFloor.sort((a, b) => parseInt(a) - parseInt(b));

        // Second-floor rooms (200s) first — they're booked far more often.
        if (secondFloor.length > 0) {
          const secondFloorGroup = document.createElement("optgroup");
          secondFloorGroup.label = "Second Floor";

          secondFloor.forEach((room) => {
            const option = document.createElement("option");
            option.value = room;
            option.textContent = `Room ${room}`;
            secondFloorGroup.appendChild(option);
          });

          roomSelect.appendChild(secondFloorGroup);
        }

        if (firstFloor.length > 0) {
          const firstFloorGroup = document.createElement("optgroup");
          firstFloorGroup.label = "First Floor";

          firstFloor.forEach((room) => {
            const option = document.createElement("option");
            option.value = room;
            option.textContent = `Room ${room}`;
            firstFloorGroup.appendChild(option);
          });

          roomSelect.appendChild(firstFloorGroup);
        }

        // Rooms loaded → unlock the control and auto-calculate price.
        roomSelect.disabled = false;
        _enhanceRoomSelect(roomSelect);
        updateBookingPriceCalc();

        console.log(
          `Found ${availableRooms.length} available rooms for dates ${checkInDate} to ${checkOutDate}`,
        );
      }
    } else {
      roomSelect.innerHTML =
        '<option value="">Error checking availability</option>';
      showNotification(
        result.message || "Error checking availability",
        "error",
      );
    }
  } catch (error) {
    console.error("Error checking availability:", error);
    roomSelect.innerHTML =
      '<option value="">Error checking availability</option>';
    showNotification(`Error checking availability: ${error.message}`, "error");
  }
}

// Helper function to check if a date is today
function isToday(dateStr) {
  const date = new Date(dateStr);
  const today = new Date();

  return (
    date.getDate() === today.getDate() &&
    date.getMonth() === today.getMonth() &&
    date.getFullYear() === today.getFullYear()
  );
}

// Show new booking modal
// Show new booking modal
function showNewBookingModal() {
  const modal = document.getElementById("new-booking-modal");
  if (!modal) return;

  // Reset form
  const form = document.getElementById("booking-form");
  if (form) form.reset();

  // Reset room select — locked until the user picks dates (rooms depend on them).
  const roomSelect = document.getElementById("booking-room");
  if (roomSelect) {
    roomSelect.innerHTML = '<option value="">Select dates first</option>';
    roomSelect.disabled = true;
    // Re-render the styled dropdown so it doesn't keep showing a stale room.
    _enhanceRoomSelect(roomSelect);
  }

  // Dates start empty: the operator picks them first, which unlocks the room
  // list, which reveals the rest of the form.
  const checkInDate = document.getElementById("booking-check-in");
  const checkOutDate = document.getElementById("booking-check-out");
  if (checkInDate) checkInDate.value = "";
  if (checkOutDate) checkOutDate.value = "";
  if (window.bookingDatePicker) window.bookingDatePicker.clear();

  // Set default check-in time to 2:00 PM
  const checkInTimeInput = document.getElementById("booking-check-in-time");
  if (checkInTimeInput) {
    checkInTimeInput.value = "14:00"; // 2:00 PM
  }
  bindTimeButton("booking-check-in-time-btn", "booking-check-in-time", "14:00");

  // Reset payment method
  document.querySelectorAll("#booking-form .payment-btn").forEach((btn) => {
    btn.classList.remove("active");
  });

  const cashBtn = document.querySelector("#booking-form .payment-btn.cash");
  if (cashBtn) cashBtn.classList.add("active");

  const paymentMethodInput = document.getElementById("booking-payment-method");
  if (paymentMethodInput) paymentMethodInput.value = "cash";

  // Reset photo preview
  const photoPreviewContainer = document.getElementById(
    "booking-photo-preview-container",
  );
  if (photoPreviewContainer) photoPreviewContainer.style.display = "none";

  uploadedPhotoUrl = null;

  // Reset booking source to normal and show normal payment fields
  const bookingSourceEl = document.getElementById("booking-source");
  if (bookingSourceEl) {
    bookingSourceEl.value = "normal";
    bookingSourceEl.dispatchEvent(new Event("change"));
  }

  // Keep the payment/notes block hidden until a room is picked.
  setBookingDetailVisible(false);

  // Show modal
  syncBookingModeButtons("single");
  modal.classList.add("show");
}

// Show OTA settlement modal
function showOtaSettlementModal(bookingId, booking) {
  const modal = document.getElementById("ota-settlement-modal");
  if (!modal) return;

  // Pre-fill booking ID and amount (using ota-prefixed IDs to avoid conflicts)
  const bookingIdInput = document.getElementById("ota-booking-id");
  if (bookingIdInput) bookingIdInput.value = bookingId;

  const amountInput = document.getElementById("ota-settlement-amount");
  if (amountInput) amountInput.value = booking.net_receivable || "";

  const netDisplay = document.getElementById("ota-net-receivable-display");
  if (netDisplay) netDisplay.textContent = "₹" + (booking.net_receivable || 0);

  // Set default settlement date to today
  const dateInput = document.getElementById("ota-settlement-date");
  if (dateInput) {
    dateInput.value = new Date().toISOString().split("T")[0];
  }

  // Clear notes
  const notesInput = document.getElementById("ota-settlement-notes");
  if (notesInput) notesInput.value = "";

  modal.classList.add("show");
}

// Submit OTA settlement
async function submitOtaSettlement(event) {
  event.preventDefault();

  const bookingId = document.getElementById("ota-booking-id")?.value;
  const settlementDate = document.getElementById("ota-settlement-date")?.value;
  const settlementAmount = parseFloat(document.getElementById("ota-settlement-amount")?.value || 0);
  const notes = document.getElementById("ota-settlement-notes")?.value || "";

  if (!bookingId || !settlementDate || !settlementAmount) {
    showNotification("Please fill all settlement fields", "error");
    return;
  }

  const submitBtn = event.target.querySelector("button[type=submit]");
  const originalContent = submitBtn?.innerHTML;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';
  }

  try {
    const response = await apiFetch("/mark_ota_settlement", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        booking_id: bookingId,
        settlement_date: settlementDate,
        settlement_amount: settlementAmount,
        notes,
      }),
    });

    if (!response.ok) throw new Error(`Server error: ${response.status}`);
    const result = await response.json();

    if (result.success) {
      const modal = document.getElementById("ota-settlement-modal");
      if (modal) modal.classList.remove("show");
      showNotification("OTA settlement recorded successfully!", "success");
      fetchBookings();
    } else {
      showNotification(result.message || "Error recording settlement", "error");
    }
  } catch (error) {
    console.error("Error submitting OTA settlement:", error);
    showNotification(`Error: ${error.message}`, "error");
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = originalContent;
    }
  }
}

// Show cancel booking modal
function showCancelBookingModal(bookingId) {
  const booking = bookings.find((b) => b.booking_id === bookingId);
  if (!booking) return;

  const modal = document.getElementById("cancel-booking-modal");
  if (!modal) return;

  // Set booking details
  document.getElementById("cancel-booking-id").value = bookingId;
  document.getElementById("cancel-room-number").textContent = booking.room;
  document.getElementById("cancel-guest-name").textContent = booking.guest_name;
  document.getElementById("cancel-check-in").textContent = formatDate(
    new Date(booking.check_in_date),
  );

  // Set refund amount to what was paid
  const refundAmountInput = document.getElementById("cancel-refund-amount");
  if (refundAmountInput) {
    refundAmountInput.max = booking.paid_amount;
    refundAmountInput.value = booking.paid_amount;
  }

  // ── Cancellation forfeiture (SAC 999794, 18% inclusive) ──────────────────
  // The retained portion = paid_amount − refund_amount. When the operator
  // ticks the checkbox, render the GST split live as they edit the refund.
  // Backend mints a separate Tax Invoice for this amount.
  const _retainCheck   = document.getElementById("cancel-retain-charge");
  const _retainSummary = document.getElementById("cancel-retain-summary");
  const _retainAmtEl   = document.getElementById("cancel-retain-amt");
  const _retainTaxEl   = document.getElementById("cancel-retain-taxable");
  const _retainCgstEl  = document.getElementById("cancel-retain-cgst");
  const _retainSgstEl  = document.getElementById("cancel-retain-sgst");
  const _paidAmt       = parseInt(booking.paid_amount || 0, 10) || 0;

  function _bkFmtR(n) { return "₹" + (n || 0).toLocaleString("en-IN"); }
  function _bkRefreshRetain() {
    if (!_retainCheck || !_retainSummary) return;
    const refund   = parseInt((refundAmountInput && refundAmountInput.value) || 0, 10) || 0;
    const retained = Math.max(0, _paidAmt - refund);
    if (_retainCheck.checked && retained > 0) {
      _retainSummary.style.display = "";
      const gst     = Math.round((retained * 18 / 118) * 100) / 100;
      const taxable = Math.round((retained - gst) * 100) / 100;
      const half    = Math.round((gst / 2) * 100) / 100;
      if (_retainAmtEl)  _retainAmtEl.textContent  = _bkFmtR(retained);
      if (_retainTaxEl)  _retainTaxEl.textContent  = _bkFmtR(taxable);
      if (_retainCgstEl) _retainCgstEl.textContent = _bkFmtR(half);
      if (_retainSgstEl) _retainSgstEl.textContent = _bkFmtR(half);
    } else {
      _retainSummary.style.display = "none";
    }
  }
  // Default: pre-tick if paid > 0 — most operators keep some forfeiture.
  if (_retainCheck) {
    _retainCheck.checked = (_paidAmt > 0);
    // Avoid stacking listeners on repeated modal opens.
    const _newCheck = _retainCheck.cloneNode(true);
    _retainCheck.parentNode.replaceChild(_newCheck, _retainCheck);
    _newCheck.addEventListener("change", _bkRefreshRetain);
  }
  if (refundAmountInput) {
    const _newRef = refundAmountInput.cloneNode(true);
    refundAmountInput.parentNode.replaceChild(_newRef, refundAmountInput);
    _newRef.addEventListener("input", _bkRefreshRetain);
  }
  _bkRefreshRetain();

  // Show modal
  modal.classList.add("show");
}

// Initialize cancel booking form
function initializeCancelBookingForm() {
  const form = document.getElementById("cancel-booking-form");
  if (!form) return;

  // Payment Method Selection
  document
    .querySelectorAll("#cancel-booking-form .payment-btn")
    .forEach((btn) => {
      btn.addEventListener("click", function () {
        document
          .querySelectorAll("#cancel-booking-form .payment-btn")
          .forEach((b) => {
            b.classList.remove("active");
          });
        this.classList.add("active");
        const paymentMethod = this.dataset.payment;
        document.getElementById("cancel-refund-method").value = paymentMethod;
      });
    });

  // Form submission
  form.addEventListener("submit", async function (event) {
    event.preventDefault();

    const bookingId = document.getElementById("cancel-booking-id").value;
    const refundAmount = parseInt(
      document.getElementById("cancel-refund-amount").value || 0,
    );
    const refundMethod = document.getElementById("cancel-refund-method").value;
    const reason = document.getElementById("cancel-reason").value;

    // Validation
    if (!bookingId) {
      showNotification("Invalid booking ID", "error");
      return;
    }

    const booking = bookings.find((b) => b.booking_id === bookingId);
    if (!booking) {
      showNotification("Booking not found", "error");
      return;
    }

    if (refundAmount > booking.paid_amount) {
      showNotification("Refund amount cannot exceed paid amount", "error");
      return;
    }

    // Disable submit button
    const submitBtn = event.target.querySelector("button[type=submit]");
    if (!submitBtn) return;

    const originalContent = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML =
      '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';

    try {
      const _retainEl = document.getElementById("cancel-retain-charge");
      const retainAsCharge = !!(_retainEl && _retainEl.checked);
      const response = await apiFetch("/cancel_booking", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          booking_id: bookingId,
          refund_amount: refundAmount,
          refund_method: refundMethod,
          reason: reason,
          retain_as_charge: retainAsCharge,
        }),
      });

      if (!response.ok) {
        throw new Error(`Server responded with status: ${response.status}`);
      }

      const result = await response.json();

      if (result.success) {
        // Close modal and refresh data
        const cancelModal = document.getElementById("cancel-booking-modal");
        if (cancelModal) {
          cancelModal.classList.remove("show");
        }

        // Reset form
        event.target.reset();

        // Show success — include the cancellation-charge invoice number when
        // the operator chose to keep the retained amount as a 999794 supply.
        const _chrgNo = result.charge_bill_number;
        const _msg    = _chrgNo
          ? `Booking cancelled. Cancellation invoice ${_chrgNo} issued (SAC 999794 / 18%).`
          : "Booking cancelled successfully!";
        showNotification(_msg, "success");

        // Refresh bookings
        fetchBookings();
      } else {
        showNotification(result.message || "Error cancelling booking", "error");
      }
    } catch (error) {
      console.error("Error cancelling booking:", error);
      showNotification(`Error cancelling booking: ${error.message}`, "error");
    } finally {
      // Re-enable submit button
      submitBtn.disabled = false;
      submitBtn.innerHTML = originalContent;
    }
  });
}

// Show convert booking modal - Updated with time
function showConvertBookingModal(bookingId) {
  const booking = bookings.find((b) => b.booking_id === bookingId);
  if (!booking) return;

  const modal = document.getElementById("convert-booking-modal");
  if (!modal) return;

  // Format check-in time
  const checkInTime = booking.check_in_time || "14:00";
  const formattedTime = formatTime(checkInTime);
  const formattedDate = formatDate(new Date(booking.check_in_date));

  // Set booking details
  document.getElementById("convert-booking-id").value = bookingId;
  document.getElementById("convert-room-number").textContent = booking.room;
  document.getElementById("convert-guest-name").textContent =
    booking.guest_name;

  // Show date and time together
  document.getElementById("convert-check-in").textContent =
    `${formattedDate} at ${formattedTime}`;

  const isMmtBooking = isOtaPrepaid(booking.booking_source);

  // Payment summary rows
  const totalRow = document.getElementById("convert-total-amount")?.closest(".summary-row");
  const paidRow = document.getElementById("convert-paid-amount")?.closest(".summary-row");
  const balanceRow = document.getElementById("convert-balance")?.closest(".summary-row");
  const paymentAmountGroup = document.getElementById("convert-remaining-payment")?.closest(".form-group");
  const paymentMethodGroup = document.querySelector("#convert-booking-form .payment-options")?.closest(".form-group");

  // MMT info banner (create once, reuse)
  let mmtInfoBanner = document.getElementById("convert-mmt-info");
  if (!mmtInfoBanner) {
    mmtInfoBanner = document.createElement("div");
    mmtInfoBanner.id = "convert-mmt-info";
    mmtInfoBanner.style.cssText = "background:rgba(99,179,237,0.12);border:1px solid rgba(99,179,237,0.3);border-radius:8px;padding:0.6rem 0.9rem;margin-top:1rem;color:#63b3ed;font-size:0.85rem;text-align:center;";
    mmtInfoBanner.innerHTML = '<i class="fas fa-info-circle"></i> MMT Prepaid — No payment to collect. Settlement will be received from MMT directly.';
    document.querySelector("#convert-booking-form .summary-card")?.after(mmtInfoBanner);
  }

  if (isMmtBooking) {
    // Hide payment-related rows and inputs for MMT
    if (totalRow) totalRow.style.display = "none";
    if (paidRow) paidRow.style.display = "none";
    if (balanceRow) balanceRow.style.display = "none";
    if (paymentAmountGroup) paymentAmountGroup.style.display = "none";
    if (paymentMethodGroup) paymentMethodGroup.style.display = "none";
    mmtInfoBanner.style.display = "block";

    // Force zero payment for MMT
    const remainingPayment = document.getElementById("convert-remaining-payment");
    if (remainingPayment) remainingPayment.value = 0;
    const paymentMethodInput = document.getElementById("convert-payment-method");
    if (paymentMethodInput) paymentMethodInput.value = "ota";
  } else {
    // Normal booking — show all payment fields
    if (totalRow) totalRow.style.display = "";
    if (paidRow) paidRow.style.display = "";
    if (balanceRow) balanceRow.style.display = "";
    if (paymentAmountGroup) paymentAmountGroup.style.display = "";
    if (paymentMethodGroup) paymentMethodGroup.style.display = "";
    mmtInfoBanner.style.display = "none";

    document.getElementById("convert-total-amount").textContent = `₹${booking.total_amount}`;
    document.getElementById("convert-paid-amount").textContent = `₹${booking.paid_amount}`;
    document.getElementById("convert-balance").textContent = `₹${booking.balance}`;

    // Set remaining payment input to the balance amount
    const remainingPayment = document.getElementById("convert-remaining-payment");
    if (remainingPayment) {
      remainingPayment.max = booking.balance;
      remainingPayment.value = booking.balance > 0 ? booking.balance : 0;
      // Clear any "Later" lock left over from a previous open of this modal.
      remainingPayment.readOnly = false;
      remainingPayment.style.opacity = "";
      delete remainingPayment.dataset.prevValue;
    }

    // Reset payment method to cash
    document
      .querySelectorAll("#convert-booking-form .payment-btn")
      .forEach((btn) => { btn.classList.remove("active"); });

    const cashBtn = document.querySelector("#convert-booking-form .payment-btn.cash");
    if (cashBtn) cashBtn.classList.add("active");

    const paymentMethodInput = document.getElementById("convert-payment-method");
    if (paymentMethodInput) paymentMethodInput.value = "cash";
  }

  // Show modal
  modal.classList.add("show");
}

// Initialize convert booking form
function initializeConvertBookingForm() {
  const form = document.getElementById("convert-booking-form");
  if (!form) return;

  // Payment Method Selection
  document
    .querySelectorAll("#convert-booking-form .payment-btn")
    .forEach((btn) => {
      btn.addEventListener("click", function () {
        document
          .querySelectorAll("#convert-booking-form .payment-btn")
          .forEach((b) => {
            b.classList.remove("active");
          });
        this.classList.add("active");
        const paymentMethod = this.dataset.payment;
        document.getElementById("convert-payment-method").value = paymentMethod;

        // "Later" collects nothing now - the whole balance rides on the room,
        // exactly as it does for a walk-in check-in. Zero the field and lock
        // it so the number on screen always matches what gets posted.
        const amtInput = document.getElementById("convert-remaining-payment");
        if (amtInput) {
          if (paymentMethod === "balance") {
            amtInput.dataset.prevValue = amtInput.value;
            amtInput.value = 0;
            amtInput.readOnly = true;
            amtInput.style.opacity = "0.6";
          } else if (amtInput.readOnly) {
            amtInput.readOnly = false;
            amtInput.style.opacity = "";
            amtInput.value = amtInput.dataset.prevValue || amtInput.max || 0;
          }
        }
      });
    });

  // ── Form submission - optimistic ─────────────────────────────────────
  // The room card flips to occupied and the modal closes IMMEDIATELY; the
  // POST runs in the background through optimistic.js's per-room FIFO queue
  // and the card is rolled back with a loud error if the server refuses.
  // Same pattern as the walk-in check-in in script.js. A double submit is
  // additionally impossible server-side: convert_booking_to_checkin rejects
  // a room that is no longer vacant.
  form.addEventListener("submit", function (event) {
    event.preventDefault();

    const bookingId = document.getElementById("convert-booking-id").value;
    const paymentMethod = document.getElementById(
      "convert-payment-method",
    ).value;
    // "balance" = Pay Later. Nothing is collected at check-in.
    const remainingPayment =
      paymentMethod === "balance"
        ? 0
        : parseInt(
            document.getElementById("convert-remaining-payment").value || 0,
          );

    // Validation
    if (!bookingId) {
      showNotification("Invalid booking ID", "error");
      return;
    }

    const booking = bookings.find((b) => b.booking_id === bookingId);
    if (!booking) {
      showNotification("Booking not found", "error");
      return;
    }

    if (remainingPayment > booking.balance) {
      showNotification("Payment amount cannot exceed balance", "error");
      return;
    }

    const submitBtn = event.target.querySelector("button[type=submit]");
    if (!submitBtn) return;

    const originalContent = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML =
      '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';

    const roomNumber = booking.room;
    const modal = document.getElementById("convert-booking-modal");
    const _body = {
      booking_id: bookingId,
      remaining_payment: remainingPayment,
      payment_method: paymentMethod,
    };

    // ── Predicted post-conversion room state ───────────────────────────
    // Mirrors routes/bookings.py :: convert_booking_to_checkin. It exists
    // only to paint the card in the same frame as the click;
    // debouncedFetchData() re-hydrates from the server moments later and
    // overwrites anything guessed wrong here. No money decision is made
    // from these numbers.
    const _predict = () => {
      let nights = 1;
      const _ci = new Date(booking.check_in_date);
      const _co = new Date(booking.check_out_date);
      const _d = Math.round((_co - _ci) / 86400000);
      if (Number.isFinite(_d) && _d > 0) nights = _d;

      const total = parseInt(booking.total_amount || 0) || 0;
      const stored = parseInt(booking.rate_per_night || 0) || 0;
      // Per-night price = whole-stay total / nights (the server's rule).
      let price = total;
      if (total > 0 && nights > 0) price = Math.round(total / nights);
      else if (stored > 0) price = stored;

      const isOta = isOtaPrepaid(booking.booking_source);
      const paid = (parseInt(booking.paid_amount || 0) || 0) + remainingPayment;

      return {
        price: price,
        // OTA/MMT stays are prepaid in full: zero balance, all nights charged.
        balance: isOta ? 0 : price - paid,
        renewalCount: isOta ? Math.max(nights - 1, 0) : 0,
        payment: isOta ? "ota" : paymentMethod,
      };
    };

    // Patch local state + repaint. Returns a snapshot for rollback.
    const _applyPatch = () => {
      const roomsMap = window.rooms || {};
      const snap = {
        room: roomsMap[roomNumber] ? { ...roomsMap[roomNumber] } : null,
        bookingStatus: booking.status,
        upcoming: (window.upcomingBookings || {})[roomNumber] || null,
      };

      const p = _predict();
      const now = new Date();
      const p2 = (n) => String(n).padStart(2, "0");
      const nowStr =
        `${now.getFullYear()}-${p2(now.getMonth() + 1)}-` +
        `${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())}`;

      const patch = {
        status: "occupied",
        guest: {
          name: booking.guest_name,
          mobile: booking.guest_mobile,
          price: p.price,
          guests: booking.guest_count,
          payment: p.payment,
          balance: p.balance,
          isAC: !!booking.is_ac,
        },
        balance: p.balance,
        checkin_time: nowStr,
        add_ons: [],
        renewal_count: p.renewalCount,
        booking_source: booking.booking_source || "normal",
        gst_profile: null,
      };
      if (
        window.CibaraState &&
        typeof window.CibaraState.patchRoom === "function"
      ) {
        window.CibaraState.patchRoom(roomNumber, patch);
      } else if (roomsMap[roomNumber]) {
        window.rooms[roomNumber] = Object.assign({}, roomsMap[roomNumber], patch);
      }

      // The arrival dot belongs to a booking that has now arrived.
      if (window.upcomingBookings) delete window.upcomingBookings[roomNumber];

      booking.status = "checked_in";

      if (typeof renderRooms === "function") renderRooms();
      if (typeof updateStats === "function") updateStats();
      renderBookings();

      return snap;
    };

    const _restore = (snap) => {
      const before = (snap && snap.room) || {};
      // Explicit key-by-key undo. patchRoom MERGES, and a vacant room doc
      // simply has no `guest` key - so replaying the snapshot alone would
      // leave the guest we invented in place and the card would stay looking
      // occupied after a failed write. Every key _applyPatch() writes must
      // be named here.
      const undo = {
        status: before.status || "vacant",
        guest: before.guest || null,
        balance: before.balance || 0,
        checkin_time: before.checkin_time || null,
        add_ons: before.add_ons || [],
        renewal_count: before.renewal_count || 0,
        booking_source: before.booking_source || "normal",
        gst_profile: before.gst_profile || null,
      };
      if (
        window.CibaraState &&
        typeof window.CibaraState.patchRoom === "function"
      ) {
        window.CibaraState.patchRoom(roomNumber, undo);
      } else if (window.rooms && window.rooms[roomNumber]) {
        window.rooms[roomNumber] = Object.assign(
          {},
          window.rooms[roomNumber],
          undo,
        );
      }
      if (snap && snap.upcoming && window.upcomingBookings) {
        window.upcomingBookings[roomNumber] = snap.upcoming;
      }
      if (snap) booking.status = snap.bookingStatus;
      if (typeof renderRooms === "function") renderRooms();
      if (typeof updateStats === "function") updateStats();
      renderBookings();
    };

    const _onSuccess = (result) => {
      // Serial number for the register view.
      if (typeof transactionTracker !== "undefined" && transactionTracker) {
        try {
          transactionTracker.processCheckin(roomNumber, null, true);
        } catch (e) {
          console.error("serial assignment failed:", e);
        }
      }
      let message =
        result.message || "Booking converted to check-in successfully!";
      if (result.serial_number) message += ` (Serial #${result.serial_number})`;
      showNotification(message, "success");

      // Authoritative background hydrate - corrects any predicted value.
      fetchBookings();
      debouncedFetchData();
    };

    // Defensive fallback: if optimistic.js failed to load, use the old
    // await-then-paint flow so check-in never becomes impossible.
    if (typeof window.optimisticWrite !== "function") {
      (async () => {
        try {
          const response = await apiFetch("/convert_booking_to_checkin", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(_body),
          });
          if (!response.ok) {
            throw new Error(`Server responded with status: ${response.status}`);
          }
          const result = await response.json();
          if (result.success) {
            if (modal) modal.classList.remove("show");
            form.reset();
            _applyPatch();
            _onSuccess(result);
            window.dispatchEvent(
              new CustomEvent("cibaraRoomUpdate", {
                detail: { type: "checkin_conversion" },
              }),
            );
          } else {
            showNotification(
              result.message || "Error converting booking",
              "error",
            );
          }
        } catch (error) {
          console.error("Error converting booking:", error);
          showNotification(
            `Error converting booking: ${error.message}`,
            "error",
          );
        } finally {
          submitBtn.disabled = false;
          submitBtn.innerHTML = originalContent;
        }
      })();
      return;
    }

    window.optimisticWrite({
      key: roomNumber,
      label: "check-in",
      apply() {
        if (modal) modal.classList.remove("show");
        form.reset();
        submitBtn.disabled = false;
        submitBtn.innerHTML = originalContent;
        const snap = _applyPatch();
        window.dispatchEvent(
          new CustomEvent("cibaraRoomUpdate", {
            detail: { type: "checkin_conversion" },
          }),
        );
        return snap;
      },
      rollback(snap) {
        _restore(snap);
        window.dispatchEvent(
          new CustomEvent("cibaraRoomUpdate", {
            detail: { type: "checkin_conversion" },
          }),
        );
      },
      request(opId) {
        return apiFetch("/convert_booking_to_checkin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(Object.assign({}, _body, { op_id: opId })),
        });
      },
      onSuccess: _onSuccess,
      onError() {
        // The room is vacant again and the booking is back in the list;
        // re-sync from the server so nothing local is left guessing.
        fetchBookings();
        debouncedFetchData();
      },
    });
  });
}

// Show add payment modal
function showAddPaymentModal(bookingId) {
  const booking = bookings.find((b) => b.booking_id === bookingId);
  if (!booking) return;

  const modal = document.getElementById("add-payment-modal");
  if (!modal) return;

  // Set booking details
  document.getElementById("payment-booking-id").value = bookingId;
  document.getElementById("payment-room-number").textContent = booking.room;
  document.getElementById("payment-guest-name").textContent =
    booking.guest_name;
  document.getElementById("payment-total-amount").textContent =
    `₹${booking.total_amount}`;
  document.getElementById("payment-paid-amount").textContent =
    `₹${booking.paid_amount}`;
  document.getElementById("payment-balance").textContent =
    `₹${booking.balance}`;

  // Set payment amount input to the balance amount
  const paymentAmount = document.getElementById("payment-amount");
  if (paymentAmount) {
    paymentAmount.max = booking.balance;
    paymentAmount.value = booking.balance;
  }

  // Show modal
  modal.classList.add("show");
}

// Initialize add payment form
function initializeAddPaymentForm() {
  const form = document.getElementById("add-payment-form");
  if (!form) return;

  // Payment Method Selection
  document.querySelectorAll("#add-payment-form .payment-btn").forEach((btn) => {
    btn.addEventListener("click", function () {
      document
        .querySelectorAll("#add-payment-form .payment-btn")
        .forEach((b) => {
          b.classList.remove("active");
        });
      this.classList.add("active");
      const paymentMethod = this.dataset.payment;
      document.getElementById("payment-method").value = paymentMethod;
    });
  });

  // Form submission
  form.addEventListener("submit", async function (event) {
    event.preventDefault();

    const bookingId = document.getElementById("payment-booking-id").value;
    const paymentAmount = parseInt(
      document.getElementById("payment-amount").value || 0,
    );
    const paymentMethod = document.getElementById("payment-method").value;

    // Validation
    if (!bookingId) {
      showNotification("Invalid booking ID", "error");
      return;
    }

    const booking = bookings.find((b) => b.booking_id === bookingId);
    if (!booking) {
      showNotification("Booking not found", "error");
      return;
    }

    if (paymentAmount <= 0) {
      showNotification("Payment amount must be greater than zero", "error");
      return;
    }

    if (paymentAmount > booking.balance) {
      showNotification("Payment amount cannot exceed balance", "error");
      return;
    }

    // Disable submit button
    const submitBtn = event.target.querySelector("button[type=submit]");
    if (!submitBtn) return;

    const originalContent = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML =
      '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';

    try {
      const response = await apiFetch("/update_booking", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          booking_id: bookingId,
          new_payment: paymentAmount,
          payment_method: paymentMethod,
        }),
      });

      if (!response.ok) {
        throw new Error(`Server responded with status: ${response.status}`);
      }

      const result = await response.json();

      if (result.success) {
        // Close modal and refresh data
        const paymentModal = document.getElementById("add-payment-modal");
        if (paymentModal) {
          paymentModal.classList.remove("show");
        }

        // Reset form
        event.target.reset();

        // Show success notification
        showNotification(
          `Payment of ₹${paymentAmount} added successfully!`,
          "success",
        );

        // Refresh bookings
        fetchBookings();
      } else {
        showNotification(result.message || "Error adding payment", "error");
      }
    } catch (error) {
      console.error("Error adding payment:", error);
      showNotification(`Error adding payment: ${error.message}`, "error");
    } finally {
      // Re-enable submit button
      submitBtn.disabled = false;
      submitBtn.innerHTML = originalContent;
    }
  });
}

// Show update booking modal
// Show update booking modal
function showUpdateBookingModal(bookingId) {
  const booking = bookings.find((b) => b.booking_id === bookingId);
  if (!booking) return;

  const modal = document.getElementById("update-booking-modal");
  if (!modal) return;

  // Set form fields
  document.getElementById("update-booking-id").value = bookingId;
  document.getElementById("update-guest-name").value = booking.guest_name;
  document.getElementById("update-guest-mobile").value = booking.guest_mobile;
  document.getElementById("update-check-in").value = booking.check_in_date;
  document.getElementById("update-check-in-time").value =
    booking.check_in_time || "14:00"; // Default to 2 PM if not set
  document.getElementById("update-check-out").value = booking.check_out_date;
  if (window.updateDatePicker) {
    // setDate(..., false) skips onChange so the hidden inputs set above stay authoritative.
    window.updateDatePicker.setDate(
      [booking.check_in_date, booking.check_out_date].filter(Boolean), false, "Y-m-d");
  }
  document.getElementById("update-guest-count").value =
    booking.guest_count || 1;
  document.getElementById("update-total-amount").value = booking.total_amount;
  document.getElementById("update-notes").value = booking.notes || "";

  // Populate AC toggle. The container is shown only for AC-capable rooms
  // (200-206). On open we use the booking's current room; updateUpdateAcUi()
  // re-evaluates whenever the user picks a different room from the dropdown.
  const _acToggle = document.getElementById("update-ac-toggle");
  if (_acToggle) {
    _acToggle.checked = booking.is_ac === true;
  }
  updateUpdateAcUi(booking.room);

  // Set room options
  updateRoomOptions(
    booking.room,
    booking.check_in_date,
    booking.check_out_date,
  );

  // Header subtitle + nights / per-night hints (presentation only).
  const sub = document.getElementById("update-subtitle");
  if (sub) {
    const src = typeof _bkSourceLabel === "function" ? _bkSourceLabel(booking) : "";
    sub.textContent = "Room " + booking.room + (src ? " · " + src : "") +
      (booking.booking_date ? " · booked " + booking.booking_date : "");
  }
  _updateBookingStayHints();

  // Show modal
  modal.classList.add("show");
}

// Nights pill and per-night hint on the Update Booking modal. Reads the
// three inputs directly so it can run on every change without arguments.
function _updateBookingStayHints() {
  const ci = document.getElementById("update-check-in");
  const co = document.getElementById("update-check-out");
  const amt = document.getElementById("update-total-amount");
  const nightsEl = document.getElementById("update-nights");
  const perNightEl = document.getElementById("update-per-night");
  if (!ci || !co) return;
  const nights = ci.value && co.value ? _waNights(ci.value, co.value) : 0;
  if (nightsEl) nightsEl.textContent = nights > 0 ? nights + " night" + (nights !== 1 ? "s" : "") : "";
  if (perNightEl) {
    const total = amt ? Number(amt.value) : 0;
    perNightEl.textContent = nights > 0 && total > 0
      ? "₹" + Math.round(total / nights) + " per night"
      : "";
  }
}

// Show/hide and refresh the AC toggle on the Update Booking modal based on
// the currently selected room. Mirrors the show/hide logic used by the new
// booking form's updateBookingPriceCalc, but does NOT recalculate the total
// — staff editing a booking may have manually set a price and we don't want
// to overwrite it silently when they tick the AC flag. They can adjust the
// total field by hand if needed.
function updateUpdateAcUi(roomNumber) {
  const container = document.getElementById("update-ac-toggle-container");
  const toggle    = document.getElementById("update-ac-toggle");
  const label     = document.getElementById("update-ac-label");
  const slider    = document.getElementById("update-ac-slider");
  if (!container || !toggle) return;

  const isAcRoom = BOOKING_AC_ROOMS.includes(String(roomNumber || ""));
  container.style.display = isAcRoom ? "block" : "none";
  // If the user switches to a non-AC room, clear the flag so we don't
  // accidentally persist isAC=true on a room that can't have AC.
  if (!isAcRoom) toggle.checked = false;

  const on = toggle.checked;
  if (label) {
    label.textContent = on ? "ON" : "OFF";
    label.style.color = on ? "#0284c7" : "#64748b";
  }
  if (slider) {
    slider.style.background = on ? "#0ea5e9" : "#cbd5e1";
  }
}

// Initialize update booking form
// Initialize update booking form
function initializeUpdateBookingForm() {
  const form = document.getElementById("update-booking-form");
  if (!form) return;

  // Handle check dates change
  const checkInDate = document.getElementById("update-check-in");
  const checkOutDate = document.getElementById("update-check-out");

  if (checkInDate && checkOutDate) {
    // Set min date to today
    const today = new Date().toISOString().split("T")[0];
    checkInDate.min = today;
    checkOutDate.min = today;

    // Update checkout min date when checkin changes
    checkInDate.addEventListener("change", function () {
      checkOutDate.min = this.value;
      if (checkOutDate.value && checkOutDate.value < this.value) {
        checkOutDate.value = this.value;
      }

      const bookingId = document.getElementById("update-booking-id").value;
      const booking = bookings.find((b) => b.booking_id === bookingId);
      if (booking) {
        updateRoomOptions(booking.room, this.value, checkOutDate.value);
      }
    });

    checkOutDate.addEventListener("change", function () {
      const bookingId = document.getElementById("update-booking-id").value;
      const booking = bookings.find((b) => b.booking_id === bookingId);
      if (booking) {
        updateRoomOptions(booking.room, checkInDate.value, this.value);
      }
    });
  }

  // Nights pill / per-night hint follow the dates and amount.
  ["update-check-in", "update-check-out", "update-total-amount"].forEach(function (id) {
    const elx = document.getElementById(id);
    if (elx) elx.addEventListener("input", _updateBookingStayHints);
    if (elx) elx.addEventListener("change", _updateBookingStayHints);
  });

  // Room change → refresh AC toggle visibility for the newly selected room.
  // Without this, the toggle would stay visible/hidden based on the old
  // room until the modal is reopened.
  const roomSelectEl = document.getElementById("update-room");
  if (roomSelectEl) {
    roomSelectEl.addEventListener("change", function () {
      updateUpdateAcUi(this.value);
    });
  }

  // Toggle change → refresh slider visuals (CSS handles the knob position,
  // JS handles label + slider background colour).
  const acToggleEl = document.getElementById("update-ac-toggle");
  if (acToggleEl) {
    acToggleEl.addEventListener("change", function () {
      const room = (roomSelectEl && roomSelectEl.value) || "";
      updateUpdateAcUi(room);
    });
  }

  // Form submission
  form.addEventListener("submit", async function (event) {
    event.preventDefault();

    const bookingId = document.getElementById("update-booking-id").value;
    const guestName = document.getElementById("update-guest-name").value;
    const guestMobile = cleanMobile(document.getElementById("update-guest-mobile").value);
    const checkInDate = document.getElementById("update-check-in").value;
    const checkInTime = document.getElementById("update-check-in-time").value;
    const checkOutDate = document.getElementById("update-check-out").value;
    const room = document.getElementById("update-room").value;
    const guestCount = parseInt(
      document.getElementById("update-guest-count").value,
    );
    const totalAmount = parseInt(
      document.getElementById("update-total-amount").value,
    );
    const notes = document.getElementById("update-notes").value;

    // Dates live in hidden inputs behind the range picker, so native
    // `required` does not fire; guard here.
    if (!checkInDate || !checkOutDate || checkOutDate < checkInDate) {
      showNotification("Pick check-in and check-out dates", "error");
      return;
    }

    // AC flag — only meaningful for rooms 200-206. We always include it in
    // the payload (defaulting to false for non-AC rooms) so the server can
    // flip an existing isAC=true off if staff swap to a non-AC room.
    const _updateAcToggle = document.getElementById("update-ac-toggle");
    const isAc =
      BOOKING_AC_ROOMS.includes(String(room)) && _updateAcToggle
        ? _updateAcToggle.checked
        : false;

    // Look up the booking first so phone-number validation can be relaxed for
    // OTA (MMT) bookings, whose vouchers often don't carry a guest phone.
    const booking = bookings.find((b) => b.booking_id === bookingId);
    if (!booking) {
      showNotification("Booking not found", "error");
      return;
    }
    // Validation — guest_mobile is intentionally NOT required on update. The
    // backend never required it, and MMT/OTA bookings often arrive with no
    // phone number. (New walk-in booking creation still asks for it in its
    // own form; this only relaxes the EDIT/update form.)
    if (
      !bookingId ||
      !guestName ||
      !checkInDate ||
      !checkInTime ||
      !checkOutDate ||
      !room ||
      !totalAmount
    ) {
      showNotification("Please fill all required fields", "error");
      return;
    }

    // Validate dates
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const checkIn = new Date(checkInDate);
    checkIn.setHours(0, 0, 0, 0);
    const checkOut = new Date(checkOutDate);
    checkOut.setHours(0, 0, 0, 0);

    if (
      checkIn < today &&
      checkIn.getTime() !== new Date(booking.check_in_date).getTime()
    ) {
      showNotification("Check-in date cannot be in the past", "error");
      return;
    }

    if (checkOut <= checkIn) {
      showNotification("Check-out date must be after check-in date", "error");
      return;
    }

    // Disable submit button
    const submitBtn = event.target.querySelector("button[type=submit]");
    if (!submitBtn) return;

    const originalContent = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML =
      '<span class="loader" style="width: 20px; height: 20px;"></span> Processing...';

    try {
      const response = await apiFetch("/update_booking", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          booking_id: bookingId,
          guest_name: guestName,
          guest_mobile: guestMobile,
          check_in_date: checkInDate,
          check_in_time: checkInTime,
          check_out_date: checkOutDate,
          room: room,
          guest_count: guestCount,
          total_amount: totalAmount,
          notes: notes,
          is_ac: isAc,
        }),
      });

      if (!response.ok) {
        throw new Error(`Server responded with status: ${response.status}`);
      }

      const result = await response.json();

      if (result.success) {
        // Close modal and refresh data
        const updateModal = document.getElementById("update-booking-modal");
        if (updateModal) {
          updateModal.classList.remove("show");
        }

        // Show success notification
        showNotification("Booking updated successfully!", "success");

        // Refresh bookings
        fetchBookings();
      } else {
        showNotification(result.message || "Error updating booking", "error");
      }
    } catch (error) {
      console.error("Error updating booking:", error);
      showNotification(`Error updating booking: ${error.message}`, "error");
    } finally {
      // Re-enable submit button
      submitBtn.disabled = false;
      submitBtn.innerHTML = originalContent;
    }
  });
}

// Fixed updateRoomOptions function for editing bookings
async function updateRoomOptions(currentRoom, checkInDate, checkOutDate) {
  const roomSelect = document.getElementById("update-room");
  if (!roomSelect) return;

  try {
    // Show loading indicator
    roomSelect.innerHTML = '<option value="">Checking availability...</option>';

    const response = await apiFetch("/check_availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        check_in_date: checkInDate,
        check_out_date: checkOutDate,
      }),
    });

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();

    if (result.success) {
      // Always include the current room in the available rooms list
      // since it should always be an option when editing
      let availableRooms = result.available_rooms;
      if (!availableRooms.includes(currentRoom)) {
        availableRooms = [...availableRooms, currentRoom];
      }

      // Sort room numbers numerically
      availableRooms.sort((a, b) => {
        const aNum = parseInt(a);
        const bNum = parseInt(b);
        return aNum - bNum;
      });

      // Populate room select with available rooms
      if (availableRooms.length === 0) {
        roomSelect.innerHTML = '<option value="">No rooms available</option>';
      } else {
        roomSelect.innerHTML = "";

        // Group by floor: 3-digit rooms (200–228) are second floor, 1–27 first.
        const firstFloor = availableRooms.filter(
          (room) => String(room).length < 3,
        );
        const secondFloor = availableRooms.filter(
          (room) => String(room).length >= 3,
        );

        // Second-floor rooms (200s) first — they're booked far more often.
        if (secondFloor.length > 0) {
          const secondFloorGroup = document.createElement("optgroup");
          secondFloorGroup.label = "Second Floor";

          secondFloor.forEach((room) => {
            const option = document.createElement("option");
            option.value = room;
            option.textContent = `Room ${room}`;
            if (room === currentRoom) {
              option.selected = true;
            }
            secondFloorGroup.appendChild(option);
          });

          roomSelect.appendChild(secondFloorGroup);
        }

        if (firstFloor.length > 0) {
          const firstFloorGroup = document.createElement("optgroup");
          firstFloorGroup.label = "First Floor";

          firstFloor.forEach((room) => {
            const option = document.createElement("option");
            option.value = room;
            option.textContent = `Room ${room}`;
            if (room === currentRoom) {
              option.selected = true;
            }
            firstFloorGroup.appendChild(option);
          });

          roomSelect.appendChild(firstFloorGroup);
        }
      }
    } else {
      roomSelect.innerHTML =
        '<option value="">Error checking availability</option>';
      showNotification(
        result.message || "Error checking availability",
        "error",
      );
    }
  } catch (error) {
    console.error("Error checking availability:", error);
    roomSelect.innerHTML =
      '<option value="">Error checking availability</option>';
    showNotification(`Error checking availability: ${error.message}`, "error");
  }
}

// Initialize all payment-related forms on page load
document.addEventListener("DOMContentLoaded", function () {
  initializeAddPaymentForm();
});
// Camera functionality for booking photos
document.addEventListener("DOMContentLoaded", function () {
  // Initialize booking camera
  initBookingCamera();
});

// Initialize camera functionality for booking photos
function initBookingCamera() {
  const cameraBtn = document.getElementById("booking-camera-btn");
  const cameraContainer = document.getElementById("booking-camera-container");
  const cameraFeed = document.getElementById("booking-camera-feed");
  const captureBtn = document.getElementById("booking-capture-photo-btn");
  const cancelCameraBtn = document.getElementById("booking-cancel-camera-btn");
  const photoPreviewContainer = document.getElementById(
    "booking-photo-preview-container",
  );
  const photoPreview = document.getElementById("booking-photo-preview");
  const retakePhotoBtn = document.getElementById("booking-retake-photo-btn");
  const fileInput = document.getElementById("booking-guest-photo");

  if (!cameraBtn || !fileInput) {
    debugLog("Booking camera elements not found");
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
      const file = new File([blob], "booking-camera-capture.jpg", {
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
// Calendar View for Bookings
let currentCalendarDate = new Date();
let currentCalendarView = "list"; // 'list' or 'calendar'

// Initialize calendar when DOM is loaded
document.addEventListener("DOMContentLoaded", function () {
  // View selector buttons
  const viewButtons = document.querySelectorAll(".view-btn");
  if (viewButtons.length) {
    viewButtons.forEach((btn) => {
      btn.addEventListener("click", function () {
        const view = this.dataset.view;
        switchBookingView(view);
      });
    });
  }

  // Calendar navigation buttons
  const prevMonthBtn = document.getElementById("prev-month-btn");
  const nextMonthBtn = document.getElementById("next-month-btn");
  const todayBtn = document.getElementById("today-btn");

  if (prevMonthBtn) {
    prevMonthBtn.addEventListener("click", function () {
      currentCalendarDate.setMonth(currentCalendarDate.getMonth() - 1);
      renderCalendar();
    });
  }

  if (nextMonthBtn) {
    nextMonthBtn.addEventListener("click", function () {
      currentCalendarDate.setMonth(currentCalendarDate.getMonth() + 1);
      renderCalendar();
    });
  }

  if (todayBtn) {
    todayBtn.addEventListener("click", function () {
      currentCalendarDate = new Date();
      renderCalendar();
    });
  }

  // Day details modal
  const dayDetailsModal = document.getElementById("day-details-modal");
  if (dayDetailsModal) {
    // Close button for day details modal
    const closeBtn = dayDetailsModal.querySelector(".close-btn");
    if (closeBtn) {
      closeBtn.addEventListener("click", function () {
        dayDetailsModal.classList.remove("show");
      });
    }

    // New booking for specific day button
    const newBookingForDayBtn = document.getElementById(
      "new-booking-for-day-btn",
    );
    if (newBookingForDayBtn) {
      newBookingForDayBtn.addEventListener("click", function () {
        const selectedDate =
          document.getElementById("selected-date").dataset.date;
        dayDetailsModal.classList.remove("show");
        showNewBookingModalForDate(selectedDate);
      });
    }
  }
});

// Switch between list and calendar view
function switchBookingView(view) {
  // Update view buttons
  document.querySelectorAll(".view-btn").forEach((btn) => {
    btn.classList.remove("active");
  });
  document
    .querySelector(`.view-btn[data-view="${view}"]`)
    .classList.add("active");

  // Update visible content
  const listContainer = document.getElementById("bookings-list");
  const calendarContainer = document.getElementById("bookings-calendar-view");

  if (view === "list") {
    listContainer.classList.remove("hidden");
    calendarContainer.classList.add("hidden");
    currentCalendarView = "list";
  } else {
    listContainer.classList.add("hidden");
    calendarContainer.classList.remove("hidden");
    currentCalendarView = "calendar";

    // Generate the calendar if it's now visible
    renderCalendar();
  }
}

function renderCalendar() {
  const calendarTitle = document.getElementById("calendar-title");
  const calendarDaysGrid = document.getElementById("calendar-days-grid");

  if (!calendarTitle || !calendarDaysGrid) return;

  // Set the calendar title (Month Year)
  const monthNames = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  calendarTitle.textContent = `${
    monthNames[currentCalendarDate.getMonth()]
  } ${currentCalendarDate.getFullYear()}`;

  // Clear the calendar grid
  calendarDaysGrid.innerHTML = "";

  // Calculate the first day of the month
  const firstDay = new Date(
    currentCalendarDate.getFullYear(),
    currentCalendarDate.getMonth(),
    1,
  );
  const lastDay = new Date(
    currentCalendarDate.getFullYear(),
    currentCalendarDate.getMonth() + 1,
    0,
  );

  // Get the day of the week for the first day (0 = Sunday, 1 = Monday, etc.)
  const startingDay = firstDay.getDay();

  // Get the number of days in the previous month
  const prevMonthLastDay = new Date(
    currentCalendarDate.getFullYear(),
    currentCalendarDate.getMonth(),
    0,
  ).getDate();

  // Filter bookings for the current month and adjacent days
  const currentMonthBookings = getCurrentMonthBookings();

  // Get today's date for highlighting
  const today = new Date();
  const todayDate = today.getDate();
  const todayMonth = today.getMonth();
  const todayYear = today.getFullYear();

  // Create days from previous month to fill the first row
  for (let i = 0; i < startingDay; i++) {
    const day = prevMonthLastDay - startingDay + i + 1;
    const date = new Date(
      currentCalendarDate.getFullYear(),
      currentCalendarDate.getMonth() - 1,
      day,
    );
    const dateStr = formatDateForAPI(date);

    // Get bookings for this day
    const dayBookings = currentMonthBookings.filter((booking) =>
      isDateInBookingRange(
        dateStr,
        booking.check_in_date,
        booking.check_out_date,
      ),
    );

    calendarDaysGrid.appendChild(
      createDayElement(day, dayBookings, "different-month", dateStr),
    );
  }

  // Create days for current month
  for (let day = 1; day <= lastDay.getDate(); day++) {
    const date = new Date(
      currentCalendarDate.getFullYear(),
      currentCalendarDate.getMonth(),
      day,
    );
    const dateStr = formatDateForAPI(date);

    // Get bookings for this day
    const dayBookings = currentMonthBookings.filter((booking) =>
      isDateInBookingRange(
        dateStr,
        booking.check_in_date,
        booking.check_out_date,
      ),
    );

    // Check if this is today
    const isToday =
      day === todayDate &&
      currentCalendarDate.getMonth() === todayMonth &&
      currentCalendarDate.getFullYear() === todayYear;

    calendarDaysGrid.appendChild(
      createDayElement(day, dayBookings, isToday ? "today" : "", dateStr),
    );
  }

  // Calculate how many days from the next month to show to complete the grid
  // We want to have complete weeks, so the total should be a multiple of 7
  const totalDaysShown = startingDay + lastDay.getDate();
  const remainingCells = 7 - (totalDaysShown % 7);

  // Only add next month days if needed (if we're not already at the end of a week)
  if (remainingCells < 7) {
    // Create days from next month
    for (let day = 1; day <= remainingCells; day++) {
      const date = new Date(
        currentCalendarDate.getFullYear(),
        currentCalendarDate.getMonth() + 1,
        day,
      );
      const dateStr = formatDateForAPI(date);

      // Get bookings for this day
      const dayBookings = currentMonthBookings.filter((booking) =>
        isDateInBookingRange(
          dateStr,
          booking.check_in_date,
          booking.check_out_date,
        ),
      );

      calendarDaysGrid.appendChild(
        createDayElement(day, dayBookings, "different-month", dateStr),
      );
    }
  }

  // Optimize display based on screen size
  optimizeCalendarForScreenSize();
}

function createDayElement(dayNumber, bookings, extraClass, dateStr) {
  const dayElement = document.createElement("div");
  dayElement.className = `calendar-day ${extraClass || ""}`;
  dayElement.dataset.date = dateStr;

  // Filter active bookings (not cancelled)
  const activeBookings = bookings.filter((b) => b.status !== "cancelled");
  const confirmedBookings = activeBookings.filter(
    (b) => b.status === "confirmed",
  );
  const checkedInBookings = activeBookings.filter(
    (b) => b.status === "checked_in",
  );

  // Add classes for styling based on bookings
  if (confirmedBookings.length > 0) {
    dayElement.classList.add("has-bookings");
  }

  if (checkedInBookings.length > 0) {
    dayElement.classList.add("has-checkins");
  }

  // Create day number
  const dayNumberEl = document.createElement("div");
  dayNumberEl.className = "day-number";
  dayNumberEl.textContent = dayNumber;
  dayElement.appendChild(dayNumberEl);

  // Add booking count if there are any active bookings
  if (activeBookings.length > 0) {
    const bookingCount = document.createElement("div");
    bookingCount.className = `booking-count ${
      activeBookings.length > 1 ? "has-multiple" : ""
    }`;
    bookingCount.textContent = `${activeBookings.length} booking${
      activeBookings.length !== 1 ? "s" : ""
    }`;
    dayElement.appendChild(bookingCount);

    // Show preview of first bookings (limit based on screen size)
    // Initially show up to 2, this will be adjusted by optimizeCalendarForScreenSize
    const maxPreviewsToShow = Math.min(2, activeBookings.length);

    for (let i = 0; i < maxPreviewsToShow; i++) {
      const booking = activeBookings[i];
      const bookingPreview = document.createElement("div");
      bookingPreview.className = `day-booking-preview ${
        booking.status === "checked_in" ? "checked-in" : ""
      }`;
      bookingPreview.textContent = `${booking.room}: ${booking.guest_name}`;
      dayElement.appendChild(bookingPreview);
    }

    // If there are more bookings than we're showing, add indicator
    if (activeBookings.length > maxPreviewsToShow) {
      const moreBookings = document.createElement("div");
      moreBookings.className = "day-booking-preview more-indicator";
      moreBookings.textContent = `+${
        activeBookings.length - maxPreviewsToShow
      } more`;
      dayElement.appendChild(moreBookings);
    }
  }

  // Add click event to show day details
  dayElement.addEventListener("click", function () {
    showDayDetails(dateStr, bookings);
  });

  return dayElement;
}

// Show modal with day details
function showDayDetails(dateStr, bookings) {
  const modal = document.getElementById("day-details-modal");
  const dateTitle = document.getElementById("selected-date");
  const bookingsList = document.getElementById("day-bookings-list");

  if (!modal || !dateTitle || !bookingsList) return;

  // Format date for display
  const selectedDate = new Date(dateStr);
  const formattedDate = formatDateForDisplay(selectedDate);

  // Set the date
  dateTitle.textContent = formattedDate;
  dateTitle.dataset.date = dateStr;

  // Clear previous bookings
  bookingsList.innerHTML = "";

  // Add bookings or show empty state
  if (bookings.length === 0) {
    bookingsList.innerHTML = `
      <div class="empty-state" style="padding: 2rem;">
        <i class="fas fa-calendar-day fa-3x"></i>
        <p>No bookings for this date</p>
      </div>
    `;
  } else {
    // Sort bookings by room number AND check-in time
    bookings.sort((a, b) => {
      const timeA = a.check_in_time || "14:00";
      const timeB = b.check_in_time || "14:00";

      // First sort by time
      const timeCompare = timeA.localeCompare(timeB);
      if (timeCompare !== 0) return timeCompare;

      // If same time, sort by room number
      return parseInt(a.room) - parseInt(b.room);
    });

    // Add each booking
    bookings.forEach((booking) => {
      const bookingItem = document.createElement("div");
      bookingItem.className = "day-booking-item";
      bookingItem.dataset.id = booking.booking_id;

      const checkInDate = new Date(booking.check_in_date);
      const checkOutDate = new Date(booking.check_out_date);
      const isCheckIn = formatDateForAPI(checkInDate) === dateStr;
      const isCheckOut = formatDateForAPI(checkOutDate) === dateStr;

      // Format check-in time
      const checkInTime = booking.check_in_time || "14:00";
      const formattedTime = formatTime(checkInTime);

      // Calculate status badge text
      let statusText =
        booking.status.charAt(0).toUpperCase() + booking.status.slice(1);
      if (isCheckIn && booking.status === "confirmed") {
        statusText = "Arriving";
      } else if (booking.status === "checked_in" && !isCheckOut) {
        statusText = "Checked In";
      } else if (
        isCheckOut &&
        (booking.status === "confirmed" || booking.status === "checked_in")
      ) {
        statusText = "Check-out Day";
      }

      // Determine what to show in the time section
      let timeDisplay = "";
      if (isCheckIn) {
        timeDisplay = `<div class="day-booking-time-info">
          <i class="fas fa-clock"></i> Expected: ${formattedTime}
        </div>`;
      } else if (isCheckOut) {
        timeDisplay = `<div class="day-booking-time-info checkout">
          <i class="fas fa-door-open"></i> Check-out
        </div>`;
      } else {
        timeDisplay = `<div class="day-booking-time-info staying">
          <i class="fas fa-bed"></i> Staying
        </div>`;
      }

      const acBadge = booking.is_ac
        ? `<span class="day-bk-ac" title="AC Room">❄️</span>`
        : "";

      bookingItem.innerHTML = `
        <div class="day-booking-header">
          <div class="day-booking-room">Room ${booking.room}${acBadge}</div>
          ${timeDisplay}
        </div>
        <div class="day-booking-guest">${escHtml(booking.guest_name)}</div>
        <div class="day-booking-status">
          <div class="day-booking-status-badge ${booking.status}">
            ${statusText}
          </div>
          <div class="day-booking-price">₹${booking.total_amount}</div>
        </div>
      `;

      // Add click event to show booking details
      bookingItem.addEventListener("click", function () {
        modal.classList.remove("show");
        showBookingDetails(booking.booking_id);
      });

      bookingsList.appendChild(bookingItem);
    });
  }

  // Show the modal
  modal.classList.add("show");
}

// Show new booking modal with a specific date pre-selected
function showNewBookingModalForDate(dateStr) {
  const modal = document.getElementById("new-booking-modal");
  if (!modal) return;

  // Reset form
  const form = document.getElementById("booking-form");
  if (form) form.reset();

  // Set the selected date
  const checkInDate = document.getElementById("booking-check-in");
  const checkOutDate = document.getElementById("booking-check-out");
  const checkInTimeInput = document.getElementById("booking-check-in-time");

  if (checkInDate) {
    checkInDate.value = dateStr;
  }

  // Set check-out date to the next day by default
  const nextDay = new Date(dateStr);
  nextDay.setDate(nextDay.getDate() + 1);
  if (checkOutDate) {
    checkOutDate.value = formatDateForAPI(nextDay);
  }

  // Reflect the same range in the visible flatpickr field — the two
  // hidden inputs above are what the form actually submits, but without
  // this the date-range box still shows its "Select dates" placeholder,
  // which reads as "nothing was preset" even though it was.
  if (window.bookingDatePicker) {
    // Third arg tells flatpickr to parse these as Y-m-d — without it, it
    // tries to parse them using the picker's DISPLAY format ("D, d M"),
    // fails silently, and the visible field is left showing "Select
    // dates" even though the hidden inputs above are correct.
    window.bookingDatePicker.setDate(
      [dateStr, formatDateForAPI(nextDay)], true, "Y-m-d"
    );
  }

  // Set default check-in time to 2:00 PM
  if (checkInTimeInput) {
    checkInTimeInput.value = "14:00"; // 2:00 PM
  }
  bindTimeButton("booking-check-in-time-btn", "booking-check-in-time", "14:00");

  // Reset room select
  const roomSelect = document.getElementById("booking-room");
  if (roomSelect)
    roomSelect.innerHTML = '<option value="">Checking availability...</option>';

  // Reset payment method
  document.querySelectorAll("#booking-form .payment-btn").forEach((btn) => {
    btn.classList.remove("active");
  });

  const cashBtn = document.querySelector("#booking-form .payment-btn.cash");
  if (cashBtn) cashBtn.classList.add("active");

  const paymentMethodInput = document.getElementById("booking-payment-method");
  if (paymentMethodInput) paymentMethodInput.value = "cash";

  // Reset photo preview
  const photoPreviewContainer = document.getElementById(
    "booking-photo-preview-container",
  );
  if (photoPreviewContainer) photoPreviewContainer.style.display = "none";

  uploadedPhotoUrl = null;

  // Dates come from the calendar click → load rooms; keep the rest hidden
  // until a room is picked.
  setBookingDetailVisible(false);
  checkAvailability();

  // Show modal
  modal.classList.add("show");
}

// Get bookings for the current month view
function getCurrentMonthBookings() {
  // Get the start and end dates for the calendar view (including adjacent months' days)
  const startDate = new Date(
    currentCalendarDate.getFullYear(),
    currentCalendarDate.getMonth(),
    1,
  );
  startDate.setDate(1 - startDate.getDay()); // Go back to the first day shown on the calendar

  const endDate = new Date(
    currentCalendarDate.getFullYear(),
    currentCalendarDate.getMonth() + 1,
    0,
  );
  const daysAfter = 6 - endDate.getDay();
  endDate.setDate(endDate.getDate() + daysAfter); // Go forward to the last day shown on the calendar

  // Format dates for comparison
  const startDateStr = formatDateForAPI(startDate);
  const endDateStr = formatDateForAPI(endDate);

  // Filter bookings that fall within our calendar view
  return bookings.filter((booking) => {
    const bookingCheckIn = booking.check_in_date;
    const bookingCheckOut = booking.check_out_date;

    // A booking is in our view if:
    // 1. Check-in date is before or equal to the end date of our calendar, AND
    // 2. Check-out date is after or equal to the start date of our calendar
    return bookingCheckIn <= endDateStr && bookingCheckOut >= startDateStr;
  });
}

// Check if a date falls within a booking's date range
function isDateInBookingRange(dateStr, checkInDate, checkOutDate) {
  // Convert to comparable format
  const date = new Date(dateStr);
  const checkIn = new Date(checkInDate);
  const checkOut = new Date(checkOutDate);

  // Reset time components for accurate date comparison
  date.setHours(0, 0, 0, 0);
  checkIn.setHours(0, 0, 0, 0);
  checkOut.setHours(0, 0, 0, 0);

  // A date is in the booking range if:
  // It's on or after the check-in date AND before the check-out date
  // (check-out day itself is not considered part of the stay)
  return date >= checkIn && date < checkOut;
}

// Format date for API (YYYY-MM-DD)
function formatDateForAPI(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// Format date for display
function formatDateForDisplay(date) {
  const options = {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  };
  return date.toLocaleDateString("en-US", options);
}

// Check availability for a specific date
async function checkAvailabilityForDate(dateStr) {
  try {
    // Create a next day date for check_out_date
    const checkInDate = new Date(dateStr);
    const checkOutDate = new Date(dateStr);
    checkOutDate.setDate(checkOutDate.getDate() + 1);

    const response = await apiFetch("/check_availability", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        check_in_date: formatDateForAPI(checkInDate),
        check_out_date: formatDateForAPI(checkOutDate),
      }),
    });

    if (!response.ok) {
      throw new Error(`Server responded with status: ${response.status}`);
    }

    const result = await response.json();

    if (result.success) {
      return result.available_rooms;
    } else {
      console.error(result.message || "Error checking availability");
      return [];
    }
  } catch (error) {
    console.error("Error checking availability:", error);
    return [];
  }
}

// Update the original fetchBookings function to also update the calendar
const originalFetchBookings = fetchBookings;
fetchBookings = async function () {
  await originalFetchBookings();

  // If we're in calendar view, refresh the calendar
  if (currentCalendarView === "calendar") {
    renderCalendar();
  }
};

// ─── Real-time booking sync ────────────────────────────────────────────────
// Debounce so rapid Firestore changes don't trigger back-to-back fetches.
let _bookingRefreshTimer = null;
function _debouncedFetchBookings(delayMs = 800) {
  clearTimeout(_bookingRefreshTimer);
  _bookingRefreshTimer = setTimeout(() => {
    // Only re-fetch when the bookings tab is actually visible.
    // If the tab is hidden, just mark stale so the next tab-open triggers a fresh load.
    const bookingsTab = document.getElementById("bookings-tab");
    if (bookingsTab && !bookingsTab.classList.contains("hidden")) {
      fetchBookings();
    } else {
      // Flag stale — fetchBookings() is already called on every tab open (line 29)
      console.log("⚡ Booking change received — will refresh on next tab open");
    }
    _refreshOpenIdViews();
  }, delayMs);
}

// When a booking changes (e.g. a guest uploads their ID on their phone, which
// sets id_collected on the booking → a Firestore "modified" event), live-update
// the ID status in whatever is open, so the desk sees "ID ✓" without a reload.
function _refreshOpenIdViews() {
  if (_glState) { // group editor open
    _glState.rooms.forEach((r) => delete _idLinks[r.booking_id]);
    prefetchIdLinks(_glState.rooms.map((r) => r.booking_id)).then(() => {
      if (_glState) _glRenderTable();
    });
  }
  const dm = document.getElementById("booking-details-modal");
  if (dm && dm.offsetParent !== null && _activeBookingForWhatsApp) { // details modal open
    delete _idLinks[_activeBookingForWhatsApp.booking_id];
    renderBookingIdDocs(_activeBookingForWhatsApp);
  }
}

window.addEventListener("cibaraBookingAdded",    () => _debouncedFetchBookings());
window.addEventListener("cibaraBookingModified", () => _debouncedFetchBookings());
// Optimize the calendar layout for laptop screens
function optimizeCalendarForScreenSize() {
  // Get the container width
  const calendarContainer = document.getElementById("bookings-calendar-view");
  if (!calendarContainer) return;

  // Get current viewport width
  const viewportWidth = window.innerWidth;

  // Apply different styles based on screen size
  if (viewportWidth < 1366) {
    // For standard laptops (1366x768 is common)
    document.documentElement.style.setProperty(
      "--calendar-day-min-height",
      "55px",
    );
    document.documentElement.style.setProperty(
      "--calendar-day-aspect-ratio",
      "1/0.75",
    );
  } else if (viewportWidth < 1600) {
    // For larger laptops
    document.documentElement.style.setProperty(
      "--calendar-day-min-height",
      "65px",
    );
    document.documentElement.style.setProperty(
      "--calendar-day-aspect-ratio",
      "1/0.8",
    );
  } else {
    // For desktops or large screens
    document.documentElement.style.setProperty(
      "--calendar-day-min-height",
      "70px",
    );
    document.documentElement.style.setProperty(
      "--calendar-day-aspect-ratio",
      "1/0.85",
    );
  }

  // Limit the maximum number of booking previews based on cell height
  const calendarDays = document.querySelectorAll(".calendar-day");
  calendarDays.forEach((day) => {
    const dayHeight = day.offsetHeight;
    const bookingPreviews = day.querySelectorAll(".day-booking-preview");

    // Show only as many previews as can fit
    const maxPreviews = Math.floor((dayHeight - 30) / 18); // Approximate calculation
    bookingPreviews.forEach((preview, index) => {
      if (index < maxPreviews) {
        preview.style.display = "block";
      } else {
        preview.style.display = "none";
      }
    });
  });
}

// Add the optimization function to the calendar rendering
const originalRenderCalendar = renderCalendar;
renderCalendar = function () {
  originalRenderCalendar();
  setTimeout(optimizeCalendarForScreenSize, 100); // Run after the calendar is rendered
};

// Run optimization on window resize
window.addEventListener("resize", function () {
  if (currentCalendarView === "calendar") {
    optimizeCalendarForScreenSize();
  }
});

// Update switchBookingView to call optimization when switching to calendar
const originalSwitchBookingView = switchBookingView;
switchBookingView = function (view) {
  originalSwitchBookingView(view);
  if (view === "calendar") {
    setTimeout(optimizeCalendarForScreenSize, 100);
  }
};
function optimizeCalendarForScreenSize() {
  // Get current viewport width
  const viewportWidth = window.innerWidth;

  // Default values for calendar day cells based on screen size
  let minHeight, aspectRatio, maxPreviews;

  if (viewportWidth >= 1600) {
    // Large desktops
    minHeight = "75px";
    aspectRatio = "1/0.85";
    maxPreviews = 3;
  } else if (viewportWidth >= 1366) {
    // Standard laptops
    minHeight = "65px";
    aspectRatio = "1/0.8";
    maxPreviews = 2;
  } else if (viewportWidth >= 992) {
    // Small laptops
    minHeight = "60px";
    aspectRatio = "1/0.75";
    maxPreviews = 1;
  } else if (viewportWidth >= 768) {
    // Tablets
    minHeight = "55px";
    aspectRatio = "1/0.7";
    maxPreviews = 1;
  } else {
    // Mobile
    minHeight = "50px";
    aspectRatio = "auto";
    maxPreviews = 0; // No previews on mobile
  }

  // Set CSS variables
  document.documentElement.style.setProperty(
    "--calendar-day-min-height",
    minHeight,
  );
  document.documentElement.style.setProperty(
    "--calendar-day-aspect-ratio",
    aspectRatio,
  );

  // Adjust visible previews
  const dayElements = document.querySelectorAll(".calendar-day");

  dayElements.forEach((day) => {
    const previews = day.querySelectorAll(
      ".day-booking-preview:not(.more-indicator)",
    );
    const moreIndicator = day.querySelector(".more-indicator");

    // Hide extra previews based on screen size
    previews.forEach((preview, index) => {
      if (index < maxPreviews) {
        preview.style.display = "block";
      } else {
        preview.style.display = "none";
      }
    });

    // Update more indicator
    if (moreIndicator && previews.length > maxPreviews) {
      moreIndicator.style.display = "block";
      moreIndicator.textContent = `+${previews.length - maxPreviews} more`;
    } else if (moreIndicator) {
      moreIndicator.style.display = "none";
    }
  });
}

// Listen for window resize to optimize calendar
window.addEventListener("resize", function () {
  if (currentCalendarView === "calendar") {
    optimizeCalendarForScreenSize();
  }
});

// ── WhatsApp booking confirmation ───────────────────────────────────────────
// One message per *stay*, not per room. A multi-room booking (rooms sharing a
// group_booking_id — see /create_multi_booking in routes/bookings.py) produces
// a single combined confirmation listing every room; an ordinary booking
// produces the usual single-room message. Messages are handed to wa.me rather
// than sent server-side, so the manager sends them from their own WhatsApp.

const WA_MAPS_LINK = "https://maps.app.goo.gl/Mz5rTrvC3ctyMmUt5";

// 10-digit Indian mobile -> wa.me form. Tolerates +91/0/spaces/dashes.
function _waNormalisePhone(mobile) {
  let phone = String(mobile || "").trim().replace(/[^\d+]/g, "");
  phone = phone.replace(/^\+/, "");
  if (phone.startsWith("0")) phone = phone.substring(1);
  if (!phone.startsWith("91")) phone = `91${phone}`;
  return phone;
}

function _waFmtDate(d) {
  return d
    ? new Date(d + "T00:00:00").toLocaleDateString("en-IN", {
        weekday: "short",
        day: "numeric",
        month: "short",
        year: "numeric",
      })
    : "—";
}

function _waFmtTime(t) {
  if (!t) return "2:00 PM";
  const [h, m] = String(t).split(":");
  const hr = parseInt(h, 10);
  if (isNaN(hr)) return "2:00 PM";
  const ampm = hr >= 12 ? "PM" : "AM";
  return `${hr % 12 || 12}:${m} ${ampm}`;
}

function _waNights(checkIn, checkOut) {
  if (!checkIn || !checkOut) return 0;
  return Math.round(
    (new Date(checkOut) - new Date(checkIn)) / (1000 * 60 * 60 * 24),
  );
}

function _waReminders(showAdvanceNote) {
  return [
    "🔔 *Important Reminders:*",
    "• Please carry a valid govt. photo ID (Aadhaar / Passport / DL)",
    "• Room number is subject to availability and may change on arrival",
    showAdvanceNote ? "• Advance amount paid is non-refundable" : null,
    "• We offer *24-hour checkout* — check-out time matches your check-in time",
    "• Contact us if you need any assistance",
  ]
    .filter(Boolean)
    .join("\n");
}

function _waOpen(phone, message) {
  window.open(
    `https://wa.me/${phone}?text=${encodeURIComponent(message)}`,
    "_blank",
  );
  showNotification("✅ Opening WhatsApp...", "success");
}

// ── Guest ID-upload links ───────────────────────────────────────────────────
// Signed, expiring links the guest taps to upload their own ID before arrival
// (backend: /api/v2/collect-id). Generated server-side (the token is signed
// with the server secret), cached per booking_id, and woven into the WhatsApp
// confirmation. A guest who already has an ID on file is skipped ("ignore").
const _idLinks = {}; // booking_id -> { url, already_uploaded }

async function prefetchIdLinks(bookingIds) {
  const ids = (bookingIds || []).filter((id) => id && _idLinks[id] === undefined);
  if (!ids.length) return;
  try {
    const r = await apiFetch("/api/v2/collect-id/links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ booking_ids: ids }),
    });
    const data = await r.json();
    if (data && data.success) {
      (data.links || []).forEach((l) => {
        _idLinks[l.booking_id] = { url: l.url || "", already_uploaded: !!l.already_uploaded };
      });
    }
  } catch (e) {
    console.warn("ID link prefetch failed", e);
  }
}

// WhatsApp block for one booking's ID link. "" when already uploaded, no link
// yet (not prefetched / no mobile), or disabled.
function _waIdLinkLine(bookingId) {
  const info = _idLinks[bookingId];
  if (!info || info.already_uploaded || !info.url) return "";
  return `\n\n🪪 *Upload your ID for a faster check-in:*\n${info.url}`;
}

// Show the guest's uploaded/captured ID right in the Booking Details modal so
// the desk can verify it without hunting through the customer manager. Reuses
// the app's secure image loader + lightbox (customer-docs.js); /get_customer
// returns id_doc_urls as in-app links only for customer_doc.view (admin/mgr).
function renderBookingIdDocs(booking) {
  const host = document.getElementById("details-id-docs");
  if (!host) return;
  host.style.display = "none";
  host.innerHTML = "";
  const mobile = String(booking.guest_mobile || "").replace(/\D/g, "");
  if (!mobile || !window.CibaraSecureImg || typeof openPhotoViewer !== "function") return;
  apiFetch(`/get_customer/${mobile}`)
    .then((r) => r.json())
    .then((d) => {
      const urls = (d && d.customer && d.customer.id_doc_urls) || [];
      host.style.display = "block";
      if (!urls.length) {
        host.innerHTML =
          '<div style="font-size:0.78rem;color:var(--gray);display:flex;align-items:center;gap:6px;">' +
          '<i class="fas fa-id-card"></i> No ID uploaded yet</div>';
        return;
      }
      const thumbs = urls
        .map((u, i) => `<img data-idx="${i}" alt="ID ${i + 1}" ` +
          'style="width:58px;height:40px;object-fit:cover;border-radius:5px;border:1px solid #cbd5e1;cursor:pointer;">')
        .join("");
      host.innerHTML =
        '<div style="font-size:0.8rem;font-weight:700;color:#059669;margin-bottom:6px;display:flex;align-items:center;gap:6px;">' +
        `<i class="fas fa-id-card"></i> Guest ID on file (${urls.length}) — tap to verify</div>` +
        `<div id="details-id-thumbs" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">${thumbs}` +
        '<button type="button" id="details-id-viewall" ' +
        'style="background:#1d4ed8;color:#fff;border:0;border-radius:6px;padding:5px 11px;font-size:0.76rem;font-weight:600;cursor:pointer;">View all</button></div>';
      host.querySelectorAll("#details-id-thumbs img").forEach((img, i) => {
        window.CibaraSecureImg.apply(img, urls[i], "thumb");
        img.addEventListener("click", () => openPhotoViewer(urls, i, mobile));
      });
      const viewAll = document.getElementById("details-id-viewall");
      if (viewAll) viewAll.addEventListener("click", () => openPhotoViewer(urls, 0, mobile));
    })
    .catch(() => { /* ID preview is a nicety — never block the modal */ });
}

// ── Message builders ────────────────────────────────────────────────────────

function _waSingleBookingMessage(bk, opts) {
  opts = opts || {};
  const bookingId =
    bk.booking_id ||
    document.getElementById("details-booking-id")?.textContent ||
    "";
  const guestName =
    bk.guest_name ||
    document.getElementById("details-guest-name")?.textContent ||
    "";
  const room =
    bk.room || document.getElementById("details-room-number")?.textContent || "";
  const guestCount = bk.guest_count || 1;
  const src = bk.booking_source || "normal";

  const nights = _waNights(bk.check_in_date, bk.check_out_date);
  const nightsText = nights > 0 ? `${nights} night${nights !== 1 ? "s" : ""}` : "—";
  const acLine = bk.is_ac === true ? "\n• Room Type: ❄️ AC Room" : "";

  const totalAmount = bk.total_amount || 0;
  const paidAmount = bk.paid_amount || 0;
  const balance = bk.balance != null ? bk.balance : totalAmount - paidAmount;

  const isOta = isOtaPrepaid(src);
  let paymentSection;
  if (opts.hidePrice) {
    // "Booked by one, stayed by another": the occupant shouldn't see the tariff.
    paymentSection = "";
  } else if (isOta) {
    paymentSection = `

🏷️ *Booking Source:* ${otaSourceLabel(src)} (Prepaid)
• Payment already settled via ${otaSourceLabel(src)}`;
  } else {
    // Derive the per-night rate from the whole-stay total (the server's rule,
    // and what the Convert flow already does) so rate × nights always equals the
    // total shown. The stored rate_per_night is NOT updated on booking edits, so
    // trusting it printed a contradiction like "₹1200/night × 1 = ₹1800".
    const rateLineStr =
      nights > 0 && totalAmount > 0
        ? `\n• Rate: ₹${Math.round(totalAmount / nights)}/night × ${nights} night${nights !== 1 ? "s" : ""} = ₹${totalAmount}`
        : `\n• Total Amount: ₹${totalAmount}`;
    paymentSection = `

💰 *Payment Details:*${rateLineStr}
• Advance Paid: ₹${paidAmount}
• Balance Due at Check-in: ₹${balance > 0 ? balance : 0}`;
  }

  return `🏨 *CIBARA COMFORTS — BOOKING CONFIRMED* ✅

Namaste ${guestName}! 🙏

We're delighted to confirm your reservation. Here are your booking details:

🛏️ *Stay Details:*
• Booking ID: #${String(bookingId).substring(0, 8).toUpperCase()}
• Room: ${room}${acLine}
• Guests: ${guestCount} guest${guestCount !== 1 ? "s" : ""}
• Check-in: 📅 ${_waFmtDate(bk.check_in_date)}
• ⏰ Approx. Arrival Time: ${_waFmtTime(bk.check_in_time || "14:00")}
• Check-out: 📅 ${_waFmtDate(bk.check_out_date)}
• Duration: 🌙 ${nightsText}${paymentSection}${_waIdLinkLine(bookingId)}

📍 *Find Us Here:*
${WA_MAPS_LINK}

${_waReminders(!isOta && paidAmount > 0)}

We look forward to hosting you! 😊
For any queries, reply to this message.

— *Team Cibara Comforts*`;
}

// One message covering every room in a multi-room booking. `lead` is the
// member whose guest is being addressed (the picked recipient).
function _waGroupBookingMessage(members, lead) {
  const first = members[0];
  const nights = _waNights(first.check_in_date, first.check_out_date);
  const nightsText = nights > 0 ? `${nights} night${nights !== 1 ? "s" : ""}` : "—";

  const grandTotal = members.reduce((s, m) => s + (m.total_amount || 0), 0);
  const grandPaid = members.reduce((s, m) => s + (m.paid_amount || 0), 0);
  const grandBalance = members.reduce(
    (s, m) =>
      s +
      (m.balance != null ? m.balance : (m.total_amount || 0) - (m.paid_amount || 0)),
    0,
  );
  const totalGuests = members.reduce((s, m) => s + (m.guest_count || 1), 0);

  // Only repeat the per-room guest name when the rooms are under different
  // names — for a single-organiser group it is noise.
  const distinctNames = new Set(
    members.map((m) => String(m.guest_name || "").trim().toLowerCase()),
  );
  const showPerRoomNames = distinctNames.size > 1;

  const roomLines = members
    .map((m, i) => {
      const ac = m.is_ac ? " ❄️" : "";
      const who = showPerRoomNames ? ` — ${m.guest_name}` : "";
      const guests = ` — ${m.guest_count || 1} guest${(m.guest_count || 1) !== 1 ? "s" : ""}`;
      const amount = ` — ₹${m.total_amount || 0}`;
      return `${i + 1}. Room ${m.room}${ac}${who}${guests}${amount}`;
    })
    .join("\n");

  const groupRef = String(first.group_booking_id || "").substring(0, 8).toUpperCase();

  return `🏨 *CIBARA COMFORTS — BOOKING CONFIRMED* ✅

Namaste ${lead.guest_name}! 🙏

We're delighted to confirm your reservation for *${members.length} rooms*.

🛏️ *Your Rooms:*
${roomLines}

📅 *Stay Details:*
• Booking Ref: #${groupRef}
• Check-in: 📅 ${_waFmtDate(first.check_in_date)}
• ⏰ Approx. Arrival Time: ${_waFmtTime(first.check_in_time || "14:00")}
• Check-out: 📅 ${_waFmtDate(first.check_out_date)}
• Duration: 🌙 ${nightsText}
• Total Guests: ${totalGuests}

💰 *Payment Details (all rooms):*
• Grand Total: ₹${grandTotal}
• Advance Paid: ₹${grandPaid}
• Balance Due at Check-in: ₹${grandBalance > 0 ? grandBalance : 0}

📍 *Find Us Here:*
${WA_MAPS_LINK}

${_waReminders(grandPaid > 0)}

We look forward to hosting you! 😊
For any queries, reply to this message.

— *Team Cibara Comforts*`;
}

// ── Entry point (wired to the WA button in the booking details modal) ───────

async function sendWhatsAppBookingConfirmation() {
  try {
    const bk = _activeBookingForWhatsApp || {};
    const members = getBookingGroupMembers(bk);

    // Single room.
    if (members.length <= 1) {
      const mobile =
        bk.guest_mobile ||
        document.getElementById("details-guest-mobile")?.textContent ||
        "";
      if (!String(mobile).trim()) {
        showNotification("Phone number not available", "error");
        return;
      }
      const bookingId =
        bk.booking_id ||
        document.getElementById("details-booking-id")?.textContent ||
        "";
      // Open the tab synchronously (keeps the user gesture so the pop-up isn't
      // blocked), THEN load the ID-upload link and navigate — so the link is
      // always present no matter which button fired this (card / web / modal).
      const win = window.open("", "_blank");
      await prefetchIdLinks([bookingId]);
      const url =
        `https://wa.me/${_waNormalisePhone(mobile)}?text=` +
        encodeURIComponent(_waSingleBookingMessage(bk));
      if (win) win.location = url;
      else window.open(url, "_blank");
      showNotification("✅ Opening WhatsApp...", "success");
      // Record the sent-state here so the card flips to "Confirmation sent" no
      // matter which button fired this (card cue OR the details-modal WhatsApp
      // button, which used to call this directly without marking). Idempotent;
      // web bookings keep their own per-device cue (_markWebConfirmSent).
      if (bookingId && bk.booking_source !== "web") {
        _markWaConfirmSent(bookingId);
        _markBookingContacted(bookingId, "confirm");
        if (typeof renderBookings === "function") renderBookings();
      }
      return;
    }

    // Multi-room group — one combined message. Group the members by contact
    // number; if the whole group shares one number there is nothing to ask.
    const byMobile = new Map();
    members.forEach((m) => {
      const key = _waNormalisePhone(m.guest_mobile);
      if (!key || key === "91") return;
      if (!byMobile.has(key)) byMobile.set(key, []);
      byMobile.get(key).push(m);
    });

    if (byMobile.size === 0) {
      showNotification("No phone number on any room in this group", "error");
      return;
    }

    if (byMobile.size === 1) {
      const [phone, rooms] = byMobile.entries().next().value;
      _waOpen(phone, _waGroupBookingMessage(members, rooms[0]));
      return;
    }

    _waShowGroupRecipientPicker(members, byMobile, _waNormalisePhone(bk.guest_mobile));
  } catch (error) {
    console.error("Error sending WhatsApp confirmation:", error);
    showNotification("Error preparing message: " + error.message, "error");
  }
}

// Fire the same free wa.me confirmation straight from a booking card, without
// opening the details modal first. Reuses sendWhatsAppBookingConfirmation's
// single/group/recipient handling via _activeBookingForWhatsApp.
// Which walk-in bookings have had their WhatsApp confirmation sent — tracked
// PER DEVICE (localStorage), same as the web-confirm cue and the review button.
// Lets the card show "Confirmation sent" + a "Send again" button.
const _WA_CONFIRM_SENT_KEY = "cibara_wa_confirm_sent";
function _waConfirmSentSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem(_WA_CONFIRM_SENT_KEY) || "[]"));
  } catch (e) {
    return new Set();
  }
}
function _markWaConfirmSent(bookingId) {
  try {
    const s = _waConfirmSentSet();
    s.add(bookingId);
    localStorage.setItem(_WA_CONFIRM_SENT_KEY, JSON.stringify([...s]));
  } catch (e) {
    /* storage unavailable — the "sent" state just won't persist */
  }
}

function sendWaConfirmFromCard(bookingId) {
  const bk = (bookings || []).find((b) => b.booking_id === bookingId);
  if (!bk) { showNotification("Booking not found", "error"); return; }
  _activeBookingForWhatsApp = bk;
  sendWhatsAppBookingConfirmation();
  _markWaConfirmSent(bookingId);
  _markBookingContacted(bookingId, "confirm");
  if (typeof renderBookings === "function") renderBookings();
}

// Cibara Comforts "write a review" deep link — opens Google's review form
// directly (place id ChIJvYy1i1cpujsR-57unDrBUds, from the business's Maps listing).
const GOOGLE_REVIEW_URL = "https://search.google.com/local/writereview?placeid=ChIJvYy1i1cpujsR-57unDrBUds";

// Completed-tab Review button: open the guest's WhatsApp with a pre-filled
// review request for staff to read over and send by hand.
// Which bookings have had a review request sent — tracked PER DEVICE
// (localStorage), same as the web-confirm cue. Lets the card show "Review
// sent" with a "Send again" option instead of a plain "Ask for review".
const _REVIEW_SENT_KEY = "cibara_review_sent";
function _reviewSentSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem(_REVIEW_SENT_KEY) || "[]"));
  } catch (e) {
    return new Set();
  }
}
function _markReviewSent(bookingId) {
  try {
    const s = _reviewSentSet();
    s.add(bookingId);
    localStorage.setItem(_REVIEW_SENT_KEY, JSON.stringify([...s]));
  } catch (e) {
    /* storage unavailable — the "sent" state just won't persist */
  }
}

// Persist the Sent flag on the booking (server) so it survives reloads and is
// shared across the front-desk devices, not just this browser. Also stamps the
// in-memory booking so the card shows "Sent" at once. Fire-and-forget.
function _markBookingContacted(bookingId, kind) {
  const field = kind === "review" ? "review_sent_at" : "confirm_sent_at";
  const bk = (bookings || []).find((b) => b.booking_id === bookingId);
  if (bk) bk[field] = new Date().toISOString();
  try {
    apiFetch("/mark_booking_contacted", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ booking_id: bookingId, kind }),
    }).catch(() => {});
  } catch (e) { /* best effort — localStorage still covers this device */ }
}

function sendReviewRequest(bookingId) {
  const bk = (bookings || []).find((b) => b.booking_id === bookingId);
  if (!bk) { showNotification("Booking not found", "error"); return; }
  const phone = _waNormalisePhone(bk.guest_mobile || "");
  if (!phone) { showNotification("Phone number not available", "error"); return; }
  const name = (bk.guest_name || "").split(" ")[0] || "there";
  let msg = `Hi ${name}, thank you for staying with us at Cibara Comforts! `
    + `We hope you had a great stay. If you have a moment, a quick Google review would mean a lot to us 🙏`;
  if (GOOGLE_REVIEW_URL) msg += `\n\nLeave a review here: ${GOOGLE_REVIEW_URL}`;
  _waOpen(phone, msg);
  _markReviewSent(bookingId);
  _markBookingContacted(bookingId, "review");
  if (typeof renderBookings === "function") renderBookings();
}

// ── Follow-ups: recover abandoned online bookings ───────────────────────────
// A guest who started a web booking but never paid leaves an `expired` hold
// (hidden from the normal list). /get_abandoned_bookings surfaces these as
// leads so staff can call / WhatsApp and recover the booking.
async function loadAbandonedLeads() {
  try {
    const res = await apiFetch("/get_abandoned_bookings");
    const data = await res.json();
    abandonedLeads = data && data.success && data.leads ? data.leads : [];
  } catch (e) {
    abandonedLeads = abandonedLeads || [];
  }
  _updateFollowupsCount();
  _notifyNewLeads();
  if (currentBookingFilter === "followups") {
    const list = document.getElementById("bookings-list");
    if (list) renderFollowups(list);
  }
}

// Toast when a guest enters their details on the website (a new, un-contacted
// lead appears). Seen ids are per-device; the first run seeds silently so the
// existing backlog doesn't all toast at once.
function _notifyNewLeads() {
  try {
    const KEY = "cibara_seen_leads";
    const firstRun = localStorage.getItem(KEY) === null;
    const seen = new Set(firstRun ? [] : JSON.parse(localStorage.getItem(KEY) || "[]"));
    const active = (abandonedLeads || []).filter((b) => !b.followup_contacted_at);
    const fresh = active.filter((b) => !seen.has(b.booking_id));
    active.forEach((b) => seen.add(b.booking_id));
    localStorage.setItem(KEY, JSON.stringify([...seen]));
    _updateBookingNavDot();
    if (!firstRun && fresh.length && typeof showNotification === "function") {
      const f = fresh[0];
      showNotification(
        fresh.length === 1
          ? `📞 New website lead: ${f.guest_name || "Guest"} (Room ${f.room}) — call to help them book`
          : `📞 ${fresh.length} new website leads — open Bookings → Follow-ups`,
        "info",
      );
    }
  } catch (e) { /* storage unavailable — the Follow-ups badge still shows the count */ }
}

// Mark the bottom-nav Bookings icon when there are un-contacted leads, so staff
// see them without being on the Bookings tab.
function _updateBookingNavDot() {
  const nav = document.querySelector('.nav-item[data-tab="bookings"], #nav-bookings, [data-nav="bookings"]');
  if (!nav) return;
  const pending = (abandonedLeads || []).filter((b) => !b.followup_contacted_at).length;
  nav.classList.toggle("has-leads", pending > 0);
}

function _updateFollowupsCount() {
  const badge = document.getElementById("bk-followups-count");
  if (!badge) return;
  // The badge is a to-do count: only leads NOT yet contacted. Contacted ones
  // stay in the list as a record but don't nag.
  const n = (abandonedLeads || []).filter((b) => !b.followup_contacted_at).length;
  badge.textContent = n;
  badge.hidden = n === 0;
}

function renderFollowups(container) {
  if (abandonedLeads === null) {
    container.innerHTML =
      '<div class="empty-state"><i class="fas fa-spinner fa-spin fa-2x"></i><p>Loading follow-ups…</p></div>';
    loadAbandonedLeads();
    return;
  }
  if (!abandonedLeads.length) {
    container.innerHTML =
      '<div class="empty-state"><i class="fas fa-check-circle fa-3x"></i>' +
      "<p>No pending follow-ups — everyone who started a booking has paid or been contacted.</p></div>";
    return;
  }
  // Un-contacted (to-do) first, then contacted leads kept as a record.
  const ordered = (abandonedLeads || []).slice().sort((a, b) => {
    const ac = a.followup_contacted_at ? 1 : 0;
    const bc = b.followup_contacted_at ? 1 : 0;
    if (ac !== bc) return ac - bc;
    return String(b.created_at || "").localeCompare(String(a.created_at || ""));
  });
  let html = "";
  ordered.forEach((b) => {
    const ci = new Date(b.check_in_date);
    const co = new Date(b.check_out_date);
    const nights = Math.max(1, Math.round((co - ci) / 86400000));
    const ac = b.is_ac ? ' <span style="font-size:0.7rem;color:#0ea5e9;">❄️</span>' : "";
    const phone = _waNormalisePhone(b.guest_mobile || "");
    const done = !!b.followup_contacted_at;
    const started = b.status === "pending_payment"; // details entered, paying now
    const contactedBadge = done
      ? '<span class="bk-lead-contacted"><i class="fas fa-check-circle"></i> Contacted</span>'
      : started
        ? '<span class="bk-lead-started"><i class="fas fa-hourglass-half"></i> Booking started</span>'
        : '<span class="payment-badge unpaid">Didn\'t pay</span>';
    const markBtn = done
      ? `<button type="button" class="bk-lead-btn bk-lead-undo" onclick="undoFollowup('${b.booking_id}')">
            <i class="fas fa-rotate-left"></i> Undo contacted</button>`
      : `<button type="button" class="bk-lead-btn bk-lead-mark" onclick="markFollowupDone('${b.booking_id}')">
            <i class="fas fa-check"></i> Mark contacted</button>`;
    html += `
      <div class="booking-item bk-lead${done ? " bk-lead-done" : ""}">
        <div class="booking-header">
          <div class="booking-room">Room ${escHtml(String(b.room || "?"))}${ac}</div>
          <div class="booking-badges">
            <span class="booking-source-badge src-web"><i class="fas fa-globe"></i> WEB</span>
            ${contactedBadge}
          </div>
        </div>
        <div class="booking-guest">${escHtml(b.guest_name || "Guest")}</div>
        <div class="bk-stay-line">
          <i class="fas fa-calendar-check"></i> ${formatDate(ci)}
          <span class="bk-stay-sep">&rarr;</span> ${formatDate(co)}
          <span class="bk-stay-sep">&middot;</span> ${nights} night${nights !== 1 ? "s" : ""}
          <span class="bk-stay-sep">&middot;</span>
          <span class="bk-stay-guests"><i class="fas fa-user"></i> ${b.guest_count || 1}</span>
        </div>
        <div class="booking-footer">
          <div class="bk-lead-when"><i class="far fa-clock"></i> ${started ? "Started" : "Tried"} ${_leadTimeAgo(b.created_at)}</div>
          <div class="booking-amount">${b.total_amount != null ? "₹" + b.total_amount : ""}</div>
        </div>
        <div class="bk-lead-actions">
          <a class="bk-lead-btn bk-lead-call" href="tel:+${phone}">
            <i class="fas fa-phone"></i> Call</a>
          <button type="button" class="bk-lead-btn bk-lead-wa" onclick="whatsappLead('${b.booking_id}')">
            <i class="fab fa-whatsapp"></i> WhatsApp</button>
          ${markBtn}
        </div>
      </div>`;
  });
  container.innerHTML = html;
}

function _leadTimeAgo(iso) {
  if (!iso) return "recently";
  const then = new Date(iso);
  const mins = Math.round((new Date() - then) / 60000);
  if (isNaN(mins)) return "recently";
  if (mins < 60) return `${Math.max(1, mins)} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs !== 1 ? "s" : ""} ago`;
  const days = Math.round(hrs / 24);
  return `${days} day${days !== 1 ? "s" : ""} ago`;
}

function whatsappLead(bookingId) {
  const b = (abandonedLeads || []).find((x) => x.booking_id === bookingId);
  if (!b) { showNotification("Lead not found", "error"); return; }
  const phone = _waNormalisePhone(b.guest_mobile || "");
  if (!phone) { showNotification("Phone number not available", "error"); return; }
  const name = (b.guest_name || "").split(" ")[0] || "there";
  const msg = `Hi ${name}, this is Cibara Comforts. I saw you were booking Room ${b.room} with us but the payment didn't go through. `
    + "The room is still available — can I help you complete the booking? 🙏";
  _waOpen(phone, msg);
}

function _setFollowupContacted(bookingId, contacted) {
  // Keep the lead in the list — just flip its contacted state (a record, not a
  // deletion). The badge recounts; contacted leads sink to the bottom.
  const b = (abandonedLeads || []).find((x) => x.booking_id === bookingId);
  if (b) b.followup_contacted_at = contacted ? new Date().toISOString() : null;
  _updateFollowupsCount();
  const list = document.getElementById("bookings-list");
  if (list && currentBookingFilter === "followups") renderFollowups(list);
  try {
    apiFetch("/mark_booking_contacted", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ booking_id: bookingId, kind: "followup", undo: !contacted }),
    }).then(() =>
      showNotification(contacted ? "Marked as contacted" : "Moved back to pending", "success"),
    ).catch(() => {});
  } catch (e) { /* best effort — local state already updated */ }
}

function markFollowupDone(bookingId) { _setFollowupContacted(bookingId, true); }
function undoFollowup(bookingId) { _setFollowupContacted(bookingId, false); }

// Fill the "Bill …" chips on the Completed tab from one batched server lookup.
// Resolved numbers are cached so switching tabs doesn't refetch.
const _billNoCache = {};
async function _fillBillNumbers(root) {
  const chips = [...root.querySelectorAll(".bk-bill-no[data-stay]")];
  if (!chips.length) return;
  const need = [];
  chips.forEach((c) => {
    const sid = c.getAttribute("data-stay");
    if (sid in _billNoCache) _applyBillChip(c, _billNoCache[sid]);
    else if (!need.includes(sid)) need.push(sid);
  });
  if (!need.length) return;
  try {
    const post = window.apiFetch
      || ((url, opts) => fetch(url, { ...opts, credentials: "include" }));
    const res = await post("/get_booking_bill_numbers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stay_ids: need }),
    });
    const data = await res.json();
    const map = (data && data.bill_numbers) || {};
    need.forEach((sid) => { _billNoCache[sid] = map[sid] || ""; });
    root.querySelectorAll(".bk-bill-no[data-stay]").forEach((c) =>
      _applyBillChip(c, _billNoCache[c.getAttribute("data-stay")]));
  } catch (e) {
    root.querySelectorAll(".bk-bill-no[data-stay]").forEach((c) => _applyBillChip(c, ""));
  }
}
function _applyBillChip(chip, billNo) {
  if (billNo) { chip.textContent = "Bill " + billNo; chip.style.display = ""; }
  else { chip.style.display = "none"; }  // not yet checked out / no bill
}

// ── Web-booking manual-confirmation tracking ────────────────────────────────
// A web booking confirms server-side (Razorpay webhook) with no staff action, so
// reception sends the guest's WhatsApp confirmation by hand. We track which have
// been sent PER DEVICE (localStorage) so the on-card cue clears once done. A
// shared front-desk machine is the expected case; this does not sync across
// devices.
const _WEB_CONFIRM_SENT_KEY = "cibara_web_confirm_sent";
function _webConfirmSentSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem(_WEB_CONFIRM_SENT_KEY) || "[]"));
  } catch (e) {
    return new Set();
  }
}
function _markWebConfirmSent(bookingId) {
  try {
    const s = _webConfirmSentSet();
    s.add(bookingId);
    localStorage.setItem(_WEB_CONFIRM_SENT_KEY, JSON.stringify([...s]));
  } catch (e) {
    /* storage unavailable — the cue just won't persist as done */
  }
}
// Card cue handler: open the guest's WhatsApp confirmation via the existing
// wa.me flow, mark it done, and re-render so the cue clears.
function sendWebBookingWhatsApp(bookingId) {
  const bk = (bookings || []).find((b) => b.booking_id === bookingId);
  if (!bk) { showNotification("Booking not found", "error"); return; }
  _activeBookingForWhatsApp = bk;
  sendWhatsAppBookingConfirmation();
  _markWebConfirmSent(bookingId);
  if (typeof renderBookings === "function") renderBookings();
}

// Rooms in a group can be under different names/numbers. Rather than guessing
// or falling back to one message per room, ask which single contact should
// receive the combined confirmation.
function _waShowGroupRecipientPicker(members, byMobile, defaultPhone) {
  const modal = document.getElementById("wa-group-recipient-modal");
  const list = document.getElementById("wa-group-recipient-list");
  if (!modal || !list) {
    // Fall back to the currently open booking's contact rather than blocking.
    const fallback = defaultPhone || byMobile.keys().next().value;
    const lead = (byMobile.get(fallback) || members)[0];
    _waOpen(fallback, _waGroupBookingMessage(members, lead));
    return;
  }

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[c]);

  list.innerHTML = "";
  byMobile.forEach((rooms, phone) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "bk-recipient-btn" + (phone === defaultPhone ? " bk-recipient-default" : "");
    btn.innerHTML =
      `<span><span class="bk-recipient-name">${esc(rooms[0].guest_name)}</span>` +
      `<span class="bk-recipient-meta">${esc(rooms[0].guest_mobile)} · ` +
      `Room${rooms.length !== 1 ? "s" : ""} ${rooms.map((r) => esc(r.room)).join(", ")}</span></span>` +
      `<i class="fab fa-whatsapp" style="color:#25d366;font-size:1.15rem;"></i>`;
    btn.addEventListener("click", () => {
      modal.classList.remove("show");
      _waOpen(phone, _waGroupBookingMessage(members, rooms[0]));
    });
    list.appendChild(btn);
  });

  modal.classList.add("show");
}

// ─── MMT Settlements View ───────────────────────────────────────────────────

// Cache fetched data so tab switches don't re-fetch
let _mmtUnsettled  = null;
let _mmtSettled    = null;
let _mmtActiveTab  = "pending";

// ── Settlement card helpers ────────────────────────────────────────────────
// Platform chip (MMT orange / Agoda purple).
function _otaPlatChip(plat) {
  if (!plat) return "";
  const ag = plat === "agoda";
  return `<span style="font-size:0.66rem;font-weight:700;text-transform:uppercase;letter-spacing:0.02em;padding:1px 6px;border-radius:6px;margin-left:6px;${
    ag ? "background:#ede9fe;color:#6d28d9;" : "background:#fff1e6;color:#c2410c;"
  }">${otaSourceLabel(plat)}</span>`;
}
// How the settlement was recorded: bank PDF auto-match, settlement email, or manual.
function _settleSourcePill(src) {
  const map = {
    bank_pdf: ["Auto · bank", "#dcfce7", "#15803d"],
    email:    ["Auto · email", "#dbeafe", "#1d4ed8"],
    manual:   ["Manual", "#f1f5f9", "#475569"],
  };
  const [label, bg, fg] = map[src] || ["Manual", "#f1f5f9", "#475569"];
  return `<span style="font-size:0.66rem;font-weight:600;padding:1px 7px;border-radius:6px;background:${bg};color:${fg};white-space:nowrap;">${label}</span>`;
}
// Whole days since an ISO date (used to show how long a payout has been due).
function _daysSince(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr + "T00:00:00");
  if (isNaN(d.getTime())) return null;
  return Math.floor((Date.now() - d.getTime()) / 86400000);
}

async function showMmtSettlementsModal() {
  const modal  = document.getElementById("mmt-settlements-modal");
  const listEl = document.getElementById("mmt-settlements-list");
  if (!modal || !listEl) return;

  // Reset cache on each open so data is always fresh
  _mmtUnsettled = null;
  _mmtSettled   = null;
  _mmtActiveTab = "pending";

  modal.classList.add("show");
  _mmtSetActiveTab("pending");

  // Wire up tab buttons (safe to call multiple times — replaces listeners)
  document.querySelectorAll(".mmt-tab-btn").forEach((btn) => {
    btn.onclick = () => _mmtSetActiveTab(btn.dataset.tab);
  });
}

function _mmtSetActiveTab(tab) {
  _mmtActiveTab = tab;

  // Update tab styling
  document.querySelectorAll(".mmt-tab-btn").forEach((btn) => {
    const isActive = btn.dataset.tab === tab;
    btn.style.color        = isActive ? "#0c6fcd" : "var(--text-secondary)";
    btn.style.borderBottom = isActive ? "2px solid #0c6fcd" : "2px solid transparent";
  });

  if (tab === "pending") {
    _mmtRenderPending();
  } else {
    _mmtRenderReceived();
  }
}

async function _mmtRenderPending() {
  const listEl = document.getElementById("mmt-settlements-list");
  if (!listEl) return;

  if (!_mmtUnsettled) {
    listEl.innerHTML = `<div class="loading-indicator"><span class="loader"></span><p>Loading...</p></div>`;
    try {
      const res  = await apiFetch("/get_mmt_unsettled");
      const data = await res.json();
      _mmtUnsettled = data.success ? (data.unsettled || []) : [];
    } catch (e) {
      listEl.innerHTML = `<p style="color:var(--danger);text-align:center;padding:1rem;">Error: ${e.message}</p>`;
      return;
    }
  }

  // Update badge
  const badge = document.getElementById("mmt-pending-badge");
  if (badge) {
    if (_mmtUnsettled.length > 0) {
      badge.textContent = _mmtUnsettled.length;
      badge.style.display = "inline";
    } else {
      badge.style.display = "none";
    }
  }

  if (_mmtUnsettled.length === 0) {
    listEl.innerHTML = `
      <div style="text-align:center;padding:2rem;color:var(--text-secondary);">
        <i class="fas fa-check-circle" style="font-size:2rem;margin-bottom:0.75rem;opacity:0.4;display:block;color:#16a34a;"></i>
        All OTA bookings are settled!
      </div>`;
    return;
  }

  const totalPending = _mmtUnsettled.reduce((s, b) => s + (b.net_receivable || 0), 0);

  let html = `
    <div style="display:flex;justify-content:space-between;align-items:center;
                background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.3);
                border-radius:8px;padding:0.6rem 0.85rem;margin-bottom:0.75rem;font-size:0.85rem;">
      <span style="color:var(--text-secondary);">${_mmtUnsettled.length} pending</span>
      <span style="font-weight:600;color:#d97706;">Expected: ₹${totalPending.toLocaleString("en-IN")}</span>
    </div>`;

  _mmtUnsettled.forEach((b) => {
    const net    = b.net_receivable != null ? `₹${Number(b.net_receivable).toLocaleString("en-IN")}` : "—";
    const checkin  = b.check_in_date  || "—";
    const checkout = b.check_out_date || "—";
    const plat   = b.platform || b.booking_source || "";
    const platChip = _otaPlatChip(plat);
    // How long the payout has been due (counted from check-out).
    const due = _daysSince(b.check_out_date);
    const ageChip = (due != null && due >= 0)
      ? `<span style="margin-left:auto;font-weight:600;color:${due > 14 ? "#b91c1c" : "#92400e"};white-space:nowrap;">
           <i class="fas fa-hourglass-half" style="margin-right:3px;"></i>${due}d due</span>`
      : "";

    html += `
      <div style="border:1px solid #fde68a;border-radius:8px;padding:0.65rem 0.85rem;
                  margin-bottom:0.5rem;background:#fffbeb;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.3rem;">
          <span style="font-weight:600;">${escHtml(b.guest_name || "—")}${platChip}</span>
          <span style="font-weight:700;color:#d97706;">${net}</span>
        </div>
        <div style="display:flex;gap:0.9rem;font-size:0.78rem;color:var(--text-secondary);flex-wrap:wrap;align-items:center;margin-bottom:0.45rem;">
          <span><i class="fas fa-door-open" style="margin-right:3px;"></i>Room ${b.room || "—"}</span>
          <span><i class="fas fa-calendar-day" style="margin-right:3px;"></i>${checkin} → ${checkout}</span>
          ${ageChip}
        </div>
        <button
          onclick="document.getElementById('mmt-settlements-modal').classList.remove('show'); showBookingDetails('${b.booking_id}');"
          style="width:100%;padding:0.35rem;border-radius:6px;border:1px solid #f59e0b;
                 background:#fff;color:#b45309;font-size:0.78rem;font-weight:600;cursor:pointer;">
          <i class="fas fa-check" style="margin-right:4px;"></i>Mark Settlement Received
        </button>
      </div>`;
  });

  listEl.innerHTML = html;
}

async function _mmtRenderReceived() {
  const listEl = document.getElementById("mmt-settlements-list");
  if (!listEl) return;

  if (!_mmtSettled) {
    listEl.innerHTML = `<div class="loading-indicator"><span class="loader"></span><p>Loading...</p></div>`;
    try {
      const res  = await apiFetch("/get_ota_settlements");
      const data = await res.json();
      _mmtSettled = data.success ? (data.settlements || []) : [];
    } catch (e) {
      listEl.innerHTML = `<p style="color:var(--danger);text-align:center;padding:1rem;">Error: ${e.message}</p>`;
      return;
    }
  }

  if (_mmtSettled.length === 0) {
    listEl.innerHTML = `
      <div style="text-align:center;padding:2rem;color:var(--text-secondary);">
        <i class="fas fa-university" style="font-size:2rem;margin-bottom:0.75rem;opacity:0.4;display:block;"></i>
        No OTA settlements recorded yet.<br>
        <small>Use "Mark Settlement" in a booking's details once MMT / Agoda pays you.</small>
      </div>`;
    return;
  }

  const totalSettled = _mmtSettled.reduce((s, x) => s + (x.settlement_amount || 0), 0);
  // Per-platform breakdown (shown only when more than one platform appears).
  const byPlat = {};
  _mmtSettled.forEach((x) => {
    const p = x.platform || "other";
    byPlat[p] = (byPlat[p] || 0) + Number(x.settlement_amount || 0);
  });
  const platLine = Object.keys(byPlat).length > 1
    ? `<div style="display:flex;gap:0.85rem;font-size:0.72rem;color:var(--text-secondary);margin-top:0.4rem;flex-wrap:wrap;">
        ${Object.entries(byPlat).map(([p, amt]) =>
          `<span>${otaSourceLabel(p)}: <strong>₹${amt.toLocaleString("en-IN")}</strong></span>`).join("")}
       </div>`
    : "";

  let html = `
    <div style="background:rgba(12,111,205,0.07);border:1px solid rgba(12,111,205,0.2);
                border-radius:8px;padding:0.6rem 0.85rem;margin-bottom:0.75rem;font-size:0.85rem;">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <span style="color:var(--text-secondary);">${_mmtSettled.length} settlement${_mmtSettled.length !== 1 ? "s" : ""}</span>
        <span style="font-weight:600;color:#0c6fcd;">Total: ₹${totalSettled.toLocaleString("en-IN")}</span>
      </div>
      ${platLine}
    </div>`;

  _mmtSettled.forEach((s) => {
    const settled  = Number(s.settlement_amount || 0);
    const amount   = s.settlement_amount != null ? `₹${settled.toLocaleString("en-IN")}` : "—";
    const date     = s.settlement_date || s.created_at || "—";
    const utr      = s.utr || "";
    const plat     = s.platform || "";
    const platChip = _otaPlatChip(plat);
    const srcPill  = _settleSourcePill(s.source);

    // Gap between what was expected (net receivable) and what actually landed.
    const net = s.net_receivable != null ? Number(s.net_receivable) : null;
    let deltaChip = "";
    if (net != null && Math.abs(settled - net) > 1) {
      const d = settled - net;
      deltaChip = `<span title="Expected ₹${net.toLocaleString("en-IN")}"
        style="font-size:0.7rem;font-weight:600;color:${d < 0 ? "#b91c1c" : "#15803d"};white-space:nowrap;">
        ${d > 0 ? "+" : "−"}₹${Math.abs(d).toLocaleString("en-IN")} vs expected</span>`;
    }

    // Bottom line: UTR (bank reference) on the left, any gap on the right.
    const utrLine = (utr || deltaChip)
      ? `<div style="display:flex;gap:0.5rem;align-items:center;margin-top:0.4rem;font-size:0.72rem;color:var(--text-secondary);">
           ${utr ? `<span><i class="fas fa-hashtag" style="margin-right:2px;"></i>UTR <span style="font-family:monospace;">${utr}</span></span>` : ""}
           ${deltaChip ? `<span style="margin-left:auto;">${deltaChip}</span>` : ""}
         </div>`
      : "";

    html += `
      <div style="border:1px solid var(--border);border-radius:8px;padding:0.65rem 0.85rem;
                  margin-bottom:0.5rem;background:var(--surface);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.3rem;">
          <span style="font-weight:600;">${s.guest_name || "—"}${platChip}</span>
          <span style="font-weight:700;color:var(--success);">${amount}</span>
        </div>
        <div style="display:flex;gap:0.9rem;font-size:0.78rem;color:var(--text-secondary);align-items:center;flex-wrap:wrap;">
          <span><i class="fas fa-door-open" style="margin-right:3px;"></i>Room ${s.room || "—"}</span>
          <span><i class="fas fa-calendar-check" style="margin-right:3px;"></i>Settled ${date}</span>
          <span style="margin-left:auto;">${srcPill}</span>
        </div>
        ${utrLine}
      </div>`;
  });

  listEl.innerHTML = html;
}

// ============================================================
// Arrivals Sheet — printable daily assignment + inspection checklist
// ------------------------------------------------------------
// Prints one page for a chosen date: every arrival with room, guest, contact
// and balance due, plus tick-boxes the manager fills in by hand (room ready,
// inspected, ID collected, keys handed). Optionally a departures section so
// the manager can see which rooms free up that day.
//
// The sheet is rendered into #booking-print-root (an otherwise-empty node at
// the end of templates/index.html) and revealed only by the @media print
// rules at the bottom of booking.css. Printing in-document rather than via
// window.open() avoids pop-up blockers and works on mobile browsers.
// ============================================================

function _bkEsc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// Local-date YYYY-MM-DD (toISOString would shift by the UTC offset).
function _bkYmd(date) {
  return (
    date.getFullYear() +
    "-" +
    String(date.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(date.getDate()).padStart(2, "0")
  );
}

function _bkLongDate(dateStr) {
  if (!dateStr) return "";
  return new Date(dateStr + "T00:00:00").toLocaleDateString("en-IN", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function _bkShortDate(dateStr) {
  if (!dateStr) return "—";
  return new Date(dateStr + "T00:00:00").toLocaleDateString("en-IN", {
    day: "2-digit", month: "short",
  });
}

function _bkRoomSort(a, b) {
  return String(a.room).localeCompare(String(b.room), undefined, { numeric: true });
}

// Arrivals read top-to-bottom in the order guests are expected: by ETA,
// with room number only as a tie-break for the same time.
function _bkEtaSort(a, b) {
  const ta = String(a.check_in_time || "14:00").slice(0, 5);
  const tb = String(b.check_in_time || "14:00").slice(0, 5);
  return ta.localeCompare(tb) || _bkRoomSort(a, b);
}

// Arrivals = confirmed or already-checked-in bookings whose check-in is this
// date. Cancelled rooms are excluded — they must never reach the sheet.
function _bkArrivalsFor(dateStr) {
  return bookings
    .filter(
      (b) =>
        b.check_in_date === dateStr &&
        b.status !== "cancelled",
    )
    .sort(_bkEtaSort);
}

// Departures are the *expected* check-outs recorded on the booking. Actual
// checkout happens in the rooms module, so treat this as a planning hint.
function _bkDeparturesFor(dateStr) {
  return bookings
    .filter(
      (b) =>
        b.check_out_date === dateStr &&
        b.check_in_date !== dateStr &&
        (b.status === "confirmed" || b.status === "checked_in"),
    )
    .sort(_bkRoomSort);
}

function _bkArrivalsSelectedDate() {
  const input = document.getElementById("arrivals-sheet-date");
  return (input && input.value) || _bkYmd(new Date());
}

function renderArrivalsSheetPreview() {
  const box = document.getElementById("arrivals-sheet-preview");
  if (!box) return;
  const dateStr = _bkArrivalsSelectedDate();
  const arrivals = _bkArrivalsFor(dateStr);

  // Keep the quick chips in sync with whatever date is actually selected.
  const today = _bkYmd(new Date());
  const tomorrowDate = new Date();
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  const tomorrow = _bkYmd(tomorrowDate);
  document.querySelectorAll("[data-arrivals-preset]").forEach((chip) => {
    const want = chip.dataset.arrivalsPreset === "today" ? today : tomorrow;
    chip.classList.toggle("active", want === dateStr);
  });

  if (!arrivals.length) {
    box.innerHTML =
      '<div class="bk-preview-empty">No arrivals on ' +
      _bkEsc(_bkLongDate(dateStr)) +
      ". The sheet will still print with the departures section.</div>";
    return;
  }

  const guests = arrivals.reduce((s, b) => s + (b.guest_count || 1), 0);
  const balance = arrivals.reduce(
    (s, b) =>
      s +
      (isOtaPrepaid(b.booking_source)
        ? 0
        : b.balance != null
          ? b.balance
          : (b.total_amount || 0) - (b.paid_amount || 0)),
    0,
  );
  const groups = new Set(
    arrivals.filter((b) => b.group_booking_id).map((b) => b.group_booking_id),
  );

  box.innerHTML =
    '<div class="bk-preview-stat"><span>Arrivals</span><span>' +
    arrivals.length +
    " room" + (arrivals.length !== 1 ? "s" : "") +
    "</span></div>" +
    '<div class="bk-preview-stat"><span>Guests expected</span><span>' + guests + "</span></div>" +
    (groups.size
      ? '<div class="bk-preview-stat"><span>Multi-room groups</span><span>' + groups.size + "</span></div>"
      : "") +
    '<div class="bk-preview-stat"><span>Balance to collect</span><span>₹' + balance + "</span></div>";
}

function _bkSourceLabel(b) {
  if (isOtaPrepaid(b.booking_source)) return otaSourceLabel(b.booking_source);
  if (b.booking_source === "booking.com") return "Booking.com";
  return "Direct";
}

function _bkArrivalRowsHtml(arrivals, groupLabels) {
  return arrivals
    .map((b, i) => {
      const nights = _waNights(b.check_in_date, b.check_out_date);
      const isOta = isOtaPrepaid(b.booking_source);
      const bal = b.balance != null ? b.balance : (b.total_amount || 0) - (b.paid_amount || 0);
      const groupTag =
        b.group_booking_id && groupLabels.has(b.group_booking_id)
          ? '<span class="bk-group-tag">' + _bkEsc(groupLabels.get(b.group_booking_id)) + "</span>"
          : "";
      const checkOut = b.check_out_date
        ? new Date(b.check_out_date + "T00:00:00").toLocaleDateString("en-IN", {
            day: "2-digit", month: "short",
          })
        : "—";
      return (
        "<tr>" +
        '<td class="bk-c-idx">' + (i + 1) + "</td>" +
        '<td><div class="bk-c-room">' + _bkEsc(b.room) +
          (b.is_ac ? ' <span class="bk-ac">AC</span>' : "") + "</div>" +
          (groupTag ? '<div style="margin-top:0.8mm">' + groupTag + "</div>" : "") + "</td>" +
        '<td><div class="bk-c-name">' + _bkEsc(b.guest_name) + "</div>" +
          '<div class="bk-c-sub">' + _bkEsc(b.guest_mobile || "no contact on file") +
          ' &nbsp;<span class="bk-src">' + _bkEsc(_bkSourceLabel(b)) + "</span></div></td>" +
        '<td class="bk-c-mid">' + (b.guest_count || 1) + "</td>" +
        '<td class="bk-c-mid">' + _bkEsc(formatTime(b.check_in_time || "14:00")) + "</td>" +
        '<td class="bk-c-mid">' + _bkEsc(checkOut) +
          '<div class="bk-c-sub">' + nights + " night" + (nights !== 1 ? "s" : "") + "</div></td>" +
        '<td class="bk-c-num">' + (isOta ? "Prepaid" : "₹" + (b.total_amount || 0)) +
          '<div class="bk-c-sub bk-c-due">' +
          (isOta ? "settled via OTA" : "due ₹" + (bal > 0 ? bal : 0)) + "</div></td>" +
        "<td></td>" +
        '<td class="bk-c-tick"><span class="bk-tick-box"></span></td>' +
        "</tr>"
      );
    })
    .join("");
}

function buildArrivalsSheetHtml(dateStr, includeDepartures) {
  const arrivals = _bkArrivalsFor(dateStr);
  const departures = includeDepartures ? _bkDeparturesFor(dateStr) : [];

  // Label each multi-room group A, B, C… so rooms that travel together are
  // obvious on paper without printing raw UUIDs.
  const groupLabels = new Map();
  arrivals.forEach((b) => {
    if (!b.group_booking_id || groupLabels.has(b.group_booking_id)) return;
    if (arrivals.filter((x) => x.group_booking_id === b.group_booking_id).length > 1) {
      groupLabels.set(b.group_booking_id, "GRP " + String.fromCharCode(65 + groupLabels.size));
    }
  });

  const printedAt = new Date().toLocaleString("en-IN", {
    day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  });

  // Percentage widths so the sheet fills whatever page size and margins the
  // printer is set to, instead of being tuned to one paper size in mm.
  const arrivalsTable = arrivals.length
    ? "<table><colgroup>" +
      ["4%","10%","30%","6%","9%","12%","14%","9%","6%"]
        .map((w) => '<col style="width:' + w + '"/>').join("") +
      "</colgroup><thead><tr>" +
      "<th>#</th>" +
      "<th>Room</th>" +
      "<th>Guest &amp; contact</th>" +
      "<th>Pax</th>" +
      "<th>ETA</th>" +
      "<th>Check-out</th>" +
      "<th style=\"text-align:right\">Amount</th>" +
      "<th>Room allotted</th>" +
      "<th class=\"bk-c-tick\">Ready</th>" +
      "</tr></thead><tbody>" +
      _bkArrivalRowsHtml(arrivals, groupLabels) +
      "</tbody></table>"
    : '<div class="bk-sheet-empty">No arrivals booked for this date.</div>';

  const departuresTable = !includeDepartures
    ? ""
    : '<div class="bk-sheet-block">' +
      '<div class="bk-sheet-section"><span>Departures</span>' +
      '<span class="bk-section-note">Rooms expected to free up</span></div>' +
      (departures.length
        ? "<table><colgroup>" +
          ["7%","24%","11%","11%","7%","7%","7%","26%"]
            .map((w) => '<col style="width:' + w + '"/>').join("") +
          "</colgroup><thead><tr>" +
          "<th>Room</th><th>Guest</th><th>Checked in</th>" +
          "<th style=\"text-align:right\">Balance</th>" +
          "<th class=\"bk-c-tick\">Vacated</th>" +
          "<th class=\"bk-c-tick\">Cleaned</th>" +
          "<th class=\"bk-c-tick\">Insp.</th>" +
          "<th>Remarks</th>" +
          "</tr></thead><tbody>" +
          departures
            .map((b) => {
              const bal = b.balance != null ? b.balance : (b.total_amount || 0) - (b.paid_amount || 0);
              return (
                "<tr>" +
                '<td><div class="bk-c-room">' + _bkEsc(b.room) +
                  (b.is_ac ? ' <span class="bk-ac">AC</span>' : "") + "</div></td>" +
                '<td><div class="bk-c-name">' + _bkEsc(b.guest_name) + "</div>" +
                  '<div class="bk-c-sub">' + _bkEsc(b.guest_mobile || "—") + "</div></td>" +
                '<td class="bk-c-mid">' + _bkEsc(_bkShortDate(b.check_in_date)) + "</td>" +
                '<td class="bk-c-num">' +
                  (isOtaPrepaid(b.booking_source) ? "—" : "₹" + (bal > 0 ? bal : 0)) + "</td>" +
                '<td class="bk-c-tick"><span class="bk-tick-box"></span></td>' +
                '<td class="bk-c-tick"><span class="bk-tick-box"></span></td>' +
                '<td class="bk-c-tick"><span class="bk-tick-box"></span></td>' +
                "<td></td>" +
                "</tr>"
              );
            })
            .join("") +
          "</tbody></table>"
        : '<div class="bk-sheet-empty">No departures expected for this date.</div>') +
      "</div>";

  const groupNote = groupLabels.size
    ? groupLabels.size + " multi-room group" + (groupLabels.size !== 1 ? "s" : "") +
      " — rooms sharing a tag arrive together"
    : "One room per line";

  return (
    '<div class="bk-sheet">' +
      '<div class="bk-sheet-head">' +
        '<div><div class="bk-brand-name">CIBARA COMFORTS</div>' +
          '<div class="bk-brand-rule"></div></div>' +
        '<div class="bk-doc">' +
          '<div class="bk-doc-title">Arrivals &amp; Room Inspection</div>' +
          '<div class="bk-doc-date">' + _bkEsc(_bkLongDate(dateStr)) + "</div>" +
        "</div>" +
        '<div class="bk-doc-meta">' +
          '<div><span class="bk-k">Printed</span>' + _bkEsc(printedAt) + "</div>" +
          '<div><span class="bk-k">Duty manager</span>________________</div>' +
        "</div>" +
      "</div>" +

      '<div class="bk-sheet-block">' +
        '<div class="bk-sheet-section"><span>Arrivals</span>' +
        '<span class="bk-section-note">' + _bkEsc(groupNote) + "</span></div>" +
        arrivalsTable +
      "</div>" +

      departuresTable +

      '<div class="bk-sign">' +
        '<div class="bk-sign-line">Prepared by</div>' +
        '<div class="bk-sign-line">Rooms inspected by</div>' +
        '<div class="bk-sign-line">Verified by / time</div>' +
      "</div>" +
      '<div class="bk-sheet-note">Insp. = room inspected and passed. ' +
        "Allotted room numbers are provisional until inspection is signed off.</div>" +
    "</div>"
  );
}

function printArrivalsSheet() {
  const root = document.getElementById("booking-print-root");
  if (!root) {
    showNotification("Print area missing — reload the page and try again", "error");
    return;
  }
  const dateStr = _bkArrivalsSelectedDate();
  const includeDepartures = !!document.getElementById("arrivals-include-departures")?.checked;

  // The print stylesheet hides every direct child of <body> except this node.
  // Re-parent it defensively so the rule holds even if the template moves it
  // inside a wrapper later — a nested print root would be hidden along with
  // its ancestor and the page would come out blank.
  if (root.parentElement !== document.body) document.body.appendChild(root);

  root.innerHTML = buildArrivalsSheetHtml(dateStr, includeDepartures);
  document.body.classList.add("bk-printing");

  // Only the body class is removed on the way out. The sheet markup is left
  // in place (the node is display:none on screen) and overwritten on the next
  // print: some browsers fire `afterprint` as soon as the preview opens
  // rather than when it closes, and clearing the node there empties the
  // preview the user is looking at.
  const cleanup = () => {
    document.body.classList.remove("bk-printing");
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);
  setTimeout(cleanup, 120000);

  // Two frames: one for the style/class change to apply, one for layout of
  // the freshly inserted table, before the dialog snapshots the page.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      try {
        window.print();
      } catch (e) {
        console.error("Arrivals sheet print failed:", e);
        showNotification("Could not open the print dialog", "error");
        cleanup();
      }
    });
  });
}

async function openArrivalsSheetModal() {
  const modal = document.getElementById("arrivals-sheet-modal");
  if (!modal) return;

  const dateInput = document.getElementById("arrivals-sheet-date");
  if (dateInput && !dateInput.value) dateInput.value = _bkYmd(new Date());

  modal.classList.add("show");
  // Always work from fresh data — the sheet is acted on physically, so a
  // stale cancellation on it would send someone to an occupied room.
  try {
    await fetchBookings();
  } catch (e) {
    console.error("Arrivals sheet: could not refresh bookings", e);
  }
  renderArrivalsSheetPreview();
}

function initArrivalsSheet() {
  const openBtn = document.getElementById("print-arrivals-btn");
  if (openBtn) openBtn.addEventListener("click", openArrivalsSheetModal);

  const dateInput = document.getElementById("arrivals-sheet-date");
  if (dateInput) dateInput.addEventListener("change", renderArrivalsSheetPreview);

  document.querySelectorAll("[data-arrivals-preset]").forEach((chip) => {
    chip.addEventListener("click", function () {
      const d = new Date();
      if (this.dataset.arrivalsPreset === "tomorrow") d.setDate(d.getDate() + 1);
      if (dateInput) dateInput.value = _bkYmd(d);
      renderArrivalsSheetPreview();
    });
  });

  const printBtn = document.getElementById("arrivals-sheet-print-btn");
  if (printBtn) printBtn.addEventListener("click", printArrivalsSheet);
}

document.addEventListener("DOMContentLoaded", initArrivalsSheet);


// ── Group guest-list editor (modern table: every room on screen at once) ────
// An organiser books every room under their own name; later they send the real
// occupant list. Fill each room's guest name + mobile (by hand, by pasting the
// WhatsApp text, or by scanning a photo via OCR), save, then send each occupant
// their OWN confirmation (price hidden) + ID link. Reuses /update_booking.
// State lives in _glState; the table binds to it live.
let _glState = null;

function _glEsc(s) {
  return window.escHtml
    ? window.escHtml(String(s == null ? "" : s))
    : String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
      })[c]);
}

function _glCleanMobile(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  return d.length === 10 ? d : "";
}

// Parse a pasted list into [{room, name, mobile}]. One guest per line.
function _glParseText(text) {
  const rows = [];
  String(text || "").split(/[\n\r]+/).forEach((line) => {
    const raw = line.trim();
    if (!raw) return;
    if (/^(room|name|mobile|phone|sr|s\.?no|#)\b/i.test(raw) && !/\d{10}/.test(raw)) return;
    let mobile = "";
    const mMatch = raw.match(/(?:\+?91[\s-]?)?(\d[\d\s-]{8,}\d)/);
    if (mMatch) {
      let d = mMatch[1].replace(/\D/g, "");
      if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
      if (d.length === 10) mobile = d;
    }
    let rest = mobile ? raw.replace(mMatch[0], " ") : raw;
    let room = "";
    const rMatch = rest.match(/\broom\s*\.?\s*(\d{1,4})\b/i) || rest.match(/^\s*(\d{1,4})[\s.)\-]/);
    if (rMatch) { room = rMatch[1]; rest = rest.replace(rMatch[0], " "); }
    const name = rest.replace(/[|,;:]+/g, " ").replace(/\s+/g, " ").trim();
    if (room || name || mobile) rows.push({ room, name, mobile });
  });
  return rows;
}

function _glIdStatus(bid) {
  const info = _idLinks[bid];
  if (info && info.already_uploaded) return "done";
  if (info && info.url) return "ready";
  return "none";
}

// WhatsApp-confirmation-sent, tracked per device (like the web-booking cue) so
// the desk can see at a glance which group guests have had their link sent.
const _GL_WA_SENT_KEY = "cibara_gl_wa_sent";
function _glWaSentSet() {
  try { return new Set(JSON.parse(localStorage.getItem(_GL_WA_SENT_KEY) || "[]")); }
  catch (e) { return new Set(); }
}
function _glMarkWaSent(bid) {
  try { const s = _glWaSentSet(); s.add(bid); localStorage.setItem(_GL_WA_SENT_KEY, JSON.stringify([...s])); }
  catch (e) { /* storage off — the Sent badge just won't persist */ }
}

// 24h "HH:MM" -> "h:MM AM/PM" for display (empty string stays empty).
function _fmt12(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || "");
  if (!m) return "";
  let h = +m[1]; const ap = h >= 12 ? "PM" : "AM"; h = (h % 12) || 12;
  return h + ":" + m[2] + " " + ap;
}

// Analog clock-face time picker (vanilla, no deps). initial = "HH:MM" 24h or "".
// Calls onDone("HH:MM" 24h) when the user taps Done.
function openClockPicker(initial, onDone) {
  const m0 = /^(\d{1,2}):(\d{2})$/.exec(initial || "");
  const h24 = m0 ? +m0[1] : 19;
  const st = { mode: "h", ampm: h24 >= 12 ? "PM" : "AM", h12: (h24 % 12) || 12, min: m0 ? +m0[2] : 0 };
  const pad = (n) => String(n).padStart(2, "0");
  // ERP palette: cobalt-blue accent on a light card (matches the rest of the UI).
  const ACC = "#2563eb", D = 220, R = 84, C = 110;

  const ov = document.createElement("div");
  ov.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:5000;display:flex;align-items:center;justify-content:center;padding:16px;";
  ov.innerHTML =
    '<div style="background:#fff;color:#1e293b;border-radius:16px;padding:18px;width:300px;max-width:100%;box-shadow:0 24px 60px rgba(15,23,42,.35);font-family:inherit;">' +
      '<div style="display:flex;align-items:flex-start;gap:12px;justify-content:center;margin-bottom:14px;">' +
        '<div style="display:flex;align-items:baseline;gap:3px;font-size:2.2rem;font-weight:700;">' +
          '<span id="cp-h" style="cursor:pointer;padding:1px 8px;border-radius:8px;"></span><span style="color:#94a3b8;">:</span>' +
          '<span id="cp-m" style="cursor:pointer;padding:1px 8px;border-radius:8px;"></span>' +
        '</div>' +
        '<div style="display:flex;flex-direction:column;gap:4px;font-size:.78rem;font-weight:700;">' +
          '<button type="button" id="cp-am" style="border:1px solid #cbd5e1;border-radius:6px;padding:3px 9px;cursor:pointer;background:transparent;color:#475569;">AM</button>' +
          '<button type="button" id="cp-pm" style="border:1px solid #cbd5e1;border-radius:6px;padding:3px 9px;cursor:pointer;background:transparent;color:#475569;">PM</button>' +
        '</div>' +
      '</div>' +
      '<div id="cp-face" style="position:relative;width:220px;height:220px;margin:0 auto;border-radius:50%;background:#eef2ff;"></div>' +
      '<button type="button" id="cp-done" style="width:100%;margin-top:16px;background:#2563eb;color:#fff;border:0;border-radius:10px;padding:12px;font-weight:700;font-size:.95rem;cursor:pointer;">Done</button>' +
    '</div>';
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.addEventListener("click", (e) => { if (e.target === ov) close(); });
  const face = ov.querySelector("#cp-face");
  const ang = (i) => (i / 12) * 2 * Math.PI - Math.PI / 2;
  const px = (i) => C + R * Math.cos(ang(i)), py = (i) => C + R * Math.sin(ang(i));

  function render() {
    const hEl = ov.querySelector("#cp-h"), mEl = ov.querySelector("#cp-m");
    hEl.textContent = st.h12; mEl.textContent = pad(st.min);
    hEl.style.background = st.mode === "h" ? ACC : "transparent"; hEl.style.color = st.mode === "h" ? "#fff" : "#1e293b";
    mEl.style.background = st.mode === "m" ? ACC : "transparent"; mEl.style.color = st.mode === "m" ? "#fff" : "#1e293b";
    const amEl = ov.querySelector("#cp-am"), pmEl = ov.querySelector("#cp-pm");
    amEl.style.background = st.ampm === "AM" ? ACC : "transparent"; amEl.style.color = st.ampm === "AM" ? "#fff" : "#475569"; amEl.style.borderColor = st.ampm === "AM" ? ACC : "#cbd5e1";
    pmEl.style.background = st.ampm === "PM" ? ACC : "transparent"; pmEl.style.color = st.ampm === "PM" ? "#fff" : "#475569"; pmEl.style.borderColor = st.ampm === "PM" ? ACC : "#cbd5e1";
    const hours = st.mode === "h";
    const selIdx = hours ? st.h12 : st.min / 5;
    let html = '<svg width="' + D + '" height="' + D + '" style="position:absolute;inset:0;pointer-events:none;">' +
      '<line x1="' + C + '" y1="' + C + '" x2="' + px(selIdx) + '" y2="' + py(selIdx) + '" stroke="' + ACC + '" stroke-width="2"/>' +
      '<circle cx="' + C + '" cy="' + C + '" r="3" fill="' + ACC + '"/>' +
      '<circle cx="' + px(selIdx) + '" cy="' + py(selIdx) + '" r="18" fill="' + ACC + '"/></svg>';
    for (let k = 0; k < 12; k++) {
      const idx = hours ? k + 1 : k;
      const val = hours ? k + 1 : k * 5;
      const sel = hours ? (val === st.h12) : (val === st.min);
      html += '<div data-val="' + val + '" style="position:absolute;width:34px;height:34px;left:' + (px(idx) - 17) + 'px;top:' + (py(idx) - 17) +
        'px;display:flex;align-items:center;justify-content:center;border-radius:50%;cursor:pointer;font-size:.95rem;font-weight:600;z-index:1;color:' +
        (sel ? "#fff" : "#334155") + ';">' + (hours ? val : pad(val)) + "</div>";
    }
    face.innerHTML = html;
    face.querySelectorAll("[data-val]").forEach((el) => el.addEventListener("click", () => {
      const v = +el.getAttribute("data-val");
      if (st.mode === "h") { st.h12 = v; st.mode = "m"; } else { st.min = v; }
      render();
    }));
  }
  ov.querySelector("#cp-h").addEventListener("click", () => { st.mode = "h"; render(); });
  ov.querySelector("#cp-m").addEventListener("click", () => { st.mode = "m"; render(); });
  ov.querySelector("#cp-am").addEventListener("click", () => { st.ampm = "AM"; render(); });
  ov.querySelector("#cp-pm").addEventListener("click", () => { st.ampm = "PM"; render(); });
  ov.querySelector("#cp-done").addEventListener("click", () => {
    onDone(pad((st.h12 % 12) + (st.ampm === "PM" ? 12 : 0)) + ":" + pad(st.min)); close();
  });
  render();
}

// Wire a "clock button + hidden input" pair to the shared analog picker.
// The button shows the 12h label; the hidden input holds "HH:MM" (24h) that the
// submit handlers already read. Idempotent — safe to call on every modal open.
function bindTimeButton(btnId, hiddenId, def) {
  const btn = document.getElementById(btnId);
  const hid = document.getElementById(hiddenId);
  if (!btn || !hid) return;
  if (def && !hid.value) hid.value = def;
  const paint = () => {
    const lbl = btn.querySelector(".bk-time-label");
    if (lbl) lbl.textContent = hid.value ? _fmt12(hid.value) : "Set time";
  };
  paint();
  if (btn.dataset.bound) return;
  btn.dataset.bound = "1";
  btn.addEventListener("click", () => {
    openClockPicker(hid.value || def || "", (v) => {
      hid.value = v; paint();
      // The clock picker sets .value directly, which fires no event — dispatch
      // one so listeners (e.g. availability re-fetch) react to the new time.
      hid.dispatchEvent(new Event("change", { bubbles: true }));
    });
  });
}

// Toggle the editor between read-only (tap-to-call) and edit (inputs) mode.
function _glSetMode(on) {
  if (!_glState) return;
  _glState.editing = on;
  const tog = document.getElementById("gl-edit-toggle");
  if (tog) tog.innerHTML = on ? '<i class="fas fa-check"></i> Done' : '<i class="fas fa-pen"></i> Edit';
  const fill = document.getElementById("gl-fill-section"); if (fill) fill.style.display = on ? "" : "none";
  const save = document.getElementById("gl-save-btn"); if (save) save.style.display = on ? "" : "none";
  const hint = document.getElementById("gl-foot-hint");
  if (hint) hint.textContent = on
    ? "Fill each room, then Save. Each guest gets their own ID link."
    : "Tap a mobile to call · tap WhatsApp to send each guest their ID link.";
  _glRenderTable();
}
function _glToggleEdit() {
  if (!_glState) return;
  // Leaving edit mode with unsaved changes persists them; otherwise just switch.
  if (_glState.editing && _glState.rooms.some((r) => r.touched)) { _glSave(); return; }
  _glSetMode(!_glState.editing);
}

function openGuestListEditor(groupId) {
  const members = (buildBookingGroupIndex().get(groupId) || [])
    .slice()
    .sort((a, b) => String(a.room).localeCompare(String(b.room), undefined, { numeric: true }));
  if (!members.length) { showNotification("No rooms in this group", "error"); return; }

  _glState = {
    groupId, editing: false,
    rooms: members.map((m) => ({
      room: String(m.room), booking_id: m.booking_id,
      name: m.guest_name || "", mobile: m.guest_mobile || "",
      guests: m.guest_count || 1, checkin: String(m.check_in_time || "").slice(0, 5),
      touched: false,
    })),
  };

  const existing = document.getElementById("gl-editor-modal");
  if (existing) existing.remove();
  const overlay = document.createElement("div");
  overlay.id = "gl-editor-modal";
  overlay.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:4000;display:flex;align-items:flex-start;justify-content:center;padding:24px 12px;overflow:auto;";
  overlay.innerHTML =
    '<div style="background:#fff;border-radius:16px;max-width:600px;width:100%;box-shadow:0 24px 60px rgba(15,23,42,.35);overflow:hidden;">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;padding:16px 20px;background:linear-gradient(135deg,#1d4ed8,#1e3a8a);color:#fff;">' +
        '<div style="font-size:1.02rem;font-weight:700;letter-spacing:.2px;"><i class="fas fa-users"></i> Group guests · ' + members.length + ' rooms</div>' +
        '<div style="display:flex;gap:8px;align-items:center;">' +
          '<button type="button" id="gl-edit-toggle" style="background:rgba(255,255,255,.18);border:0;border-radius:8px;padding:7px 13px;font-size:.8rem;font-weight:700;cursor:pointer;color:#fff;"><i class="fas fa-pen"></i> Edit</button>' +
          '<button type="button" class="gl-close" style="background:rgba(255,255,255,.18);border:0;width:30px;height:30px;border-radius:999px;font-size:1.1rem;cursor:pointer;color:#fff;line-height:1;">&times;</button>' +
        '</div>' +
      '</div>' +
      '<div style="padding:16px 20px 6px;">' +
        '<div id="gl-fill-section" style="display:none;"><details style="margin-bottom:14px;" open><summary style="cursor:pointer;font-size:.82rem;font-weight:600;color:#1d4ed8;list-style:none;display:flex;align-items:center;gap:6px;"><i class="fas fa-wand-magic-sparkles"></i> Paste or scan the organiser&rsquo;s list</summary>' +
          '<textarea id="gl-paste" rows="3" placeholder="e.g.  Room 201 Ravi Kumar 9876543210" style="width:100%;margin-top:9px;border:1px solid #e2e8f0;border-radius:10px;padding:10px;font-size:.85rem;resize:vertical;box-sizing:border-box;"></textarea>' +
          '<div style="display:flex;gap:8px;margin-top:9px;flex-wrap:wrap;align-items:center;">' +
            '<button type="button" id="gl-parse-btn" style="background:#1d4ed8;color:#fff;border:0;border-radius:9px;padding:8px 15px;font-size:.8rem;font-weight:600;cursor:pointer;">Fill from text</button>' +
            '<label style="background:#f1f5f9;border:1px solid #e2e8f0;border-radius:9px;padding:8px 15px;font-size:.8rem;font-weight:600;cursor:pointer;"><i class="fas fa-camera"></i> Scan photo<input type="file" id="gl-scan" accept="image/*" style="display:none;"></label>' +
            '<span id="gl-scan-status" style="font-size:.76rem;color:#64748b;"></span>' +
          '</div></details></div>' +
        '<div style="overflow-x:auto;">' +
        '<table style="width:100%;border-collapse:collapse;min-width:540px;">' +
          '<thead><tr>' +
            '<th style="text-align:left;padding:6px 6px;font-size:.66rem;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#94a3b8;">Room</th>' +
            '<th style="text-align:left;padding:6px 6px;font-size:.66rem;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#94a3b8;">Guest name</th>' +
            '<th style="text-align:left;padding:6px 6px;font-size:.66rem;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#94a3b8;">Mobile</th>' +
            '<th style="text-align:left;padding:6px 6px;font-size:.66rem;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#94a3b8;">Pax</th>' +
            '<th style="text-align:left;padding:6px 6px;font-size:.66rem;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#94a3b8;">Check-in</th>' +
            '<th style="padding:6px 6px;"></th>' +
          '</tr></thead>' +
          '<tbody id="gl-tbody"></tbody>' +
        '</table>' +
        '</div>' +
      '</div>' +
      '<div style="padding:14px 20px;border-top:1px solid #eef2f7;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">' +
        '<span id="gl-foot-hint" style="font-size:.74rem;color:#94a3b8;">Tap a mobile to call · tap WhatsApp to send each guest their ID link.</span>' +
        '<div style="display:flex;gap:8px;">' +
          '<button type="button" class="gl-close" style="background:#f1f5f9;border:1px solid #e2e8f0;border-radius:10px;padding:10px 18px;font-weight:600;cursor:pointer;font-size:.86rem;">Close</button>' +
          '<button type="button" id="gl-save-btn" style="display:none;background:#059669;color:#fff;border:0;border-radius:10px;padding:10px 22px;font-weight:700;cursor:pointer;font-size:.86rem;box-shadow:0 4px 12px rgba(5,150,105,.3);">Save</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  document.body.appendChild(overlay);

  const close = () => { overlay.remove(); _glState = null; };
  overlay.querySelectorAll(".gl-close").forEach((b) => b.addEventListener("click", close));
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector("#gl-edit-toggle").addEventListener("click", _glToggleEdit);
  overlay.querySelector("#gl-parse-btn").addEventListener("click", () => {
    _glFill(_glParseText(document.getElementById("gl-paste").value));
  });
  overlay.querySelector("#gl-save-btn").addEventListener("click", _glSave);
  overlay.querySelector("#gl-scan").addEventListener("change", (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) _glScanPhoto(f);
  });

  _glRenderTable();
  prefetchIdLinks(_glState.rooms.map((r) => r.booking_id)).then(() => {
    if (_glState) _glRenderTable();
  });
}

function _glRenderTable() {
  const tb = document.getElementById("gl-tbody");
  if (!tb || !_glState) return;
  const editing = _glState.editing;
  const inp = 'width:100%;box-sizing:border-box;border:1px solid #e2e8f0;border-radius:8px;padding:7px 8px;font-size:.85rem;';
  const td = 'padding:8px 6px;vertical-align:middle;';
  tb.innerHTML = _glState.rooms.map((r, i) => {
    const st = _glIdStatus(r.booking_id);
    const mob = _glCleanMobile(r.mobile);
    const sent = _glWaSentSet().has(r.booking_id);
    let action;
    if (st === "done") {
      action = '<button type="button" class="gl-view" data-i="' + i + '" title="View the uploaded ID"' +
        ' style="background:#ecfdf5;color:#059669;border:1px solid #a7f3d0;border-radius:8px;' +
        'padding:7px 11px;font-weight:700;cursor:pointer;font-size:.78rem;white-space:nowrap;">' +
        '<i class="fas fa-check-circle"></i> ID &middot; View</button>';
    } else if (sent && mob) {
      // Already sent on this device — green check, tap to resend.
      action = '<button type="button" class="gl-send" data-i="' + i + '" title="Confirmation sent — tap to resend"' +
        ' style="background:#ecfdf5;color:#059669;border:1px solid #a7f3d0;border-radius:8px;' +
        'padding:7px 11px;font-weight:700;cursor:pointer;font-size:.78rem;white-space:nowrap;">' +
        '<i class="fas fa-check"></i> Sent</button>';
    } else {
      const ready = mob && st === "ready";
      action = '<button type="button" class="gl-send" data-i="' + i + '"' + (ready ? "" : " disabled") +
        ' title="' + (ready ? "Send confirmation + ID link" : (mob ? "Save first" : "Add a mobile and save")) + '"' +
        ' style="background:' + (ready ? "#25D366" : "#e2e8f0") + ';color:' + (ready ? "#fff" : "#94a3b8") +
        ';border:0;border-radius:8px;padding:7px 11px;font-weight:600;cursor:' + (ready ? "pointer" : "not-allowed") +
        ';font-size:.78rem;white-space:nowrap;"><i class="fab fa-whatsapp"></i></button>';
    }

    let nameCell, mobileCell, paxCell, checkinCell;
    if (editing) {
      nameCell = '<input class="gl-name" data-i="' + i + '" type="text" maxlength="80" value="' + _glEsc(r.name) + '" placeholder="Guest name" style="' + inp + '">';
      mobileCell = '<input class="gl-mobile" data-i="' + i + '" type="tel" inputmode="numeric" maxlength="15" value="' + _glEsc(r.mobile) + '" placeholder="10-digit" style="' + inp + 'min-width:104px;">';
      paxCell = '<input class="gl-guests" data-i="' + i + '" type="number" min="1" max="30" value="' + _glEsc(r.guests) + '" title="Number of guests" style="' + inp + 'width:52px;text-align:center;">';
      checkinCell = '<button type="button" class="gl-clock" data-i="' + i + '" style="' + inp + 'min-width:104px;text-align:left;cursor:pointer;background:#fff;white-space:nowrap;"><i class="far fa-clock" style="color:#94a3b8;margin-right:5px;"></i>' + (r.checkin ? _fmt12(r.checkin) : '<span style="color:#94a3b8;">Set time</span>') + '</button>';
    } else {
      // View mode: plain text (names no longer squeezed) + tap-to-call number.
      nameCell = r.name ? '<span style="font-weight:600;color:#1e293b;">' + _glEsc(r.name) + '</span>' : '<span style="color:#cbd5e1;">—</span>';
      mobileCell = mob
        ? '<a href="tel:+91' + mob + '" style="color:#1d4ed8;text-decoration:none;font-weight:500;white-space:nowrap;">' + mob + '</a>'
        : '<span style="color:#cbd5e1;">—</span>';
      paxCell = '<span style="color:#475569;">' + _glEsc(r.guests || 1) + '</span>';
      checkinCell = r.checkin ? '<span style="color:#475569;white-space:nowrap;"><i class="far fa-clock" style="color:#94a3b8;margin-right:3px;"></i>' + _glEsc(_fmt12(r.checkin)) + '</span>' : '<span style="color:#cbd5e1;">—</span>';
    }

    return '<tr style="border-top:1px solid #eef2f7;">' +
      '<td style="' + td + 'font-weight:700;color:#1d4ed8;white-space:nowrap;">' + _glEsc(r.room) + '</td>' +
      '<td style="' + td + '">' + nameCell + '</td>' +
      '<td style="' + td + '">' + mobileCell + '</td>' +
      '<td style="' + td + '">' + paxCell + '</td>' +
      '<td style="' + td + '">' + checkinCell + '</td>' +
      '<td style="' + td + 'text-align:right;white-space:nowrap;">' + action + '</td>' +
    '</tr>';
  }).join("");

  if (editing) {
    tb.querySelectorAll(".gl-name").forEach((el) => el.addEventListener("input", () => {
      const r = _glState.rooms[+el.getAttribute("data-i")]; r.name = el.value; r.touched = true;
    }));
    tb.querySelectorAll(".gl-mobile").forEach((el) => el.addEventListener("input", () => {
      const r = _glState.rooms[+el.getAttribute("data-i")]; r.mobile = el.value; r.touched = true;
      // Live 10-digit check: red until it cleans to exactly 10 digits.
      const ok = !el.value.trim() || _glCleanMobile(el.value);
      el.style.borderColor = ok ? "#e2e8f0" : "#e11d48";
    }));
    tb.querySelectorAll(".gl-guests").forEach((el) => el.addEventListener("input", () => {
      const r = _glState.rooms[+el.getAttribute("data-i")]; r.guests = el.value; r.touched = true;
    }));
    tb.querySelectorAll(".gl-clock").forEach((b) => b.addEventListener("click", () => {
      const i = +b.getAttribute("data-i");
      openClockPicker(_glState.rooms[i].checkin, (v) => {
        _glState.rooms[i].checkin = v; _glState.rooms[i].touched = true; _glRenderTable();
      });
    }));
  }
  tb.querySelectorAll(".gl-send").forEach((b) => b.addEventListener("click", () => {
    _glSendOne(_glState.rooms[+b.getAttribute("data-i")].booking_id);
  }));
  tb.querySelectorAll(".gl-view").forEach((b) => b.addEventListener("click", () => {
    _glViewDocs(_glState.rooms[+b.getAttribute("data-i")].mobile);
  }));
}

// Open the secure ID viewer for a guest, straight from the editor. Reuses the
// app's lightbox (customer-docs.js); /get_customer returns the in-app image
// links (admin/manager only).
function _glViewDocs(mobile) {
  const m = String(mobile || "").replace(/\D/g, "");
  if (!m || typeof openPhotoViewer !== "function") { showNotification("ID viewer unavailable", "error"); return; }
  apiFetch(`/get_customer/${m}`)
    .then((r) => r.json())
    .then((d) => {
      const urls = (d && d.customer && d.customer.id_doc_urls) || [];
      if (urls.length) openPhotoViewer(urls, 0, m);
      else showNotification("No ID photos found for this guest", "error");
    })
    .catch(() => showNotification("Couldn't load the ID", "error"));
}

// Drop parsed rows onto state: match by room, else next empty row. Re-render.
function _glFill(rows) {
  if (!_glState) return;
  const byRoom = {};
  _glState.rooms.forEach((r) => { byRoom[r.room] = r; });
  let filled = 0;
  rows.forEach((row) => {
    let r = row.room && byRoom[row.room];
    if (!r) r = _glState.rooms.find((x) => !x.name.trim() && !_glCleanMobile(x.mobile));
    if (!r) return;
    if (row.name) r.name = row.name;
    if (row.mobile) r.mobile = row.mobile;
    r.touched = true; filled += 1;
  });
  _glRenderTable();
  showNotification(filled ? `Filled ${filled} room${filled !== 1 ? "s" : ""} — check before saving`
    : "Couldn't match any rooms — fill them in", filled ? "success" : "error");
}

async function _glScanPhoto(file) {
  const status = document.getElementById("gl-scan-status");
  if (status) status.textContent = "Reading…";
  try {
    const fd = new FormData();
    fd.append("file", file);
    const r = await apiFetch("/api/v2/bookings/parse-guest-list", { method: "POST", body: fd });
    const data = await r.json();
    if (r.ok && data.success) {
      _glFill(data.guests || []);
      if (status) status.textContent = "Read " + (data.guests ? data.guests.length : 0) + " rows";
    } else {
      if (status) status.textContent = "";
      showNotification(data.message || "Couldn't read the photo", "error");
    }
  } catch (e) {
    if (status) status.textContent = "";
    showNotification("Scan failed — please type the list", "error");
  }
}

async function _glSave() {
  if (!_glState) return;
  const saveBtn = document.getElementById("gl-save-btn");
  const edits = [];
  let badEl = null;
  _glState.rooms.forEach((r, i) => {
    if (!r.touched) return;
    const name = r.name.trim();
    const rawMob = r.mobile.trim();
    const mobile = _glCleanMobile(rawMob);
    if (rawMob && !mobile) {
      badEl = document.querySelector('.gl-mobile[data-i="' + i + '"]');
      return;
    }
    if (!name && !mobile) return;
    const guests = Math.max(1, Math.min(30, parseInt(r.guests, 10) || 1));
    // Keep only a valid 24h HH:MM; blank means "leave the booking's time as-is".
    const cin = String(r.checkin || "").slice(0, 5);
    const checkin = /^([01]\d|2[0-3]):[0-5]\d$/.test(cin) ? cin : "";
    edits.push({ r, name, mobile, guests, checkin });
  });
  if (badEl) { badEl.style.borderColor = "#e11d48"; showNotification("A mobile number looks wrong — fix the red field", "error"); return; }
  if (!edits.length) { _glSetMode(false); return; }

  saveBtn.disabled = true; saveBtn.textContent = "Saving…";
  let ok = 0;
  for (const e of edits) {
    try {
      const resp = await apiFetch("/update_booking", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign(
          { booking_id: e.r.booking_id, guest_name: e.name, guest_mobile: e.mobile, guest_count: e.guests },
          e.checkin ? { check_in_time: e.checkin } : {})),
      });
      const d = await resp.json();
      if (d.success) {
        ok += 1;
        const bk = (bookings || []).find((b) => b.booking_id === e.r.booking_id);
        if (bk) { bk.guest_name = e.name; bk.guest_mobile = e.mobile; bk.guest_count = e.guests; if (e.checkin) bk.check_in_time = e.checkin; }
        delete _idLinks[e.r.booking_id];
        e.r.name = e.name; e.r.mobile = e.mobile; e.r.guests = e.guests; if (e.checkin) e.r.checkin = e.checkin; e.r.touched = false;
      } else {
        showNotification("Room " + e.r.room + ": " + (d.message || "save failed"), "error");
      }
    } catch (err) {
      showNotification("Room " + e.r.room + ": save failed", "error");
    }
  }
  saveBtn.disabled = false; saveBtn.textContent = "Save";
  if (ok) {
    showNotification("Saved " + ok + " guest" + (ok !== 1 ? "s" : ""), "success");
    if (typeof renderBookings === "function") renderBookings();
    await prefetchIdLinks(edits.map((e) => e.r.booking_id));
  }
  if (_glState) { if (ok) _glSetMode(false); else _glRenderTable(); }
}

function _glSendOne(bookingId) {
  const bk = (bookings || []).find((b) => b.booking_id === bookingId);
  if (!bk) { showNotification("Booking not found", "error"); return; }
  const phone = _waNormalisePhone(bk.guest_mobile || "");
  if (!phone || phone === "91") { showNotification("Save a valid mobile first", "error"); return; }
  _waOpen(phone, _waSingleBookingMessage(bk, { hidePrice: true }));
  _glMarkWaSent(bookingId);
  if (_glState) _glRenderTable();
}
