"""
Vendor consolidated-bill ledger invariants that the integrated add-expense
"part-payment" flow depends on (Review Focus: advance vs GST).

Exercised against the in-memory Firestore fake. link_payment itself is reused
code; these are characterization tests that pin the behaviour the UI relies on
so a later change can't silently break it.
"""
from __future__ import annotations

from tests.conftest import DB
from services import vendor_ledger_service as V


def _clean():
    V.init(DB)
    for p in [p for p in list(DB._store.docs) if p.startswith("vendor_ledgers/")]:
        del DB._store.docs[p]


def test_part_payments_accumulate_on_one_open_ledger_without_itc():
    _clean()
    V.link_payment(vendor_name="Bisleri Water Supply", period="2026-12",
                   category="others", expense_id="e1", amount=1200,
                   date_str="2026-12-03", method="cash",
                   vendor_gstin="29ABCDE1234F1Z5")
    led = V.link_payment(vendor_name="Bisleri Water Supply", period="2026-12",
                         category="others", expense_id="e2", amount=1200,
                         date_str="2026-12-11", method="upi")

    assert led["paid_total"] == 2400                 # running total across pays
    assert led["status"] == V.STATUS_OPEN            # bill not in → no ITC yet
    assert (led["gst_amount"], led["taxable_amount"]) == (0.0, 0.0)
    assert [p["expense_id"] for p in led["payments"]] == ["e1", "e2"]
    # one ledger doc for the vendor+period, not one per payment
    assert sum(1 for p in DB._store.docs
               if p.startswith("vendor_ledgers/")) == 1
