"""
Unit tests for the recurring-expense scheduler and the vendor consolidated-bill
reconciliation logic (routes/recurring.py + the two new services).

Pure logic only — no Firestore round trips — so they run under the shared
firebase stubs in conftest.py. Importing routes.recurring also proves the new
blueprint and all its imports resolve (a smoke test for app wiring).
"""
from datetime import date

import services.recurring_service as R
import services.vendor_ledger_service as V


def test_routes_import():
    # Proves the blueprint module imports (config + services wiring intact).
    import routes.recurring as RR
    assert RR.recurring_bp.name == "recurring"


def test_compute_next_due_monthly():
    assert R.compute_next_due("monthly", day_of_month=5, after=date(2026, 12, 18)) == "2027-01-05"
    assert R.compute_next_due("monthly", day_of_month=25, after=date(2026, 12, 18)) == "2026-12-25"
    # 31st clamps to the last day of a short month.
    assert R.compute_next_due("monthly", day_of_month=31, after=date(2027, 2, 1)) == "2027-02-28"


def test_compute_next_due_weekly():
    # 18 Dec 2026 is a Friday (weekday 4).
    assert R.compute_next_due("weekly", weekday=0, after=date(2026, 12, 18)) == "2026-12-21"
    assert R.compute_next_due("weekly", weekday=4, after=date(2026, 12, 18)) == "2026-12-18"


def test_compute_next_due_stepped():
    assert R.compute_next_due("quarterly", day_of_month=10, anchor="2026-01-10",
                              after=date(2026, 12, 18)) == "2027-01-10"
    assert R.compute_next_due("yearly", day_of_month=1, anchor="2026-04-01",
                              after=date(2026, 12, 18)) == "2027-04-01"


def test_due_state():
    t = date(2026, 12, 18)
    assert R.due_state("2026-12-10", today=t)["state"] == "overdue"
    assert R.due_state("2026-12-18", today=t)["state"] == "due_today"
    assert R.due_state("2026-12-20", today=t)["state"] == "due_soon"
    assert R.due_state("2027-01-30", today=t)["state"] == "upcoming"


def test_vendor_key_and_period():
    assert V.vendor_key("  AquaPure Water Co. ") == "aquapure-water-co"
    assert V.period_of("2026-12-18") == "2026-12"


def test_suggest_vendors_matches_dedups_and_ranks():
    ledgers = [
        {"vendor_name": "Bisleri Water Supply", "vendor_gstin": "29ABCDE1234F1Z5",
         "period": "2026-12", "paid_total": 3600, "status": "open"},
        {"vendor_name": "Bisleri Water Supply", "vendor_gstin": "29ABCDE1234F1Z5",
         "period": "2026-11", "paid_total": 1200, "status": "closed"},
        {"vendor_name": "AquaPure", "vendor_gstin": "",
         "period": "2026-12", "paid_total": 500, "status": "open"},
    ]
    out = V.suggest_vendors(ledgers, "bis")
    assert len(out) == 1                       # one vendor, two periods collapsed
    assert out[0]["key"] == "bisleri-water-supply"
    assert out[0]["name"] == "Bisleri Water Supply"
    assert out[0]["gstin"] == "29ABCDE1234F1Z5"
    assert out[0]["period_balance"] == 3600    # the open period's running balance

    # empty query lists recent vendors (for the "show known vendors" affordance)
    everyone = V.suggest_vendors(ledgers, "")
    assert {v["key"] for v in everyone} == {"bisleri-water-supply", "aquapure"}


def test_reconcile_preview():
    short = V.reconcile_preview({"paid_total": 900}, 1000)
    assert (short["shortfall"], short["credit"], short["difference"]) == (100, 0, 100)
    credit = V.reconcile_preview({"paid_total": 1200}, 1000)
    assert (credit["shortfall"], credit["credit"], credit["difference"]) == (0, 200, -200)
    even = V.reconcile_preview({"paid_total": 1000}, 1000)
    assert even["balanced"] is True and even["difference"] == 0
