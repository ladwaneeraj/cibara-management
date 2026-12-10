"""Same-guest double-booking guard (routes.bookings._guest_booking_conflict).

Reproduces the prod incident: two staff created a `confirmed` booking for the
same guest (same mobile) on the same date within seconds. Pure: a tiny fake
bookings_ref, no Firestore.
"""
import routes.bookings as bk


class _Doc:
    def __init__(self, id, data):
        self.id = id
        self._data = data

    def to_dict(self):
        return self._data


class _Query:
    def __init__(self, docs):
        self._docs = docs

    def where(self, *a, **k):          # chained .where().where()
        return self

    def stream(self):
        return iter(self._docs)


def _patch(monkeypatch, docs):
    monkeypatch.setattr(bk, "bookings_ref", _Query([_Doc(i, d) for i, d in enumerate(docs)]))


def test_blocks_same_guest_same_dates(monkeypatch):
    _patch(monkeypatch, [
        {"room": "218", "guest_mobile": "7976823849", "status": "confirmed",
         "check_in_date": "2026-12-08", "check_out_date": "2026-12-09"},
    ])
    # +91-prefixed input must still match the stored 10-digit number
    assert bk._guest_booking_conflict("+91 79768 23849", "2026-12-08", "2026-12-09") == "218"


def test_allows_different_guest(monkeypatch):
    _patch(monkeypatch, [
        {"room": "218", "guest_mobile": "7976823849", "status": "confirmed",
         "check_in_date": "2026-12-08", "check_out_date": "2026-12-09"},
    ])
    assert bk._guest_booking_conflict("9000000000", "2026-12-08", "2026-12-09") is None


def test_allows_non_overlapping_dates(monkeypatch):
    _patch(monkeypatch, [
        {"room": "218", "guest_mobile": "7976823849", "status": "confirmed",
         "check_in_date": "2026-12-08", "check_out_date": "2026-12-09"},
    ])
    assert bk._guest_booking_conflict("7976823849", "2026-12-10", "2026-12-11") is None


def test_ignores_cancelled_and_checked_in(monkeypatch):
    _patch(monkeypatch, [
        {"room": "218", "guest_mobile": "7976823849", "status": "cancelled",
         "check_in_date": "2026-12-08", "check_out_date": "2026-12-09"},
        {"room": "217", "guest_mobile": "7976823849", "status": "checked_in",
         "check_in_date": "2026-12-08", "check_out_date": "2026-12-09"},
    ])
    assert bk._guest_booking_conflict("7976823849", "2026-12-08", "2026-12-09") is None


def test_blank_mobile_never_blocks(monkeypatch):
    _patch(monkeypatch, [
        {"room": "218", "guest_mobile": "", "status": "confirmed",
         "check_in_date": "2026-12-08", "check_out_date": "2026-12-09"},
    ])
    assert bk._guest_booking_conflict("", "2026-12-08", "2026-12-09") is None
