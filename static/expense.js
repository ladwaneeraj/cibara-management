// expense.js — Expense modal with tiered category-driven fields + invoice photo upload

// ─── Category tier config ────────────────────────────────────────────────────
// salary      → show Paid To field, no bill/GST
// tier1       → quick entry only (rent, petty_cash)
// tier2       → optional bill checkbox (utilities, maintenance, sanitary, others)
// tier3       → bill is expected, auto-expands bill+GST section (purchase)
// commission  → Booking.com commission fields
const CATEGORY_TIER = {
  salary:             "salary",
  staff_advance:      "staff_advance",
  rent:               "tier1",
  petty_cash:         "tier1",
  utilities:          "tier2",
  purchase:           "tier3",
  maintenance:        "tier2",
  sanitary:           "tier2",
  booking_commission: "commission",
  others:             "tier2",
};

// ─── Expense-date lock ───────────────────────────────────────────────────────
// Entering a day's expenses is a batch: you sit on 9 Aug and punch in six
// rows. The form used to reset to today on every open, so rows 2..6 silently
// landed on the wrong day unless the operator re-picked the date each time.
//
// The lock pins the form to whatever date the last expense was saved with and
// keeps it there. It is released by exactly one thing: moving the Transactions
// list to a different date (transaction-tracking.js calls
// window.releaseExpenseDateLock from its date-range setter). A pin chip beside
// the Date label shows the lock and lets the operator drop it by hand.
//
// Only non-today dates are pinned. Pinning today would be a no-op that turns
// into a bug if the app is left open across midnight.
let _stickyExpenseDate = null;   // "YYYY-MM-DD" | null

function _todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// A pinned date is only usable while it is still inside the range the picker
// accepts (not in the future, not older than the picker's minDate of Jan 1
// last year). Anything else is stale and silently dropped.
function _stickyDateUsable(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const today = _todayYmd();
  if (ymd > today) return false;
  return ymd >= `${new Date().getFullYear() - 1}-01-01`;
}

// The single day the Transactions list is showing, if it is showing exactly
// one. Null on Today / Last-3-days / any multi-day range, where "the viewed
// date" is not a single thing and today is the right default.
function _viewedTransactionsDate() {
  try {
    if (typeof window.getTransactionsViewDate === "function") {
      const d = window.getTransactionsViewDate();
      return _stickyDateUsable(d) ? d : null;
    }
  } catch (e) { /* transactions module not loaded — fall through */ }
  return null;
}

// Date the modal should open on: an explicit pin wins, then the day the list
// is showing, then today.
function _defaultExpenseDate() {
  if (_stickyDateUsable(_stickyExpenseDate)) return _stickyExpenseDate;
  return _viewedTransactionsDate() || _todayYmd();
}

function _renderExpenseDateLock() {
  const chip = document.getElementById("expense-date-lock");
  if (!chip) return;
  // Editing an existing expense: the row already has a date of its own and
  // the pin has nothing to say about it. Leaving the chip visible invited a
  // tap that would silently move the edited expense to a different day.
  if (_expenseEditMode) { chip.style.display = "none"; return; }
  const pinned = _stickyDateUsable(_stickyExpenseDate) && _stickyExpenseDate !== _todayYmd();
  chip.style.display = pinned ? "inline-flex" : "none";
  if (pinned) {
    const txt = document.getElementById("expense-date-lock-txt");
    if (txt) txt.textContent = _fmtDateShort(_stickyExpenseDate);
    chip.title = "Locked to " + _fmtDateShort(_stickyExpenseDate) +
      " — new expenses keep this date until you move the list to another day. Tap to unlock.";
  }
}

// "2026-08-09" → "09-08-2026". Same DD-MM-YYYY the pickers and the
// transaction list use.
function _fmtDateShort(ymd) {
  if (!ymd) return "";
  const d = new Date(ymd + "T00:00:00");
  if (isNaN(d.getTime())) return ymd;
  return `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${d.getFullYear()}`;
}

// Called after a successful save. Pins non-today dates, clears the pin when
// the operator has gone back to today.
function _pinExpenseDate(ymd) {
  _stickyExpenseDate =
    _stickyDateUsable(ymd) && ymd !== _todayYmd() ? ymd : null;
  _renderExpenseDateLock();
}

// Public: the Transactions view calls this whenever the shown date changes,
// and the pin chip calls it on tap.
window.releaseExpenseDateLock = function () {
  if (_stickyExpenseDate === null) return;
  _stickyExpenseDate = null;
  _renderExpenseDateLock();
};

// Format any common date input (YYYY-MM-DD, ISO, or Date-parseable string)
// to DD-MM-YYYY for display. Keeps storage / API formats untouched —
// callers should pass the raw value in and use the return value only
// for rendering. Returns empty string on invalid input so failure
// produces a blank, not "NaN-NaN-NaN".
function _fmtDateIN(raw) {
  if (!raw) return "";
  // Fast path: server emits "YYYY-MM-DD" — split, reorder, no Date object.
  if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const ymd = raw.slice(0, 10).split("-");
    return ymd[2] + "-" + ymd[1] + "-" + ymd[0];
  }
  // Fallback: try Date parsing for anything else (ISO, RFC 2822, etc.).
  const d = new Date(raw);
  if (isNaN(d.getTime())) return String(raw);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yy = d.getFullYear();
  return dd + "-" + mm + "-" + yy;
}

let expenseType = "transaction";
let _invoicePhotoUrl = "";
let _invoiceUploadInProgress = false;
let _pendingInvoiceFile = null;   // File object selected by user — uploaded on submit
// True when _pendingInvoiceFile has ALREADY been uploaded+attached server-side
// (the "attach photo to an existing row" flow uploads first, then opens the
// edit modal to auto-read it). Keeps OCR/Re-scan working off the same File
// without submit re-uploading the identical image.
let _invoiceAlreadyUploaded = false;

// ─── Edit-mode state ─────────────────────────────────────────────────────────
// When admin clicks the pencil icon on an existing expense row, the modal
// opens in edit mode: pre-filled with the existing values, submit hits
// PATCH /expense/<doc_id> instead of POST /add_expense. State is reset
// on every modal open (showExpenseModal) and after a successful submit.
let _expenseEditMode = false;
let _expenseEditDocId = null;

// ─── OCR state ───────────────────────────────────────────────────────────────
// Cached availability check from /ocr/status. We probe once on page boot;
// the UI hides all auto-fill affordances when OCR is disabled server-side.
let _ocrEnabled = null;        // null = unknown, true/false once probed
let _ocrInflight = false;       // re-entry guard so a slow scan can't pile up

async function _checkOcrEnabled() {
  if (_ocrEnabled !== null) return _ocrEnabled;
  try {
    const res = await apiFetch("/ocr/status", { method: "GET" });
    if (!res.ok) { _ocrEnabled = false; return false; }
    const data = await res.json();
    _ocrEnabled = !!(data && data.enabled);
  } catch (_) {
    _ocrEnabled = false;
  }
  return _ocrEnabled;
}

// ─── Preset tiles cache ──────────────────────────────────────────────────────
// Shape: { <category>: [ { id, name, default_amount } ] }
// Populated lazily on first modal open and refreshed when admin edits
// the list. A "stale" flag triggers a re-fetch on next modal open.
let _expensePresetsCache = null;
let _expensePresetsCacheStale = true;

async function _loadExpensePresets(force) {
  if (!force && _expensePresetsCache && !_expensePresetsCacheStale) {
    return _expensePresetsCache;
  }
  try {
    const res = await apiFetch("/expense_presets", { method: "GET" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (data && data.success) {
      _expensePresetsCache = data.presets || {};
      _expensePresetsCacheStale = false;
    } else {
      _expensePresetsCache = _expensePresetsCache || {};
    }
  } catch (e) {
    console.warn("expense presets load failed (non-fatal):", e);
    // Don't block the modal — operators can still type free-text.
    _expensePresetsCache = _expensePresetsCache || {};
  }
  return _expensePresetsCache;
}

// Called by the admin preset manager after a write so the next modal
// open re-fetches. Exposed on window for cross-script access.
function invalidateExpensePresetsCache() {
  _expensePresetsCacheStale = true;
}
window.invalidateExpensePresetsCache = invalidateExpensePresetsCache;

// ─── Staff quick-pick tiles (Staff Advance & Salary categories) ─────────────
// Renders the staff directory as tap-tiles in the quick-pick row. For
// staff_advance a tap selects the person (hidden #expense-staff-select
// carries the value for submit). For salary a tap CLOSES this modal and
// opens the Staff module's quick-pay panel for that person, so salaries
// always run through payroll (attendance × wage, advance deduction) rather
// than a loose free-text expense.
async function _renderStaffTiles(category, wrapper, tilesEl, countEl) {
  wrapper.style.display = "block";
  if (countEl) countEl.textContent = "";
  const manageBtn = document.getElementById("expense-preset-manage-btn");
  if (manageBtn) manageBtn.style.display = "none";   // preset-only affordance

  tilesEl.innerHTML = '<div class="exp-preset-empty">Loading staff…</div>';
  const staff = (await _loadStaffOptions()).filter((s) => s.active !== false);
  // The category may have changed while the list loaded.
  if ((document.getElementById("expense-category")?.value || "") !== category) return;

  tilesEl.innerHTML = "";
  if (!staff.length) {
    tilesEl.innerHTML =
      '<div class="exp-preset-empty">No staff added yet — add your team in the Staff section (quick actions ⚡).</div>';
    return;
  }
  if (countEl) countEl.textContent = `(${staff.length} staff)`;

  staff.forEach((s) => {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "exp-preset-tile";
    tile.title = s.designation || "";
    tile.innerHTML = `<span>${_escHtml(s.name || "")}</span>`;
    tile.addEventListener("click", () => {
      if (category === "salary") {
        // Hand over to payroll: close this modal, open that staff member's
        // quick-pay panel (period pre-filled, advance deduction included).
        // Carry the date chosen here into the payroll panel — the handover
        // used to drop it, so the salary always landed on today.
        const _payDate = document.getElementById("expense-date")?.value || "";
        document.getElementById("expense-modal")?.classList.remove("show");
        window.openStaffQuickPay(s.id, _payDate);
        return;
      }
      // staff_advance: select this person
      tilesEl.querySelectorAll(".exp-preset-tile.is-selected")
        .forEach((t) => t.classList.remove("is-selected"));
      tile.classList.add("is-selected");
      const sel = document.getElementById("expense-staff-select");
      if (sel) sel.value = s.id;
      const hint = document.getElementById("expense-staff-hint");
      if (hint) {
        hint.innerHTML = "<b>" + _escHtml(s.name) + "</b> selected — the advance " +
          "links to their ledger and is deducted at salary time.";
      }
    });
    tilesEl.appendChild(tile);
  });

  if (category === "salary") {
    const note = document.createElement("div");
    note.className = "exp-preset-empty";
    note.style.flexBasis = "100%";
    note.textContent =
      "Tap a name to pay their salary through Staff payroll (days × wage, advance auto-deducted).";
    tilesEl.appendChild(note);
  }
}

// ─── Initialize ──────────────────────────────────────────────────────────────
// ── Date pickers ─────────────────────────────────────────────────────────────
// The expense form's date fields were plain <input type="date">, which renders
// the browser's own picker — a different, cramped widget on every platform and
// visibly unlike the calendars everywhere else in the app.
//
// flatpickr 4.6.13 is already loaded globally by templates/index.html and is
// what the Bills, Register and Booking screens use, so this is a consistency
// fix rather than a new dependency. Config mirrors those call sites: ISO value
// under the hood, human-readable text on screen.
//
// The underlying inputs keep `type="date"`, so `.value` stays a YYYY-MM-DD
// string and every existing reader (`_collectExpenseForm`, the edit prefill,
// validation) is untouched.
const _EXPENSE_DATE_FIELDS = [
  // [element id, allow future dates?]
  ["expense-date", false],           // when the money actually moved
  ["expense-invoice-date", false],   // supplier's invoice date
  ["commission-invoice-date", false],
  ["commission-payment-date", true], // a commission may be scheduled forward
];

const _expenseDatePickers = {};

// flatpickr's altInput is a BRAND NEW element. It inherits the original
// input's class list but NOT its inline style — and these date fields carry
// their compact sizing inline (font-size:.88rem; padding:.42rem .6rem). The
// altInput therefore fell back to plain .form-control (1rem / 0.8rem padding)
// and rendered 45.6px tall next to a 36px Category control, which is the
// misalignment visible in the Date/Category row.
//
// Styling a class we own is more durable than copying cssText: it survives
// flatpickr re-initialising the input and keeps the metrics in one place
// next to the values they have to match (.ns-btn in nice-select.js).
const _DATE_ALT_CLASS = "exp-date-alt";
const _DATE_ALT_STYLE_ID = "cibara-expense-date-styles";

function _ensureDateAltStyles() {
  if (document.getElementById(_DATE_ALT_STYLE_ID)) return;
  const st = document.createElement("style");
  st.id = _DATE_ALT_STYLE_ID;
  st.textContent =
    "." + _DATE_ALT_CLASS + "{" +
    "box-sizing:border-box;width:100%;" +
    "font-size:.95rem;padding:.5rem .7rem;min-height:44px;" +   /* == .ns-btn */
    "border:1px solid #ddd;border-radius:var(--border-radius,8px);" +
    "background:#fff;color:#1a202c;line-height:1.35;}" +
    "." + _DATE_ALT_CLASS + ":hover{border-color:#bfc6cf;}" +
    "." + _DATE_ALT_CLASS + ":focus{outline:none;border-color:#3182ce;" +
    "box-shadow:0 0 0 3px rgba(49,130,206,.18);}" +
    /* Pin chip beside the Date label — see the expense-date lock block at the
       top of this file. */
    ".exp-date-lock{display:none;align-items:center;gap:.25rem;" +
    "border:1px solid #f6ad55;background:#fffaf0;color:#b7791f;" +
    "border-radius:999px;padding:1px 7px;font-size:.68rem;font-weight:600;" +
    "line-height:1.5;cursor:pointer;}" +
    ".exp-date-lock i{font-size:.6rem;}" +
    ".exp-date-lock:active{background:#feebc8;}";
  document.head.appendChild(st);
}

function _initExpenseDatePickers() {
  if (!window.flatpickr) return;     // CDN blocked — native picker still works
  _ensureDateAltStyles();
  const today = new Date();

  _EXPENSE_DATE_FIELDS.forEach(function ([id, allowFuture]) {
    const el = document.getElementById(id);
    if (!el || _expenseDatePickers[id]) return;

    _expenseDatePickers[id] = window.flatpickr(el, {
      dateFormat: "Y-m-d",       // the value the form reads — unchanged
      altInput: true,            // what the operator sees
      altFormat: "d-m-Y",        // "08-08-2026"
      maxDate: allowFuture ? null : today,
      // Back-dating an expense is normal (yesterday's diesel bill entered
      // this morning); a year of headroom covers it without letting a
      // mis-typed year land in a closed GST period.
      minDate: new Date(today.getFullYear() - 1, 0, 1),
      disableMobile: true,       // use flatpickr on phones, not the OS widget
      allowInput: false,         // typing free-text here only creates bad dates
      position: "auto",
      // The visible element flatpickr creates. Styled by _ensureDateAltStyles
      // to the same metrics as the Category control beside it.
      altInputClass: _DATE_ALT_CLASS,
    });
  });
}

// flatpickr replaces the input with an altInput and mirrors writes back, but
// only when set through its API. Anything that assigns `el.value` directly
// must call this so the visible text follows.
function _setExpenseDate(id, ymd) {
  const picker = _expenseDatePickers[id];
  if (picker) {
    picker.setDate(ymd || null, false);   // false = don't fire onChange
    return;
  }
  const el = document.getElementById(id);
  if (el) el.value = ymd || "";
}

// The category list is the one control an operator touches on every single
// expense, and a native <select> hands its option list to the OS — tall rows,
// system font, no way to style it. CibaraSelect swaps the visible control for
// compact markup while leaving the real <select> in the form, so `.value`,
// the `change` listener wired below, and HTML validation all behave exactly
// as before.
function _initExpenseSelects() {
  if (!window.CibaraSelect) return;   // script missing — native select still works
  window.CibaraSelect.enhance("expense-category", {
    placeholder: "Select a category…",
    // 9 rows at the 44px touch-target row height (+ panel padding).
    // CibaraSelect snaps this down to whole rows and clamps it to the space
    // actually available, so a short viewport still gets a clean edge.
    maxHeight: 44 * 9 + 10,
  });
}

// ─── Vendor autocomplete (dedup: reuse one saved vendor name) ───────────────
// Suggests known vendors (from their ledgers) under the vendor-name field so
// the same supplier is picked by one name instead of re-typed five ways.
function _initVendorAutocomplete(inputId, boxId, hintId, gstinId) {
  const input = document.getElementById(inputId);
  const box = document.getElementById(boxId);
  const hint = hintId ? document.getElementById(hintId) : null;
  const gstinEl = gstinId ? document.getElementById(gstinId) : null;
  if (!input || !box || input._vendorAcWired) return;
  input._vendorAcWired = true;
  let timer = null;

  const hide = () => { box.style.display = "none"; box.innerHTML = ""; };
  function pick(v) {
    input.value = v.name || "";
    if (gstinEl && v.gstin) gstinEl.value = v.gstin;
    else if (!gstinEl) input.dataset.gstin = v.gstin || "";
    if (hint) {
      if (v.period_balance > 0 && v.ledger_id) {
        hint.style.display = "block";
        hint.style.cursor = "pointer";
        hint.style.color = "#3182ce";
        hint.innerHTML = "On this vendor's tab this month: ₹" +
          Number(v.period_balance).toLocaleString("en-IN") +
          ' <span style="text-decoration:underline;">view / attach bill</span>';
        hint.onclick = () => { if (typeof window.openVendorTab === "function") window.openVendorTab(v.ledger_id); };
      } else { hint.style.display = "none"; hint.onclick = null; }
    }
    hide();
  }
  async function run() {
    const q = input.value.trim();
    try {
      const res = await apiFetch("/expenses/vendors/suggest?q=" +
        encodeURIComponent(q) + "&limit=8", { method: "GET" });
      if (!res.ok) return hide();
      const data = await res.json();
      const vendors = (data && data.vendors) || [];
      if (!vendors.length) return hide();
      box.innerHTML = vendors.map((v, i) =>
        `<div class="vac-row" role="option" tabindex="0" data-i="${i}" ` +
        `style="padding:0.45rem 0.6rem;cursor:pointer;border-bottom:1px solid #f1f5f9;font-size:0.84rem;">` +
        `<span style="font-weight:500;">${_escHtml(v.name || "")}</span>` +
        (v.period_balance > 0 ? ` <span style="color:#718096;font-size:0.75rem;">· ₹${Number(v.period_balance).toLocaleString("en-IN")} on tab</span>` : "") +
        (v.gstin ? ` <span style="color:#a0aec0;font-size:0.72rem;">· ${_escHtml(v.gstin)}</span>` : "") +
        `</div>`).join("");
      box.style.display = "block";
      box.querySelectorAll(".vac-row").forEach((r) => {
        const v = vendors[+r.dataset.i];
        r.addEventListener("click", () => pick(v));
        r.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(v); }
        });
      });
    } catch (e) { hide(); }
  }
  input.addEventListener("input", () => {
    if (hint) hint.style.display = "none";
    if (!gstinEl) input.dataset.gstin = "";
    clearTimeout(timer);
    timer = setTimeout(run, 220);
  });
  input.addEventListener("focus", () => { if (input.value.trim()) run(); });
  document.addEventListener("click", (e) => {
    if (!box.contains(e.target) && e.target !== input) hide();
  });
}

// ─── Vendor running tab (drill-in): payments + attach the one month-end bill ──
const VTAB_RATES = [0, 5, 12, 18];
function _vtabSk() {
  const bar = (w) => `<div style="height:12px;width:${w};border-radius:4px;background:#edf2f7;margin-bottom:9px;"></div>`;
  return bar("55%") + bar("82%") + bar("70%") + bar("40%");
}
async function openVendorTab(ledgerId) {
  if (!ledgerId) return;
  const modal = document.getElementById("vendor-tab-modal");
  const body = document.getElementById("vendor-tab-body");
  if (!modal || !body) return;
  body.innerHTML = _vtabSk();
  modal.classList.add("show");
  try {
    const res = await apiFetch("/vendor_ledger/" + encodeURIComponent(ledgerId), { method: "GET" });
    const data = await res.json().catch(() => null);
    if (!data || !data.success || !data.ledger) {
      body.innerHTML = '<div style="color:#e53e3e;font-size:0.85rem;">Could not load this vendor tab.</div>';
      return;
    }
    _renderVendorTab(data.ledger);
  } catch (e) {
    body.innerHTML = '<div style="color:#e53e3e;font-size:0.85rem;">Could not load this vendor tab.</div>';
  }
}
function _renderVendorTab(l) {
  const body = document.getElementById("vendor-tab-body");
  const paid = Number(l.paid_total || 0);
  const payments = (l.payments || []).slice().reverse();
  const closed = l.status && l.status !== "open";
  const rows = payments.length ? payments.map((p) =>
    `<div style="display:flex;justify-content:space-between;padding:0.4rem 0;border-bottom:1px solid #f1f5f9;font-size:0.85rem;">` +
    `<span>${_fmtDateIN(p.date)} · ${_escHtml((p.method || "").toUpperCase())}</span>` +
    `<span>₹${Number(p.amount || 0).toLocaleString("en-IN")}</span></div>`).join("") :
    '<div style="color:#718096;font-size:0.82rem;padding:0.4rem 0;">No payments yet.</div>';
  const attach = closed
    ? `<div style="margin-top:0.8rem;padding:0.6rem;background:#f0fff4;border:1px solid #c6f6d5;border-radius:8px;font-size:0.82rem;color:#276749;">Bill ${_escHtml(l.bill_number || "")} booked · ₹${Number(l.bill_amount || 0).toLocaleString("en-IN")}.</div>`
    : `<div style="margin-top:0.9rem;border-top:1px solid #edf2f7;padding-top:0.8rem;">
         <div style="font-weight:600;font-size:0.85rem;margin-bottom:0.5rem;">Attach the month-end bill</div>
         <div style="display:flex;gap:0.5rem;margin-bottom:0.5rem;">
           <div style="flex:1;"><label style="font-size:0.72rem;color:#718096;">Bill amount (₹)</label><input type="number" id="vtab-bill-amount" class="form-control" style="font-size:0.85rem;padding:0.4rem;" /></div>
           <div style="flex:1;"><label style="font-size:0.72rem;color:#718096;">Bill no.</label><input type="text" id="vtab-bill-number" class="form-control" style="font-size:0.85rem;padding:0.4rem;" /></div>
         </div>
         <div style="display:flex;gap:0.5rem;margin-bottom:0.5rem;">
           <div style="flex:1;"><label style="font-size:0.72rem;color:#718096;">Bill date</label><input type="date" id="vtab-bill-date" class="form-control" style="font-size:0.85rem;padding:0.4rem;" /></div>
           <div style="flex:1;"><label style="font-size:0.72rem;color:#718096;">Taxable (₹)</label><input type="number" id="vtab-taxable" class="form-control" style="font-size:0.85rem;padding:0.4rem;" /></div>
         </div>
         <div style="margin-bottom:0.5rem;"><label style="font-size:0.72rem;color:#718096;">GST rate</label>
           <div id="vtab-rates" style="display:flex;gap:0.4rem;margin-top:0.25rem;">`
           + VTAB_RATES.map((r) => `<button type="button" class="vtab-rate" data-r="${r}" style="flex:1;padding:0.3rem;border:1px solid #e2e8f0;border-radius:6px;background:#fff;font-size:0.8rem;cursor:pointer;">${r === 0 ? "None" : r + "%"}</button>`).join("")
           + `</div></div>
         <div id="vtab-reco" aria-live="polite" style="font-size:0.8rem;margin-bottom:0.6rem;color:#4a5568;"></div>
         <button type="button" id="vtab-book" class="btn btn-primary" style="width:100%;padding:0.5rem;">Book bill &amp; reconcile</button>
       </div>`;
  body.innerHTML =
    `<div style="display:flex;align-items:center;gap:0.6rem;margin-bottom:0.3rem;">
       <div style="width:38px;height:38px;border-radius:50%;background:#ebf4ff;color:#3182ce;display:flex;align-items:center;justify-content:center;font-weight:600;">${_escHtml((l.vendor_name || "V").slice(0, 2).toUpperCase())}</div>
       <div style="flex:1;"><div style="font-weight:600;font-size:0.95rem;">${_escHtml(l.vendor_name || "Vendor")}</div>
       <div style="font-size:0.72rem;color:#718096;">${l.vendor_gstin ? _escHtml(l.vendor_gstin) + " · " : ""}${_escHtml(l.period || "")}</div></div>
       <div style="text-align:right;"><div style="font-size:0.72rem;color:#718096;">${closed ? "Bill" : "Paid, awaiting bill"}</div><div style="font-size:1.15rem;font-weight:700;">₹${paid.toLocaleString("en-IN")}</div></div>
     </div>
     <div style="margin-top:0.6rem;">${rows}</div>${attach}`;
  if (closed) return;
  let rate = 0;
  const recoEl = document.getElementById("vtab-reco");
  function updateReco() {
    const bill = parseFloat(document.getElementById("vtab-bill-amount")?.value) || 0;
    if (bill <= 0) { recoEl.textContent = ""; return; }
    const diff = bill - paid;
    if (diff > 0) recoEl.innerHTML = `Bill is ₹${diff.toLocaleString("en-IN")} <b>more</b> than paid — booked as a final balancing expense.`;
    else if (diff < 0) recoEl.innerHTML = `Bill is ₹${(-diff).toLocaleString("en-IN")} <b>less</b> — kept as a carry-forward credit.`;
    else recoEl.textContent = "Bill matches what was paid.";
  }
  document.getElementById("vtab-bill-amount")?.addEventListener("input", updateReco);
  body.querySelectorAll(".vtab-rate").forEach((b) => b.addEventListener("click", () => {
    rate = parseInt(b.dataset.r, 10) || 0;
    body.querySelectorAll(".vtab-rate").forEach((x) => { x.style.background = "#fff"; x.style.color = "#000"; });
    b.style.background = "#ebf4ff"; b.style.color = "#3182ce";
  }));
  document.getElementById("vtab-book")?.addEventListener("click", async () => {
    const bill = parseFloat(document.getElementById("vtab-bill-amount")?.value) || 0;
    if (bill <= 0) { showNotification("Enter the bill amount", "error"); return; }
    const taxable = parseFloat(document.getElementById("vtab-taxable")?.value) || 0;
    const gst = rate > 0 && taxable > 0 ? Math.round(taxable * rate / 100) : 0;
    const btn = document.getElementById("vtab-book");
    if (btn) { btn.disabled = true; btn.textContent = "Booking…"; }
    try {
      const res = await apiFetch("/vendor_ledger/" + encodeURIComponent(l._doc_id) + "/close", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bill_amount: bill, bill_number: document.getElementById("vtab-bill-number")?.value || "", bill_date: document.getElementById("vtab-bill-date")?.value || "", taxable_amount: taxable, gst_rate: rate, gst_amount: gst, book_shortfall: true }),
      });
      const data = await res.json().catch(() => null);
      if (!data || !data.success) { showNotification((data && data.message) || "Could not book the bill", "error"); if (btn) { btn.disabled = false; btn.textContent = "Book bill & reconcile"; } return; }
      document.getElementById("vendor-tab-modal")?.classList.remove("show");
      showNotification("Bill booked and reconciled", "success");
      if (typeof window.refreshTransactionsView === "function") window.refreshTransactionsView();
      else debouncedFetchData();
    } catch (e) { showNotification("Error: " + e.message, "error"); if (btn) { btn.disabled = false; btn.textContent = "Book bill & reconcile"; } }
  });
}
window.openVendorTab = openVendorTab;

// ─── Recurring bills — "due now / soon" strip with one-tap, draft-to-confirm pay ─
const DUE_BADGE = {
  overdue:   { t: "Overdue",   bg: "#fff5f5", bd: "#feb2b2", c: "#c53030" },
  due_today: { t: "Due today", bg: "#fffaf0", bd: "#fbd38d", c: "#b7791f" },
  due_soon:  { t: "Due soon",  bg: "#ebf8ff", bd: "#90cdf4", c: "#2b6cb0" },
};
async function renderRecurringDueStrip() {
  const strip = document.getElementById("recurring-due-strip");
  if (!strip) return;
  const canPay = window.CibaraAuth && typeof window.CibaraAuth.userCan === "function"
    && window.CibaraAuth.userCan("expense.manage");
  if (!canPay) { strip.style.display = "none"; strip.innerHTML = ""; return; }
  let items = [];
  try {
    const res = await apiFetch("/recurring/list", { method: "GET" });
    const data = await res.json().catch(() => null);
    items = (data && data.items) || [];
  } catch (e) { strip.style.display = "none"; return; }
  const DUE = ["overdue", "due_today", "due_soon"];
  const due = items.filter((t) => t.active !== false && t.due && DUE.includes(t.due.state));
  if (!due.length) { strip.style.display = "none"; strip.innerHTML = ""; return; }   // empty state: no box
  const order = { overdue: 0, due_today: 1, due_soon: 2 };
  due.sort((a, b) => (order[a.due.state] - order[b.due.state]) || ((a.due.days ?? 99) - (b.due.days ?? 99)));
  strip.style.display = "block";
  strip.innerHTML =
    `<div style="border:1px solid #e2e8f0;border-radius:10px;padding:0.6rem 0.75rem;margin:0.5rem 0 0.9rem;background:#fff;">
       <div style="font-size:0.78rem;font-weight:600;color:#4a5568;margin-bottom:0.5rem;"><i class="fas fa-rotate" style="color:#3182ce;"></i> Recurring bills due</div>
       <div id="due-strip-rows" style="display:flex;flex-direction:column;"></div>
     </div>`;
  const rows = document.getElementById("due-strip-rows");
  due.forEach((t) => rows.appendChild(_dueRow(t)));
}
function _dueRow(t) {
  const b = DUE_BADGE[t.due.state] || DUE_BADGE.due_soon;
  const row = document.createElement("div");
  row.style.cssText = "display:flex;align-items:center;gap:0.6rem;flex-wrap:wrap;padding:0.4rem 0;border-bottom:1px solid #f7fafc;";
  row.innerHTML =
    `<span style="font-size:0.68rem;font-weight:600;padding:2px 8px;border-radius:999px;background:${b.bg};border:1px solid ${b.bd};color:${b.c};flex:none;">${b.t}</span>
     <span style="flex:1;min-width:120px;font-size:0.85rem;color:#2d3748;">${_escHtml(t.name || "Recurring")}<span style="color:#a0aec0;font-size:0.72rem;"> · next ${_escHtml(_fmtDateIN(t.next_due))}</span></span>
     <span style="font-weight:600;font-size:0.9rem;">₹${Number(t.amount || 0).toLocaleString("en-IN")}</span>
     <button type="button" class="due-pay-btn btn btn-primary" style="padding:0.25rem 0.8rem;font-size:0.8rem;flex:none;">Pay</button>`;
  row.querySelector(".due-pay-btn").addEventListener("click", () => _openDueConfirm(row, t));
  return row;
}
function _openDueConfirm(row, t) {
  if (row.querySelector(".due-confirm")) return;   // already open
  const box = document.createElement("div");
  box.className = "due-confirm";
  box.style.cssText = "flex-basis:100%;display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:0.5rem;margin:0.3rem 0 0.1rem;";
  box.innerHTML =
    `<span style="font-size:0.75rem;color:#718096;">Book ₹</span>
     <input type="number" class="due-amt form-control" value="${Number(t.amount || 0)}" style="width:92px;font-size:0.82rem;padding:0.3rem;" />
     <span style="font-size:0.75rem;color:#718096;">today?</span>
     <button type="button" class="due-confirm-btn btn btn-primary" style="padding:0.25rem 0.7rem;font-size:0.78rem;">Confirm &amp; book</button>
     <button type="button" class="due-cancel-btn" style="background:none;border:none;color:#718096;cursor:pointer;font-size:0.78rem;">Cancel</button>`;
  row.appendChild(box);
  box.querySelector(".due-cancel-btn").addEventListener("click", () => box.remove());
  box.querySelector(".due-confirm-btn").addEventListener("click", async () => {
    const amount = parseFloat(box.querySelector(".due-amt").value) || 0;
    if (amount <= 0) { showNotification("Enter an amount", "error"); return; }
    const cb = box.querySelector(".due-confirm-btn");
    cb.disabled = true; cb.textContent = "Booking…";
    try {
      const res = await apiFetch("/recurring/" + encodeURIComponent(t._doc_id || t.id) + "/pay", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount }),
      });
      const data = await res.json().catch(() => null);
      if (!data || !data.success) { showNotification((data && data.message) || "Could not book", "error"); cb.disabled = false; cb.textContent = "Confirm & book"; return; }
      showNotification("Booked " + (t.name || "recurring bill"), "success");
      renderRecurringDueStrip();     // it advanced → drops off "due now"
      if (typeof window.refreshTransactionsView === "function") window.refreshTransactionsView(true);
    } catch (e) { showNotification("Error: " + e.message, "error"); cb.disabled = false; cb.textContent = "Confirm & book"; }
  });
}
window.renderRecurringDueStrip = renderRecurringDueStrip;

function initializeExpense() {
  _initExpenseDatePickers();
  _initExpenseSelects();
  const _vtabClose = document.getElementById("vendor-tab-close");
  if (_vtabClose) _vtabClose.addEventListener("click", () => document.getElementById("vendor-tab-modal")?.classList.remove("show"));
  const _vtabModal = document.getElementById("vendor-tab-modal");
  if (_vtabModal) _vtabModal.addEventListener("click", (e) => { if (e.target === _vtabModal) _vtabModal.classList.remove("show"); });
  _initVendorAutocomplete("expense-vendor-name", "expense-vendor-suggest", "expense-vendor-hint", "expense-vendor-gstin");
  _initVendorAutocomplete("expense-adv-vendor", "expense-adv-vendor-suggest", "expense-adv-vendor-hint", null);
  const advChk = document.getElementById("expense-advance");
  if (advChk) advChk.addEventListener("change", _onAdvanceChange);

  const addExpenseBtn = document.getElementById("add-expense-btn");
  if (addExpenseBtn) addExpenseBtn.addEventListener("click", () => {
    // Admin gets to choose between Daily / From-Account at form-open
    // time. Non-admin (manager) keeps the locked-to-transaction
    // behaviour they had before.
    const isAdmin = window.CibaraAuth
      && typeof window.CibaraAuth.isAdmin === "function"
      && window.CibaraAuth.isAdmin();
    showExpenseModal("transaction", { allowTypeToggle: isAdmin });
  });

  const addReportExpenseBtn = document.getElementById("add-report-expense-btn");
  if (addReportExpenseBtn) addReportExpenseBtn.addEventListener("click", () => showExpenseModal("report"));

  const expenseForm = document.getElementById("expense-form");
  if (expenseForm) expenseForm.addEventListener("submit", submitExpense);

  // Tap the pin chip to drop the date lock and fall back to today.
  const dateLockChip = document.getElementById("expense-date-lock");
  if (dateLockChip) dateLockChip.addEventListener("click", (e) => {
    e.preventDefault();
    if (_expenseEditMode) return;      // chip is hidden then, but be explicit
    window.releaseExpenseDateLock();
    _setExpenseDate("expense-date", _defaultExpenseDate());
  });

  // Expense type toggle (Daily / From Account)
  document.querySelectorAll("#expense-form .exp-type-btn").forEach((btn) => {
    btn.addEventListener("click", function () {
      document.querySelectorAll("#expense-form .exp-type-btn").forEach((b) => {
        b.classList.remove("active");
        b.style.background = "transparent";
        b.style.color = "";
      });
      this.classList.add("active");
      this.style.background = "#e53e3e";
      this.style.color = "#fff";
      const type = this.getAttribute("data-type");
      expenseType = type;
      const typeInput = document.getElementById("expense-type");
      if (typeInput) typeInput.value = type;
      _updateSplitVisibility();
      _applyPaymentMethodUI();
    });
  });

  // Payment method buttons
  document.querySelectorAll("#expense-form .payment-btn").forEach((btn) => {
    btn.addEventListener("click", function () {
      document.querySelectorAll("#expense-form .payment-btn").forEach((b) => b.classList.remove("active"));
      this.classList.add("active");
      document.getElementById("expense-payment-method").value = this.getAttribute("data-payment");
    });
  });

  // Split-payment toggle + amount linkage (admin only; visibility is
  // managed by _updateSplitVisibility()).
  const splitToggle = document.getElementById("expense-split-toggle");
  if (splitToggle) splitToggle.addEventListener("change", _onSplitToggle);
  ["expense-split-counter", "expense-split-home", "expense-split-account"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", _recalcSplit);
  });
  // Changing the total re-checks the running allocation.
  const amountEl = document.getElementById("expense-amount");
  if (amountEl) amountEl.addEventListener("input", () => {
    if (_isSplitEnabled()) _recalcSplit();
  });

  // Category change → morph form
  const categorySelect = document.getElementById("expense-category");
  if (categorySelect) categorySelect.addEventListener("change", _onCategoryChange);

  // Has-bill checkbox
  const hasBillChk = document.getElementById("expense-has-bill");
  if (hasBillChk) hasBillChk.addEventListener("change", _onHasBillChange);

  // Has-GST checkbox
  const hasGstChk = document.getElementById("expense-has-gst");
  if (hasGstChk) hasGstChk.addEventListener("change", _onHasGstChange);

  // GST auto-calc
  ["expense-taxable-amount", "expense-gst-rate"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", _recalcGst);
  });

  // Commission total auto-calc
  ["commission-amount", "commission-gst"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", _recalcCommissionTotal);
  });

  // Commission payment status → show/hide date
  const commPayStatus = document.getElementById("commission-payment-status");
  if (commPayStatus) {
    commPayStatus.addEventListener("change", function () {
      const dg = document.getElementById("commission-payment-date-group");
      if (dg) dg.style.display = this.value === "paid" ? "block" : "none";
    });
  }

  _initInvoiceUpload();
  // Probe OCR availability once so the capture card's copy is correct
  // before the first open (promise-only; never blocks init).
  _checkOcrEnabled().then(() => _resetUploadStatus()).catch(() => {});

  // Re-draw the "recurring bills due" strip whenever the Transactions view
  // refreshes (tab switch, after any expense change). Wrap once.
  if (typeof window.refreshTransactionsView === "function" && !window.refreshTransactionsView._dueWrapped) {
    const _origRTV = window.refreshTransactionsView;
    window.refreshTransactionsView = function (...args) {
      try { renderRecurringDueStrip(); } catch (e) { /* strip is best-effort */ }
      return _origRTV.apply(this, args);
    };
    window.refreshTransactionsView._dueWrapped = true;
  }
  renderRecurringDueStrip();   // in case the Transactions tab is already open

  // "Manage list" inside the expense modal — opens the admin-only
  // preset manager. The button itself is hidden for non-admins in
  // showExpenseModal, so this click handler is defensive only.
  const manageBtn = document.getElementById("expense-preset-manage-btn");
  if (manageBtn) {
    manageBtn.addEventListener("click", () => {
      if (typeof window.openExpensePresetManager === "function") {
        const currentCat = document.getElementById("expense-category")?.value || "";
        window.openExpensePresetManager(currentCat);
      }
    });
  }

  const closeBtn = document.querySelector("#expense-modal .close-btn");
  if (closeBtn) closeBtn.addEventListener("click", () => document.getElementById("expense-modal")?.classList.remove("show"));
}

// Categories that don't get an invoice-photo attach option. These are
// either pure cash transactions (no vendor invoice) or recurring fixed
// payments where a photo adds no value:
//   - salary        → paid to staff, recorded by name
//   - staff_advance → cash handed to staff, tracked in the Staff ledger
//   - rent          → fixed monthly account-level cost
//   - petty_cash    → small everyday items, no bill expected
const NO_PHOTO_CATEGORIES = ["salary", "staff_advance", "rent", "petty_cash"];

// ─── Staff picker cache (for the "Staff Advance" category) ───────────────────
// Loaded lazily the first time the category is selected; staff.js
// invalidates it (window.invalidateExpenseStaffCache) after staff edits.
let _staffListCache = null;

async function _loadStaffOptions() {
  if (_staffListCache) return _staffListCache;
  try {
    const res = await apiFetch("/staff/list", { method: "GET" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    _staffListCache = (data && data.success && data.staff) || [];
  } catch (e) {
    console.warn("staff list load failed (non-fatal):", e);
    _staffListCache = [];
  }
  return _staffListCache;
}
window.invalidateExpenseStaffCache = function () { _staffListCache = null; };

async function _populateStaffSelect() {
  const sel = document.getElementById("expense-staff-select");
  if (!sel) return;
  const staff = await _loadStaffOptions();
  const prev = sel.value;
  sel.innerHTML =
    '<option value="">Select staff member…</option>' +
    staff
      .filter((s) => s.active !== false)
      .map(
        (s) =>
          `<option value="${_escHtml(s.id)}">${_escHtml(s.name)}` +
          (s.designation ? ` — ${_escHtml(s.designation)}` : "") +
          `</option>`
      )
      .join("");
  if (prev) sel.value = prev;
  const hint = document.getElementById("expense-staff-hint");
  if (hint) {
    hint.innerHTML = staff.length
      ? 'The advance links to this staff member\'s ledger and is deducted at salary time.'
      : 'No staff added yet — add staff from the <b>Staff</b> section (quick actions ⚡) first.';
  }
}

// ─── Preset tile rendering ────────────────────────────────────────────────────
// Render the admin-configured quick-pick tiles for the current category.
// Clicking a tile fills the target field (description, or paid-to for
// salary) and the amount input if the preset has a default_amount.
function _renderPresetTiles(category) {
  const wrapper = document.getElementById("expense-preset-tiles-wrapper");
  const tilesEl = document.getElementById("expense-preset-tiles");
  const countEl = document.getElementById("expense-preset-tiles-count");
  if (!wrapper || !tilesEl) return;

  // Always reset selection state on category change
  tilesEl.innerHTML = "";
  if (!category) {
    wrapper.style.display = "none";
    return;
  }

  // Staff Advance / Salary: the quick-pick row shows STAFF NAMES (from the
  // Staff module) instead of admin presets — tap a name to pick the person.
  // For Salary the tap hands over to the payroll flow entirely.
  if (category === "staff_advance" || (category === "salary" && _salaryHandsOverToPayroll())) {
    _renderStaffTiles(category, wrapper, tilesEl, countEl);
    return;
  }

  // Manage-list is a PRESET affordance — restore its visibility here since
  // the staff-tile path above hides it.
  const manageBtn = document.getElementById("expense-preset-manage-btn");
  if (manageBtn) {
    const isPresetAdmin = window.CibaraAuth
      && typeof window.CibaraAuth.userCan === "function"
      && window.CibaraAuth.userCan("expense.presets.manage");
    manageBtn.style.display = isPresetAdmin ? "inline-flex" : "none";
  }

  const items = (_expensePresetsCache && _expensePresetsCache[category]) || [];
  if (items.length === 0) {
    // Hide the wrapper unless the user is an admin — admin should
    // still see the "Manage list" affordance to seed the list.
    const isAdmin = window.CibaraAuth
      && typeof window.CibaraAuth.userCan === "function"
      && window.CibaraAuth.userCan("expense.presets.manage");
    if (!isAdmin) {
      wrapper.style.display = "none";
      return;
    }
    wrapper.style.display = "block";
    if (countEl) countEl.textContent = "(none yet)";
    const empty = document.createElement("div");
    empty.className = "exp-preset-empty";
    empty.textContent = "No presets configured for this category. Click \"Manage list\" to add some.";
    tilesEl.appendChild(empty);
    return;
  }

  wrapper.style.display = "block";
  if (countEl) countEl.textContent = `(${items.length})`;

  // Target field depends on category — salary fills the staff-name
  // "Paid To" field, every other category fills the description.
  const targetId = category === "salary"
    ? "expense-paid-to"
    : "expense-description";

  items.forEach((it) => {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "exp-preset-tile";
    tile.dataset.presetId = it.id || "";
    const amt = (it.default_amount != null && it.default_amount > 0)
      ? `<span class="exp-preset-amt">₹${it.default_amount}</span>`
      : "";
    tile.innerHTML = `<span>${_escHtml(it.name || "")}</span>${amt}`;

    tile.addEventListener("click", () => {
      // Toggle the visual selection within the row
      tilesEl.querySelectorAll(".exp-preset-tile.is-selected")
        .forEach((t) => t.classList.remove("is-selected"));
      tile.classList.add("is-selected");

      // Fill the target field. For salary, this also triggers the
      // existing paid-to → description sync listener attached in
      // _onCategoryChange below, so we just need to dispatch input.
      const targetEl = document.getElementById(targetId);
      if (targetEl) {
        targetEl.value = it.name || "";
        targetEl.dispatchEvent(new Event("input", { bubbles: true }));
      }

      // Fill amount if a default is provided and the field is editable.
      if (it.default_amount != null && it.default_amount > 0) {
        const amountInput = document.getElementById("expense-amount");
        if (amountInput && !amountInput.readOnly) {
          amountInput.value = it.default_amount;
        }
      }
    });

    tilesEl.appendChild(tile);
  });
}

// Small HTML escape — preset names are admin-entered, but we still
// escape to keep XSS surface area at zero.
function _escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * True when picking Salary should hand the operator over to Staff payroll
 * rather than record the expense here.
 *
 * Salary is not really an ad-hoc expense: the amount is days worked x wage,
 * minus any outstanding advance, and payroll already computes that and writes
 * the matching expense row. Keying an amount by hand here would bypass the
 * advance deduction and leave the ledger disagreeing with the payment.
 *
 * Requires the payroll permission — a user who cannot run payroll still gets
 * the plain manual form, because for them there is nowhere to hand over to.
 */
function _salaryHandsOverToPayroll() {
  return !!(window.CibaraAuth
    && typeof window.CibaraAuth.userCan === "function"
    && window.CibaraAuth.userCan("staff.salary.pay")
    && typeof window.openStaffQuickPay === "function"
    && !_expenseEditMode);
}

// Fields that only make sense when this form is actually going to save an
// expense. In Salary handover mode the form is just a launcher — the real
// entry happens in payroll — so they are hidden rather than left on screen
// asking for values that are about to be thrown away.
//
// Two lists, because restoring is the subtle half.
//
// SHARED fields already have an owner that recomputes them on every category
// change (_onCategoryChange for notes / Paid To / the photo section,
// _applyPaymentMethodUI and _updateSplitVisibility for the rest). Handover
// only ever hides those; putting them back is the owner's job. Restoring them
// here to their default state re-showed "Paid To" on Purchase, because
// display:"" is not the same as "whatever the owning rule decided".
const _HANDOVER_HIDE_ONLY = [
  "expense-description-container",  // Notes
  "salary-fields",                  // Paid To — the staff tiles pick the person
  "invoice-photo-section",
  "expense-payment-method-group",   // Paid From
  "expense-split-toggle-wrap",
  "expense-split-fields",
];

// OWNED fields have no other rule touching them, so handover both hides and
// restores them.
const _HANDOVER_OWNED = [
  "expense-amount-group",           // Total Amount
  "expense-submit-btn",
];

function _applySalaryHandoverUI(on) {
  _HANDOVER_HIDE_ONLY.forEach(function (id) {
    const el = document.getElementById(id);
    if (el && on) el.style.display = "none";
  });

  _HANDOVER_OWNED.forEach(function (id) {
    const el = document.getElementById(id);
    if (el) el.style.display = on ? "none" : "";
  });

  // The amount is `required`; a hidden required field blocks submit with a
  // validation bubble pointing at something the operator cannot see.
  const amt = document.getElementById("expense-amount");
  if (amt) {
    if (on) amt.removeAttribute("required");
    else amt.setAttribute("required", "");
  }

  // Leaving handover: hand the shared fields back to their owners so they
  // reflect the newly-selected category rather than the salary state.
  if (!on) {
    if (typeof _applyPaymentMethodUI === "function") _applyPaymentMethodUI();
    if (typeof _updateSplitVisibility === "function") _updateSplitVisibility();
  }
}

// ─── Category change ──────────────────────────────────────────────────────────
function _onCategoryChange() {
  const category = document.getElementById("expense-category")?.value || "";
  const tier = CATEGORY_TIER[category] || "tier2";

  // Render quick-pick tiles for the new category. Uses the cached
  // preset map populated when the modal opens.
  _renderPresetTiles(category);

  _setDisplay("salary-fields", false);
  _setDisplay("staff-advance-fields", false);
  _setDisplay("has-bill-group", false);
  _setDisplay("bill-fields", false);
  _setDisplay("gst-fields", false);
  _setDisplay("commission-fields", false);
  _setDisplay("expense-extra-toggles", false);
  _setDisplay("expense-advance-fields", false);
  const _advReset = document.getElementById("expense-advance");
  if (_advReset) _advReset.checked = false;
  const _repReset = document.getElementById("expense-repeat");
  if (_repReset) _repReset.checked = false;

  // Hide the invoice-photo attach section for categories that shouldn't
  // collect proof. Also drop any pending file the user attached before
  // switching categories so it doesn't silently get uploaded on submit.
  const hidePhoto = NO_PHOTO_CATEGORIES.includes(category);
  _setDisplay("invoice-photo-section", !hidePhoto);
  if (hidePhoto) _clearInvoiceUpload();

  const amountInput = document.getElementById("expense-amount");
  if (amountInput) amountInput.readOnly = false;

  const hasBillChk = document.getElementById("expense-has-bill");
  if (hasBillChk) hasBillChk.checked = false;
  const hasGstChk = document.getElementById("expense-has-gst");
  if (hasGstChk) hasGstChk.checked = false;

  if (tier === "salary") {
    _setDisplay("salary-fields", true);
    // For salary, Description is replaced by "Paid To" — hide the notes field
    // and auto-fill it so the backend required check passes
    const descContainer = document.getElementById("expense-description-container");
    const descInput     = document.getElementById("expense-description");
    if (descContainer) descContainer.style.display = "none";
    if (descInput) {
      descInput.removeAttribute("required");
      if (!descInput.value) descInput.value = "Salary";
    }
    // Sync description when paid-to changes
    const paidToInput = document.getElementById("expense-paid-to");
    if (paidToInput) {
      paidToInput._salaryListener = paidToInput._salaryListener || function () {
        const d = document.getElementById("expense-description");
        if (d) d.value = paidToInput.value ? `Salary - ${paidToInput.value}` : "Salary";
      };
      paidToInput.removeEventListener("input", paidToInput._salaryListener);
      paidToInput.addEventListener("input", paidToInput._salaryListener);
    }
  } else if (tier === "staff_advance") {
    // Staff Advance: pick the staff member from the ledger; description
    // becomes an optional note. Submit routes to /staff/advance (NOT
    // /add_expense) so the advance and its expense row are written
    // together — see submitExpense.
    _setDisplay("staff-advance-fields", true);
    _populateStaffSelect();
    // The visible picker is the staff TILE row (quick-pick area) — the
    // select stays in the DOM, hidden, purely as the submit value holder.
    const staffSel = document.getElementById("expense-staff-select");
    if (staffSel) staffSel.style.display = "none";
    const staffLbl = document.querySelector("#staff-advance-fields label");
    if (staffLbl) staffLbl.style.display = "none";
    const descContainer = document.getElementById("expense-description-container");
    const descInput     = document.getElementById("expense-description");
    if (descContainer) {
      descContainer.style.display = "block";
      const lbl = descContainer.querySelector("label");
      if (lbl) lbl.textContent = "Note (optional)";
    }
    if (descInput) {
      descInput.removeAttribute("required");
      descInput.placeholder = "e.g. festival advance, medical need";
    }
  } else {
    // Restore description field for non-salary categories
    const descContainer = document.getElementById("expense-description-container");
    const descInput     = document.getElementById("expense-description");
    if (descContainer) {
      descContainer.style.display = "block";
      const lbl = descContainer.querySelector("label");
      if (lbl) lbl.textContent = "Description / Notes";
    }
    if (descInput) {
      descInput.setAttribute("required", "required");
      descInput.placeholder = "e.g. Ramu salary April, Electricity bill March";
    }
  }

  if (tier === "tier1") {
    // no extra fields
  } else if (tier === "tier2") {
    _setDisplay("has-bill-group", true);
    _setDisplay("expense-extra-toggles", true);
  } else if (tier === "tier3") {
    // purchase: bill is expected, auto-expand
    _setDisplay("has-bill-group", true);
    _setDisplay("expense-extra-toggles", true);
    if (hasBillChk) {
      hasBillChk.checked = true;
      _setDisplay("bill-fields", true);
    }
  } else if (tier === "commission") {
    _setDisplay("commission-fields", true);
    if (amountInput) amountInput.readOnly = true;
    _recalcCommissionTotal();
  }

  // Category change can make the split toggle (in)eligible.
  _updateSplitVisibility();

  // LAST. Salary handover strips the form down to a launcher, and it has to
  // run after every rule above (including _updateSplitVisibility, which can
  // re-show the split block) or those rules would put fields back.
  _applySalaryHandoverUI(category === "salary" && _salaryHandsOverToPayroll());
}

function _onAdvanceChange() {
  const on = document.getElementById("expense-advance")?.checked;
  _setDisplay("expense-advance-fields", !!on);
  const repeatLbl = document.getElementById("expense-repeat-label");
  if (on) {
    // A part-payment has no bill yet → collapse the bill/GST section and the
    // repeat toggle; GST/ITC is booked only when the month-end bill is attached.
    const hasBillChk = document.getElementById("expense-has-bill");
    if (hasBillChk) hasBillChk.checked = false;
    const hasGstChk = document.getElementById("expense-has-gst");
    if (hasGstChk) hasGstChk.checked = false;
    _setDisplay("bill-fields", false);
    _setDisplay("gst-fields", false);
    _setDisplay("has-bill-group", false);
    if (repeatLbl) repeatLbl.style.display = "none";
  } else {
    const tier = CATEGORY_TIER[document.getElementById("expense-category")?.value || ""] || "tier2";
    if (tier === "tier2" || tier === "tier3") _setDisplay("has-bill-group", true);
    if (repeatLbl) repeatLbl.style.display = "";
  }
}

function _onHasBillChange() {
  const checked = document.getElementById("expense-has-bill")?.checked;
  _setDisplay("bill-fields", !!checked);
  if (!checked) {
    _setDisplay("gst-fields", false);
    const hasGstChk = document.getElementById("expense-has-gst");
    if (hasGstChk) hasGstChk.checked = false;
  }
  // A bill makes the expense ineligible for splitting (v1).
  _updateSplitVisibility();
}

function _onHasGstChange() {
  const checked = document.getElementById("expense-has-gst")?.checked;
  _setDisplay("gst-fields", !!checked);
  if (!checked) {
    ["expense-vendor-name", "expense-vendor-gstin", "expense-taxable-amount", "expense-gst-amount"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = "";
    });
    const rateEl = document.getElementById("expense-gst-rate");
    if (rateEl) rateEl.value = "";
  }
  // GST makes the expense ineligible for splitting (v1).
  _updateSplitVisibility();
}

// ─── GST auto-calc ────────────────────────────────────────────────────────────
function _recalcGst() {
  const taxable = parseFloat(document.getElementById("expense-taxable-amount")?.value) || 0;
  const rate    = parseFloat(document.getElementById("expense-gst-rate")?.value) || 0;
  const gst     = Math.round((taxable * rate) / 100);
  const gstInput = document.getElementById("expense-gst-amount");
  if (gstInput) gstInput.value = gst;
  // Also fill total — round to whole rupees so the amount is always an
  // integer (fractional totals break split allocation and the int-rupee model).
  const totalInput = document.getElementById("expense-amount");
  if (totalInput && !totalInput.readOnly) totalInput.value = Math.round(taxable + gst);
}

function _recalcCommissionTotal() {
  const commission = parseFloat(document.getElementById("commission-amount")?.value) || 0;
  const gst        = parseFloat(document.getElementById("commission-gst")?.value)    || 0;
  const amountInput = document.getElementById("expense-amount");
  if (amountInput) amountInput.value = commission + gst;
}

// ─── Invoice photo upload (compact inline) ───────────────────────────────────
function _initInvoiceUpload() {
  const attachBtn = document.getElementById("invoice-attach-btn");
  const fileInput = document.getElementById("expense-invoice-file");
  const removeBtn = document.getElementById("invoice-upload-remove");

  if (attachBtn && fileInput) {
    attachBtn.addEventListener("click", () => { if (!_invoiceUploadInProgress) fileInput.click(); });
    attachBtn.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && !_invoiceUploadInProgress) { e.preventDefault(); fileInput.click(); }
    });
    // Drag-and-drop a bill straight onto the card (desktop with WhatsApp Web
    // / a file manager open beside the app).
    ["dragenter", "dragover"].forEach((ev) => attachBtn.addEventListener(ev, (e) => {
      e.preventDefault(); if (!_invoiceUploadInProgress) attachBtn.classList.add("drag");
    }));
    ["dragleave", "dragend"].forEach((ev) => attachBtn.addEventListener(ev, () => attachBtn.classList.remove("drag")));
    attachBtn.addEventListener("drop", (e) => {
      e.preventDefault(); attachBtn.classList.remove("drag");
      if (_invoiceUploadInProgress) return;
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) _acceptInvoiceFile(f);
    });
    fileInput.addEventListener("change", _onInvoiceFileSelected);
  }
  if (removeBtn) removeBtn.addEventListener("click", (e) => { e.stopPropagation(); _clearInvoiceUpload(); });
}

async function _onInvoiceFileSelected(e) {
  const picked = e.target.files[0];
  // Clear the input straight away so re-picking the SAME file after a
  // cancelled crop still fires a change event.
  e.target.value = "";
  await _acceptInvoiceFile(picked);
}

// Shared file path for both the picker and drag-and-drop.
async function _acceptInvoiceFile(picked) {
  if (!picked) return;

  if (picked.size > 5 * 1024 * 1024) {
    showNotification("File too large. Max 5 MB.", "error");
    return;
  }

  // Crop the photo down to just the bill before it goes anywhere. Returns
  // the original untouched for PDFs, null if the operator cancelled.
  //
  // This runs BEFORE the OCR call as well as before upload, so the model
  // reads a flat, cropped bill instead of one photographed at an angle on a
  // cluttered desk — which is where most of the mis-reads came from.
  let file = picked;
  if (window.CibaraDocScan && typeof window.CibaraDocScan.scan === "function") {
    try {
      file = await window.CibaraDocScan.scan(picked);
    } catch (err) {
      console.error("[Expense] scan failed, using original:", err);
      file = picked;             // never block an upload on the cropper
    }
    if (!file) return;           // cancelled — leave any prior attachment alone
  }

  // Just store the file — actual upload happens on form submit
  _pendingInvoiceFile = file;
  _invoiceAlreadyUploaded = false;   // freshly picked — submit must upload it
  _invoicePhotoUrl    = "";   // will be set after upload on submit

  const shortName = file.name.length > 28 ? file.name.substring(0, 25) + "…" : file.name;
  const statusEl  = document.getElementById("invoice-attach-status");
  const removeBtn = document.getElementById("invoice-upload-remove");

  if (statusEl) statusEl.innerHTML =
    `<i class="fas fa-paperclip" style="color:#3182ce;"></i> ${shortName} <span style="font-size:0.7rem;color:#718096;">(will upload on save)</span>`;
  if (removeBtn) removeBtn.style.display = "inline-block";

  // Fire OCR in the background.
  //
  // PDFs auto-fill too. This used to be images-only, which made a supplier's
  // emailed PDF invoice the one case where nothing was extracted — the
  // operator had to key every field by hand. Nothing else in the chain
  // required that: /ocr/expense_invoice already allows application/pdf,
  // ocr_service passes the mime straight to Gemini (which reads PDFs
  // natively), the file input already accepts .pdf, and the Re-scan button
  // never had the restriction. Only this trigger did.
  if (_isOcrReadable(file)) {
    _runInvoiceOcr(file);
  }
}

/**
 * True when the server's OCR endpoint will accept this file.
 *
 * Mirrors _ALLOWED_MIME in routes/ocr.py. The extension fallback matters:
 * some Android file pickers hand back a File with an empty `type`, and gating
 * purely on mime silently skipped auto-fill for those users.
 */
function _isOcrReadable(file) {
  if (!file) return false;
  const mime = (file.type || "").toLowerCase();
  const name = (file.name || "").toLowerCase();
  if (mime.startsWith("image/")) return true;
  if (mime === "application/pdf") return true;
  if (!mime && /\.(pdf|jpe?g|png|webp)$/.test(name)) return true;
  return false;
}

// ─── OCR — extract & pre-fill from invoice photo ─────────────────────────────
// Strategy:
//   • Only fills FIELDS THAT ARE CURRENTLY EMPTY. We never overwrite a
//     value the user has typed. If they want to overwrite, they clear
//     the field then click "Re-scan".
//   • If has_gst comes back true we tick the bill + GST checkboxes so
//     the GST sub-form unfolds and the additional fields can be filled.
//   • Failures are silent: no banner, no popup — just leaves the form
//     for manual entry. We log to console for debugging.
async function _runInvoiceOcr(file) {
  if (_ocrInflight) return;
  const enabled = await _checkOcrEnabled();
  if (!enabled) return;     // server has no GEMINI_API_KEY — no UI noise.

  _ocrInflight = true;
  const statusEl = document.getElementById("invoice-attach-status");

  // Build the base "📎 filename (will upload on save)" label from scratch
  // each time. This avoids duplicating the OCR summary or Re-scan button
  // on repeated scans.
  const shortName = file.name.length > 28
    ? file.name.substring(0, 25) + "…"
    : file.name;
  const baseLabel =
    `<i class="fas fa-paperclip" style="color:#3182ce;"></i> ${shortName} ` +
    `<span style="font-size:0.7rem;color:#718096;">(will upload on save)</span>`;

  if (statusEl) {
    statusEl.innerHTML = baseLabel +
      ' <span style="font-size:0.78rem;color:#3182ce;margin-left:6px;">' +
      '<i class="fas fa-spinner fa-spin"></i> Reading bill…</span>';
  }

  // Inline status pill right under the Attach Invoice button. The
  // operator's eye is already on this section because they just tapped
  // the button, so it's the most natural place to surface progress —
  // no toast, no banner that crowds the form.
  _setOcrInlineStatus("loading", "Reading bill — extracting fields…");

  try {
    const formData = new FormData();
    formData.append("file", file);
    const res = await apiFetch("/ocr/expense_invoice", {
      method: "POST",
      body: formData,
    });
    const data = await res.json();

    // Always log the response so you can see what Gemini extracted.
    // Helpful for debugging "why didn't field X fill in?" — most often
    // the model returned null for that field due to image quality.
    console.log("[OCR] response:", data);

    if (!data || !data.success) {
      // ocr_disabled / ocr_error / bad_request
      if (statusEl) statusEl.innerHTML = baseLabel;
      if (data && data.reason && data.reason !== "ocr_disabled") {
        console.warn("OCR failed:", data.reason, data.message);
        _setOcrInlineStatus("error", "Could not read bill — please type manually");
      } else {
        // ocr_disabled — no UI noise (admin hasn't configured OCR).
        _setOcrInlineStatus("hidden");
      }
      return;
    }

    const filled = _applyOcrFields(data.fields || {});
    if (statusEl) {
      const ocrSummary = filled.length
        ? ` <span style="font-size:0.7rem;color:#2f855a;">✓ ${filled.length} field${filled.length > 1 ? "s" : ""} auto-filled — please verify</span>`
        : ` <span style="font-size:0.7rem;color:#718096;">(no fields detected — type manually)</span>`;
      const rescanBtn = ` <button type="button" id="invoice-rescan-btn"
        style="background:none;border:1px solid #cbd5e0;border-radius:5px;
               padding:1px 7px;font-size:0.7rem;color:#3182ce;cursor:pointer;
               margin-left:6px;line-height:1.6;">
        <i class="fas fa-redo"></i> Re-scan
      </button>`;
      statusEl.innerHTML = baseLabel + ocrSummary + rescanBtn;

      const rb = document.getElementById("invoice-rescan-btn");
      if (rb) rb.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();   // don't let the click re-open the file picker (card is clickable)
        if (_pendingInvoiceFile) _runInvoiceOcr(_pendingInvoiceFile);
      });
    }

    // Inline pill — green on success (auto-fades), amber on empty result.
    if (filled.length > 0) {
      _setOcrInlineStatus(
        "success",
        `✓ ${filled.length} field${filled.length > 1 ? "s" : ""} filled — please verify`,
        4000  // fade out after 4s
      );
    } else {
      _setOcrInlineStatus(
        "warn",
        "No fields could be read — please type manually"
      );
    }
  } catch (err) {
    console.warn("OCR network error:", err);
    if (statusEl) statusEl.innerHTML = baseLabel;
    _setOcrInlineStatus("error", "Network error reading bill — type manually");
  } finally {
    _ocrInflight = false;
  }
}

// ─── OCR inline status pill ──────────────────────────────────────────────────
// Single source of truth for the OCR feedback shown inside the modal.
// Renders as a coloured pill directly below the Attach Invoice button
// so the indicator sits where the operator's eye already is.
//
// States:
//   "loading" — blue, animated spinner + gentle pulse
//   "success" — green, checkmark, auto-fades after autoHideMs
//   "warn"    — amber, sticks (operator needs to know to type manually)
//   "error"   — red,   sticks
//   "hidden"  — removes from view
//
// The pill is created lazily and reused across scans within the same
// modal session. showExpenseModal calls _setOcrInlineStatus("hidden")
// on every fresh open so state never bleeds between two entries.
function _setOcrInlineStatus(state, message, autoHideMs) {
  // Anchor: place the pill immediately after the attach-button row,
  // inside #invoice-photo-section. Mounting it there ensures the pill
  // hides automatically when the section is hidden for salary / rent /
  // petty_cash (categories that disable invoice attach).
  const section = document.getElementById("invoice-photo-section");
  if (!section) return;

  // The scanning skeleton shows only while the bill is being read.
  const skeleton = document.getElementById("invoice-ocr-skeleton");
  if (skeleton) skeleton.style.display = state === "loading" ? "block" : "none";

  let pill = document.getElementById("invoice-ocr-status");
  if (!pill) {
    pill = document.createElement("div");
    pill.id = "invoice-ocr-status";
    pill.style.cssText = [
      "display:none",
      "align-items:center",
      "gap:0.45rem",
      "padding:0.5rem 0.75rem",
      "margin-top:0.55rem",
      "border-radius:8px",
      "border:1px solid transparent",
      "font-size:0.82rem",
      "font-weight:500",
      "line-height:1.25",
      "transition:opacity 0.25s",
    ].join(";");
    section.appendChild(pill);
  }

  // Clear any pending auto-hide from a prior state transition.
  if (pill._hideTimer) {
    clearTimeout(pill._hideTimer);
    pill._hideTimer = null;
  }

  if (state === "hidden") {
    pill.style.display = "none";
    pill.style.opacity = "1";
    pill.style.animation = "";
    pill.innerHTML = "";
    return;
  }

  const palette = {
    loading: {
      bg: "#ebf5ff", border: "#90cdf4", color: "#2c5282",
      icon: '<i class="fas fa-spinner fa-spin"></i>',
      pulse: true,
    },
    success: {
      bg: "#f0fdf4", border: "#86efac", color: "#15803d",
      icon: '<i class="fas fa-check-circle"></i>',
    },
    warn: {
      bg: "#fffbeb", border: "#fcd34d", color: "#92400e",
      icon: '<i class="fas fa-exclamation-circle"></i>',
    },
    error: {
      bg: "#fef2f2", border: "#fca5a5", color: "#991b1b",
      icon: '<i class="fas fa-times-circle"></i>',
    },
  };
  const p = palette[state] || palette.loading;

  pill.style.background  = p.bg;
  pill.style.borderColor = p.border;
  pill.style.color       = p.color;
  pill.style.display     = "flex";
  pill.style.opacity     = "1";
  pill.style.animation   = p.pulse ? "expense-ocr-pulse 1.6s ease-in-out infinite" : "";
  pill.innerHTML         = `${p.icon}<span>${message}</span>`;

  if (autoHideMs && autoHideMs > 0) {
    pill._hideTimer = setTimeout(() => {
      pill.style.opacity = "0";
      setTimeout(() => {
        // Re-check display in case another state took over mid-fade.
        if (pill.style.opacity === "0") pill.style.display = "none";
      }, 260);
    }, autoHideMs);
  }
}

// Apply extracted fields to the form. Only writes to inputs that are
// currently empty so we don't trample on what the operator already
// typed. Returns the list of field labels that were actually filled —
// used to build the user-facing summary message.
function _applyOcrFields(fields) {
  const filled = [];

  const fillIfEmpty = (id, value, label) => {
    if (value == null || value === "") return;
    const el = document.getElementById(id);
    if (!el) return;
    if (el.value && el.value.trim() !== "") return;  // user typed already
    if (_expenseDatePickers[id]) {
      _setExpenseDate(id, value);      // keeps the visible altInput in sync
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    _flashField(el);
    filled.push(label);
  };

  // Description doesn't require bill/GST sub-forms to be open.
  fillIfEmpty("expense-description", fields.description, "description");

  // Total amount is high-value: fill the primary amount field.
  fillIfEmpty("expense-amount", fields.amount, "amount");

  // ── Bill block ─────────────────────────────────────────────────────────
  // If the OCR found an invoice number we need the bill sub-form open.
  // Same for GST. We tick the checkboxes (and fire their change handlers)
  // only when the OCR signals the data exists AND the checkboxes are
  // currently off — never tear down sub-forms the user has already set up.
  const hasBillChk = document.getElementById("expense-has-bill");
  const wantsBill  = !!(fields.invoice_number || fields.invoice_date || fields.has_gst);
  if (wantsBill && hasBillChk && !hasBillChk.checked) {
    hasBillChk.checked = true;
    if (typeof _onHasBillChange === "function") _onHasBillChange();
  }
  fillIfEmpty("expense-invoice-number", fields.invoice_number, "invoice no.");
  fillIfEmpty("expense-invoice-date",   fields.invoice_date,   "invoice date");

  // ── GST block ──────────────────────────────────────────────────────────
  if (fields.has_gst) {
    const hasGstChk = document.getElementById("expense-has-gst");
    if (hasGstChk && !hasGstChk.checked) {
      hasGstChk.checked = true;
      if (typeof _onHasGstChange === "function") _onHasGstChange();
    }
    fillIfEmpty("expense-vendor-name",    fields.vendor_name,    "vendor");
    fillIfEmpty("expense-vendor-gstin",   fields.vendor_gstin,   "GSTIN");
    fillIfEmpty("expense-taxable-amount", fields.taxable_amount, "taxable amount");
    fillIfEmpty("expense-gst-rate",       fields.gst_rate,       "GST rate");
    fillIfEmpty("expense-gst-amount",     fields.gst_amount,     "GST amount");
  } else {
    // Even when there's no GST block on the bill, the vendor name is
    // still useful context for the description field. Skip if the form
    // doesn't have a separate vendor input shown.
    fillIfEmpty("expense-vendor-name", fields.vendor_name, "vendor");
  }

  return filled;
}

// Brief visual cue (1.5s amber outline) when a field is auto-populated
// so the operator's eye is drawn to the spots they need to verify.
function _flashField(el) {
  if (!el || !el.style) return;
  const original = el.style.boxShadow;
  el.style.boxShadow = "0 0 0 3px rgba(251, 191, 36, 0.55)";
  setTimeout(() => {
    if (el.style.boxShadow.includes("rgba(251, 191, 36")) {
      el.style.boxShadow = original;
    }
  }, 1500);
}

function _clearInvoiceUpload() {
  _invoicePhotoUrl    = "";
  _pendingInvoiceFile = null;
  _invoiceAlreadyUploaded = false;
  const urlInput  = document.getElementById("expense-invoice-photo-url");
  if (urlInput) urlInput.value = "";
  const fileInput = document.getElementById("expense-invoice-file");
  if (fileInput) fileInput.value = "";
  _resetUploadStatus();
}

function _resetUploadStatus() {
  const statusEl  = document.getElementById("invoice-attach-status");
  const removeBtn = document.getElementById("invoice-upload-remove");
  // When OCR is off (no GEMINI key) don't promise auto-read — just an attach.
  if (statusEl) statusEl.textContent = _ocrEnabled === false
    ? "Attach a bill photo or PDF"
    : "Auto-reads vendor, amount & GST";
  if (removeBtn) removeBtn.style.display = "none";
  const skeleton = document.getElementById("invoice-ocr-skeleton");
  if (skeleton) skeleton.style.display = "none";
}

// ─── Edit-mode entry point ───────────────────────────────────────────────────
// Called from the transaction-tab pencil icon. Opens the existing expense
// modal pre-populated with the log's values and flips internal state so
// submit dispatches a PATCH instead of a POST.
function openExpenseEditModal(log) {
  if (!log || !log._doc_id) {
    if (typeof showNotification === "function") {
      showNotification("Cannot edit — missing document id", "error");
    }
    return;
  }

  // Hard gate — UI is admin-only but defend the function entry too.
  const isAdmin = window.CibaraAuth
    && typeof window.CibaraAuth.userCan === "function"
    && window.CibaraAuth.userCan("expense.manage");
  if (!isAdmin) {
    if (typeof showNotification === "function") {
      showNotification("Only admins can edit expenses", "error");
    }
    return;
  }

  // Split-payment expenses are immutable inline (the server returns 409).
  // Guide the admin to delete + re-create instead of opening a form that
  // can't save.
  if (log.split_group_id) {
    if (typeof showNotification === "function") {
      showNotification(
        "Split-payment expense — delete it and re-create to change the amounts.",
        "info"
      );
    }
    return;
  }

  // Open the modal in the normal way so the standard reset path runs,
  // then flip into edit mode + populate. allowTypeToggle=true so admin
  // can move an expense between Daily and From-Account.
  const baseType = log.expense_type || "transaction";
  showExpenseModal(baseType, { allowTypeToggle: true });

  _expenseEditMode = true;
  _expenseEditDocId = log._doc_id;
  // showExpenseModal rendered the chip before this flag was set.
  _renderExpenseDateLock();

  // Title + submit button reflect edit mode
  const title = document.getElementById("expense-modal-title");
  if (title) title.innerHTML = '<i class="fas fa-pen"></i> Edit Expense';
  const submitBtn = document.querySelector("#expense-form button[type=submit]");
  if (submitBtn) submitBtn.innerHTML = '<i class="fas fa-check"></i> Update Expense';

  // ── Populate fields ─────────────────────────────────────────────────────
  const set = (id, val) => {
    // Date fields are flatpickr-backed: assigning .value alone updates the
    // hidden input but leaves the visible altInput showing the old date.
    if (_expenseDatePickers[id]) { _setExpenseDate(id, val || ""); return; }
    const el = document.getElementById(id);
    if (el != null && val != null) el.value = val;
  };
  const check = (id, on) => {
    const el = document.getElementById(id);
    if (el) el.checked = !!on;
  };

  set("expense-date", log.date || "");

  // Setting category programmatically and dispatching change triggers
  // _onCategoryChange which morphs the form (salary/tier1/tier2/tier3/
  // commission) so we don't have to duplicate that logic here.
  const catEl = document.getElementById("expense-category");
  if (catEl) {
    catEl.value = log.category || "";
    catEl.dispatchEvent(new Event("change", { bubbles: true }));
  }

  set("expense-description", log.description || "");
  set("expense-amount", log.amount || "");

  // Payment method buttons
  const pm = (log.payment_method || "cash").toLowerCase();
  document.querySelectorAll("#expense-form .payment-btn").forEach((b) => {
    const matches = b.getAttribute("data-payment") === pm;
    b.classList.toggle("active", matches);
  });
  const pmInput = document.getElementById("expense-payment-method");
  if (pmInput) pmInput.value = pm;

  // Expense type buttons (Daily / From Account)
  document.querySelectorAll("#expense-form .exp-type-btn").forEach((b) => {
    const matches = b.getAttribute("data-type") === baseType;
    b.classList.toggle("active", matches);
    b.style.background = matches ? "#e53e3e" : "transparent";
    b.style.color      = matches ? "#fff"    : "";
  });
  const typeInput = document.getElementById("expense-type");
  if (typeInput) typeInput.value = baseType;
  expenseType = baseType;

  // Salary
  if (log.category === "salary") {
    set("expense-paid-to", log.paid_to || "");
  }

  // Bill / GST
  if (log.has_bill) {
    check("expense-has-bill", true);
    _onHasBillChange();
    set("expense-invoice-number", log.invoice_number || "");
    set("expense-invoice-date", log.invoice_date || "");
  }
  if (log.has_gst) {
    check("expense-has-gst", true);
    _onHasGstChange();
    set("expense-vendor-name", log.vendor_name || "");
    set("expense-vendor-gstin", log.vendor_gstin || "");
    set("expense-taxable-amount", log.taxable_amount || "");
    set("expense-gst-rate", log.gst_rate || "");
    set("expense-gst-amount", log.gst_amount || "");
  }

  // Commission
  if (log.category === "booking_commission") {
    set("commission-platform", log.commission_platform || "booking.com");
    set("commission-amount", log.commission_amount || "");
    set("commission-gst", log.commission_gst || "");
    set("commission-invoice-number", log.commission_invoice_number || "");
    set("commission-invoice-date", log.commission_invoice_date || "");
    set("commission-payment-status", log.commission_payment_status || "pending");
    set("commission-payment-date", log.commission_payment_date || "");
    if (log.commission_payment_status === "paid") {
      _setDisplay("commission-payment-date-group", true);
    }
  }

  // Existing invoice photo URL — kept hidden but stored so PATCH doesn't drop it
  set("expense-invoice-photo-url", log.invoice_photo_url || "");
  if (log.invoice_photo_url) {
    const statusEl = document.getElementById("invoice-attach-status");
    if (statusEl) {
      statusEl.innerHTML =
        '<i class="fas fa-check-circle" style="color:#38a169;"></i> Invoice attached ' +
        `<a href="${log.invoice_photo_url}" target="_blank" rel="noopener" style="margin-left:4px;color:#3182ce;">view</a>`;
    }
  }

  // Daily expenses are cash-from-counter only; report expenses keep the
  // Home Cash / From Account choice. Apply that after the type is set.
  _applyPaymentMethodUI();
}
window.openExpenseEditModal = openExpenseEditModal;

// ─── Auto-read a photo attached to an EXISTING expense ───────────────────────
// The transaction tab attaches the photo first (upload + /update_expense_photo),
// then opens the edit modal via openExpenseEditModal and calls this. The file
// is already stored, so we only wire it in for OCR + Re-scan (no re-upload on
// submit — see _invoiceAlreadyUploaded) and run the same reader the new-expense
// form uses, which fills only the empty fields for the admin to confirm.
window.expenseAttachOcrPrefill = function (file, photoUrl) {
  if (photoUrl) {
    const urlInput = document.getElementById("expense-invoice-photo-url");
    if (urlInput) urlInput.value = photoUrl;      // keep the photo on Update
    _invoicePhotoUrl = photoUrl;
  }
  _pendingInvoiceFile = file || null;
  _invoiceAlreadyUploaded = true;                 // already stored — don't re-upload
  if (file && _isOcrReadable(file)) _runInvoiceOcr(file);
};

// Lets other screens (the transaction tab's attach-photo flow) ask whether
// auto-read is available before deciding to pop the edit modal.
window.isExpenseOcrEnabled = _checkOcrEnabled;


// ─── Show modal ───────────────────────────────────────────────────────────────
function showExpenseModal(type, options) {
  const modal = document.getElementById("expense-modal");
  if (!modal) return;

  // Idempotent — returns immediately for fields already wired. Repeated here
  // so the pickers still attach if the flatpickr bundle finished loading after
  // DOMContentLoaded ran, or if the form markup is ever moved behind a
  // lazily-rendered container.
  _initExpenseDatePickers();
  _initExpenseSelects();

  // Reset edit-mode flags on every fresh open. openExpenseEditModal
  // re-sets them AFTER calling this function so the pre-fill path works.
  _expenseEditMode = false;
  _expenseEditDocId = null;

  // Clear any stale OCR status from a previous expense entry.
  _setOcrInlineStatus("hidden");

  document.getElementById("expense-form")?.reset();

  // form.reset() clears values, not display state. Without this, opening the
  // modal after a Salary handover would show an empty category with the
  // amount, notes and Save button still hidden.
  _applySalaryHandoverUI(false);

  // Load presets in the background — never block opening the modal.
  // If the cache is fresh and a category is selected, _onCategoryChange
  // already rendered tiles synchronously; this just keeps the cache warm.
  _loadExpensePresets(false).then(() => {
    const cat = document.getElementById("expense-category")?.value || "";
    if (cat) _renderPresetTiles(cat);
  });

  // Reset tiles UI to its empty state — they'll repopulate when a
  // category is chosen.
  const tilesWrap = document.getElementById("expense-preset-tiles-wrapper");
  if (tilesWrap) tilesWrap.style.display = "none";
  const tilesEl = document.getElementById("expense-preset-tiles");
  if (tilesEl) tilesEl.innerHTML = "";

  // Show the "Manage list" admin button only to users with the perm.
  const manageBtn = document.getElementById("expense-preset-manage-btn");
  if (manageBtn) {
    const isAdmin = window.CibaraAuth
      && typeof window.CibaraAuth.userCan === "function"
      && window.CibaraAuth.userCan("expense.presets.manage");
    manageBtn.style.display = isAdmin ? "inline-flex" : "none";
  }

  _setDisplay("salary-fields", false);
  _setDisplay("staff-advance-fields", false);
  _setDisplay("has-bill-group", false);
  _setDisplay("bill-fields", false);
  _setDisplay("gst-fields", false);
  _setDisplay("commission-fields", false);
  _setDisplay("commission-payment-date-group", false);

  // Always restore description field on modal open
  const descContainer = document.getElementById("expense-description-container");
  const descInput     = document.getElementById("expense-description");
  if (descContainer) {
    descContainer.style.display = "block";
    const lbl = descContainer.querySelector("label");
    if (lbl) lbl.textContent = "Description / Notes";
  }
  if (descInput) descInput.setAttribute("required", "required");

  const hasBillChk = document.getElementById("expense-has-bill");
  if (hasBillChk) hasBillChk.checked = false;
  const hasGstChk = document.getElementById("expense-has-gst");
  if (hasGstChk) hasGstChk.checked = false;

  const amountInput = document.getElementById("expense-amount");
  if (amountInput) amountInput.readOnly = false;

  _invoicePhotoUrl    = "";
  _pendingInvoiceFile = null;
  _invoiceAlreadyUploaded = false;
  _resetUploadStatus();
  const fileInput = document.getElementById("expense-invoice-file");
  if (fileInput) fileInput.value = "";

  // Default date: pinned date → the day the Transactions list is showing →
  // today. Routed through the picker so the visible text follows — otherwise
  // reopening the form showed the previous entry's date while the underlying
  // value had already been reset.
  _setExpenseDate("expense-date", _defaultExpenseDate());
  _renderExpenseDateLock();

  // Default payment = cash
  document.querySelectorAll("#expense-form .payment-btn").forEach((b) => b.classList.remove("active"));
  document.querySelector("#expense-form .payment-btn.cash")?.classList.add("active");
  const pmInput = document.getElementById("expense-payment-method");
  if (pmInput) pmInput.value = "cash";

  expenseType = type;
  const typeInput = document.getElementById("expense-type");
  if (typeInput) typeInput.value = type;

  // ── Type toggle: shown OR locked depending on caller ──────────────────────
  // When opened from transaction tab by an admin (allowTypeToggle=true)
  //   → show the Daily / From-Account toggle so admin can pick.
  // When opened from report section, or from transaction tab as non-admin
  //   → lock to the type the button represents and show a static label.
  const typeToggleWrap = document.getElementById("expense-type-toggle");
  const typeLockLabel  = document.getElementById("expense-type-lock-label");
  const allowToggle = options && options.allowTypeToggle;
  if (typeToggleWrap) {
    typeToggleWrap.style.display = allowToggle ? "" : "none";
    if (allowToggle) {
      // Reflect the initial type in the toggle button's active state
      document.querySelectorAll("#expense-form .exp-type-btn").forEach((b) => {
        const matches = b.getAttribute("data-type") === type;
        b.classList.toggle("active", matches);
        b.style.background = matches ? "#e53e3e" : "transparent";
        b.style.color      = matches ? "#fff" : "";
      });
    }
  }
  if (typeLockLabel) {
    typeLockLabel.style.display = allowToggle ? "none" : "flex";
    if (type === "report") {
      typeLockLabel.innerHTML =
        '<i class="fas fa-university" style="color:#3182ce;"></i>' +
        '<span>From Account / Home</span>' +
        '<span style="font-size:0.7rem;color:#718096;margin-left:4px;">(paid from bank or personal cash)</span>';
    } else {
      typeLockLabel.innerHTML =
        '<i class="fas fa-store" style="color:#e53e3e;"></i>' +
        '<span>Daily Expense</span>' +
        '<span style="font-size:0.7rem;color:#718096;margin-left:4px;">(deducted from cash counter)</span>';
    }
  }

  // ── Category list: hide "Rent" and "Booking.com Commission" for daily ───────
  // Rent and DBC commission are account-level costs, not daily cash operations
  const _txnHidden = ["rent", "booking_commission"];
  const catSelect = document.getElementById("expense-category");
  if (catSelect) {
    Array.from(catSelect.options).forEach((opt) => {
      if (_txnHidden.includes(opt.value)) {
        opt.hidden   = (type === "transaction");
        opt.disabled = (type === "transaction");
      }
      // Staff Advance goes through the Staff payroll ledger — only users
      // who may give advances (admin) see the option. Server-enforced too.
      if (opt.value === "staff_advance") {
        const mayAdvance = window.CibaraAuth
          && typeof window.CibaraAuth.userCan === "function"
          && window.CibaraAuth.userCan("staff.advance.give");
        opt.hidden   = opt.hidden || !mayAdvance || _expenseEditMode;
        opt.disabled = opt.disabled || !mayAdvance || _expenseEditMode;
      }
      // Marketing — admin-only, same mechanism. hidden AND disabled both
      // matter: CibaraSelect skips disabled rows when it builds its panel,
      // and disabled is what stops select.value being set to it
      // programmatically. Enforced again in routes/reports.py ::
      // add_expense, which is the control that actually holds.
      if (opt.value === "marketing") {
        const mayMarketing = window.CibaraAuth
          && typeof window.CibaraAuth.userCan === "function"
          && window.CibaraAuth.userCan("expense.marketing");
        opt.hidden   = opt.hidden || !mayMarketing;
        opt.disabled = opt.disabled || !mayMarketing;
      }
    });
    // The custom dropdown renders its rows from the option list, so it has to
    // be rebuilt AFTER the hidden/disabled flags above are applied. Without
    // this, a gated category (Staff Advance without permission, Rent on a
    // daily expense) stayed visible and selectable in the panel.
    if (window.CibaraSelect) window.CibaraSelect.refresh(catSelect);

    // If a hidden category was previously selected, reset
    if (type === "transaction" && _txnHidden.includes(catSelect.value)) {
      catSelect.value = "";
      _onCategoryChange();
    }
  }

  const title = document.getElementById("expense-modal-title");
  if (title) title.innerHTML = type === "report"
    ? '<i class="fas fa-university"></i> From Account / Home'
    : '<i class="fas fa-receipt"></i> Add Daily Expense';

  // Reset + re-evaluate the split toggle for this fresh open. form.reset()
  // above already cleared the checkbox; this restores the payment-method
  // block and decides whether the toggle should be offered at all.
  const splitToggle = document.getElementById("expense-split-toggle");
  if (splitToggle) splitToggle.checked = false;
  _onSplitToggle();
  _updateSplitVisibility();
  _applyPaymentMethodUI();

  modal.classList.add("show");
}

// ─── Submit ───────────────────────────────────────────────────────────────────
async function submitExpense(e) {
  e.preventDefault();

  const date          = document.getElementById("expense-date")?.value;
  const category      = document.getElementById("expense-category")?.value;
  const description   = document.getElementById("expense-description")?.value;
  const amountRaw     = document.getElementById("expense-amount")?.value;
  const paymentMethod = document.getElementById("expense-payment-method")?.value;
  const type          = document.getElementById("expense-type")?.value;

  // Description is optional for Staff Advance (it becomes the note on the
  // advance record); required for every other category.
  if (!date || !category || !amountRaw || !paymentMethod
      || (!description && category !== "staff_advance")) {
    showNotification("Please fill all required fields", "error");
    return;
  }
  const amount = parseInt(amountRaw);
  if (isNaN(amount) || amount <= 0) {
    showNotification("Enter a valid amount", "error");
    return;
  }

  // Split-payment validation (mirrors validate_split in routes/reports.py —
  // the server re-validates; this is UX). At least two of the three sources
  // must be > 0 and all parts must sum to the total.
  const splitOn = _isSplitEnabled();
  let splitCounter = 0, splitHome = 0, splitAccount = 0;
  if (splitOn) {
    splitCounter = parseInt(document.getElementById("expense-split-counter")?.value) || 0;
    splitHome    = parseInt(document.getElementById("expense-split-home")?.value) || 0;
    splitAccount = parseInt(document.getElementById("expense-split-account")?.value) || 0;
    const positive = [splitCounter, splitHome, splitAccount].filter((x) => x > 0).length;
    if (positive < 2) {
      showNotification("A split needs at least two of: counter cash, home cash, account", "error");
      return;
    }
    if (splitCounter + splitHome + splitAccount !== amount) {
      showNotification(`Split parts must sum to the total ₹${amount}`, "error");
      return;
    }
  }

  // Validate: if has-bill checked, invoice number should be filled
  const hasBillChecked = document.getElementById("expense-has-bill")?.checked;
  if (hasBillChecked) {
    const invNo = document.getElementById("expense-invoice-number")?.value?.trim();
    if (!invNo) {
      showNotification("Please enter the Invoice / Bill number", "error");
      document.getElementById("expense-invoice-number")?.focus();
      return;
    }
  }

  // Validate: if has-gst checked, vendor name is required
  const hasGstChecked = document.getElementById("expense-has-gst")?.checked;
  if (hasGstChecked) {
    const vendorName = document.getElementById("expense-vendor-name")?.value?.trim();
    if (!vendorName) {
      showNotification("Vendor name is required for GST claims", "error");
      document.getElementById("expense-vendor-name")?.focus();
      return;
    }
    const taxable = parseFloat(document.getElementById("expense-taxable-amount")?.value) || 0;
    if (taxable <= 0) {
      showNotification("Enter taxable amount for GST bill", "error");
      document.getElementById("expense-taxable-amount")?.focus();
      return;
    }
  }

  // Validate: a vendor part-payment needs a vendor
  const advanceChecked = document.getElementById("expense-advance")?.checked;
  if (advanceChecked && !_expenseEditMode) {
    const advVendor = document.getElementById("expense-adv-vendor")?.value?.trim();
    if (!advVendor) {
      showNotification("Enter the vendor for this part-payment", "error");
      document.getElementById("expense-adv-vendor")?.focus();
      return;
    }
  }

  const submitBtn = e.target.querySelector("button[type=submit]");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="loader" style="width:20px;height:20px;"></span> Saving...';
  }

  let rollback = null;   // set once the optimistic insert has happened
  try {
    // ── Staff Advance → routed through the Staff payroll ledger ──────────────
    // POSTs to /staff/advance instead of /add_expense: the server writes the
    // advance record and its expense row in ONE atomic batch, so the amount
    // shows up both in the day's expenses and against the staff member's
    // outstanding advance (deducted at salary time, remainder carried
    // forward). Never used in edit mode — payroll rows are edited from the
    // Staff section only (the server enforces this with a 409).
    if (category === "staff_advance" && !_expenseEditMode) {
      const staffId = document.getElementById("expense-staff-select")?.value || "";
      if (!staffId) {
        showNotification("Select the staff member taking the advance", "error");
        document.getElementById("expense-staff-select")?.focus();
        return;
      }
      const advResponse = await apiFetch("/staff/advance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          staff_id: staffId,
          amount: amount,
          date: date,
          payment_method: paymentMethod,
          expense_type: type,
          note: description || "",
        }),
      });
      const advResult = await advResponse.json().catch(() => null);
      if (!advResult) throw new Error(`Server error: ${advResponse.status}`);
      if (!advResult.success) {
        showNotification(advResult.message || "Error saving advance", "error");
        return;
      }
      document.getElementById("expense-modal")?.classList.remove("show");
      _pinExpenseDate(date);
      // Smooth-insert the echoed expense row (same shape as /add_expense).
      let _advInserted = false;
      if (advResult.expense && advResult.expense._doc_id) {
        try {
          if (typeof logs !== "undefined" && logs && Array.isArray(logs.expenses)) {
            logs.expenses.push(advResult.expense);
          }
          if (typeof window.txnInsertExpenseRow === "function") {
            _advInserted = window.txnInsertExpenseRow(advResult.expense);
          }
          if (!_advInserted && typeof window.renderEnhancedLogs === "function") {
            window.renderEnhancedLogs();
          }
        } catch (err) {
          console.warn("Advance smooth-insert skipped:", err);
        }
      }
      if (_advInserted && typeof window.reconcileTransactionsView === "function") {
        window.reconcileTransactionsView();
      } else if (typeof window.refreshTransactionsView === "function") {
        window.refreshTransactionsView();
      } else {
        debouncedFetchData();
      }
      // The Staff module's cards show outstanding advances — refresh if open.
      if (typeof window.refreshStaffModule === "function") {
        window.refreshStaffModule();
      }
      showNotification(advResult.message || "Advance recorded", "success");
      return;
    }

    // ── Vendor part-payment → routed through the vendor running tab ──────────
    // POSTs to /vendor_ledger/payment: the server writes the expense row AND
    // links it to the {vendor, month} ledger (created on first payment). GST is
    // NOT booked here — it's claimed when the month-end bill is attached. Never
    // in edit mode (an existing row is edited normally).
    if (advanceChecked && !_expenseEditMode) {
      const advVendorEl = document.getElementById("expense-adv-vendor");
      const vName = (advVendorEl?.value || "").trim();
      const vpRes = await apiFetch("/vendor_ledger/payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          vendor_name: vName,
          amount: amount,
          date: date,
          category: category,
          payment_method: paymentMethod,
          expense_type: type,
          vendor_gstin: advVendorEl?.dataset.gstin || "",
          description: description || "",
        }),
      });
      const vpResult = await vpRes.json().catch(() => null);
      if (!vpResult) throw new Error(`Server error: ${vpRes.status}`);
      if (!vpResult.success) {
        showNotification(vpResult.message || "Could not record payment", "error");
        if (submitBtn) { submitBtn.disabled = false; submitBtn.innerHTML = '<i class="fas fa-check"></i> Save Expense'; }
        return;
      }
      document.getElementById("expense-modal")?.classList.remove("show");
      _pinExpenseDate(date);
      const bal = vpResult.ledger && vpResult.ledger.paid_total;
      showNotification(
        `₹${amount} added to ${vName}'s tab` + (bal ? ` (₹${Number(bal).toLocaleString("en-IN")} this month)` : ""),
        "success");
      if (typeof window.refreshTransactionsView === "function") window.refreshTransactionsView();
      else debouncedFetchData();
      return;
    }

    // ── Upload photo if one was selected ──────────────────────────────────────
    // Skip when the file was already uploaded+attached before the modal opened
    // (attach-to-existing-row flow); the hidden url below already points at it.
    if (_pendingInvoiceFile && !_invoiceAlreadyUploaded) {
      if (submitBtn) submitBtn.innerHTML =
        '<span class="loader" style="width:20px;height:20px;"></span> Uploading photo…';

      const statusEl = document.getElementById("invoice-attach-status");
      if (statusEl) statusEl.innerHTML =
        '<i class="fas fa-spinner fa-spin"></i> Uploading…';

      const formData = new FormData();
      formData.append("file", _pendingInvoiceFile);
      const upRes  = await fetch("/upload_expense_invoice", { method: "POST", body: formData });
      const upData = await upRes.json();

      if (upData.success) {
        _invoicePhotoUrl = upData.url;
        const urlInput = document.getElementById("expense-invoice-photo-url");
        if (urlInput) urlInput.value = upData.url;
        const shortName = _pendingInvoiceFile.name.length > 28
          ? _pendingInvoiceFile.name.substring(0, 25) + "…"
          : _pendingInvoiceFile.name;
        if (statusEl) statusEl.innerHTML =
          `<i class="fas fa-check-circle" style="color:#38a169;"></i> ${shortName}`;
        _pendingInvoiceFile = null;
      } else {
        // Photo upload failed — ask user whether to continue without photo
        if (!confirm("Photo upload failed: " + (upData.message || "Unknown error") + "\n\nSave expense without photo?")) {
          if (submitBtn) { submitBtn.disabled = false; submitBtn.innerHTML = '<i class="fas fa-check"></i> Save Expense'; }
          return;
        }
        _pendingInvoiceFile = null;
      }

      if (submitBtn) submitBtn.innerHTML =
        '<span class="loader" style="width:20px;height:20px;"></span> Saving...';
    }

    const tier = CATEGORY_TIER[category] || "tier2";
    const payload = { date, category, description, amount, payment_method: paymentMethod, type };

    // Split payment → backend writes two linked legs. `type`/payment_method
    // above are ignored by the split path on the server; the legs are fixed
    // (cash→transaction, UPI→report). Only sent on create (never edit).
    if (splitOn && !_expenseEditMode) {
      payload.split = {
        counter_cash: splitCounter,
        home_cash: splitHome,
        account: splitAccount,
      };
    }

    if (tier === "salary") {
      payload.paid_to = document.getElementById("expense-paid-to")?.value || "";
    }

    const hasBill = document.getElementById("expense-has-bill")?.checked;
    if (hasBill) {
      payload.has_bill       = true;
      payload.invoice_number = document.getElementById("expense-invoice-number")?.value || "";
      payload.invoice_date   = document.getElementById("expense-invoice-date")?.value   || "";
    }

    const hasGst = document.getElementById("expense-has-gst")?.checked;
    if (hasGst) {
      payload.has_gst        = true;
      payload.vendor_name    = document.getElementById("expense-vendor-name")?.value    || "";
      payload.vendor_gstin   = document.getElementById("expense-vendor-gstin")?.value   || "";
      payload.taxable_amount = parseFloat(document.getElementById("expense-taxable-amount")?.value) || 0;
      payload.gst_rate       = parseFloat(document.getElementById("expense-gst-rate")?.value)       || 0;
      payload.gst_amount     = parseFloat(document.getElementById("expense-gst-amount")?.value)     || 0;
    }

    const photoUrl = document.getElementById("expense-invoice-photo-url")?.value;
    if (photoUrl) payload.invoice_photo_url = photoUrl;

    if (tier === "commission") {
      payload.commission_platform       = document.getElementById("commission-platform")?.value              || "booking.com";
      payload.commission_amount         = parseFloat(document.getElementById("commission-amount")?.value)    || 0;
      payload.commission_gst            = parseFloat(document.getElementById("commission-gst")?.value)       || 0;
      payload.commission_invoice_number = document.getElementById("commission-invoice-number")?.value        || "";
      payload.commission_invoice_date   = document.getElementById("commission-invoice-date")?.value          || "";
      payload.commission_payment_status = document.getElementById("commission-payment-status")?.value        || "pending";
      payload.commission_payment_date   = document.getElementById("commission-payment-date")?.value          || "";
    }

    console.log("Submitting expense:", payload, "editMode:", _expenseEditMode);

    // ── Optimistic submit ──────────────────────────────────────────────────
    // The form is valid and the photo (if any) is already uploaded, so the
    // operator is done: close the modal NOW, show the row NOW, and persist
    // in the background. Entering a day's expenses is a batch of quick
    // entries; waiting on a 1-2 s server round trip per row with the modal
    // frozen on "Saving…" was the slowness. If the server refuses, the row
    // is pulled back out, the modal reopens with the values still in it,
    // and the error says why.
    const wasEdit = _expenseEditMode;
    const editDocId = _expenseEditDocId;
    const modalEl = document.getElementById("expense-modal");
    modalEl?.classList.remove("show");
    _expenseEditMode = false;
    _expenseEditDocId = null;
    if (!wasEdit) _pinExpenseDate(date);
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = '<i class="fas fa-check"></i> Save Expense';
    }

    let tempRow = null;
    if (!wasEdit && !payload.split) {
      const now = new Date();
      tempRow = Object.assign({}, payload, {
        expense_type: type,
        time: String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0"),
        _doc_id: "pending_" + now.getTime(),
        _pending: true,
      });
      try {
        if (typeof logs !== "undefined" && logs && Array.isArray(logs.expenses)) {
          logs.expenses.push(tempRow);
        }
        const ok = typeof window.txnInsertExpenseRow === "function" && window.txnInsertExpenseRow(tempRow);
        if (!ok && typeof window.renderEnhancedLogs === "function") window.renderEnhancedLogs();
      } catch (err) {
        console.warn("Expense optimistic insert skipped:", err);
      }
    }
    showNotification(wasEdit ? "Expense updated" : `Expense of ₹${amount} added`, "success", 2500);

    rollback = (why) => {
      if (tempRow && typeof logs !== "undefined" && logs && Array.isArray(logs.expenses)) {
        const i = logs.expenses.indexOf(tempRow);
        if (i >= 0) logs.expenses.splice(i, 1);
        if (typeof window.renderEnhancedLogs === "function") window.renderEnhancedLogs();
      }
      _expenseEditMode = wasEdit;
      _expenseEditDocId = editDocId;
      modalEl?.classList.add("show");
      showNotification("Expense was NOT saved: " + why + ". Check the form and save again.", "error", 8000);
    };

    // ── Edit mode → PATCH /expense/<doc_id> ─────────────────────────────────
    // When editing, we send the same payload shape but to the PATCH
    // endpoint. The server's _EDITABLE_FIELDS whitelist filters anything
    // unexpected. has_bill / has_gst are sent as booleans so the server
    // can clear them when admin un-checks the box during edit; the
    // associated fields default to "" so they get blanked too.
    let response;
    if (wasEdit && editDocId) {
      // Force-include the toggles so unchecking actually clears them
      payload.has_bill = !!document.getElementById("expense-has-bill")?.checked;
      payload.has_gst  = !!document.getElementById("expense-has-gst")?.checked;
      // Send the canonical field name. The payload's `type` key is what
      // /add_expense expects; this endpoint's whitelist is keyed on
      // `expense_type`, so `type` alone was dropped and a Daily → From-Account
      // switch never persisted. The server accepts the alias too, so a cached
      // client still works, but the request says what it means.
      payload.expense_type = type;
      response = await apiFetch("/expense/" + encodeURIComponent(editDocId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } else {
      response = await apiFetch("/add_expense", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    }

    // Read the body even on a non-2xx response so the server's specific
    // message (e.g. a split-validation reason) is shown instead of an opaque
    // "Server error: 400".
    const result = await response.json().catch(() => null);
    if (!result) throw new Error(`Server error: ${response.status}`);

    if (result.success) {
      // Swap the placeholder for the stored row (real _doc_id, server time,
      // created_by) so edit / delete on it work before the listener
      // rebuilds today's list from Firestore a moment later.
      if (tempRow && result.expense) {
        Object.assign(tempRow, result.expense);
        delete tempRow._pending;
      }

      // Legacy (non listener-first) mode still needs the authoritative
      // refresh; in listener-first mode the expenses listener repaints from
      // the server snapshot on its own and these calls are no-ops.
      if (!(window.CibaraState && CibaraState.listenerFirst)) {
        if (tempRow && typeof window.reconcileTransactionsView === "function") {
          window.reconcileTransactionsView();
        } else if (typeof window.refreshTransactionsView === "function") {
          window.refreshTransactionsView();
        } else {
          debouncedFetchData();
        }
      }

      // Refresh the Reports view when a report has been generated, so the
      // add/edit shows up there immediately.
      if (typeof window.refreshReportsView === "function") {
        window.refreshReportsView();
      }

      // "Repeat every month" → also create a recurring template so this bill
      // resurfaces when due (draft-to-confirm; it never auto-posts).
      if (!wasEdit && document.getElementById("expense-repeat")?.checked) {
        const day = parseInt((date || "").slice(8, 10), 10) || 1;
        try {
          const rr = await apiFetch("/recurring", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: description || category,
              category, amount, payment_method: paymentMethod,
              expense_type: type, frequency: "monthly", day_of_month: day,
              vendor_name: payload.vendor_name || "",
              vendor_gstin: payload.vendor_gstin || "",
              notes: description || "",
            }),
          });
          const rrOk = (await rr.json().catch(() => null))?.success;
          if (rrOk) showNotification("Saved as a monthly recurring bill too", "success", 2500);
        } catch (e) { console.warn("recurring template create skipped:", e); }
      }
    } else {
      rollback(result.message || "server rejected it");
    }
  } catch (error) {
    console.error("Expense submit error:", error);
    if (typeof rollback === "function") rollback(error.message);
    else showNotification(`Error: ${error.message}`, "error");
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = '<i class="fas fa-check"></i> Save Expense';
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function _setDisplay(id, show) {
  const el = document.getElementById(id);
  if (el) el.style.display = show ? "block" : "none";
}

// ─── Split payment (admin only) ─────────────────────────────────────────────
// A split records part of the expense as cash from the counter (a
// transaction expense) and the rest as UPI from the account (a report
// expense). The backend stores this as two linked documents; the frontend
// only collects the two amounts and a flag.

function _isAdminForSplit() {
  return !!(window.CibaraAuth
    && typeof window.CibaraAuth.userCan === "function"
    && window.CibaraAuth.userCan("expense.manage"));
}

function _isSplitEnabled() {
  const t = document.getElementById("expense-split-toggle");
  const wrap = document.getElementById("expense-split-toggle-wrap");
  // Only "enabled" if the control is both visible and checked.
  return !!(t && t.checked && wrap && wrap.style.display !== "none");
}

// Categories that are account-level (not daily counter cash) — must mirror
// _SPLIT_INELIGIBLE_CATEGORIES in routes/reports.py.
const SPLIT_INELIGIBLE_CATEGORIES = ["rent", "booking_commission", "staff_advance"];

// Decide whether the split toggle should be offered, given the current
// form state. Eligible only for: admin, a Daily Expense (transaction),
// an eligible category, and no GST/bill attached. When not eligible the
// toggle is hidden AND any active split is torn down.
function _updateSplitVisibility() {
  const wrap = document.getElementById("expense-split-toggle-wrap");
  if (!wrap) return;

  const type = document.getElementById("expense-type")?.value || "transaction";
  const category = document.getElementById("expense-category")?.value || "";

  // A billed / GST purchase CAN be split — the invoice metadata is recorded
  // once on the primary leg server-side, so bills no longer block the toggle.
  const eligible = _isAdminForSplit()
    && !_expenseEditMode          // split is a create-time feature only
    && type === "transaction"
    && !!category
    && !SPLIT_INELIGIBLE_CATEGORIES.includes(category);

  wrap.style.display = eligible ? "block" : "none";
  if (!eligible) {
    const t = document.getElementById("expense-split-toggle");
    if (t) t.checked = false;
    _onSplitToggle();  // collapse the fields + restore the payment block
  }
}

// Daily Expense (transaction) always leaves the cash counter, so it has NO
// payment-method choice — it is cash, period. The "Paid From" selector is
// shown only for a "From Account / Home" (report) expense, where
// cash = home cash and online = from the bank account. A split also hides it
// (the split has its own Cash / UPI inputs).
function _applyPaymentMethodUI() {
  const type = document.getElementById("expense-type")?.value || "transaction";
  const splitOn = _isSplitEnabled();
  const show = (type === "report") && !splitOn;
  const grp = document.getElementById("expense-payment-method-group");
  if (grp) grp.style.display = show ? "block" : "none";
  if (!show && type === "transaction") {
    // Force cash for any counter (daily / split-cash) expense.
    const pmInput = document.getElementById("expense-payment-method");
    if (pmInput) pmInput.value = "cash";
    document.querySelectorAll("#expense-form .payment-btn").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-payment") === "cash");
    });
  }
}

// Show/hide the split amount fields and the (now redundant) payment-method
// block based on the toggle state.
function _onSplitToggle() {
  const on = _isSplitEnabled();
  _setDisplay("expense-split-fields", on);
  _applyPaymentMethodUI();
  // Always start from a clean slate; the operator allocates the total across
  // the three source boxes. We do not auto-seed because the split can be any
  // 2-or-3-way combination.
  ["expense-split-counter", "expense-split-home", "expense-split-account"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = "";
  });
  if (on) _recalcSplit();
}

// Keep the two legs summing to the total. `source` is whichever field the
// operator just edited; the OTHER leg is derived so the pair always equals
// the total. Negative results are clamped to 0.
// Read the three source boxes and report the running allocation against the
// total. Does NOT auto-balance (a 3-way split has no single "other" field);
// it just guides the operator. Returns {counter, home, account, sum}.
function _splitValues() {
  const counter = parseInt(document.getElementById("expense-split-counter")?.value) || 0;
  const home = parseInt(document.getElementById("expense-split-home")?.value) || 0;
  const account = parseInt(document.getElementById("expense-split-account")?.value) || 0;
  return { counter, home, account, sum: counter + home + account };
}

function _recalcSplit() {
  const total = parseInt(document.getElementById("expense-amount")?.value) || 0;
  const hint = document.getElementById("expense-split-hint");
  if (!hint) return;

  const { counter, home, account, sum } = _splitValues();
  const positive = [counter, home, account].filter((x) => x > 0).length;
  const remaining = total - sum;

  if (total <= 0) {
    hint.textContent = "Enter the total amount first.";
    hint.style.color = "#e53e3e";
  } else if (positive < 2) {
    hint.textContent = "Use at least two sources for a split.";
    hint.style.color = "#e53e3e";
  } else if (remaining !== 0) {
    hint.textContent = `Allocated ₹${sum} of ₹${total} · ${remaining > 0 ? "₹" + remaining + " left" : "₹" + (-remaining) + " over"}`;
    hint.style.color = "#e53e3e";
  } else {
    const parts = [];
    if (counter) parts.push(`₹${counter} counter`);
    if (home) parts.push(`₹${home} home`);
    if (account) parts.push(`₹${account} account`);
    hint.textContent = parts.join(" + ") + ` = ₹${total}`;
    hint.style.color = "#38a169";
  }
}

// ─── Render logs ──────────────────────────────────────────────────────────────
function updateRenderLogs(originalRenderLogs) {
  return function () {
    if (!transactionLog) { debugLog("Transaction log element not found"); return; }

    const today    = new Date();
    const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
    const dayBefore = new Date(today); dayBefore.setDate(dayBefore.getDate() - 2);

    const todayStr     = today.toISOString().split("T")[0];
    const yesterdayStr = yesterday.toISOString().split("T")[0];
    const dayBeforeStr = dayBefore.toISOString().split("T")[0];
    const recentDates  = [todayStr, yesterdayStr, dayBeforeStr];

    const recentCashLogs    = logs.cash.filter((l) => recentDates.includes(l.date));
    const recentOnlineLogs  = logs.online.filter((l) => recentDates.includes(l.date));
    const recentRefundLogs  = (logs.refunds || []).filter((l) => recentDates.includes(l.date));
    const recentExpenseLogs = (logs.expenses || []).filter(
      (l) => recentDates.includes(l.date) && l.expense_type === "transaction"
    );

    const allRecentLogs = [
      ...recentCashLogs, ...recentOnlineLogs, ...recentRefundLogs, ...recentExpenseLogs,
    ].sort((a, b) => new Date(`${b.date} ${b.time || "00:00"}`) - new Date(`${a.date} ${a.time || "00:00"}`));

    if (cashTotal)   cashTotal.textContent   = "₹" + totals.cash;
    if (onlineTotal) onlineTotal.textContent = "₹" + totals.online;
    if (refundTotal) refundTotal.textContent = "₹" + (totals.refunds || 0);

    const expenseElement = document.getElementById("today-expense");
    if (expenseElement) expenseElement.textContent = "₹" + (totals.expenses || 0);

    if (totalRevenue) totalRevenue.textContent = "₹" + (totals.cash + totals.online - (totals.refunds || 0));

    if (allRecentLogs.length === 0) {
      // Bypasses renderEnhancedLogs' render cache, so invalidate it — a later
      // identical render would otherwise be skipped and leave this on screen.
      transactionLog._lastHTML = null;
      transactionLog.innerHTML =
        '<div class="empty-state" style="padding:2rem;"><i class="fas fa-receipt fa-3x"></i><p>No transactions in the past 3 days</p></div>';
      return;
    }

    const logsByDate = {};
    allRecentLogs.forEach((l) => { (logsByDate[l.date] = logsByDate[l.date] || []).push(l); });

    function formatDate(ds) {
      // DD/MM/YYYY consistently. The recent-expenses panel previously
      // emitted en-US weekday/month-name format ("Wednesday, May 13"),
      // which is ambiguous to Indian operators and inconsistent with
      // the rest of the panel.
      return _fmtDateIN(ds);
    }

    let logsHTML = "";
    Object.keys(logsByDate).sort((a, b) => new Date(b) - new Date(a)).forEach((date) => {
      let label = formatDate(date);
      if (date === todayStr)     label = "Today (" + label + ")";
      else if (date === yesterdayStr) label = "Yesterday (" + label + ")";
      logsHTML += `<div class="log-date-header">${label}</div>`;

      logsByDate[date].forEach((log) => {
        if (recentExpenseLogs.includes(log)) {
          const catDisplay = (log.category || "others").charAt(0).toUpperCase() +
            (log.category || "others").slice(1).replace(/_/g, " ");
          const photoIcon = log.invoice_photo_url
            ? `<a href="${log.invoice_photo_url}" target="_blank" title="View Invoice" style="margin-left:6px;color:var(--primary);"><i class="fas fa-file-image"></i></a>`
            : "";
          const gstBadge = log.has_gst
            ? `<span style="font-size:0.72rem;background:#e8f5e9;color:#2e7d32;border-radius:4px;padding:1px 5px;margin-left:4px;">GST ₹${log.gst_amount || 0}</span>`
            : "";
          // Split badge: this row is the cash (counter) leg of a split.
          // The matching UPI part is recorded as a report expense (it
          // doesn't appear in this daily panel by design).
          const splitBadge = log.split_group_id
            ? `<span style="font-size:0.72rem;background:#fff3e0;color:#b45309;border-radius:4px;padding:1px 5px;margin-left:4px;" title="Part of a split payment — UPI portion is a report expense">SPLIT · ₹${log.split_total || log.amount} total</span>`
            : "";
          logsHTML += `
            <div class="log-item transaction-expense">
              <div class="log-details">
                <div class="log-title">${log.description}<span class="expense-category-badge">${catDisplay}</span>${gstBadge}${splitBadge}${photoIcon}</div>
                <div class="log-subtitle">Expense (${log.payment_method}) at ${log.time || "N/A"}</div>
              </div>
              <div class="log-amount" style="color:var(--danger);">₹${log.amount}</div>
            </div>`;
        } else {
          const isRefund = recentRefundLogs.includes(log);
          const type = recentCashLogs.includes(log) ? "Cash Payment" :
                       recentOnlineLogs.includes(log) ? "Online Payment" : "Refund";
          const color = isRefund ? 'style="color:var(--danger)"' : "";
          const shiftInfo = log.room_shifted
            ? `<span class="room-shifted-badge">Shifted: ${log.old_room}→${log.room}</span>` : "";
          logsHTML += `
            <div class="log-item">
              <div class="log-details">
                <div class="log-title">Room ${log.room} - ${log.name}${shiftInfo}</div>
                <div class="log-subtitle">${type} at ${log.time || "N/A"}</div>
              </div>
              <div class="log-amount" ${color}>₹${log.amount}</div>
            </div>`;
        }
      });
    });

    transactionLog._lastHTML = null;   // bypasses the render cache
    transactionLog.innerHTML = logsHTML;
  };
}

// ─── Stats ────────────────────────────────────────────────────────────────────
function updateStatsWithExpenses(originalUpdateStats) {
  return function () {
    originalUpdateStats();
    const today = new Date().toISOString().split("T")[0];
    const todayExpLogs = (logs.expenses || []).filter((l) => l.date === today && l.expense_type === "transaction");
    const cashExp   = todayExpLogs.filter((l) => l.payment_method === "cash").reduce((s, l) => s + l.amount, 0);
    const onlineExp = todayExpLogs.filter((l) => l.payment_method !== "cash").reduce((s, l) => s + l.amount, 0);
    const total     = cashExp + onlineExp;

    const expEl = document.getElementById("today-expense");
    if (expEl) expEl.textContent = "₹" + total;

    const cashEl = document.getElementById("today-cash");
    if (cashEl) cashEl.textContent = "₹" + ((parseInt(cashEl.textContent.replace("₹", "")) || 0) - cashExp);

    const onlineEl = document.getElementById("today-online");
    if (onlineEl) onlineEl.textContent = "₹" + ((parseInt(onlineEl.textContent.replace("₹", "")) || 0) - onlineExp);

    const revEl = document.getElementById("today-revenue");
    if (revEl) revEl.textContent = "₹" + ((parseInt(revEl.textContent.replace("₹", "")) || 0) - total);
  };
}

// ─── Report generation ────────────────────────────────────────────────────────
function updateReportGeneration(originalGenerateReport) {
  return async function () {
    const startDate = document.getElementById("start-date")?.value;
    const endDate   = document.getElementById("end-date")?.value;
    const reportContent = document.getElementById("report-content");

    if (!startDate || !endDate) { showNotification("Please select both start and end dates", "error"); return; }
    if (!reportContent) return;
    if (new Date(startDate) > new Date(endDate)) { showNotification("Start date must be before end date", "error"); return; }

    const loadingIndicator = reportContent.querySelector(".loading-indicator");
    const emptyState = reportContent.querySelector(".empty-state");
    if (emptyState) emptyState.classList.add("hidden");
    if (loadingIndicator) loadingIndicator.classList.remove("hidden");

    try {
      const response = await apiFetch("/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ start_date: startDate, end_date: endDate }),
      });
      if (!response.ok) throw new Error(`Server error: ${response.status}`);
      const data = await response.json();
      if (data.success) {
        _lastReportData = data;                 // store for CSV download
        renderReportDataWithExpenses(data);
        // Show download button once data is loaded
        const dlBtn = document.getElementById("download-report-csv-btn");
        if (dlBtn) dlBtn.style.display = "inline-flex";
      } else {
        showNotification(data.message || "Error generating report", "error");
      }
    } catch (error) {
      console.error("Report error:", error);
      showNotification(`Error: ${error.message}`, "error");
    } finally {
      if (loadingIndicator) loadingIndicator.classList.add("hidden");
    }
  };
}

// ─── Report render ────────────────────────────────────────────────────────────
function renderReportDataWithExpenses(data) {
  const reportContent = document.getElementById("report-content");
  if (!reportContent) return;

  const startDate = new Date(document.getElementById("start-date").value);
  const endDate   = new Date(document.getElementById("end-date").value);
  const fmt = (d) => isNaN(d.getTime()) ? ""
    : `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${d.getFullYear()}`;
  const range = fmt(startDate) === fmt(endDate) ? fmt(startDate) : `${fmt(startDate)} to ${fmt(endDate)}`;

  let html = `
    <div class="summary-card">
      <div class="summary-title">Revenue Report (${range})</div>
      <div class="summary-row"><div class="summary-label">Cash Payments</div><div class="summary-value">₹${data.cash_total}</div></div>
      <div class="summary-row"><div class="summary-label">Online Payments</div><div class="summary-value">₹${data.online_total}</div></div>
      <div class="summary-row"><div class="summary-label">Add-ons &amp; Services</div><div class="summary-value">₹${data.addon_total}</div></div>
      <div class="summary-row"><div class="summary-label">Refunds</div><div class="summary-value">₹${data.refund_total}</div></div>
      <div class="summary-row"><div class="summary-label">Daily Expenses</div><div class="summary-value" style="color:var(--danger);">₹${data.transaction_expense_total || 0}</div></div>
      <div class="summary-row"><div class="summary-label">Report Expenses</div><div class="summary-value" style="color:var(--danger);">₹${data.report_expense_total || 0}</div></div>
      <div class="summary-row total-row"><div class="summary-label">Total Net Revenue</div><div class="summary-value">₹${data.total_revenue}</div></div>
    </div>
    <div class="summary-card">
      <div class="summary-title">Expense Summary</div>
      <div class="summary-row"><div class="summary-label">Total Expenses</div><div class="summary-value" style="color:var(--danger);">₹${data.expense_total || 0}</div></div>
      <div class="summary-row"><div class="summary-label">Daily Operations</div><div class="summary-value">₹${data.transaction_expense_total || 0}</div></div>
      <div class="summary-row"><div class="summary-label">Report-Only</div><div class="summary-value">₹${data.report_expense_total || 0}</div></div>
    </div>
    <div class="summary-card">
      <div class="summary-title">Occupancy Statistics</div>
      <div class="summary-row"><div class="summary-label">Total Check-ins</div><div class="summary-value">${data.checkins}</div></div>
      <div class="summary-row"><div class="summary-label">Total Renewals</div><div class="summary-value">${data.renewals || 0}</div></div>
    </div>`;

  // Expenses section
  if (data.expense_logs && data.expense_logs.length > 0) {
    html += `<div class="logs-container" style="margin-top:1.5rem;"><h3 style="margin-bottom:1rem">Expenses</h3><div>`;

    const byCategory = {};
    data.expense_logs.forEach((e) => {
      const cat = e.category || "others";
      byCategory[cat] = byCategory[cat] || { count: 0, total: 0 };
      byCategory[cat].count++;
      byCategory[cat].total += e.amount;
    });
    html += `<div class="expense-categories-summary">`;
    Object.entries(byCategory).forEach(([cat, d]) => {
            html += `<div class="expense-category-item"><div class="expense-category-name">${cat} (${d.count})</div><div class="expense-category-amount">₹${d.total}</div></div>`;
    });
    html += `</div>`;

    data.expense_logs.forEach((log) => {
      const catDisplay = (log.category || "others").charAt(0).toUpperCase() +
        (log.category || "others").slice(1).replace(/_/g, " ");
      const typeClass = log.expense_type === "transaction" ? "transaction-expense" : "report-expense";
      const typeLabel = log.expense_type === "transaction" ? "Daily" : "Report";

      const gstDetail = log.has_gst
        ? `<div style="font-size:0.78rem;color:var(--text-muted);">Vendor: ${log.vendor_name || "-"} | Taxable: ₹${log.taxable_amount || 0} | GST ${log.gst_rate || 0}%: ₹${log.gst_amount || 0}${log.vendor_gstin ? " | GSTIN: " + log.vendor_gstin : ""}</div>`
        : "";
      const invoiceDetail = log.has_bill && log.invoice_number
        ? `<div style="font-size:0.78rem;color:var(--text-muted);">Invoice: ${log.invoice_number}${log.invoice_date ? " | Date: " + _fmtDateIN(log.invoice_date) : ""}</div>`
        : "";
      const photoLink = log.invoice_photo_url
        ? `<a href="${log.invoice_photo_url}" target="_blank" style="font-size:0.78rem;color:var(--primary);margin-left:6px;"><i class="fas fa-file-image"></i> View Invoice</a>`
        : "";
      const paidToLine = log.paid_to
        ? `<div style="font-size:0.78rem;color:var(--text-muted);">Paid to: ${log.paid_to}</div>`
        : "";

      let commDetail = "";
      if (log.category === "booking_commission") {
        const payStatus  = log.commission_payment_status || "pending";
        const statusColor = payStatus === "paid" ? "var(--success,#28a745)" : "var(--warning,#ffc107)";
        commDetail = `<div style="font-size:0.78rem;color:var(--text-muted);margin-top:4px;">
          Platform: ${log.commission_platform || "-"} | Commission: ₹${log.commission_amount || 0} | GST: ₹${log.commission_gst || 0} |
          Invoice: ${log.commission_invoice_number || "-"} |
          <strong style="color:${statusColor}">${payStatus.charAt(0).toUpperCase() + payStatus.slice(1)}</strong>
        </div>`;
      }

      html += `
        <div class="log-item ${typeClass}">
          <div class="log-details">
            <div class="log-title">
              ${log.description}
              <span class="expense-category-badge">${catDisplay}</span>
              <span class="expense-type-badge ${log.payment_method}">${log.payment_method}</span>
              <span class="expense-indicator ${log.expense_type}">${typeLabel}</span>
              ${photoLink}
            </div>
            <div class="log-subtitle">Expense on ${_fmtDateIN(log.date)} at ${log.time || "N/A"}</div>
            ${paidToLine}${invoiceDetail}${gstDetail}${commDetail}
          </div>
          <div class="log-amount" style="color:var(--danger);">₹${log.amount}</div>
        </div>`;
    });

    html += `</div></div>`;
  } else {
    html += `<div class="logs-container" style="margin-top:1.5rem;">
      <h3 style="margin-bottom:1rem">Expenses</h3>
      <div class="empty-state expenses" style="padding:1.5rem;">
        <i class="fas fa-file-invoice-dollar fa-3x"></i><p>No expenses in this period</p>
      </div></div>`;
  }

  // Cash payments
  html += `<div class="logs-container" style="margin-top:1.5rem;"><h3 style="margin-bottom:1rem">Cash Payments</h3><div>`;
  if (!data.cash_logs || data.cash_logs.length === 0) {
    html += '<div class="log-item">No cash payments in this period</div>';
  } else {
    data.cash_logs.forEach((log) => {
      html += `<div class="log-item"><div class="log-details">
        <div class="log-title">Room ${log.room} - ${log.name} ${log.item ? `(${log.item})` : ""}</div>
        <div class="log-subtitle">Cash on ${_fmtDateIN(log.date)} at ${log.time || "N/A"}</div>
      </div><div class="log-amount">₹${log.amount}</div></div>`;
    });
  }
  html += `</div></div>`;

  // Online payments
  html += `<div class="logs-container" style="margin-top:1.5rem;"><h3 style="margin-bottom:1rem">Online Payments</h3><div>`;
  if (!data.online_logs || data.online_logs.length === 0) {
    html += '<div class="log-item">No online payments in this period</div>';
  } else {
    data.online_logs.forEach((log) => {
      html += `<div class="log-item"><div class="log-details">
        <div class="log-title">Room ${log.room} - ${log.name} ${log.item ? `(${log.item})` : ""}</div>
        <div class="log-subtitle">Online on ${_fmtDateIN(log.date)} at ${log.time || "N/A"}</div>
      </div><div class="log-amount">₹${log.amount}</div></div>`;
    });
  }
  html += `</div></div>`;

  reportContent.innerHTML = html;
}

// ─── Report CSV download ──────────────────────────────────────────────────────
let _lastReportData = null;   // store last fetched report for download

function _escCsv(val) {
  if (val === null || val === undefined) return "";
  const s = String(val);
  return s.includes(",") || s.includes('"') || s.includes("\n")
    ? `"${s.replace(/"/g, '""')}"` : s;
}

function downloadReportCsv() {
  if (!_lastReportData) { showNotification("Generate a report first", "error"); return; }
  const d = _lastReportData;

  const rows = [];

  // ── Expenses ──────────────────────────────────────────────────────────────
  rows.push(["--- EXPENSES ---"]);
  rows.push([
    "Date","Time","Type","Category","Description","Paid To",
    "Amount","Payment Method","Split Source","Split Total",
    "Invoice No","Invoice Date","Has GST","Vendor","GSTIN",
    "Taxable Amount","GST Rate %","GST Amount",
    "Invoice Photo URL",
    "Commission Platform","Commission Amount","Commission GST",
    "Comm Invoice No","Comm Invoice Date","Comm Payment Status",
  ]);
  (d.expense_logs || []).forEach((e) => {
    rows.push([
      e.date, e.time || "",
      e.expense_type === "transaction" ? "Daily" : "From Account",
      e.category || "",
      e.description || "",
      e.paid_to || "",
      e.amount || 0,
      e.payment_method || "",
      ({counter_cash:"Counter cash",home_cash:"Home cash",account:"Account"})[e.split_role] || (e.split_role || ""),
      e.split_total || "",
      e.invoice_number || "",
      e.invoice_date || "",
      e.has_gst ? "Yes" : "No",
      e.vendor_name || "",
      e.vendor_gstin || "",
      e.taxable_amount || "",
      e.gst_rate || "",
      e.gst_amount || "",
      e.invoice_photo_url || "",
      e.commission_platform || "",
      e.commission_amount || "",
      e.commission_gst || "",
      e.commission_invoice_number || "",
      e.commission_invoice_date || "",
      e.commission_payment_status || "",
    ]);
  });

  rows.push([]);

  // ── Cash payments ─────────────────────────────────────────────────────────
  rows.push(["--- CASH PAYMENTS ---"]);
  rows.push(["Date","Time","Room","Guest","Amount"]);
  (d.cash_logs || []).forEach((p) => {
    rows.push([p.date, p.time||"", p.room||"", p.name||"", p.amount||0]);
  });

  rows.push([]);

  // ── Online payments ───────────────────────────────────────────────────────
  rows.push(["--- ONLINE PAYMENTS ---"]);
  rows.push(["Date","Time","Room","Guest","Amount"]);
  (d.online_logs || []).forEach((p) => {
    rows.push([p.date, p.time||"", p.room||"", p.name||"", p.amount||0]);
  });

  rows.push([]);

  // ── Summary ───────────────────────────────────────────────────────────────
  rows.push(["--- SUMMARY ---"]);
  rows.push(["Item","Amount"]);
  rows.push(["Cash Total",       d.cash_total    || 0]);
  rows.push(["Online Total",     d.online_total  || 0]);
  rows.push(["Add-on Total",     d.addon_total   || 0]);
  rows.push(["Refund Total",     d.refund_total  || 0]);
  rows.push(["Daily Expenses",   d.transaction_expense_total || 0]);
  rows.push(["Account Expenses", d.report_expense_total      || 0]);
  rows.push(["Net Revenue",      d.total_revenue || 0]);

  const csv = rows.map((r) => r.map(_escCsv).join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });

  const startEl = document.getElementById("start-date");
  const endEl   = document.getElementById("end-date");
  const fname   = `expense_report_${startEl?.value || ""}__${endEl?.value || ""}.csv`;

  const url = URL.createObjectURL(blob);
  const a   = document.createElement("a");
  a.href = url; a.download = fname; a.click();
  URL.revokeObjectURL(url);
}

// ─── Boot ────────────────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", function () {
  if (typeof renderLogs     === "function") window.renderLogs     = updateRenderLogs(renderLogs);
  if (typeof updateStats    === "function") window.updateStats    = updateStatsWithExpenses(updateStats);
  if (typeof generateReport === "function") window.generateReport = updateReportGeneration(generateReport);
  initializeExpense();

  // Wire CSV download button
  const dlBtn = document.getElementById("download-report-csv-btn");
  if (dlBtn) dlBtn.addEventListener("click", downloadReportCsv);
});
