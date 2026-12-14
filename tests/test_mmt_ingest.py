"""
Unit tests for services/mmt_ingest_service.py — focused on the MULTI-ROOM path
(a single OTA voucher that books more than one room).

The bug these lock in: a 2-room goibibo/MMT voucher was parsed as one room and
created a single booking on a single physical room, so the second room silently
went missing (and stayed double-bookable). The fix creates one booking per
room, each on a distinct room, splitting the money so the settlement total still
reconciles.

Pure parsing/split tests need no I/O. The end-to-end ingest test drives
ingest() against a tiny in-memory Firestore fake (no IMAP, no network).
"""
from __future__ import annotations

import os
import sys
import logging
import unittest
from datetime import timezone, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from services import mmt_ingest_service as mmt  # noqa: E402

_IST = timezone(timedelta(hours=5, minutes=30))


# Real two-room voucher breakup (from an actual Go-MMT voucher): UNEQUAL rooms.
# Each row: Room Charges, Extra, Fees, Taxes, Gross, Commission, Net.
_BREAKUP_2ROOM = [
    (1300.0, 0.0, 0.0, 65.0, 1365.0, 306.8, 1058.2),
    (1600.0, 0.0, 0.0, 80.0, 1680.0, 377.6, 1302.4),
]


def _breakup_table(rows) -> str:
    """Render a 'Room wise Payment Breakup' table like the real voucher's."""
    body = ""
    for i, (r, e, f, t, g, c, net) in enumerate(rows, 1):
        body += (f"<tr><td>Premium Rooms (Room {i})</td></tr>"
                 f"<tr><td>December 19, 2026</td><td>{r:,.1f}</td><td>{e:,.1f}</td>"
                 f"<td>{f:,.1f}</td><td>{t:,.1f}</td><td>{g:,.1f}</td>"
                 f"<td>{c:,.1f}</td><td>{net:,.1f}</td></tr>")
    tot = [sum(col) for col in zip(*rows)]
    body += ("<tr><td>GRAND TOTAL</td>"
             + "".join(f"<td>{v:,.1f}</td>" for v in tot) + "</tr>")
    return f"<tr><td>Room wise Payment Breakup (in &#8377;)</td></tr>{body}"


def _voucher_html(*, rooms_header="2 Room(s)", room_rows=("1 Adult", "2 Adults"),
                  breakup=None) -> str:
    """A goibibo 'Hotelier Voucher'-shaped body with N Premium room blocks.
    Pass `breakup` (list of 7-tuples) to include the per-room payment table."""
    room_blocks = "".join(
        f"<tr><td>1 x Premium Rooms</td><td>{occ} &middot; Room Only</td></tr>"
        for occ in room_rows
    )
    breakup_html = _breakup_table(breakup) if breakup else ""
    return f"""
    <html><body>
      <div>Hotelier Voucher</div>
      <table>
        <tr><td>PRIMARY GUEST DETAILS</td><td>Randhir Mane</td></tr>
        <tr><td>BOOKING ID</td><td>GH70212284291468</td></tr>
        <tr><td>BOOKED ON</td><td>13 Dec '26</td><td>07:53 AM</td></tr>
        <tr><td>CHECK-IN</td><td>19 Dec '26</td><td>12:00 PM</td></tr>
        <tr><td>CHECK-OUT</td><td>20 Dec '26 (1 Night)</td><td>12:00 PM</td></tr>
        <tr><td>TOTAL NO. OF GUEST(S)</td><td>3 Adults</td></tr>
        <tr><td>BOOKED VIA</td><td>Golbibo</td></tr>
        <tr><td>BOOKING STATUS</td><td>Pending</td></tr>
        <tr><td>PAYMENT STATUS</td><td>Paid Online</td><td>BOOKED ON 13 Dec '26</td></tr>
        <tr><td>PROPERTY GSTN</td><td>29AAWFC1962B1Z9</td></tr>
        <tr><td>{rooms_header}</td></tr>
        {room_blocks}
        <tr><td>Property Gross Charges</td><td>&#8377;3,045.0</td></tr>
        <tr><td>Payable to Property</td><td>&#8377;2,343.2</td></tr>
        <tr><td>Go-MMT Commission (including GST)</td><td>&#8377;684.4</td></tr>
        <tr><td>GST on Commission</td><td>&#8377;104.4</td></tr>
        {breakup_html}
      </table>
    </body></html>
    """


# ── tiny in-memory Firestore fake (only what ingest() touches) ──────────────

class _Snap:
    def __init__(self, id, data):
        self.id = id
        self._data = data
        self.exists = data is not None

    def to_dict(self):
        return dict(self._data or {})


class _Doc:
    def __init__(self, coll, id):
        self.coll, self.id = coll, id

    def get(self):
        return _Snap(self.id, self.coll.store.get(self.id))

    def set(self, data, merge=False):
        if merge and self.id in self.coll.store:
            self.coll.store[self.id].update(data)
        else:
            self.coll.store[self.id] = dict(data)


class _Query:
    def __init__(self, coll, filters, limit=None):
        self.coll, self.filters, self._limit = coll, filters, limit

    def where(self, f, op, v):
        return _Query(self.coll, self.filters + [(f, op, v)], self._limit)

    def limit(self, n):
        return _Query(self.coll, self.filters, n)

    @staticmethod
    def _match(data, f, op, v):
        dv = data.get(f)
        if op == "==":
            return dv == v
        if op == ">=":
            return dv is not None and dv >= v
        return True

    def stream(self):
        out = [_Snap(i, d) for i, d in self.coll.store.items()
               if all(self._match(d, *flt) for flt in self.filters)]
        return iter(out[:self._limit] if self._limit else out)


class _Collection:
    def __init__(self):
        self.store = {}

    def document(self, id):
        return _Doc(self, id)

    def where(self, f, op, v):
        return _Query(self, [(f, op, v)])

    def stream(self):
        return _Query(self, []).stream()


class TestMultiRoomParse(unittest.TestCase):
    def setUp(self):
        self.parsed = mmt.parse_voucher_html(_voucher_html())

    def test_counts_two_rooms(self):
        self.assertEqual(self.parsed["room_qty"], 2)
        self.assertEqual(self.parsed["room_type"], "Premium Rooms")
        self.assertEqual(self.parsed["mmt_booking_id"], "GH70212284291468")
        self.assertEqual(self.parsed["check_in_date"], "2026-12-19")
        self.assertEqual(self.parsed["check_out_date"], "2026-12-20")

    def test_single_room_still_one(self):
        p = mmt.parse_voucher_html(_voucher_html(rooms_header="1 Room(s)",
                                                 room_rows=("2 Adults",)))
        self.assertEqual(p["room_qty"], 1)

    def test_header_line_mismatch_flags_review(self):
        # Header says 3 but only two line items → count uncertain → review.
        p = mmt.parse_voucher_html(_voucher_html(rooms_header="3 Room(s)"))
        self.assertEqual(p["room_qty"], 3)  # never under-count
        self.assertTrue(p["needs_review"])
        self.assertTrue(any("room count" in r for r in p["review_reasons"]))


class TestMoneySplit(unittest.TestCase):
    def test_apply_room_share_conserves_totals(self):
        parsed = mmt.parse_voucher_html(_voucher_html())
        full = mmt.build_booking_from_voucher(parsed)
        shares = []
        for i in range(2):
            b = mmt.build_booking_from_voucher(parsed)
            mmt.apply_room_share(b, 2, i)
            shares.append(b)
        for k in ("total_amount", "ota_total_amount", "net_receivable",
                  "ota_commission", "ota_commission_gst"):
            self.assertAlmostEqual(sum(s[k] for s in shares), full[k], places=2,
                                   msg=f"{k} did not sum back to the voucher total")
        self.assertEqual(shares[0]["total_amount"], 1523)  # remainder on first
        self.assertEqual(shares[1]["total_amount"], 1522)

    def test_split_amount_int_and_float(self):
        self.assertEqual([mmt._split_amount(3045, 2, i, as_int=True) for i in (0, 1)],
                         [1523, 1522])
        self.assertAlmostEqual(
            sum(mmt._split_amount(2343.2, 2, i, as_int=False) for i in (0, 1)),
            2343.2, places=2)

    def test_split_payable_proportional_and_exact(self):
        bookings = [{"net_receivable": 1058.2}, {"net_receivable": 1302.4}]
        shares = mmt._split_payable(2343.2, bookings)
        self.assertEqual(round(sum(shares), 2), 2343.2)
        self.assertGreater(shares[1], shares[0])  # bigger room gets more
        # single booking → whole amount
        self.assertEqual(mmt._split_payable(999.0, [{"net_receivable": 5}]), [999.0])


class TestPerRoomBreakup(unittest.TestCase):
    def test_parse_breakup_rows(self):
        p = mmt.parse_voucher_html(_voucher_html(breakup=_BREAKUP_2ROOM))
        rows = p["room_breakup"]
        self.assertEqual(len(rows), 2)  # GRAND TOTAL row excluded (no date)
        self.assertEqual(rows[0]["gross"], 1365.0)
        self.assertEqual(rows[0]["net"], 1058.2)
        self.assertEqual(rows[1]["gross"], 1680.0)

    def test_reconciled_gross_guard(self):
        p = mmt.parse_voucher_html(_voucher_html(breakup=_BREAKUP_2ROOM))
        self.assertEqual(mmt.reconciled_room_gross(p, 2), [1365.0, 1680.0])
        # no breakup → None (caller falls back to even split)
        self.assertIsNone(mmt.reconciled_room_gross(mmt.parse_voucher_html(_voucher_html()), 2))
        # wrong room count → None
        self.assertIsNone(mmt.reconciled_room_gross(p, 3))

    def test_apply_room_weight_matches_breakup_and_conserves(self):
        p = mmt.parse_voucher_html(_voucher_html(breakup=_BREAKUP_2ROOM))
        full = mmt.build_booking_from_voucher(p)
        gross = mmt.reconciled_room_gross(p, 2)
        shares = []
        for i in range(2):
            b = mmt.build_booking_from_voucher(p)
            mmt.apply_room_weight(b, gross, i)
            shares.append(b)
        # per-room total == the voucher's real per-room gross (NOT an even split)
        self.assertEqual(shares[0]["total_amount"], 1365)
        self.assertEqual(shares[1]["total_amount"], 1680)
        # everything still sums back to the voucher total
        for k in ("total_amount", "ota_total_amount", "net_receivable",
                  "ota_commission", "ota_commission_gst"):
            self.assertAlmostEqual(sum(s[k] for s in shares), full[k], places=2,
                                   msg=f"{k} did not sum back to the voucher total")

    def test_ingest_uses_per_room_breakup(self):
        parsed = mmt.parse_voucher_html(_voucher_html(breakup=_BREAKUP_2ROOM))
        bookings, rooms, settings = _Collection(), _Collection(), _Collection()
        orig = (mmt._get_refs, mmt.is_configured, mmt.fetch_vouchers)
        mmt._get_refs = lambda: (None, bookings, settings, rooms, _IST,
                                 logging.getLogger("test"))
        mmt.is_configured = lambda cfg=None: True
        mmt.fetch_vouchers = lambda cfg, since_dt=None: [
            {"kind": "voucher", "parsed": parsed, "internaldate": None,
             "message_id": "m1", "subject": "Hotelier Voucher"}]
        try:
            mmt.ingest(dry_run=False)
        finally:
            mmt._get_refs, mmt.is_configured, mmt.fetch_vouchers = orig
        totals = sorted(d["total_amount"] for d in bookings.store.values())
        self.assertEqual(totals, [1365, 1680])  # unequal, per the voucher
        self.assertAlmostEqual(
            sum(d["net_receivable"] for d in bookings.store.values()), 2343.2, places=2)


class TestAssignRoomExclude(unittest.TestCase):
    def test_exclude_skips_already_picked_room(self):
        empty_bookings, empty_rooms = _Collection(), _Collection()
        room, _is_ac, _reason = mmt._assign_room(
            empty_bookings, empty_rooms, "2026-12-19", "2026-12-20",
            "Premium Rooms", "2026-12-14", guest_count=1, exclude=["200"])
        self.assertTrue(room)
        self.assertNotEqual(room, "200")


class TestIngestEndToEnd(unittest.TestCase):
    def test_two_room_voucher_creates_two_bookings(self):
        parsed = mmt.parse_voucher_html(_voucher_html())
        bookings, rooms, settings = _Collection(), _Collection(), _Collection()

        orig = (mmt._get_refs, mmt.is_configured, mmt.fetch_vouchers)
        mmt._get_refs = lambda: (None, bookings, settings, rooms, _IST,
                                 logging.getLogger("test"))
        mmt.is_configured = lambda cfg=None: True
        mmt.fetch_vouchers = lambda cfg, since_dt=None: [
            {"kind": "voucher", "parsed": parsed, "internaldate": None,
             "message_id": "m1", "subject": "Hotelier Voucher"}]
        try:
            summary = mmt.ingest(dry_run=False)
        finally:
            mmt._get_refs, mmt.is_configured, mmt.fetch_vouchers = orig

        self.assertEqual(summary["created"], 2)
        docs = list(bookings.store.values())
        self.assertEqual(len(docs), 2)
        # distinct physical rooms, same OTA id, money sums back to the voucher
        self.assertEqual(len({d["room"] for d in docs}), 2)
        self.assertEqual({d["mmt_booking_id"] for d in docs}, {"GH70212284291468"})
        self.assertEqual(sum(d["total_amount"] for d in docs), 3045)
        self.assertAlmostEqual(sum(d["net_receivable"] for d in docs), 2343.2, places=2)


if __name__ == "__main__":
    unittest.main()
