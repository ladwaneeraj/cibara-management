"""
Unit tests for routes.billing._sync_booking_from_bill — the booking-card
write-back used by Bills-tab payments and (new) /checkout (#4). Pure: a tiny
fake bookings_ref, no Firestore.
"""
import routes.billing as billing


class _Ref:
    def __init__(self, store):
        self.store = store
        self.updated = None

    def update(self, upd):
        self.updated = upd
        self.store.update(upd)


class _Snap:
    def __init__(self, data, ref):
        self._data = data
        self.reference = ref

    def to_dict(self):
        return self._data


class _Query:
    def __init__(self, snaps):
        self._snaps = snaps

    def limit(self, n):
        return self

    def stream(self):
        return iter(self._snaps)


class _Bookings:
    def __init__(self, snaps):
        self._snaps = snaps

    def where(self, *a, **k):
        return _Query(self._snaps)


def _fake(monkeypatch, store):
    ref = _Ref(store)
    monkeypatch.setattr(billing, "bookings_ref", _Bookings([_Snap(store, ref)]))
    return ref


def test_checkout_paid_in_full_clears_pending_keeps_status(monkeypatch):
    store = {"total_amount": 900, "paid_amount": 0, "balance": 900, "status": "checked_in"}
    ref = _fake(monkeypatch, store)
    billing._sync_booking_from_bill("bill123", 0)
    assert store["paid_amount"] == 900
    assert store["balance"] == 0
    assert store["status"] == "checked_in"   # status left alone — UI keeps it on the list
    assert "status" not in ref.updated


def test_settle_later_keeps_remaining_balance(monkeypatch):
    store = {"total_amount": 900, "paid_amount": 0, "balance": 900, "status": "checked_in"}
    _fake(monkeypatch, store)
    billing._sync_booking_from_bill("bill123", 300)   # 300 still owed (settle later)
    assert store["paid_amount"] == 600
    assert store["balance"] == 300


def test_walkin_no_booking_is_noop_and_never_raises(monkeypatch):
    monkeypatch.setattr(billing, "bookings_ref", _Bookings([]))
    billing._sync_booking_from_bill("missing", 0)  # no raise
