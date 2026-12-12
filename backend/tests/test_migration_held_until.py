"""Migration 0002: backfill held_until on rooms occupied from a multi-night booking."""
import importlib

import config

mig = importlib.import_module("migrations.0002_backfill_held_until")


def _booking(db, bid, stay_id, ci, co, status="checked_in"):
    db.collection("bookings").document(bid).set({
        "status": status, "stay_id": stay_id, "room": "201",
        "check_in_date": ci, "check_out_date": co,
    })


def _room(db, room, **fields):
    db.collection("rooms").document(room).set({"status": "occupied", **fields})


def _held(db, room):
    return (db.collection("rooms").document(room).get().to_dict() or {}).get("held_until")


def test_multinight_stay_gets_held_until_and_is_idempotent():
    db = config.db
    _booking(db, "bk1", "stay1", "2026-12-10", "2026-12-12")      # 2 nights
    _room(db, "201", active_bill_id="stay1", checkin_time="2026-12-10 21:30", renewal_count=0)

    mig.up(db)
    assert _held(db, "201") == "2026-12-12 21:30"                 # checkin + 24h*2

    mig.up(db)                                                    # re-run = no-op
    assert _held(db, "201") == "2026-12-12 21:30"


def test_walkin_and_single_night_and_covered_renewal_are_skipped():
    db = config.db
    # Walk-in: occupied, no linked booking.
    _room(db, "210", active_bill_id="", checkin_time="2026-12-10 10:00", renewal_count=0)
    # Single-night booking: renewal clock already covers it.
    _booking(db, "bk2", "stay2", "2026-12-10", "2026-12-11")
    _room(db, "211", active_bill_id="stay2", checkin_time="2026-12-10 10:00", renewal_count=0)
    # Multi-night but already renewed past the booked span.
    _booking(db, "bk3", "stay3", "2026-12-10", "2026-12-12")
    _room(db, "212", active_bill_id="stay3", checkin_time="2026-12-10 10:00", renewal_count=2)

    mig.up(db)
    assert not _held(db, "210")
    assert not _held(db, "211")
    assert not _held(db, "212")
