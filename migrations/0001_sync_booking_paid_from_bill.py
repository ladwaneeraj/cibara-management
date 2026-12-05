"""
Backfill: sync each checked-in booking's paid_amount / balance from its
finalized bill, so guests who paid at checkout stop showing "Unpaid" on the
Bookings "Checked In" list (#4).

Why this is needed: payments/checkouts done at the room never wrote back to the
booking doc (only the Bills-tab path did). routes/rooms.py now syncs on every
checkout going forward; this is the one-time catch-up for stays that checked out
BEFORE that fix.

Safe:
  * Reads the linked bill but NEVER alters bills/credit notes/settlements/GST —
    it only writes paid_amount / balance onto the BOOKING doc.
  * Status is left untouched (the UI keeps these on the checked_in list).
  * Idempotent: only writes when the value actually differs; skips bookings
    with no stay_id or whose bill isn't finalized (those are genuinely in-house
    and their "due" is correct).

Run on UAT first (CIBARA_ENV=UAT), then prod (owner --commit). See CLAUDE.md §6.5.
"""
from __future__ import annotations

from google.cloud.firestore_v1.base_query import FieldFilter

ID = "0001_sync_booking_paid_from_bill"
DESCRIPTION = "backfill booking paid_amount/balance from finalized bills (#4)"

_FINALIZED = {"completed", "pending_settlement"}


def up(db) -> dict:
    scanned = changed = skipped = 0
    bookings = db.collection("bookings").where(
        filter=FieldFilter("status", "==", "checked_in")).stream()
    for snap in bookings:
        scanned += 1
        b = snap.to_dict() or {}
        sid = b.get("stay_id")
        if not sid:
            skipped += 1
            continue
        bill = db.collection("bills").document(str(sid)).get()
        bd = bill.to_dict() if bill.exists else None
        if not bd or (bd.get("status") or "").lower() not in _FINALIZED:
            skipped += 1          # still in-house — its "due" is correct
            continue
        bal = max(0, int(bd.get("balance", 0) or 0))
        total = int(b.get("total_amount", 0) or 0)
        paid = max(0, total - bal)
        if int(b.get("balance", 0) or 0) == bal and int(b.get("paid_amount", 0) or 0) == paid:
            continue              # already in sync — idempotent no-op
        snap.reference.update({"balance": bal, "paid_amount": paid})
        changed += 1
    return {"scanned": scanned, "changed": changed, "skipped_in_house_or_no_bill": skipped}
