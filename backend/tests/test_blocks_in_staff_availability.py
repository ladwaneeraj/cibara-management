"""Blocks are honoured by the existing staff availability paths (additive):
/check_availability and /create_multi_booking."""
from datetime import datetime

import config
from services import blocks_service

IST = config.IST

CI, CO = "2027-03-10", "2027-03-12"


def _dt(y, m, d, h=0, mi=0):
    return IST.localize(datetime(y, m, d, h, mi))


def _available(client, admin, ci=CI, co=CO):
    r = client.post("/check_availability", headers=admin,
                    json={"check_in_date": ci, "check_out_date": co})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["success"] is True, body
    return body["available_rooms"]


def _multi_payload(rooms):
    return {
        "check_in_date": CI, "check_in_time": "12:00", "check_out_date": CO,
        "booking_source": "normal", "payment_method": "cash",
        "rooms": [{"room": r, "guest_name": f"Guest {r}", "guest_mobile": "9999999999",
                   "total_amount": 2000, "advance": 0} for r in rooms],
    }


def test_unblocked_room_unaffected(client, admin):
    """No block -> every room (all seeded rooms) is available, sorted as before."""
    got = _available(client, admin)
    all_rooms = [d.id for d in config.rooms_ref.stream()]
    assert got and sorted(got) == sorted(all_rooms)
    assert got == sorted(all_rooms, key=lambda r: (int(r) if r.isdigit() else float("inf"), r))


def test_check_availability_excludes_blocked_room(client, admin):
    baseline = _available(client, admin)
    assert "201" in baseline
    blocks_service.create_block("room", room="201", start=_dt(2027, 3, 11), end=_dt(2027, 3, 13),
                                reason="AC repair", created_by="admin")
    got = _available(client, admin)
    assert "201" not in got
    assert got == [r for r in baseline if r != "201"]
    # a window entirely outside the block is unaffected
    assert _available(client, admin, "2027-04-01", "2027-04-03") == baseline


def _occupy(room, checkin_time, renewal_count=0):
    config.rooms_ref.document(room).set({
        "status": "occupied", "checkin_time": checkin_time,
        "renewal_count": renewal_count, "guest": "In-house",
    })


def test_occupied_room_offered_for_same_day_turnover(client, admin):
    # Room 201 occupied; its 24h stay ends 2027-03-11 10:00.
    _occupy("201", "2027-03-10 10:00")
    # Date-only request (no time): hidden for the whole arrival day (legacy).
    assert "201" not in _available(client, admin, "2027-03-11", "2027-03-12")
    # Arriving 12:00 — after the room frees at 10:00 — it IS offered.
    r = client.post("/check_availability", headers=admin, json={
        "check_in_date": "2027-03-11", "check_out_date": "2027-03-12", "check_in_time": "12:00"})
    assert "201" in r.json()["available_rooms"]
    # Arriving 08:00 — before it frees — still blocked.
    r = client.post("/check_availability", headers=admin, json={
        "check_in_date": "2027-03-11", "check_out_date": "2027-03-12", "check_in_time": "08:00"})
    assert "201" not in r.json()["available_rooms"]


def _book(room, ci_date, ci_time, co_date, status="confirmed"):
    config.bookings_ref.document(f"bk_{room}_{ci_date}_{ci_time}").set({
        "room": room, "check_in_date": ci_date, "check_in_time": ci_time,
        "check_out_date": co_date, "status": status, "booking_source": "normal",
        "guest_name": "Res", "guest_mobile": "9999999999",
    })


def test_reservation_blocks_earlier_same_day_arrival(client, admin):
    # 203 reserved from 03-10 17:00 for one 24h night -> occupied until 03-11 17:00.
    _book("203", "2027-03-10", "17:00", "2027-03-11")
    # Arriving 06:00 that day (guest still in until 17:00) -> NOT offered.
    early = client.post("/check_availability", headers=admin, json={
        "check_in_date": "2027-03-11", "check_out_date": "2027-03-12", "check_in_time": "06:00"})
    assert "203" not in early.json()["available_rooms"]
    # Arriving 18:00 (after it frees) -> offered (turnover, no cleaning buffer).
    late = client.post("/check_availability", headers=admin, json={
        "check_in_date": "2027-03-11", "check_out_date": "2027-03-12", "check_in_time": "18:00"})
    assert "203" in late.json()["available_rooms"]


def test_multi_booking_rejects_reservation_time_conflict(client, admin):
    # 205 reserved until 03-11 17:00; a multi booking arriving 06:00 that day
    # must be rejected (the whole submission), even though they share no night.
    _book("205", "2027-03-10", "17:00", "2027-03-11")
    payload = {"check_in_date": "2027-03-11", "check_in_time": "06:00",
               "check_out_date": "2027-03-12", "booking_source": "normal",
               "payment_method": "cash",
               "rooms": [{"room": r, "guest_name": f"G{r}", "guest_mobile": "9999999999",
                          "total_amount": 2000, "advance": 0} for r in ("201", "205")]}
    r = client.post("/create_multi_booking", headers=admin, json=payload)
    body = r.json()
    assert body["success"] is False and "205" in body["message"]
    assert "201" not in {d.to_dict().get("room") for d in config.bookings_ref.stream()}


def test_multi_booking_rejects_blocked_room(client, admin):
    blocks_service.create_block("room", room="202", start=_dt(2027, 3, 10), end=_dt(2027, 3, 13),
                                reason="renovation", created_by="admin")
    r = client.post("/create_multi_booking", headers=admin, json=_multi_payload(["201", "202"]))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["success"] is False
    assert "202" in body["message"]
    assert "201" not in body["message"]
    assert list(config.bookings_ref.stream()) == []
