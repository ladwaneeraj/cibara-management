"""
Repair an OTA (MMT/goibibo or Agoda) booking that was ingested as ONE booking
when the voucher actually booked SEVERAL rooms.

Background
----------
Before the multi-room fix, the ingest created a single booking (on a single
physical room) for a voucher that booked 2+ rooms, so the extra room(s) went
missing and stayed double-bookable. This script repairs an already-ingested
booking: it splits the stored money across the real room count and creates the
missing room booking(s), each on a distinct free room, all sharing the OTA id —
exactly what a fresh ingest now produces.

It does NOT touch money/tax records of a FINISHED stay: it refuses if any
matching booking is already checked in/out or cancelled (a human handles those).

USAGE
  # dry run (read-only) — ALWAYS start here:
  python -m scripts.repair_ota_rooms --booking-id GH70212284291468 --rooms 2
  # apply:
  python -m scripts.repair_ota_rooms --booking-id GH70212284291468 --rooms 2 --apply

Run against UAT first if you can. Exit 0 = ok/applied, non-zero = nothing done.
"""
from __future__ import annotations

import argparse
import sys
import uuid

from services import mmt_ingest_service as mmt
from services import agoda_ingest_service as agoda

# Status values whose stays must never be silently re-split by this script.
_FROZEN = {"checked_in", "checked_out", "cancelled"}


def _find(bookings_ref, booking_id):
    """Return (source, [(doc_id, data), ...]) matching this OTA id."""
    for src, field in (("mmt", "mmt_booking_id"), ("agoda", "agoda_booking_id")):
        docs = [(d.id, d.to_dict() or {})
                for d in bookings_ref.where(field, "==", booking_id).stream()]
        if docs:
            return src, docs
    return None, []


def main() -> int:
    ap = argparse.ArgumentParser(description="Repair a multi-room OTA booking ingested as one.")
    ap.add_argument("--booking-id", required=True, help="OTA booking id, e.g. GH70212284291468")
    ap.add_argument("--rooms", type=int, required=True, help="Real number of rooms on the voucher")
    ap.add_argument("--gross", default="",
                    help="Comma-separated per-room GROSS for an unequal voucher, e.g. "
                         "1365,1680 (must sum to the booking total). Default: even split.")
    ap.add_argument("--apply", action="store_true", help="Write the repair (default: dry run)")
    args = ap.parse_args()

    from config import bookings_ref, rooms_ref, IST
    from datetime import datetime

    n = args.rooms
    if n < 1:
        print("--rooms must be >= 1"); return 1

    src, docs = _find(bookings_ref, args.booking_id)
    if not docs:
        print(f"No booking found for OTA id {args.booking_id!r}."); return 1
    print(f"Source={src}. Found {len(docs)} existing booking(s) for {args.booking_id}:")
    for did, d in docs:
        print(f"  - {did[:12]} room={d.get('room') or '-'} status={d.get('status')!r} "
              f"total={d.get('total_amount')} room_index={d.get('room_index')}")

    frozen = [d for _, d in docs if (d.get("status") or "").strip().lower() in _FROZEN]
    if frozen:
        print("\nREFUSED: a matching booking is already checked in/out or cancelled.")
        print("Handle a started/cancelled stay manually — this script won't re-split it.")
        return 1

    if len(docs) >= n:
        print(f"\nNothing to do: already {len(docs)} booking(s) for {n} room(s).")
        return 0
    if any(d.get("room_count") for _, d in docs):
        print("\nREFUSED: these bookings already carry room_count (partially repaired).")
        print("Inspect and fix by hand to avoid double-splitting the money.")
        return 1

    # The single existing booking holds the FULL voucher money. Split it across
    # n rooms: update the existing one to share 0, create the rest as shares 1..n-1.
    assign = mmt._assign_room if src == "mmt" else agoda._assign_room
    today = datetime.now(IST).strftime("%Y-%m-%d")
    template_id, template = docs[0]
    picked = [str(template.get("room"))] if template.get("room") else []

    # Optional per-room gross weights (unequal voucher). Must sum to the booking
    # total, else we'd silently reshape the money.
    weights = None
    if args.gross:
        try:
            weights = [float(x) for x in args.gross.split(",")]
        except ValueError:
            print("--gross must be comma-separated numbers (e.g. 1365,1680)."); return 1
        if len(weights) != n:
            print(f"--gross needs {n} values for --rooms {n}."); return 1
        tot = float(template.get("total_amount") or 0)
        if abs(sum(weights) - tot) > 1.0:
            print(f"REFUSED: --gross sums to {sum(weights)} but booking total is {tot}."); return 1

    def _share(booking, i):
        if weights:
            mmt.apply_room_weight(booking, weights, i)
            booking["ota_room_gross"] = weights[i]
        else:
            mmt.apply_room_share(booking, n, i)

    # Share 0 → update the existing booking in place.
    share0 = dict(template)
    _share(share0, 0)
    upd0 = {k: share0[k] for k in (mmt._SHARE_INT_FIELDS + mmt._SHARE_FLOAT_FIELDS)}
    upd0.update({"room_index": 0, "room_count": n})
    if weights:
        upd0["ota_room_gross"] = weights[0]
    print(f"\nPlan:\n  UPDATE {template_id[:12]} (room {template.get('room') or '-'}) "
          f"total {template.get('total_amount')} -> {upd0['total_amount']}, "
          f"net -> {upd0['net_receivable']}")

    plan_new = []
    for i in range(1, n):
        b = dict(template)
        _share(b, i)
        room, is_ac, reason = assign(
            bookings_ref, rooms_ref,
            b.get("check_in_date"), b.get("check_out_date"),
            b.get("room_type", ""), today, b.get("guest_count", 1), exclude=picked)
        if room:
            b["room"], b["is_ac"], b["room_assigned"] = room, is_ac, True
            picked.append(room)
        else:
            b["room_assigned"] = False
            b["needs_review"] = True
            b.setdefault("review_reasons", []).append(reason or "no free room for repair")
        b["room_index"], b["room_count"] = i, n
        plan_new.append(b)
        print(f"  CREATE room {b.get('room') or '(unassigned)'} "
              f"total {b['total_amount']} net {b['net_receivable']} "
              f"{'[REVIEW] ' + (reason or '') if not room else ''}")

    if not args.apply:
        print("\nDry run only. Re-run with --apply to write.")
        return 0

    now = datetime.now(IST).isoformat()
    bookings_ref.document(template_id).update(upd0)
    for b in plan_new:
        b["createdAt"] = now
        b["bookedBy"] = b["createdBy"] = "ota-rooms-repair"
        bookings_ref.document(str(uuid.uuid4())).set(b)
    try:
        from config import invalidate_rooms_and_totals
        invalidate_rooms_and_totals()
    except Exception:
        pass
    print(f"\nDONE: {args.booking_id} now has {n} bookings on distinct rooms.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
