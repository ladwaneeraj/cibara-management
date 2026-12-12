"""
Backfill: stamp `held_until` on rooms already occupied from a multi-night
booking, so the calendar and every availability check hold the whole booked
span for guests who checked in BEFORE the held_until fix shipped.

Why: `convert_booking_to_checkin` now records held_until (checkin_time +
24h*nights). Guests checked in before that have no held_until, so their later
booked nights still read as free — the double-booking hole. This is the
one-time catch-up for stays already in-house.

Safe:
  * Only ADDS held_until to currently-occupied room docs. Never touches
    bills/credit notes/settlements/GST/folios or any money field (CLAUDE.md §6.5).
  * held_until = the SAME value check-in now writes (checkin_time + 24h*nights),
    so a room fixed by this migration and one fixed at check-in are identical.
  * Idempotent: skips rooms that already have held_until, walk-ins (no linked
    booking), single-night stays, and stays whose renewal clock already covers
    the booked span (e.g. OTA prepaid). Re-running is a no-op.

Run on UAT first (CIBARA_ENV=UAT), then prod (owner --commit). See CLAUDE.md §6.5.
"""
from __future__ import annotations

from datetime import datetime, timedelta

from google.cloud.firestore_v1.base_query import FieldFilter

ID = "0002_backfill_held_until"
DESCRIPTION = "stamp held_until on rooms occupied from a multi-night booking"


def up(db) -> dict:
    scanned = changed = skipped = 0

    # The booking that became each live stay carries its stay_id (set at
    # conversion); the occupied room points back via active_bill_id.
    booking_by_stay: dict[str, dict] = {}
    for snap in (db.collection("bookings")
                 .where(filter=FieldFilter("status", "==", "checked_in")).stream()):
        b = snap.to_dict() or {}
        sid = b.get("stay_id")
        if sid:
            booking_by_stay[str(sid)] = b

    for rsnap in (db.collection("rooms")
                  .where(filter=FieldFilter("status", "==", "occupied")).stream()):
        scanned += 1
        r = rsnap.to_dict() or {}
        if str(r.get("held_until") or "").strip():
            continue  # already stamped (post-fix check-in or prior run)

        b = booking_by_stay.get(str(r.get("active_bill_id") or ""))
        if not b:
            skipped += 1   # walk-in / no linked booking — no booked span to hold
            continue

        try:
            ci = datetime.strptime(b["check_in_date"], "%Y-%m-%d")
            co = datetime.strptime(b["check_out_date"], "%Y-%m-%d")
            nights = max((co - ci).days, 1)
        except Exception:
            skipped += 1
            continue
        if nights <= 1:
            skipped += 1   # single night — the renewal clock already covers it
            continue

        try:
            renewals = int(r.get("renewal_count") or 0)
        except (TypeError, ValueError):
            renewals = 0
        if renewals + 1 >= nights:
            skipped += 1   # renewal clock already covers the booked span (e.g. OTA)
            continue

        try:
            held = (datetime.strptime(str(r.get("checkin_time"))[:16], "%Y-%m-%d %H:%M")
                    + timedelta(hours=24 * nights)).strftime("%Y-%m-%d %H:%M")
        except Exception:
            skipped += 1   # unparseable checkin_time — leave it alone
            continue

        rsnap.reference.update({"held_until": held})
        changed += 1

    return {"scanned": scanned, "changed": changed, "skipped": skipped}
