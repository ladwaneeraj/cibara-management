# Modern expenses (vendor-aware) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the existing Transactions-tab expense feature into a modern, vendor-aware flow — bill scanning, vendor name suggestions, vendor running tabs (pay-now/bill-later), easy GST with an ITC export, and recurring bills — reusing the already-deployed backend.

**Architecture:** The deployed branch `claude/loving-noether-b1ddo7` already ships the backend: `services/vendor_ledger_service.py`, `services/recurring_service.py`, and all `routes/recurring.py` endpoints, with Firestore rules + the `vendor_ledgers` index already live on UAT. This plan **reuses that backend**, **retires its rejected separate-workspace UI** (`static/expenses-pro.js/.css`), adds two thin endpoints (vendor-suggest, GST export), and folds every feature into the existing expense flow (`static/expense.js`, the `/add_expense` path, and the expense modal in `templates/index.html`).

**Tech Stack:** Flask (classic app, `routes/`, `services/`), Firestore (Admin SDK), vanilla JS classic UI (`static/*.js` via `apiFetch`), Jinja templates. Tests: pytest with `backend/tests/fakes/fake_firestore.py` + the legacy `tests/` suite.

**Spec:** `docs/superpowers/specs/2026-12-26-modern-expenses-design.md`

## Global Constraints

- **Never change money/tax calculation in preserved logic** (`config.py`, guest-invoice GST). This is the expense/purchase side only. (CLAUDE.md §2.)
- Writes from the classic UI go through `apiFetch` (X-Op-Id, refresh-retry, duplicate guard) — never raw `fetch` for a write.
- Firestore: single-field or already-indexed reads only; the one composite index (`vendor_ledgers` period+status) is already deployed. Add no new composite index.
- Escape every guest/vendor free-text value reaching `innerHTML` with `window.escHtml` (CLAUDE.md §6.2).
- Permissions reuse the existing map: reads gated `expense.view`, writes `expense.manage` (the reused endpoints already use `@requires_permission`).
- Sentence case in UI copy; responsive down to phone width; no layout shift as data loads.
- Base branch: `prod` (the live line; `main` is stale) + a merge of `claude/loving-noether-b1ddo7` for the services. Work in an isolated git worktree.

## Review Focus

- **Vendor name collision / dedup:** "Bisleri", "bisleri water", "Bisleri Water Supply" must resolve to one `vendor_key`; suggest ranks existing vendors first. (Task 2.)
- **Advance vs GST:** a part-payment books plain cash out (no ITC yet); GST/ITC is booked only when the month-end bill is attached. The GST block must not double-count on advance rows. (Tasks 3, 4.)
- **Optimistic insert rollback:** a save that the server rejects (409 duplicate, validation, offline) must roll the optimistic row back and restore the form, not leave a ghost row. (Task 8.)
- **GST export totals:** exported CGST+SGST+taxable must equal each row's stored `gst_amount`/`taxable_amount`; empty range → header-only file, not a 500. (Task 7.)
- **OCR off / bad file:** OCR disabled or a non-image must degrade to manual entry with a clear message, never a dead spinner. (Task 5.)

---

## Task 1: Worktree, base branch, docs

**Files:**
- Create: `docs/superpowers/specs/2026-12-26-modern-expenses-design.md` (move from scratchpad)
- Create: `docs/superpowers/plans/2026-12-26-modern-expenses.md` (this file)

- [ ] **Step 1:** Create an isolated worktree on a new branch off `origin/prod` (use the `superpowers:using-git-worktrees` skill at execution time), named `feat/modern-expenses`.
- [ ] **Step 2:** In the worktree, merge `origin/claude/loving-noether-b1ddo7` to bring in the reused services/routes/rules/indexes. Resolve trivial conflicts (branches diverge by ~1 commit).
- [ ] **Step 3:** Run the existing suites to confirm a green base: `cd backend && python -m pytest tests -q` and from repo root `python -m pytest tests -q`.
- [ ] **Step 4:** Add the design doc + this plan under `docs/superpowers/`. Commit.

**Verify:** both suites green; `services/vendor_ledger_service.py` and `routes/recurring.py` present on the branch.

---

## Task 2: Vendor suggest endpoint + "Paid to" autocomplete

**Files:**
- Modify: `routes/recurring.py` (add suggest endpoint near the vendor-ledger routes)
- Modify: `static/expense.js` (the `expense-paid-to` / vendor input wiring)
- Test: `backend/tests/test_recurring_vendor.py` (extend)

**Interfaces:**
- Produces: `GET /expenses/vendors/suggest?q=<str>&limit=<int>` → `{success, vendors:[{name, key, gstin, period_balance}]}`, ranked by `vendor_ledger_service.vendor_key()` match then recency. Reads existing `vendor_ledgers` (and distinct `paid_to` history if needed) — single-field reads only.
- Consumes: `vendor_ledger_service.vendor_key`, `list_ledgers`.

- [ ] **Step 1: Write the failing test** `test_vendor_suggest_dedups_and_ranks`: seed ledgers for "Bisleri Water Supply" and a plain expense `paid_to="bisleri water"`; `GET /expenses/vendors/suggest?q=bis` returns one vendor whose `key` matches and carries `gstin` + `period_balance`.
- [ ] **Step 2:** Run it; expect 404/route-missing fail.
- [ ] **Step 3:** Implement the endpoint in `routes/recurring.py` (`@requires_permission("expense.view")`).
- [ ] **Step 4:** Run; expect PASS.
- [ ] **Step 5:** Wire `static/expense.js`: debounced autocomplete under "Paid to"; selecting a vendor fills GSTIN and shows the running-balance hint; free typing still allowed (new vendor). Escape names with `escHtml`.
- [ ] **Step 6: Preview-verify** on the local demo server (`demo`, :8091): type "bis" → suggestion appears, selection fills GSTIN/hint, no layout shift.
- [ ] **Step 7: Commit.**

---

## Task 3: Integrated add-expense — advance/part-payment + GST + repeat

**Files:**
- Modify: `templates/index.html` (expense modal: advance toggle, repeat toggle — GST block already exists)
- Modify: `static/expense.js` (save orchestration)
- Modify: `routes/reports.py:/add_expense` only if needed for a `vendor_name`/`vendor_gstin` passthrough
- Test: `backend/tests/test_recurring_vendor.py` (extend)

**Interfaces:**
- Consumes: `POST /vendor_ledger/payment` (books expense + `link_payment`, already exists; takes `vendor_name, amount, date, category, payment_method, vendor_gstin, recurring_id`), `POST /recurring` (create template), `POST /add_expense` (normal expense).
- Behaviour decided: when **advance/part-payment** is ON → save calls `/vendor_ledger/payment` (GST block is hidden; ITC deferred to bill attach). When OFF → `/add_expense` with GST fields as today. When **repeat monthly** is ON → additionally `POST /recurring` with the template.

- [ ] **Step 1: Write the failing test** `test_advance_payment_links_to_ledger`: POST `/vendor_ledger/payment` twice for one vendor/period → ledger `balance` = sum, 2 linked expense ids, no `gst_amount` booked on the rows.
- [ ] **Step 2:** Run; confirm current behaviour (may already pass — if so, assert the GST-deferral explicitly and the no-double-count invariant).
- [ ] **Step 3:** Implement the save orchestration in `static/expense.js`; hide the GST block when advance is on; show the "adds to <vendor>'s tab" hint.
- [ ] **Step 4:** Run tests; PASS.
- [ ] **Step 5: Preview-verify:** advance toggle hides GST and routes to the ledger; normal save unchanged; repeat-monthly creates a template (`GET /recurring/list` shows it).
- [ ] **Step 6: Commit.**

---

## Task 4: Vendor running tab (drill-in) + attach bill

**Files:**
- Modify: `static/expense.js` (or a small `static/vendor-tab.js` included the same way — fold in to avoid a new "module" feel)
- Modify: `templates/index.html` (drill-in panel markup)

**Interfaces:**
- Consumes: `GET /vendor_ledgers?period=`, `GET /vendor_ledger/<id>`, `POST /vendor_ledger/<id>/close` (attach bill: takes `bill_number, bill_date, taxable/gst` per `apply_bill`), `reconcile_preview` surfaced via the detail.
- Entry points: from a vendor suggestion's balance hint and from an expense row whose vendor has an open ledger. **Not** a top-level nav item.

- [ ] **Step 1:** Build the drill-in: header (vendor, GSTIN, period balance), the period's linked payments, and an **Attach bill** action → confirm against `reconcile_preview` (shows over/under vs paid), then `close` books the GST and sets status.
- [ ] **Step 2: Preview-verify** the Bisleri scenario end to end: 3 part-payments → tab shows ₹ balance → attach bill reconciles and books ITC; skeleton while the detail loads; empty state when a vendor has no open period.
- [ ] **Step 3: Commit.**

---

## Task 5: OCR capture UI rebuild

**Files:**
- Modify: `static/expense.js` (OCR capture/scan UI), `templates/index.html` (capture card markup), `static/expense.css` or existing styles (skeleton)

**Interfaces:**
- Consumes (unchanged): `GET /ocr/status`, `POST /ocr/expense_invoice` (multipart `file`, returns a suggested-fields dict with `success`/`reason`).

- [ ] **Step 1:** Rebuild the capture UX: scan/drop card, a real scanning skeleton, extracted fields shown as editable chips before save, auto-fills vendor (→ runs suggest/dedup), amount, GST. Graceful disable when `/ocr/status` is off; clear message on bad file / `reason`.
- [ ] **Step 2: Preview-verify:** disabled-OCR path shows manual entry (no dead spinner); a sample image fills editable fields; failure shows a message. (Live Gemini needs real creds — verify the states with status off and a stubbed/sample where possible.)
- [ ] **Step 3: Commit.**

---

## Task 6: Recurring bills — due surface + pay in a tap

**Files:**
- Modify: `static/expense.js`, `templates/index.html` (a "due now / due soon" strip in the expense area)

**Interfaces:**
- Consumes: `GET /recurring/list` (carries `due_state` from `recurring_service.due_state`), `POST /recurring/<id>/pay` (books the expense + advances the template).
- Behaviour decided: **draft-to-confirm** — a due item pre-fills the expense form for a one-tap confirm; never auto-posts.

- [ ] **Step 1:** Render due/soon items with their next-due; "Pay" pre-fills and books via `/recurring/<id>/pay`; the item then advances (disappears from "due now").
- [ ] **Step 2: Preview-verify:** a seeded due template appears, pays in a tap, advances; empty state when nothing is due.
- [ ] **Step 3: Commit.**

---

## Task 7: GST purchase register / ITC export

**Files:**
- Create endpoint in `routes/reports.py`: `GET /expenses/gst_export?from=&to=`
- Test: `backend/tests/test_gst_export.py`

**Interfaces:**
- Produces: a CSV download (`text/csv`, `Content-Disposition: attachment`) of inward supplies over the range: date, vendor, GSTIN, taxable_amount, gst_rate, cgst, sgst, total, bill_number. Rows from the existing expense browse (GST-bearing only). CSV via stdlib `csv` (no new dependency).

- [ ] **Step 1: Write the failing test** `test_gst_export_totals_match`: seed 2 GST expenses + 1 non-GST; export the range; assert only the 2 GST rows, CGST+SGST == stored `gst_amount` per row, and an empty range yields header-only (not 500).
- [ ] **Step 2:** Run; expect route-missing fail.
- [ ] **Step 3:** Implement the endpoint (`@requires_permission("expense.view")`), reusing the existing expense-range read; split `gst_amount` into equal CGST/SGST (KA-29 intra-state — matches the app's convention).
- [ ] **Step 4:** Run; PASS. Add a small assert-based self-check that totals reconcile.
- [ ] **Step 5:** Add an **Export** button under Reports/Expenses; preview-verify the download.
- [ ] **Step 6: Commit.**

---

## Task 8: Retire workspace + UX polish pass

**Files:**
- Delete: `static/expenses-pro.js`, `static/expenses-pro.css`; remove their `<script>`/`<link>` + nav wiring in `templates/index.html`
- Modify: `static/expense.js`, expense styles (polish)

- [ ] **Step 1:** Remove the rejected separate-workspace UI and any route/redirect that only served it (keep the reused backend endpoints — they're now used by the integrated flow). Bump the service-worker cache version (`static/sw.js`) so no browser keeps the old assets.
- [ ] **Step 2:** Polish pass across the expense screens: skeleton loaders on every async list/panel; optimistic insert with rollback on error (reuse the duplicate-guard protocol); reserved space so nothing shifts; responsive at phone width; empty states with a next action; short interruptible transitions.
- [ ] **Step 3:** Classic-UI lint (`no-undef` is a hard error — CLAUDE.md §6.1) and both pytest suites.
- [ ] **Step 4: Preview-verify** the whole flow on phone + desktop widths; confirm no layout shift and clean empty/loading states.
- [ ] **Step 5: Commit.**

---

## Final: whole-branch review

- [ ] Run `/code-review` (or the chosen reviewer) over the branch; address correctness findings.
- [ ] Deploy to UAT (`lodge-management-uat`, `--project cibara-dev`) and smoke-test the Bisleri scenario end to end.

## Notes left to the builder

- Exact source for vendor suggestions (ledgers-only vs ledgers + distinct `paid_to`) — pick the single-field/indexed option that covers the common case; don't add a composite index.
- Whether the vendor tab lives inside `expense.js` or a small same-pattern `vendor-tab.js` — fold in unless `expense.js` is already unwieldy.
- Audit the two reused services/endpoints for fit with the integrated flow before relying on them (they were written for the rejected workspace framing).
- CSV is the default export; switch to xlsx only if an existing export helper is found to match.
