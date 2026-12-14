"""
Money movement for add-on corrections (_addon_money_moves).

A service correction must undo the OLD charge on the method /add_on booked it
to and book the NEW charge on the (possibly different) new method. Getting this
wrong moves real money between the guest's outstanding balance and the cash
drawer. These are the cases the service editor now exercises once Mode, price,
quantity, date and time became editable.

Run: python -m pytest tests/test_addon_money_moves.py
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from routes.rooms import _addon_money_moves  # noqa: E402


class TestAddonMoneyMoves(unittest.TestCase):
    def test_void_balance_only_reverses_balance(self):
        self.assertEqual(
            _addon_money_moves([(200, "balance")], []),
            {"balance": -200, "cash": 0, "online": 0},
        )

    def test_void_cash_only_reverses_cash(self):
        self.assertEqual(
            _addon_money_moves([(200, "cash")], []),
            {"balance": 0, "cash": -200, "online": 0},
        )

    def test_price_edit_same_method_nets_the_delta(self):
        # Balance 200 -> 300, method unchanged: net +100 on balance, nothing else.
        self.assertEqual(
            _addon_money_moves([(200, "balance")], [(300, "balance")]),
            {"balance": 100, "cash": 0, "online": 0},
        )

    def test_mode_balance_to_cash_moves_money_between_counters(self):
        # Was on the bill, now paid cash: balance drops, drawer rises.
        self.assertEqual(
            _addon_money_moves([(200, "balance")], [(200, "cash")]),
            {"balance": -200, "cash": 200, "online": 0},
        )

    def test_mode_cash_to_balance(self):
        self.assertEqual(
            _addon_money_moves([(200, "cash")], [(200, "balance")]),
            {"balance": 200, "cash": -200, "online": 0},
        )

    def test_mode_and_price_change_online_to_cash(self):
        # Online 200 -> cash 300: reverse online 200, apply cash 300.
        self.assertEqual(
            _addon_money_moves([(200, "online")], [(300, "cash")]),
            {"balance": 0, "cash": 300, "online": -200},
        )

    def test_unknown_method_falls_back_to_balance(self):
        # Defensive: an unexpected method is treated as balance, never dropped.
        self.assertEqual(
            _addon_money_moves([(150, "upi")], [(150, "ota")]),
            {"balance": 0, "cash": 0, "online": 0},
        )


if __name__ == "__main__":
    unittest.main()
