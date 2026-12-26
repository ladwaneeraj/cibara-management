# Design — Modern expenses (vendor-aware) for Cibara ERP

Date: 2026-12-26
Status: **DRAFT — awaiting owner approval**
Author: Claude (with Neeraj)

---

## 1. Intent & why

Recording expenses today works but is clumsy, and three real-world situations
have no clean home:

- **The Bisleri case.** A vendor is paid 3–4 times a month (cash/UPI) and sends
  **one consolidated bill at month-end**. Today each payment is a loose expense
  row; there is no running tab and no way to tie the single bill back to those
  payments — so GST/ITC and reconciliation are guesswork.
- **GST is fiddly.** Taxable value / rate / GSTIN can be captured, but it is not
  easy, and there is no clean **purchase register / ITC export** to hand the CA
  at filing time.
- **Names drift.** "Paid to" is free text, so the same vendor is entered as
  "Bisleri", "bisleri water", "Bisleri Water Supply" — which also makes any
  vendor-level view impossible.

Plus two quality asks: a **better OCR capture UI** (scan the bill → auto-fill),
and **recurring bills** (rent, subscriptions) that reappear and are confirmed in
a tap.

The owner was explicit: **not a new parallel module or a bolt-on button** — the
existing expense feature (Transactions tab) should itself become modern and
faster, with real UX polish.

### The spine
Make **"paid to" a saved vendor** (name + GSTIN + running balance). That single
change powers the running tab, name suggestions, recurring, and the GST export.
Everything else hangs off it.

## 2. Goals

- One expense-entry flow where **scanning a bill or picking a saved vendor
  auto-fills** vendor, amount, GST.
- **Vendor running tab**: see what's been paid to a vendor this month and the
  balance awaiting a bill; attach the month-end bill **once** to reconcile those
  payments and book the GST.
- **Name suggestions / dedup** on the payee, so one vendor = one name.
- **Easy GST** on a bill (taxable, rate chips, live GST/ITC, GSTIN from vendor)
  and a **purchase-register / ITC export** for filing.
- **Recurring bills**: set once; they surface when due and post in a tap.
- **Modern UX throughout**: skeleton loaders, optimistic UI, no layout shift,
  responsive, friendly empty states, smooth transitions.

## 3. Non-goals

- **No change to any money/tax calculation** in the preserved logic
  (`config.py`, bill/GST on the *guest invoice* side). This is the *purchase/
  expense* side only. (CLAUDE.md §2.)
- **No e-filing / GST portal integration.** "Easy filing" = a clean export the
  CA uses, not automated return submission. *(My call — see §9 for the one place
  this could expand; flag if you meant more.)*
- **No separate "Expenses workspace" screen or new top-nav module.** The vendor
  tab is a drill-in from the expense/vendor, inside the existing feature.
- **Staff advances unchanged.** The existing `staff_advance` category →
  staff-ledger flow stays as-is; "advance payments" here means **vendor**
  advances (pay now, bill later).
- No new accounting concepts beyond vendor ledger + recurring.

## 4. Anti-goals (failure even if it "works")

- A second place to add expenses, competing with the current one. One flow.
- Vendor/GST capture that is *more* steps than today. It must be fewer.
- A redesign that shifts layout as data loads (the thing that made the owner say
  "I see no changes" — jank and unclear state).

## 5. Constraints

- Classic Jinja UI (`static/*.js`, `templates/index.html`); the React SPA is
  gone. Writes go through `apiFetch` (X-Op-Id, refresh-retry, duplicate guard).
- Single Cloud Run instance; in-memory rate limits/revocation. One worker.
- Firestore single-field or already-indexed queries only (CLAUDE.md §4). The
  one composite index needed (`vendor_ledgers`: period+status) **is already
  deployed to UAT**.
- Must work on shared front-desk PCs **and** phones/tablets (responsive).
- Permissions reuse the existing map (`services/permissions.py`).

## 6. Approaches considered

**A. Build everything fresh.** New services + new UI. — Rejected: wasteful; the
ledger/recurring logic already exists and is sound.

**B. Reuse existing backend, replace the UI (recommended).** The deployed branch
already shipped `services/vendor_ledger_service.py` and
`services/recurring_service.py` — vendor-key slugify (= name dedup),
`link_payment`, `reconcile_preview`, `apply_bill`, recurring due-dates, etc. —
**and their Firestore rules + index are already live on UAT**. What the owner
rejected was the *packaging*: a separate `static/expenses-pro.js` workspace. So:
**keep the backend, delete the separate workspace UI, and integrate the features
into the existing expense flow** (`static/expense.js` + the Transactions-tab
expense modal), adding only the thin bits that are missing (vendor-suggest
endpoint, GST purchase-register export, OCR capture polish).

**C. Minimal — extend only `expense_service`.** Add a vendor field + a report.
— Rejected: re-implements the ledger/reconcile/recurring logic that already
exists; more code, not less.

**Chosen: B.** Laziest *and* most complete — most of the hard backend is done and
deployed; the work is the integrated UX, which is exactly what was missing.
Before building, the builder audits the two reused services for fit with the
integrated flow (they were written for the rejected "workspace" framing) and
adapts rather than rewrites.

## 7. What gets built (decided)

### 7.1 Vendor as the spine
- `vendor_ledger_service.vendor_key()` already slugifies names → the dedup key.
- Add a lightweight **vendor directory** read: list known vendors (name, key,
  GSTIN, this-month balance) for autocomplete. Source it from existing ledgers +
  distinct `paid_to` history; no new heavy collection if avoidable. *(Builder's
  call on exact source; must be a single-field/indexed read.)*
- New endpoint: `GET /expenses/vendors/suggest?q=` → ranked matches. Used by the
  "Paid to" autocomplete. Selecting one fills GSTIN and shows running balance.

### 7.2 Add-expense flow (integrated, in the existing modal/flow)
As mocked: scan card → vendor autocomplete (with running-balance hint) → amount
→ paid-by → **advance/part-payment** toggle (adds to the vendor's running tab via
`link_payment`) → **GST** block (taxable, rate chips 5/12/18, live GST = ITC,
GSTIN from vendor) → **repeat monthly** toggle (creates a `recurring` template).
No new separate button; this upgrades the current add-expense path.

### 7.3 Vendor running tab (drill-in, the Bisleri case)
From a vendor (or an expense row's vendor), open the tab: header with GSTIN +
**running balance / payments awaiting a bill**, the month's payments, and
**Attach bill** → `reconcile_preview` then `apply_bill` books the GST and closes
the period. Not a top-level nav item.

### 7.4 Recurring bills
`recurring_service` already computes due dates and `advance_after_payment`. UI:
a **"due now / due soon"** surface in the expense area; each due item posts in a
tap (pre-filled from the template; it becomes a normal expense and the template
advances). **Draft-to-confirm, never auto-post.** *(My call — safer for money.)*

### 7.5 Easy GST + purchase register / ITC export
Expense GST fields already exist (`taxable_amount`, `gst_amount`, `gst_rate`).
Add a **purchase-register export** (CSV/Excel) over a date range: date, vendor,
GSTIN, taxable, rate, CGST/SGST, total, bill no. — the inward-supply / ITC view
the CA needs. Lives under Reports/Expenses, reusing the existing expense browse.

### 7.6 OCR capture UI
Backend `/ocr/expense_invoice` + `/ocr/status` unchanged. Rebuild only the
**capture UX**: a clear scan/drop card, a real **scanning skeleton**, extracted
fields shown as editable chips before save, and graceful disable when OCR is off.

### 7.7 UX quality bar (applies to all of the above)
Skeleton loaders on every async list/panel; optimistic insert on save (rollback
on error, reusing the duplicate-guard protocol); **reserved space so nothing
shifts** as data arrives; responsive down to phone width; empty states with a
next action; short, interruptible transitions. Use `window.escHtml` for any
vendor/free-text value reaching `innerHTML` (CLAUDE.md §6.2).

## 8. Permissions, data, safety (decided)

- Reuse `expense.view` / `expense` manage perms; vendor tab + export gated the
  same as expenses today. Admin-only stays admin-only. *(My call.)*
- Firestore: `recurring_expenses`, `vendor_ledgers` collections + rules + the
  period+status index — **already deployed to UAT**. No money/tax record is ever
  touched by a migration (CLAUDE.md §6.5).
- Parity/tests: the reused services ship with `tests/test_recurring_vendor.py`;
  the builder extends it for the integrated endpoints (vendor-suggest, export,
  reconcile path) and adds a small self-check on the GST-export totals.
- Retire `static/expenses-pro.js` / `expenses-pro.css` and the separate-workspace
  wiring; fold their needed calls into the existing flow.

## 9. Left to the builder

- Exact source for the vendor directory (ledgers + distinct `paid_to`, or a tiny
  `vendors` doc kept in sync) — single-field/indexed reads only.
- Where the "due recurring" surface sits inside the expense area, and the export
  button's home under Reports/Expenses.
- Audit the two reused services against the integrated flow and adapt (they were
  written for the rejected workspace framing).
- Export format detail (CSV vs xlsx) — match whatever the existing GSTR/report
  exports use.

**One thing that could expand (confirm):** §3 assumes "easy filing" = a clean
purchase-register/ITC **export** for the CA, not GST-portal e-filing or
GSTR-2B reconciliation. If you meant more than an export, say so — it changes
the size materially.

## 10. Build order (agreed)

1. Vendor spine + name suggestions + integrated add-expense flow (kills the
   Bisleri + naming pain).
2. Vendor running tab + attach/reconcile bill.
3. OCR capture UI.
4. Recurring bills surface.
5. GST purchase-register / ITC export.

Each step: facade/endpoint → test → screen, verified in the local/UAT preview.
