// Live sync: Firestore listeners that keep every open screen current.
//
// AUTH: this file used to start its own Firebase app (modular SDK) that never
// saw the staff sign-in, so every listener ran as an anonymous client. That
// only worked while the database had no security rules. It now uses the SAME
// compat app that auth.js signs in (firebase-app-compat + firebase-auth-compat
// in index.html, plus firebase-firestore-compat added alongside), and nothing
// subscribes until CibaraAuth.ready() resolves. Listeners are therefore
// evaluated by firestore.rules with the user's role, and a role that a rule
// refuses simply does not subscribe to that collection (see startListeners).
//
// The Firebase web config comes from window.FIREBASE_CONFIG, populated by
// <script src="/firebase-config.js"> in templates/, which reads env vars on
// the server so prod / dev can be switched without editing client code.

// Modular Firestore SDK (the compat SDK cannot target a named database). We
// keep compat for the staff sign-in (auth.js / CibaraAuth) and run Firestore on
// a MODULAR app here. The two SDKs keep separate app registries, but a modular
// app with the same config/name inherits the compat sign-in through the shared
// Firebase-Auth IndexedDB persistence (verified), so listeners are still
// evaluated by firestore.rules with the staff role.
import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  getFirestore, collection, doc, query, where, onSnapshot,
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

if (!firebase.apps.length) {
  firebase.initializeApp(window.FIREBASE_CONFIG);
}

// Modular app bound to the SAME config/name so it shares the compat auth session.
const _mApp = getApps().length ? getApp() : initializeApp(window.FIREBASE_CONFIG);
// Register auth on the modular app so Firestore attaches the user's token;
// this also restores the persisted staff session.
const _mAuth = getAuth(_mApp);
// CIBARA_FIRESTORE_DB (served in window.FIREBASE_CONFIG.firestoreDb) names the
// asia-south1 database for the region move; empty = the project's (default) DB.
const _dbId = (window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.firestoreDb) || undefined;

// ─── Offline persistence (READ-COST CRITICAL) ──────────────────────────────
// persistentLocalCache (set at init) replaces the old db.enablePersistence():
// the SDK stores previous query results + a resume token in IndexedDB, so a
// reload costs a handful of reads instead of ~175, and persistentMultipleTabManager
// shares ONE backend connection across tabs on the same device. If it cannot be
// enabled (another tab owns a single-tab lease; Safari private mode; IndexedDB
// off) the SDK falls back to the in-memory cache and every listener still works.
let db;
try {
  db = initializeFirestore(_mApp, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  }, _dbId);
} catch (err) {
  const code = (err && err.code) || "unknown";
  console.warn(
    "Cibara: Firestore offline persistence unavailable (" + code + "). " +
      "Live sync still works; read costs will be higher on this device.",
  );
  db = getFirestore(_mApp, _dbId);
}

// Resolve once the modular app has restored the signed-in user, so listeners
// attach WITH the token rather than as an unauthenticated client (which
// firestore.rules would refuse). Falls through after a timeout so a signed-out
// or Firebase-unreachable session never hangs here — the listeners then behave
// exactly as the realtimeAvailable()/permission-denied paths below already handle.
const _modularAuthReady = new Promise((resolve) => {
  if (_mAuth.currentUser) { resolve(_mAuth.currentUser); return; }
  const unsub = onAuthStateChanged(_mAuth, (u) => { if (u) { unsub(); resolve(u); } });
  setTimeout(() => resolve(_mAuth.currentUser || null), 8000);
});

// A listener the rules refuse dies for good (the SDK does not retry). Report it
// to the console per collection, but show the user just ONE consolidated notice
// per load — not a wall of a dozen identical toasts (one per collection), which
// is what staff saw on every reload.
let _deniedToastShown = false;
function onListenerError(name) {
  return (err) => {
    const code = (err && err.code) || "unknown";
    console.error("Cibara sync: listener '" + name + "' failed (" + code + ")", err);
    if (code !== "permission-denied" || _deniedToastShown) return;
    _deniedToastShown = true;
    if (typeof showNotification === "function") {
      showNotification(
        "Live updates are limited for your access — the screen refreshes periodically.",
        "warning", 5000,
      );
    }
  };
}

// ─── Listener-first mode ───────────────────────────────────────────────────
// Resolved by script.js from settings/ui_config.listener_first, with a
// per-device localStorage override. See the CibaraState block in script.js.
//
//   OFF (legacy): script.js calls /get_data at boot and paints from it. Every
//     listener below therefore SKIPS its first snapshot, because that HTTP
//     call already delivered the same documents. Net effect: the app pays for
//     rooms / totals / today's payments TWICE on every open, once server-side
//     and once client-side.
//
//   ON: the boot HTTP calls are skipped entirely and these listeners are the
//     source of truth. The first snapshot is used to SEED state and paint —
//     served from IndexedDB, so the screen is populated before the network
//     even answers, at zero billed reads. Everything after that is a delta.
//
// The legacy path below is left exactly as it was so the flag is a true kill
// switch, not a rewrite you cannot back out of.
const S = () => window.CibaraState;
const LISTENER_FIRST = !!(window.CibaraState && window.CibaraState.listenerFirst);
console.info(
  "Cibara sync: " + (LISTENER_FIRST ? "listener-first" : "legacy /get_data") + " mode",
);

// ─── Pause live listeners while the tab is hidden (PERF) ────────────────────
// ~12 front-desk tabs stay signed in but only 1–2 are in use at a time. A
// hidden tab's onSnapshot listeners still wake on every remote change (each
// payment / check-in made on the active tabs) to re-render an off-screen grid
// and, across devices, pay billed reads for every delta — pure idle background
// load. Detaching them while the tab is hidden removes it; on return we
// re-attach and the SDK delivers the current snapshot (from the IndexedDB cache
// + resume token), so the screen self-heals. DEFAULT OFF until verified on a
// live-Firebase UAT run (it can't be exercised on the in-memory demo); opt in
// per device with  localStorage['cibara_pause_hidden_listeners'] = '1'  , and
// flip the default in _pauseHiddenFlagOn() back to ON once UAT confirms it.
let _lf_fullAccess = null;    // role scope, remembered so re-attach matches it
let _lf_unsubs = [];          // active onSnapshot unsubscribe handles
let _lf_attached = false;
function _track(unsub) {
  if (typeof unsub === "function") _lf_unsubs.push(unsub);
  return unsub;
}
function _pauseHiddenFlagOn() {
  try {
    const v = localStorage.getItem("cibara_pause_hidden_listeners");
    if (v === "0" || v === "false") return false;
    if (v === "1" || v === "true") return true;
  } catch (e) { /* storage blocked (private mode) — fall through to default */ }
  return false;   // DEFAULT OFF until UAT-verified; set the flag to '1' to opt in
}

// Format a Date using LOCAL (IST) calendar components. The backend stores each
// document's `date` as the IST calendar day, so the date-filtered listener
// queries below must compare against the IST day too. `.toISOString()` would
// convert to UTC first and, between 00:00 and 05:30 IST, point the listeners at
// the previous day — silently dropping the current day's live updates.
function _localYMD(d) {
  d = d || new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Today's date string (YYYY-MM-DD) — computed once at load time.
// All date-filtered listeners use this so they all share the same boundary.
const _todayStr = _localYMD();

// Tomorrow's date string (used by bookings listener)
const _tomorrowDate = new Date();
_tomorrowDate.setDate(_tomorrowDate.getDate() + 1);
const _tomorrowStr = _localYMD(_tomorrowDate);

// Upper bound for the bookings listener. Without it the query is open-ended
// into the future, so the initial snapshot grows for the life of the
// business and every attach costs one read per far-future reservation.
// 180 days is well past any realistic lodge reservation; anything beyond it
// still loads normally via /get_bookings when the Bookings tab is opened, it
// just does not push live cross-device updates.
const BOOKINGS_HORIZON_DAYS = 180;
const _horizonDate = new Date();
_horizonDate.setDate(_horizonDate.getDate() + BOOKINGS_HORIZON_DAYS);
const _horizonStr = _localYMD(_horizonDate);

// ─── Day rollover ──────────────────────────────────────────────────────────
// _todayStr is frozen at page load, and four listeners below are scoped to it.
// A device left open across midnight (night shift) therefore keeps watching
// YESTERDAY: new payments, bills and expenses made on other devices stop
// appearing. Re-subscribing in place would mean restructuring the listener
// block; a reload achieves the same thing and also refreshes the rest of the
// page state.
//
// Two guards on the reload, both deliberate:
//   • Tab must be HIDDEN — so it can never interrupt someone mid-check-in.
//   • Device must be ONLINE — the service worker serves navigations
//     network-first with an offline-page fallback, so reloading while offline
//     would strand the user on offline.html.
// If either guard fails we simply wait; the app is then no more stale than it
// is today, which is the current behaviour, not a regression.
(function scheduleDayRollover() {
  const now = new Date();
  const nextMidnight = new Date(
    now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 30, 0,
  );
  const msUntil = nextMidnight.getTime() - now.getTime();
  // Guard against a negative or absurd delay from a mis-set device clock.
  if (!(msUntil > 0) || msUntil > 26 * 60 * 60 * 1000) return;

  setTimeout(function onRollover() {
    function ready() {
      return document.visibilityState === "hidden" && navigator.onLine !== false;
    }
    function attempt() {
      if (!ready()) return;
      document.removeEventListener("visibilitychange", attempt);
      window.removeEventListener("online", attempt);
      window.location.reload();
    }
    if (ready()) {
      window.location.reload();
      return;
    }
    document.addEventListener("visibilitychange", attempt);
    window.addEventListener("online", attempt);
  }, msUntil);
})();

// ─── Subscriptions ─────────────────────────────────────────────────────────
// Nothing here runs before the staff sign-in has resolved its role claim.
// Housekeeping's role may read rooms, settings and its own team's guest
// requests only; subscribing it to bills or payments would just be refused
// by the rules and logged as an error, so those listeners are skipped.
Promise.all([window.CibaraAuth.ready(), _modularAuthReady]).then(([user]) => {
  if (!user || !user.role) return;
  // If the Firebase SDK sign-in failed (e.g. the fake-backend demo, or Firebase
  // unreachable), every listener below would come back permission-denied — one
  // warning toast per collection. In LEGACY mode /get_data has already painted
  // the screen, so skip the listeners entirely and say it once instead of eight
  // times. In LISTENER-FIRST mode the listeners ARE the data source, so we must
  // still attempt them (a blank grid with a hint beats no data at all).
  const realtimeOk = typeof window.CibaraAuth.realtimeAvailable !== "function" ||
    window.CibaraAuth.realtimeAvailable();
  if (!realtimeOk && !LISTENER_FIRST) {
    if (typeof showNotification === "function") {
      showNotification(
        "Live updates are off — the screen won't auto-refresh. Reload to see " +
          "changes made on other devices.",
        "warning", 6000,
      );
    }
    return;
  }
  startListeners(user.role !== "housekeeping");
});

function startListeners(fullAccess) {
  // Remember the scope and reset the unsubscribe registry so a visibility
  // re-attach registers a fresh, non-duplicated listener set.
  _lf_fullAccess = fullAccess;
  _lf_unsubs = [];
  _lf_attached = true;

// ─── Rooms listener ────────────────────────────────────────────────────────
// Skip the first snapshot (page already loaded via fetchData on startup).
// For subsequent snapshots, patch only the changed docs into the global
// `rooms` object and re-render — no full round-trip to Flask needed.
let roomsInitialLoad = true;

_track(onSnapshot(collection(db, "rooms"), (snapshot) => {
  if (roomsInitialLoad) {
    roomsInitialLoad = false;
    if (!LISTENER_FIRST) return;
    // Seed the grid from this snapshot. With persistence on, this normally
    // arrives from IndexedDB within a few ms of page load (fromCache === true)
    // and costs nothing; a second callback follows with the server delta only
    // if something actually changed while we were away.
    const map = {};
    snapshot.forEach((d) => { map[d.id] = d.data(); });
    S().setRooms(map);
    S().paint({ rooms: true, stats: true });
    console.log(
      "⚡ Rooms seeded from listener (" + snapshot.size + " docs, " +
        (snapshot.metadata.fromCache ? "cache" : "server") + ")",
    );
    return;
  }

  // Only react to changes that originated from another device/tab.
  // hasPendingWrites == true  →  this browser made the change (already patched locally).
  // fromCache == true         →  SDK restoring from offline cache, skip.
  if (snapshot.metadata.hasPendingWrites || snapshot.metadata.fromCache) {
    return;
  }

  let changed = false;

  snapshot.docChanges().forEach((change) => {
    const roomId = change.doc.id; // e.g. "101"

    if (change.type === "removed") {
      // Room document deleted — clear it from local state
      if (typeof rooms !== "undefined" && rooms[roomId]) {
        delete rooms[roomId];
        changed = true;
      }
      return;
    }

    // "added" or "modified" — patch the room in-place
    if (typeof rooms !== "undefined") {
      rooms[roomId] = { ...rooms[roomId], ...change.doc.data() };
      changed = true;
    }
  });

  if (changed) {
    console.log("⚡ Remote room update — patching local state");
    if (typeof renderRooms === "function") renderRooms();
    // Notify Register & Bills modules so they re-fetch their data too.
    // This covers changes made on ANY device, not just the current browser.
    window.dispatchEvent(new CustomEvent("cibaraRoomUpdate", { detail: { type: "remote_sync" } }));
    showSyncToast();
  }
}, onListenerError("rooms")));

// ─── Totals listener ───────────────────────────────────────────────────────
// Keeps the dashboard stats bar in sync without a full fetchData() call.
let totalsInitialLoad = true;

if (fullAccess) _track(onSnapshot(doc(db, "totals", "current_totals"), (snap) => {
  if (totalsInitialLoad) {
    totalsInitialLoad = false;
    if (!LISTENER_FIRST) return;
    if (snap.exists()) {
      // /get_data fills in any missing keys with 0; do the same so the stats
      // bar never renders "undefined".
      const t = Object.assign(
        { cash: 0, online: 0, balance: 0, refunds: 0,
          advance_bookings: 0, expenses: 0 },
        snap.data() || {},
      );
      S().setTotals(t);
      S().paint({ stats: true });
    }
    return;
  }

  if (!snap.exists() || snap.metadata.fromCache) return;

  if (typeof totals !== "undefined" && snap.data()) {
    Object.assign(totals, snap.data());
    if (typeof updateStats === "function") updateStats();
    console.log("⚡ Remote totals update — stats refreshed");
  }
}, onListenerError("totals")));

// ─── UI config listener ───────────────────────────────────────────────────
// Single-doc listener on settings/ui_config. Carries flags like
// hide_register_tab. The initial state is already injected server-side into
// window.__initialUIConfig (so first paint has correct visibility); this
// listener only fires for SUBSEQUENT remote changes — i.e. another device
// flipping a toggle.
//
// hasPendingWrites: this device just wrote — script.js already updated the UI
// optimistically, so don't double-apply.
// fromCache: SDK restoring offline state — ignore.
let uiConfigInitialLoad = true;

_track(onSnapshot(doc(db, "settings", "ui_config"), (snap) => {
  if (uiConfigInitialLoad) {
    uiConfigInitialLoad = false;
    return;
  }
  if (snap.metadata.hasPendingWrites || snap.metadata.fromCache) return;

  const cfg = snap.exists() ? snap.data() : {};
  console.log("⚡ Remote ui_config change", cfg);
  // Hand off to script.js — it owns DOM mutation + active-tab switching.
  window.dispatchEvent(
    new CustomEvent("cibaraUIConfigChanged", { detail: cfg || {} }),
  );
}, onListenerError("settings")));

// ─── Guest requests (room-service portal) ─────────────────────────────────
// Every open request from every occupied room, live. Housekeeping's role may
// only read its own team's documents (firestore.rules), so its query carries
// the same filter the rule checks; without it the whole listener is refused.
// Each snapshot is the complete current set, so guest-requests.js repaints
// from it wholesale and works out what is new by comparing ids.
let guestRequestsQuery = query(collection(db, "guestRequests"), where("active", "==", true));
if (!fullAccess) guestRequestsQuery = query(guestRequestsQuery, where("team", "==", "housekeeping"));
_track(onSnapshot(guestRequestsQuery, (snapshot) => {
  const items = snapshot.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  window.dispatchEvent(new CustomEvent("cibaraGuestRequests", {
    detail: {
      items,
      fromCache: snapshot.metadata.fromCache,
      added: snapshot.docChanges()
        .filter((c) => c.type === "added")
        .map((c) => Object.assign({ id: c.doc.id }, c.doc.data())),
    },
  }));
}, onListenerError("guest requests")));

// ─── Payments listener (today only) ───────────────────────────────────────
// Filtered to today's date so only ~today's docs are transferred on load.
// Previously listened to the full collection (~2 000+ docs) — very costly.
// Each payment is its own Firestore document so docChanges() gives exactly
// the one record that was added — no array diffing needed.
let paymentsInitialLoad = true;

// ── Today's logs, listener-first ──────────────────────────────────────────
// `logs` needs BOTH today's payments and today's expenses, and they arrive as
// two independent snapshots. Hold the latest full set of each and rebuild
// whenever either lands. A snapshot always carries the complete current result
// set (not just the changes), so rebuilding wholesale is both correct and
// cheap — one day is a few dozen rows — and it sidesteps the incremental
// patching that the legacy path needs.
let _todayPayments = [];
let _todayExpenses = [];
function _rebuildLogs() {
  S().setLogs(S().buildLogs(_todayPayments, _todayExpenses));
  S().paint({ txns: true });
}

if (fullAccess) _track(onSnapshot(query(collection(db, "payments"), where("date", "==", _todayStr)),
  (snapshot) => {
    if (LISTENER_FIRST) {
      _todayPayments = snapshot.docs.map((d) => d.data());
      _rebuildLogs();
      const wasFirst = paymentsInitialLoad;
      paymentsInitialLoad = false;
      // The seed snapshot is not "news" — it is the page loading. Skip the
      // per-change events and toasts for it, and for cache replays, so the
      // user does not get a burst of "payment added" toasts on every open.
      if (wasFirst || snapshot.metadata.fromCache) return;
      snapshot.docChanges().forEach((change) => {
        const p = change.doc.data();
        if (!p || !p.date) return;
        if (change.type === "modified" || change.type === "removed") {
          window.dispatchEvent(
            new CustomEvent("cibaraTransactionRevised", { detail: { date: p.date } }),
          );
          showSyncToast("✏️ Transaction Updated");
          return;
        }
        if (change.type !== "added") return;
        // No _patchLocalLogs / _smoothInsertPaymentRow here: _rebuildLogs()
        // above already rebuilt state from the authoritative snapshot and
        // repainted the list. Doing both would double-insert the row.
        window.dispatchEvent(new CustomEvent("cibaraPaymentAdded", { detail: p }));
        showSyncToast();
      });
      return;
    }

    if (paymentsInitialLoad) {
      paymentsInitialLoad = false;
      return;
    }

    if (snapshot.metadata.hasPendingWrites || snapshot.metadata.fromCache) return;

    snapshot.docChanges().forEach((change) => {
      const p = change.doc.data();
      if (!p || !p.date) return;

      // Edits and deletes made on another device. The in-memory `logs` cache
      // can't be surgically patched safely for these, so signal the
      // Transaction tab to re-pull the affected range. Previously these were
      // assumed to be "handled by room sync", but room sync re-renders rooms,
      // not the transactions list — so remote edits/deletes never showed up
      // on other devices.
      if (change.type === "modified" || change.type === "removed") {
        console.log("⚡ Remote payment " + change.type + " — refreshing transactions");
        window.dispatchEvent(
          new CustomEvent("cibaraTransactionRevised", { detail: { date: p.date } }),
        );
        showSyncToast("✏️ Transaction Updated");
        return;
      }

      if (change.type !== "added") return;

      console.log("⚡ Remote payment added — patching transactions");

      // 1. Patch the local `logs` cache so the in-memory state stays correct
      _patchLocalLogs(p);

      // 2. If the transactions tab is open AND this payment is in the currently
      //    displayed date range, smooth-insert the row without re-rendering everything.
      _smoothInsertPaymentRow(p);

      // 3. Fire a lightweight event so bills + register can react to new payments
      //    without waiting for a room-level change (e.g. mid-stay add-on payments).
      window.dispatchEvent(new CustomEvent("cibaraPaymentAdded", { detail: p }));

      showSyncToast();
    });
  }
, onListenerError("payments")));

// ─── Bills listener (today only) ──────────────────────────────────────────
// Filtered to bills checked out today. `checkout_time` is stored as
// "YYYY-MM-DD HH:MM" so a >= / <= range on the date prefix works cleanly.
// Previously listened to all historical bills — very costly.
let billsInitialLoad = true;

if (fullAccess) _track(onSnapshot(query(collection(db, "bills"),
  where("checkout_time", ">=", _todayStr + " 00:00"),
  where("checkout_time", "<=", _todayStr + " 23:59")),
  (snapshot) => {
    if (billsInitialLoad) {
      billsInitialLoad = false;
      return;
    }

    if (snapshot.metadata.hasPendingWrites || snapshot.metadata.fromCache) return;

    snapshot.docChanges().forEach((change) => {
      if (change.type === "added" || change.type === "modified") {
        // Inject the Firestore document ID — `change.doc.data()` doesn't
        // include it by default, but Register/Bills key entries by `id`.
        const bill = { id: change.doc.id, ...change.doc.data() };
        console.log("⚡ Remote bill change — notifying tabs", change.type, bill.id);
        window.dispatchEvent(new CustomEvent("cibaraBillChanged", {
          detail: { ...bill, _changeType: change.type },
        }));
        showSyncToast();
      }
    });
  }
, onListenerError("bills")));

// ─── Bookings listener (today .. +BOOKINGS_HORIZON_DAYS) ──────────────────
// Watches bookings checking in between today and the horizon so that any new
// booking, or any status change (e.g. cancellation), is immediately reflected
// on all devices without a manual refresh.
//
// The upper bound was added to stop the initial snapshot growing without limit
// as far-future reservations accumulate — every document in the result set is
// a billed read on each attach. Two range filters on the SAME field need no
// composite index, so this is a query-shape change only.
let bookingsInitialLoad = true;
// The first snapshot is often served from the IndexedDB cache; the first SERVER
// snapshot then reports any booking the cache didn't have as "added". Those are
// pre-existing, not new, so seed them silently too — otherwise opening the app
// pops a "New Booking" toast for an old booking.
let bookingsServerSynced = false;

// A web booking lives as a `pending_payment` hold BEFORE the guest pays, and a
// swept hold becomes `expired`. Neither is a real booking, so they must not toast
// staff or enter the list — the Razorpay webhook flips the hold to `confirmed`,
// which arrives as its own change. See routes/bookings.py _HIDDEN_BOOKING_STATUSES.
function _isHoldStatus(s) { s = (s || "").toLowerCase(); return s === "pending_payment" || s === "expired"; }

// Native OS notification for a genuinely NEW confirmed booking — the same
// Notification API the guest-requests panel already uses, so it works from the
// installed ERP app with no extra app and nothing to pay for. It only fires
// while the ERP is running (open or a live background tab); a fully-closed app
// would need web push (FCM). Ids seen on first load are seeded so pre-existing
// bookings and later edits never re-announce.
const _notifiedBookingIds = new Set();
try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {}); } catch (_) { /* optional */ }

function _desktopNotifyBooking(b) {
  try {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const bits = [b.guest_name || "Guest"];
    if (b.room) bits.push("Room " + b.room);
    if (b.total_amount != null) bits.push("₹" + b.total_amount);
    if ((b.booking_source || "") === "web") bits.push("paid online");
    const n = new Notification("🎉 New booking", {
      body: bits.join("  ·  "),
      icon: "/static/icons/icon-192.png",
      badge: "/static/icons/favicon-32.png",
      tag: "cibara-booking-" + (b.booking_id || b.room || Date.now()),
    });
    n.onclick = function () { try { window.focus(); } catch (_) {} n.close(); };
  } catch (_) { /* notifications are best-effort */ }
}
function _maybeNotifyBooking(change) {
  if (change.type === "removed") return;
  const b = change.doc.data();
  if ((b.status || "").toLowerCase() !== "confirmed") return; // only real, confirmed bookings
  if (_notifiedBookingIds.has(change.doc.id)) return;          // already announced
  _notifiedBookingIds.add(change.doc.id);
  _desktopNotifyBooking(b);
  // In-app cue for the Bookings module (booking.js): badge + toast + refresh,
  // so a new booking shows in the ERP even when OS notifications are blocked.
  try {
    window.dispatchEvent(new CustomEvent("cibara:new-booking",
      { detail: { id: change.doc.id, booking: b } }));
  } catch (_) { /* best-effort */ }
}

if (fullAccess) _track(onSnapshot(query(collection(db, "bookings"),
  where("check_in_date", ">=", _todayStr),
  where("check_in_date", "<=", _horizonStr)),
  (snapshot) => {
    if (LISTENER_FIRST) {
      // Rebuild the arrival-indicator map from the documents this listener
      // already holds. In legacy mode this map came from a separate
      // /get_upcoming_bookings HTTP call that re-read the very same bookings
      // server-side.
      S().setUpcoming(
        S().buildUpcoming(snapshot.docs.map((d) => ({ id: d.id, data: d.data() }))),
      );
      S().paint({ rooms: true });
      const wasFirst = bookingsInitialLoad;
      bookingsInitialLoad = false;
      if (wasFirst) snapshot.docs.forEach((d) => _notifiedBookingIds.add(d.id)); // pre-existing, not new
      if (wasFirst || snapshot.metadata.fromCache) return;
      // First SERVER snapshot: seed everything it holds (the cache may have
      // missed some) and announce nothing — these existed before this session.
      if (!bookingsServerSynced) {
        bookingsServerSynced = true;
        snapshot.docs.forEach((d) => _notifiedBookingIds.add(d.id));
        return;
      }
      // booking.js still drives its own list off these events.
      snapshot.docChanges().forEach((change) => {
        const booking = change.doc.data();
        if (_isHoldStatus(booking.status)) return; // pre-payment web hold — not a booking yet
        _maybeNotifyBooking(change);               // native OS notification for a new confirmed booking
        if (change.type === "added") {
          window.dispatchEvent(new CustomEvent("cibaraBookingAdded", { detail: booking }));
          showSyncToast("📋 New Booking — " + (booking.guest_name || "Guest"));
        } else if (change.type === "modified") {
          window.dispatchEvent(new CustomEvent("cibaraBookingModified", { detail: booking }));
          showSyncToast("📋 Booking Updated");
        } else if (change.type === "removed") {
          window.dispatchEvent(new CustomEvent("cibaraBookingModified", {
            detail: { ...booking, _removed: true },
          }));
          showSyncToast("📋 Booking Updated");
        }
      });
      return;
    }

    if (bookingsInitialLoad) {
      bookingsInitialLoad = false;
      snapshot.docs.forEach((d) => _notifiedBookingIds.add(d.id)); // pre-existing, not new
      return;
    }

    if (snapshot.metadata.hasPendingWrites || snapshot.metadata.fromCache) return;

    let hasAdded = false, hasModified = false;

    snapshot.docChanges().forEach((change) => {
      const booking = change.doc.data();
      if (_isHoldStatus(booking.status)) return; // pre-payment web hold — not a booking yet
      _maybeNotifyBooking(change);               // native OS notification for a new confirmed booking
      if (change.type === "added") {
        hasAdded = true;
        console.log("⚡ Remote booking added:", booking.room, booking.check_in_date);
        window.dispatchEvent(new CustomEvent("cibaraBookingAdded", { detail: booking }));
        showSyncToast("📋 New Booking — " + (booking.guest_name || "Guest"));
      } else if (change.type === "modified") {
        hasModified = true;
        console.log("⚡ Remote booking modified:", booking.room, booking.status);
        window.dispatchEvent(new CustomEvent("cibaraBookingModified", { detail: booking }));
      } else if (change.type === "removed") {
        hasModified = true;
        window.dispatchEvent(new CustomEvent("cibaraBookingModified", { detail: { ...change.doc.data(), _removed: true } }));
      }
    });

    if (hasModified && !hasAdded) showSyncToast("📋 Booking Updated");
  }
, onListenerError("bookings")));

// ─── Expenses listener (today only) ───────────────────────────────────────
// Expenses are written to the `expenses` collection (not `payments`).
// Listen for new expenses so the transaction tab stays current on all devices.
let expensesInitialLoad = true;

if (fullAccess) _track(onSnapshot(query(collection(db, "expenses"), where("date", "==", _todayStr)),
  (snapshot) => {
    if (LISTENER_FIRST) {
      // `_doc_id` is NOT optional. The server adds it in
      // expense_service.query_expenses_by_date_range, and the Transactions
      // tab keys the edit / delete / attach-photo / GST-invoice actions off
      // it (transaction-tracking.js:840-976, expense.js:1311). Omit it and
      // expense rows silently render without their action buttons.
      _todayExpenses = snapshot.docs.map((d) =>
        Object.assign({}, d.data(), { _doc_id: d.id }),
      );
      _rebuildLogs();
      const wasFirst = expensesInitialLoad;
      expensesInitialLoad = false;
      if (wasFirst || snapshot.metadata.fromCache) return;
      snapshot.docChanges().forEach((change) => {
        const exp = change.doc.data();
        if (!exp) return;
        if (change.type === "modified" || change.type === "removed") {
          window.dispatchEvent(
            new CustomEvent("cibaraTransactionRevised", { detail: { date: exp.date } }),
          );
          showSyncToast("✏️ Expense Updated");
          return;
        }
        if (change.type !== "added") return;
        window.dispatchEvent(new CustomEvent("cibaraExpenseAdded", { detail: exp }));
        showSyncToast("🧾 Expense Added");
      });
      return;
    }

    if (expensesInitialLoad) { expensesInitialLoad = false; return; }
    if (snapshot.metadata.hasPendingWrites || snapshot.metadata.fromCache) return;

    snapshot.docChanges().forEach((change) => {
      const exp = change.doc.data();
      if (!exp) return;

      if (change.type === "modified" || change.type === "removed") {
        console.log("⚡ Remote expense " + change.type + " — refreshing transactions");
        window.dispatchEvent(
          new CustomEvent("cibaraTransactionRevised", { detail: { date: exp.date } }),
        );
        showSyncToast("✏️ Expense Updated");
        return;
      }

      if (change.type !== "added") return;
      console.log("⚡ Remote expense added — notifying transactions");
      window.dispatchEvent(new CustomEvent("cibaraExpenseAdded", { detail: exp }));
      showSyncToast("🧾 Expense Added");
    });
  }
, onListenerError("expenses")));

// ─── Expense range watch (lazy, PAST dates only) ───────────────────────────
// The listener above keeps TODAY's expenses live on every device. When the
// operator browses an OLDER date range in the Transactions tab, a remote
// add / edit / photo-attach on one of those past days is invisible to that
// today-only listener — which is why history felt like it didn't sync.
//
// This watches expenses in the range currently on screen and fires the same
// events the today listener does, so the existing consumer in
// transaction-tracking.js refreshes the view. It is attached ONLY while a past
// range is shown (transaction-tracking drives it through CibaraSync.*), and it
// replaces itself when the range changes, so cost stays bounded to what is
// actually being viewed. Today is left to the listener above, so the watched
// range is capped at yesterday — no double events for today's rows.
let _expenseRangeUnsub = null;
let _expenseRangeKey = "";          // "from|to" currently watched

function _ymdAddDays(ymd, delta) {
  const d = new Date(ymd + "T00:00:00");
  d.setDate(d.getDate() + delta);
  return d.getFullYear() + "-" +
    String(d.getMonth() + 1).padStart(2, "0") + "-" +
    String(d.getDate()).padStart(2, "0");
}

function _stopExpenseRangeWatch() {
  if (_expenseRangeUnsub) {
    try { _expenseRangeUnsub(); } catch (_) { /* already gone */ }
    _expenseRangeUnsub = null;
  }
  _expenseRangeKey = "";
}

function _watchExpenseRange(fromDate, toDate) {
  if (!fullAccess) return;          // non-admins never read the expenses collection
  const yesterday = _ymdAddDays(_todayStr, -1);
  // Cap at yesterday; today is already live via the listener above.
  const to = toDate && toDate < _todayStr ? toDate : yesterday;
  const from = fromDate || "";
  if (!from || from > to) { _stopExpenseRangeWatch(); return; }  // range is only today

  const key = from + "|" + to;
  if (key === _expenseRangeKey && _expenseRangeUnsub) return;    // already watching it
  _stopExpenseRangeWatch();
  _expenseRangeKey = key;

  let initial = true;
  _expenseRangeUnsub = onSnapshot(
    query(collection(db, "expenses"),
      where("date", ">=", from), where("date", "<=", to)),
    (snapshot) => {
      if (initial) { initial = false; return; }   // first snapshot is already on screen
      if (snapshot.metadata.hasPendingWrites || snapshot.metadata.fromCache) return;
      snapshot.docChanges().forEach((change) => {
        const exp = Object.assign({}, change.doc.data(), { _doc_id: change.doc.id });
        if (!exp.date) return;
        if (change.type === "added") {
          window.dispatchEvent(new CustomEvent("cibaraExpenseAdded", { detail: exp }));
          showSyncToast("🧾 Expense Added");
        } else {
          window.dispatchEvent(
            new CustomEvent("cibaraTransactionRevised", { detail: { date: exp.date } }),
          );
          showSyncToast("✏️ Expense Updated");
        }
      });
    },
    onListenerError("expense-range"),
  );
}

window.CibaraSync = window.CibaraSync || {};
window.CibaraSync.watchExpenseRange = _watchExpenseRange;
window.CibaraSync.stopExpenseRangeWatch = _stopExpenseRangeWatch;

// ─── Daily serial counter (listener-first only) ───────────────────────────
// Replaces the /get_transaction_metadata call that lived inside fetchData().
// That endpoint did a single-doc read of daily_counters/<today> and returned
// { [today]: count }, which is exactly what this listener delivers — except it
// also stays live, so the next check-in serial is correct on every device
// without a refresh. One document: the cheapest listener in this file.
if (LISTENER_FIRST && fullAccess) {
  _track(onSnapshot(doc(db, "daily_counters", _todayStr), (snap) => {
    const count = snap.exists() ? ((snap.data() || {}).count || 0) : 0;
    const map = {};
    map[_todayStr] = count;
    S().setDailyCounters(map);
  }, onListenerError("daily counter")));
}

}

// ─── Visibility-driven pause / resume (PERF) ────────────────────────────────
function _detachLiveListeners() {
  _lf_unsubs.forEach((fn) => { try { fn(); } catch (e) { /* already gone */ } });
  _lf_unsubs = [];
  _lf_attached = false;
}
function _reattachLiveListeners() {
  if (_lf_attached || _lf_fullAccess === null) return;
  startListeners(_lf_fullAccess);   // re-registers every listener (fresh snapshot)
  // Legacy mode deliberately SKIPS each listener's first snapshot, so a repaint
  // from the server is needed to catch anything that changed while hidden.
  // Listener-first mode seeds + paints from the first snapshot (and fetchData()
  // is intentionally avoided there), so it self-heals with no HTTP call.
  if (!LISTENER_FIRST && typeof fetchData === "function") {
    try { fetchData(); } catch (e) { /* refresh is best-effort */ }
  }
}
document.addEventListener("visibilitychange", function () {
  if (!_pauseHiddenFlagOn()) return;
  if (document.visibilityState === "hidden") _detachLiveListeners();
  else _reattachLiveListeners();
});

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Patch the global `logs` object (used by renderEnhancedLogs) with one new
 * payment document so the in-memory cache stays consistent with Firestore.
 */
function _patchLocalLogs(p) {
  if (typeof logs === "undefined") return;

  const _refundTypes = new Set([
    "refund", "checkout_refund", "manual_refund", "booking_cancel_refund",
  ]);
  const type = p.type || "";
  const method = p.method || "";

  let bucket = null;
  if (_refundTypes.has(type)) {
    bucket = "refunds";
  } else if (method === "cash" || method === "pay_later") {
    bucket = "cash";
  } else if (method === "online") {
    bucket = "online";
  }

  if (!bucket) return;
  if (!logs[bucket]) logs[bucket] = [];

  // Avoid duplicates — the local browser may have already added it
  const key = `${p.date}_${p.time}_${p.room}_${p.amount}`;
  const already = logs[bucket].some(
    (e) => `${e.date}_${e.time}_${e.room}_${e.amount}` === key
  );
  if (!already) logs[bucket].unshift(p);   // newest first
}

/**
 * Smooth-insert a single payment row into the visible transactions list.
 * Only runs when the transactions tab is open and the payment's date is
 * within the currently displayed range. No full re-render.
 */
function _smoothInsertPaymentRow(p) {
  if (typeof transactionLogManager === "undefined") return;

  const container = document.getElementById("transaction-log");
  if (!container) return;

  // Only act when the transactions tab is actually visible
  const txnTab = document.getElementById("transaction-tab");
  if (!txnTab || txnTab.classList.contains("hidden")) return;

  // Check if this payment's date falls in the currently rendered range
  if (typeof txnActiveDateRange !== "undefined" && txnActiveDateRange.fromDate) {
    if (p.date < txnActiveDateRange.fromDate || p.date > txnActiveDateRange.toDate) return;
  }

  const _refundTypes = new Set([
    "refund", "checkout_refund", "manual_refund", "booking_cancel_refund",
  ]);
  const type = p.type || "";
  const method = p.method || "";

  let logType = "cash";
  if (_refundTypes.has(type))   logType = "refunds";
  else if (type === "expense")  logType = "expenses";
  else if (method === "online") logType = "online";

  // Build the HTML for just this one row
  const html = transactionLogManager.renderEnhancedLogItem({ ...p, logType }, logType);

  // Find or create the date-group header for this payment's date
  const dateHeaderId = `log-date-${p.date}`;
  let dateHeader = document.getElementById(dateHeaderId);

  if (!dateHeader) {
    // Date group doesn't exist yet — prepend a new one at the top
    const todayStr  = _localYMD();
    const yest      = new Date(); yest.setDate(yest.getDate() - 1);
    const yesterStr = _localYMD(yest);
    const dateObj   = new Date(p.date + "T00:00:00");
    const label     = dateObj.toLocaleDateString("en-IN", { weekday: "long", month: "short", day: "numeric" });
    const prefix    = p.date === todayStr ? "Today — " : p.date === yesterStr ? "Yesterday — " : "";

    const groupDiv  = document.createElement("div");
    groupDiv.innerHTML = `<div id="${dateHeaderId}" class="log-date-header">${prefix}${label}<span class="log-date-total"></span></div>`;
    container.insertBefore(groupDiv.firstElementChild, container.firstChild);
    dateHeader = document.getElementById(dateHeaderId);
  }

  // Insert the new row right after its date header, with a fade-in animation
  const tempDiv = document.createElement("div");
  tempDiv.innerHTML = html.trim();
  const newRow = tempDiv.firstElementChild;
  if (!newRow) return;

  newRow.style.animation = "cibaraFadeIn 0.35s ease";
  dateHeader.insertAdjacentElement("afterend", newRow);

  // Inject the animation keyframe once
  if (!document.getElementById("cibara-fadein-style")) {
    const s = document.createElement("style");
    s.id = "cibara-fadein-style";
    s.textContent = `
      @keyframes cibaraFadeIn {
        from { opacity: 0; transform: translateY(-6px); }
        to   { opacity: 1; transform: translateY(0); }
      }
    `;
    document.head.appendChild(s);
  }
}

// ─── Toast helper ──────────────────────────────────────────────────────────
// Off by default. A live screen should simply be current; announcing every
// remote change made each update feel like an event, and after a local
// write the same toast fired for the operator's own action a second later.
// Kept behind a flag for debugging: localStorage.cibara_sync_toast = "1".
let _syncToastOn = false;
try { _syncToastOn = localStorage.getItem("cibara_sync_toast") === "1"; } catch (_) {}
function showSyncToast(message = "☁️ Data Updated Automatically") {
  if (!_syncToastOn) return;
  const toast = document.createElement("div");
  toast.innerHTML = message;
  toast.style.cssText = `
    position: fixed; bottom: 20px; right: 20px;
    background: #34495e; color: white; padding: 12px 24px;
    border-radius: 8px; font-size: 13px; z-index: 9999;
    box-shadow: 0 4px 15px rgba(0,0,0,0.3);
    transition: opacity 0.5s;
  `;
  document.body.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = "0";
    setTimeout(() => toast.remove(), 500);
  }, 2500);
}
