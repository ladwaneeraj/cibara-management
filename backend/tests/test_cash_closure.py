"""
EOD cash closure + takeaway + handover + counter-sale (water stock).

Math test seeds the payments / expenses / counter_sales collections directly
and drives cash_service; route tests exercise permissions and the quick-sale
through the mounted legacy app.
"""
from __future__ import annotations

import config
from services import cash_service, inventory_service

DB = config.db

D = "2026-06-10"      # the day under test
PREV = "2026-06-09"
NEXT = "2026-06-11"


def _seed_payment(**kw):
    DB.collection("payments").document().set(kw)


def _seed_expense(**kw):
    DB.collection("expenses").document().set(kw)


# ─────────────────────────────────────────────────────────────────────────
# Cash math
# ─────────────────────────────────────────────────────────────────────────

def test_expected_cash_carry_forward_math():
    # Yesterday closed with ₹1000 counted, nothing taken home → opening = 1000.
    DB.collection("cash_days").document(PREV).set({
        "date": PREV, "status": "closed", "counted_cash": 1000,
    })

    # Today's cash flows.
    _seed_payment(date=D, method="cash", type="payment", amount=500, stay_id="s1", name="A", room="1")
    _seed_payment(date=D, method="online", type="payment", amount=300, stay_id="s1", name="A", room="1")
    _seed_payment(date=D, method="cash", type="refund", amount=100, stay_id="s1", name="A", room="1")
    _seed_expense(date=D, payment_method="cash", expense_type="transaction", amount=200,
                  category="petty_cash", description="tea")
    _seed_expense(date=D, payment_method="online", expense_type="report", amount=999,
                  category="utilities", description="ignored — UPI/report leg")
    cash_service.record_counter_sale({"date": D, "method": "cash", "amount": 100,
                                       "item": "Water 2L", "quantity": 2, "unit_price": 50})

    day = cash_service.compute_day(D)
    assert day["opening_balance"] == 1000
    assert day["cash_in"]["receipts"] == 500
    assert day["cash_in"]["water_sales"] == 100
    assert day["cash_in"]["total"] == 600
    assert day["cash_out"]["expenses"] == 200       # report/UPI leg excluded
    assert day["cash_out"]["refunds"] == 100
    assert day["cash_out"]["total"] == 300
    # 1000 + 600 − 300
    assert day["expected_cash"] == 1300


def test_close_requires_reason_then_locks_and_carries_forward():
    DB.collection("cash_days").document(PREV).set({"date": PREV, "status": "closed", "counted_cash": 1000})
    _seed_payment(date=D, method="cash", type="payment", amount=500, stay_id="s1", name="A", room="1")
    # expected = 0 opening? No — prev closed = 1000. expected = 1000 + 500 = 1500.

    # A difference with no reason is refused.
    r = cash_service.close_day(D, counted_cash=1450, reason="", actor={"userId": "u", "name": "U"})
    assert not r["success"] and r.get("code") == "reason_required"

    # With a reason it locks; difference = 1450 − 1500 = −50.
    r = cash_service.close_day(D, counted_cash=1450, reason="50 short, change given",
                               actor={"userId": "u", "name": "U"})
    assert r["success"], r
    assert r["day"]["expected_cash"] == 1500
    assert r["day"]["difference"] == -50
    assert r["day"]["status"] == "closed"

    # Re-closing a locked day is refused.
    r2 = cash_service.close_day(D, counted_cash=1450, reason="again", actor={"userId": "u", "name": "U"})
    assert not r2["success"] and r2.get("code") == "already_closed"

    # Takeaway lowers tomorrow's opening: closing = 1450 − 1400 = 50.
    tk = cash_service.record_takeaway(D, amount=1400, note="home", actor={"userId": "u", "name": "U"})
    assert tk["success"]
    assert cash_service.opening_balance_for(NEXT) == 50


def test_handover_pending_then_accept_and_balance_neutral():
    # Counted differs from the running expected (0 here) → a cash reason is required.
    r = cash_service.record_handover(amount=800, to_user_id="ravi", to_name="Ravi",
                                     note="night shift", cash_reason="busy day",
                                     actor={"userId": "day", "name": "Day Staff"})
    assert r["success"]
    hid = r["handover"]["id"]
    assert r["handover"]["status"] == "pending"
    assert r["handover"]["cash_difference"] == 800
    # Shows up for the incoming staff to accept.
    assert any(h["id"] == hid for h in cash_service.list_pending_handovers())

    # Handover must not change the drawer math for the day.
    today = cash_service.today_ist()
    before = cash_service.compute_day(today)["expected_cash"]
    cash_service.record_handover(amount=800, to_user_id="sam", to_name="Sam", note="",
                                 cash_reason="busy day", actor={"userId": "day", "name": "D"})
    after = cash_service.compute_day(today)["expected_cash"]
    assert before == after

    # Incoming staff accepts → verified, no longer pending.
    acc = cash_service.accept_handover(hid, actor={"userId": "ravi", "name": "Ravi"})
    assert acc["success"] and acc["handover"]["status"] == "accepted"
    assert acc["handover"]["accepted_by"]["userId"] == "ravi"
    assert all(h["id"] != hid for h in cash_service.list_pending_handovers())
    # Re-accepting the same handover is refused.
    assert not cash_service.accept_handover(hid, actor={"userId": "x", "name": "X"})["success"]


def test_close_past_date_and_takeaway_any_day():
    # Night manager closes a PREVIOUS day the next morning (date provision).
    _seed_payment(date=PREV, method="cash", type="payment", amount=700, stay_id="s9", name="Z", room="9")
    r = cash_service.close_day(PREV, counted_cash=700, reason="", actor={"userId": "n", "name": "Night"})
    assert r["success"] and r["day"]["date"] == PREV and r["day"]["difference"] == 0

    # Admin takes that day's cash on a later day → recorded against PREV, taken today, by whom.
    tk = cash_service.record_takeaway(PREV, amount=700, note="home", actor={"userId": "owner", "name": "Owner"})
    assert tk["success"]
    assert tk["takeaway"]["date"] == PREV
    assert tk["takeaway"]["taken_on"] == cash_service.today_ist()
    assert tk["takeaway"]["admin"]["name"] == "Owner"


# ─────────────────────────────────────────────────────────────────────────
# Inventory stock
# ─────────────────────────────────────────────────────────────────────────

def test_seeded_water_items_and_stock_decrement():
    items = {it["name"]: it for it in inventory_service.list_items()}
    assert "Water 2L" in items and "Water 1L" in items

    wid = items["Water 2L"]["id"]
    inventory_service.update_item(wid, stock=10)
    sold = inventory_service.sell(wid, 3)
    assert sold["success"] and sold["item"]["stock"] == 7

    # Room add-on path decrements by name; unknown names are a safe no-op.
    inventory_service.decrement_by_name("Water 2L", 2)
    assert inventory_service.get_item(wid)["stock"] == 5
    inventory_service.decrement_by_name("AC", 1)      # not an inventory item → no error
    assert inventory_service.get_item(wid)["stock"] == 5


# ─────────────────────────────────────────────────────────────────────────
# Water reconciliation (shift close + handover)
# ─────────────────────────────────────────────────────────────────────────

def _wid(name):
    return next(it["id"] for it in inventory_service.list_items() if it["name"] == name)


def test_water_count_on_close_trues_up_and_needs_reason():
    wid = _wid("Water 2L")
    inventory_service.update_item(wid, stock=40)

    # 3 cartons × 12 = 36 → short 4 vs 40; no reason → refused, stock untouched.
    r = cash_service.close_day(
        D, counted_cash=0, reason="", actor={"userId": "u", "name": "U"},
        water=[{"item_id": wid, "carton_size": 12, "cartons": 3, "loose": 0}])
    assert not r["success"] and r.get("code") == "water_reason_required"
    assert inventory_service.get_item(wid)["stock"] == 40

    # With a reason → closes and trues the stock up to the physical count (36).
    r = cash_service.close_day(
        D, counted_cash=0, reason="", actor={"userId": "u", "name": "U"},
        water=[{"item_id": wid, "carton_size": 12, "cartons": 3, "loose": 0, "reason": "4 broke"}])
    assert r["success"], r
    assert r["day"]["water"][0]["counted"] == 36
    assert r["day"]["water"][0]["difference"] == -4
    assert inventory_service.get_item(wid)["stock"] == 36


def test_water_count_on_handover_trues_up_only_on_accept():
    wid = _wid("Water 1L")
    inventory_service.update_item(wid, stock=24)

    # Short with no reason → refused.
    bad = cash_service.record_handover(
        amount=0, to_user_id="x", to_name="X", note="", actor={"userId": "d", "name": "D"},
        water=[{"item_id": wid, "carton_size": 12, "cartons": 1, "loose": 0}])
    assert not bad["success"] and bad.get("code") == "water_reason_required"

    # 1×12 + 8 = 20, short 4 with a reason → pending; stock NOT changed yet.
    r = cash_service.record_handover(
        amount=0, to_user_id="ravi", to_name="Ravi", note="", actor={"userId": "day", "name": "Day"},
        water=[{"item_id": wid, "carton_size": 12, "cartons": 1, "loose": 8, "reason": "short"}])
    assert r["success"], r
    assert inventory_service.get_item(wid)["stock"] == 24

    # Incoming staff accepts → stock trued-up to the counted 20.
    cash_service.accept_handover(r["handover"]["id"], actor={"userId": "ravi", "name": "Ravi"})
    assert inventory_service.get_item(wid)["stock"] == 20


def test_water_carton_math_and_bad_size():
    wid = _wid("Water 2L")
    inventory_service.update_item(wid, stock=0)
    # 2 cartons × 9 + 3 loose = 21.
    r = cash_service.close_day(
        D, counted_cash=0, reason="", actor={"userId": "u", "name": "U"},
        water=[{"item_id": wid, "carton_size": 9, "cartons": 2, "loose": 3, "reason": "restocked"}])
    assert r["success"] and r["day"]["water"][0]["counted"] == 21
    assert inventory_service.get_item(wid)["stock"] == 21
    # A carton size other than 9/12 is rejected.
    bad = cash_service.close_day(
        NEXT, counted_cash=0, reason="", actor={"userId": "u", "name": "U"},
        water=[{"item_id": wid, "carton_size": 10, "cartons": 1, "loose": 0}])
    assert not bad["success"]


def test_compute_day_includes_water_expected():
    names = {w["name"] for w in cash_service.compute_day(D)["water_expected"]}
    assert "Water 2L" in names and "Water 1L" in names


# ─────────────────────────────────────────────────────────────────────────
# Routes + permissions
# ─────────────────────────────────────────────────────────────────────────

def test_quick_sale_route_and_permissions(client, admin, staff):
    inv = client.get("/inventory", headers=admin).json()
    assert inv["success"]
    wid = next(i["id"] for i in inv["items"] if i["name"] == "Water 2L")
    client.put(f"/inventory/{wid}", headers=admin, json={"stock": 20})

    r = client.post("/inventory/sell", headers=admin,
                    json={"item_id": wid, "quantity": 2, "method": "cash"}).json()
    assert r["success"], r
    assert r["stock"] == 18

    # Housekeeping may not sell.
    r = client.post("/inventory/sell", headers=staff, json={"item_id": wid, "quantity": 1})
    assert r.status_code in (401, 403)


def test_cash_users_and_handover_accept_routes(client, admin, manager, staff):
    # Staff dropdown is available to managers (not the admin-only /api/users).
    u = client.get("/cash/users", headers=manager).json()
    assert u["success"] and isinstance(u["users"], list)
    # Housekeeping can't see it (no cash.closure).
    assert client.get("/cash/users", headers=staff).status_code in (401, 403)

    # Create a handover then accept it via the route → verified.
    h = client.post("/cash/handover", headers=manager,
                    json={"amount": 500, "to_user_id": "someone", "to_name": "Someone",
                          "cash_reason": "shift change"}).json()
    assert h["success"], h
    hid = h["handover"]["id"]
    acc = client.post(f"/cash/handover/{hid}/accept", headers=admin).json()
    assert acc["success"] and acc["handover"]["status"] == "accepted"


def test_cash_closure_permissions(client, admin, manager, staff):
    # Manager can view + close the day.
    assert client.get("/cash/day", headers=manager).json()["success"]
    # Manager cannot record a takeaway (admin-only money-out of custody).
    assert client.post("/cash/takeaway", headers=manager,
                       json={"amount": 100}).status_code in (401, 403)
    # Admin can.
    assert client.get("/cash/day", headers=admin).json()["success"]
    # Housekeeping is locked out of the day entirely.
    assert client.get("/cash/day", headers=staff).status_code in (401, 403)
