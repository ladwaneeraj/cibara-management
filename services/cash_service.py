"""
Cash Service — end-of-day drawer closure, takeaway and shift handover.

The drawer runs as ONE carry-forward balance:

    expected_cash(D) = opening_balance(D) + cash_in(D) - cash_out(D)

    opening_balance(D) = closing_balance of the most recent CLOSED day < D
    closing_balance(X) = counted_cash(X) - takeaways(X)   (what stayed in the drawer)

    cash_in(D)  = cash room/service receipts + cash counter (water) sales
    cash_out(D) = cash drawer expenses + cash refunds

Handovers (shift change) are custody transfers — they record who holds the
running cash, and do NOT change the drawer total, so they never enter the
math above. Takeaways (an admin takes the day's cash home) happen AFTER the
close, so they don't reduce D's expected either — they only lower the NEXT
day's opening balance.

All figures are derived live from the authoritative `payments`, `expenses`
and `counter_sales` collections; the closure document stores a snapshot of
them at the moment the day was locked.

Collections: cash_days/{YYYY-MM-DD}, cash_takeaways, cash_handovers,
counter_sales. All timestamps IST.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

from firebase_admin import firestore as fa_firestore

from services import payment_service, expense_service, inventory_service

logger = logging.getLogger(__name__)

_IST = timezone(timedelta(hours=5, minutes=30))

_REFUND_TYPES = frozenset({
    "refund", "checkout_refund", "manual_refund", "booking_cancel_refund",
})

_db = None
_days_ref = None
_takeaways_ref = None
_handovers_ref = None
_sales_ref = None


def init(db):
    global _db, _days_ref, _takeaways_ref, _handovers_ref, _sales_ref
    _db = db
    _days_ref = db.collection("cash_days")
    _takeaways_ref = db.collection("cash_takeaways")
    _handovers_ref = db.collection("cash_handovers")
    _sales_ref = db.collection("counter_sales")
    logger.info("CashService initialised")


# ---------------------------------------------------------------------------
# Date helpers
# ---------------------------------------------------------------------------

def today_ist() -> str:
    return datetime.now(_IST).strftime("%Y-%m-%d")


def _now_ist() -> str:
    return datetime.now(_IST).strftime("%Y-%m-%d %H:%M:%S")


def _next_day(date_str: str) -> str:
    return (datetime.strptime(date_str, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")


def _prev_day(date_str: str) -> str:
    return (datetime.strptime(date_str, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")


def _amt(v) -> int:
    try:
        return int(round(float(v or 0)))
    except (TypeError, ValueError):
        return 0


# ---------------------------------------------------------------------------
# Water / counter-stock reconciliation (shift close + handover)
#
# A count is physical: cartons × pack size (9 or 12) + loose bottles. We
# recompute `counted` server-side (never trust the client's arithmetic) and
# compare it to the live inventory stock (the "expected"). A short/over needs
# a reason. On accept/close the stock is trued-up to the physical count.
# Only items the operator actually counted are passed in; untouched items are
# left alone.
# ---------------------------------------------------------------------------

def _build_water(water_in) -> tuple:
    """Validate + compute counted/expected/variance per item.
    Returns (rows, error_message). error_message is None on success."""
    if not water_in:
        return [], None
    try:
        items = {it["id"]: it for it in inventory_service.list_items()}
    except Exception as e:  # noqa: BLE001
        logger.warning("water count: inventory read failed: %s", e)
        items = {}
    out = []
    for w in water_in:
        iid = str((w or {}).get("item_id") or "").strip()
        it = items.get(iid)
        if not it:
            continue  # unknown / removed / inactive item — skip, don't fail
        size = _amt(w.get("carton_size"))
        if size not in (9, 12):
            return None, "Carton size must be 9 or 12"
        cartons = max(0, _amt(w.get("cartons")))
        loose = max(0, _amt(w.get("loose")))
        counted = cartons * size + loose
        expected = _amt(it.get("stock"))
        diff = counted - expected
        reason = str(w.get("reason") or "").strip()
        if diff != 0 and not reason:
            word = "short" if diff < 0 else "over"
            return None, f"Add a reason for {it['name']} ({word} {abs(diff)})"
        out.append({
            "item_id": iid, "name": it.get("name") or "",
            "carton_size": size, "cartons": cartons, "loose": loose,
            "counted": counted, "expected": expected, "difference": diff,
            "reason": reason,
        })
    return out, None


def _true_up_water(rows, actor_id: str = "shift_close") -> None:
    """Set each counted item's stock to the physical count (idempotent)."""
    for w in rows or ():
        try:
            inventory_service.update_item(w["item_id"], stock=w["counted"], actor=actor_id)
        except Exception as e:  # noqa: BLE001
            logger.warning("water true-up for %s failed: %s", w.get("item_id"), e)


# ---------------------------------------------------------------------------
# Counter sales (walk-in water, etc.)
# ---------------------------------------------------------------------------

def record_counter_sale(sale: dict) -> str | None:
    """Persist one walk-in sale. Returns the new doc id (or None)."""
    if _sales_ref is None:
        return None
    try:
        doc = dict(sale)
        doc.setdefault("created_at", datetime.now(timezone.utc).isoformat())
        doc.setdefault("date", today_ist())
        doc.setdefault("time", datetime.now(_IST).strftime("%H:%M"))
        doc["amount"] = _amt(doc.get("amount"))
        ref = _sales_ref.document()
        ref.set(doc)
        return ref.id
    except Exception as e:  # noqa: BLE001
        logger.error("CashService record_counter_sale failed: %s", e)
        return None


def list_counter_sales(date: str) -> list:
    if _sales_ref is None:
        return []
    try:
        q = _sales_ref.where(filter=fa_firestore.FieldFilter("date", "==", date))
        out = []
        for snap in q.stream():
            d = snap.to_dict() or {}
            d["id"] = snap.id
            out.append(d)
        out.sort(key=lambda s: s.get("time", ""))
        return out
    except Exception as e:  # noqa: BLE001
        logger.error("CashService list_counter_sales(%s) failed: %s", date, e)
        return []


# ---------------------------------------------------------------------------
# Day computation
# ---------------------------------------------------------------------------

def _sum_cash_flows(date: str, sales: list) -> dict:
    """Return the live cash in/out breakdown for a single IST day."""
    nxt = _next_day(date)

    # Cash IN — room / service receipts from the payments ledger.
    rows = payment_service.query_payments_by_date_range(date, nxt)
    cash_receipts = sum(
        _amt(r.get("amount")) for r in payment_service.receipt_rows(rows)
        if r.get("method") == "cash"
    )
    online_receipts = sum(
        _amt(r.get("amount")) for r in payment_service.receipt_rows(rows)
        if r.get("method") in ("online", "ota")
    )
    # Cash refunds (money OUT of the drawer). Missing method ⇒ cash (desk refund).
    cash_refunds = sum(
        _amt(r.get("amount")) for r in rows
        if r.get("type") in _REFUND_TYPES and not r.get("voided")
        and (r.get("method") or "cash") == "cash"
    )

    # Cash counter (water) sales.
    cash_sales = sum(_amt(s.get("amount")) for s in sales if s.get("method") == "cash")
    online_sales = sum(_amt(s.get("amount")) for s in sales if s.get("method") != "cash")

    # Cash drawer expenses (transaction-type cash leg). Missing fields ⇒ cash drawer.
    exps = expense_service.query_expenses_by_date_range(date, nxt)
    cash_expenses = sum(
        _amt(e.get("amount")) for e in exps
        if (e.get("payment_method") or "cash") == "cash"
        and (e.get("expense_type") or "transaction") == "transaction"
    )

    cash_in = cash_receipts + cash_sales
    cash_out = cash_expenses + cash_refunds
    return {
        "cash_in": {
            "receipts": cash_receipts,
            "water_sales": cash_sales,
            "total": cash_in,
        },
        "cash_out": {
            "expenses": cash_expenses,
            "refunds": cash_refunds,
            "total": cash_out,
        },
        "online_in": online_receipts + online_sales,
    }


def _closing_balance(date: str, day_doc: dict) -> int:
    """What physically stayed in the drawer after a closed day = counted − takeaways."""
    counted = _amt(day_doc.get("counted_cash"))
    takeaways = sum(_amt(t.get("amount")) for t in list_takeaways(date))
    return counted - takeaways


def opening_balance_for(date: str, _max_lookback: int = 31) -> int:
    """Carry-forward opening = closing of the most recent CLOSED day before `date`.

    shortcut: only looks back _max_lookback days for the last closed day; a
    longer gap reads opening as ₹0. Raise it if the desk ever skips closing
    for more than a month.
    """
    if _days_ref is None:
        return 0
    probe = _prev_day(date)
    for _ in range(_max_lookback):
        try:
            snap = _days_ref.document(probe).get()
        except Exception:  # noqa: BLE001
            return 0
        if snap.exists:
            d = snap.to_dict() or {}
            if d.get("status") == "closed":
                return _closing_balance(probe, d)
        probe = _prev_day(probe)
    return 0


def compute_day(date: str) -> dict:
    """Full day state: live figures + any stored closure + takeaways/handovers/sales."""
    sales = list_counter_sales(date)
    flows = _sum_cash_flows(date, sales)
    opening = opening_balance_for(date)
    expected = opening + flows["cash_in"]["total"] - flows["cash_out"]["total"]

    closure = None
    if _days_ref is not None:
        try:
            snap = _days_ref.document(date).get()
            if snap.exists:
                closure = snap.to_dict() or {}
        except Exception as e:  # noqa: BLE001
            logger.warning("compute_day read closure failed: %s", e)

    return {
        "date": date,
        "opening_balance": opening,
        "cash_in": flows["cash_in"],
        "cash_out": flows["cash_out"],
        "online_in": flows["online_in"],
        "expected_cash": expected,
        "status": (closure or {}).get("status", "open"),
        "closure": closure,
        "takeaways": list_takeaways(date),
        "handovers": list_handovers(date),
        "sales": sales,
        "water_expected": _water_expected(),
    }


def _water_expected() -> list:
    """Active counter-stock items with their current stock (the shift-close
    'expected' to count against). [] on any error — never blocks the day."""
    try:
        return [
            {"item_id": it["id"], "name": it["name"], "stock": _amt(it.get("stock"))}
            for it in inventory_service.list_items()
        ]
    except Exception as e:  # noqa: BLE001
        logger.warning("water_expected failed: %s", e)
        return []


# ---------------------------------------------------------------------------
# Close the day
# ---------------------------------------------------------------------------

def close_day(date: str, counted_cash, reason: str, actor: dict, *, water=None) -> dict:
    if _days_ref is None:
        return {"success": False, "message": "Service not initialised"}
    counted = _amt(counted_cash)
    if counted < 0:
        return {"success": False, "message": "Counted cash cannot be negative"}
    water_rows, werr = _build_water(water)
    if werr:
        return {"success": False, "message": werr, "code": "water_reason_required"}
    doc_ref = _days_ref.document(date)
    try:
        existing = doc_ref.get()
        if existing.exists and (existing.to_dict() or {}).get("status") == "closed":
            return {"success": False, "message": "This day is already closed", "code": "already_closed"}

        state = compute_day(date)
        expected = _amt(state["expected_cash"])
        difference = counted - expected
        if difference != 0 and not str(reason or "").strip():
            return {"success": False, "message": "A reason is required for a shortage or excess",
                    "code": "reason_required"}

        day = {
            "date": date,
            "status": "closed",
            "opening_balance": _amt(state["opening_balance"]),
            "cash_in": state["cash_in"],
            "cash_out": state["cash_out"],
            "expected_cash": expected,
            "counted_cash": counted,
            "difference": difference,
            "reason": str(reason or "").strip(),
            "water": water_rows,
            "closed_by": {"userId": actor.get("userId", "system"),
                          "name": actor.get("name", "system")},
            "closed_at": _now_ist(),
        }
        doc_ref.set(day)
        # A day close is final (no separate accept), so true up stock now.
        _true_up_water(water_rows, actor.get("userId", "system"))
        return {"success": True, "day": day}
    except Exception as e:  # noqa: BLE001
        logger.error("CashService close_day(%s) failed: %s", date, e)
        return {"success": False, "message": str(e)}


# ---------------------------------------------------------------------------
# Takeaway (admin takes the day's cash home)
# ---------------------------------------------------------------------------

def record_takeaway(date: str, amount, note: str, actor: dict) -> dict:
    if _takeaways_ref is None:
        return {"success": False, "message": "Service not initialised"}
    amt = _amt(amount)
    if amt <= 0:
        return {"success": False, "message": "Amount must be at least ₹1"}
    try:
        row = {
            "date": date,                     # the cash-day the money belongs to
            "taken_on": today_ist(),          # the day the admin actually took it
            "amount": amt,
            "note": str(note or "").strip(),
            "admin": {"userId": actor.get("userId", "system"),
                      "name": actor.get("name", "system")},
            "time": datetime.now(_IST).strftime("%H:%M"),
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        _takeaways_ref.document().set(row)
        return {"success": True, "takeaway": row}
    except Exception as e:  # noqa: BLE001
        logger.error("CashService record_takeaway failed: %s", e)
        return {"success": False, "message": str(e)}


def list_takeaways(date: str) -> list:
    if _takeaways_ref is None:
        return []
    try:
        q = _takeaways_ref.where(filter=fa_firestore.FieldFilter("date", "==", date))
        out = [s.to_dict() or {} for s in q.stream()]
        out.sort(key=lambda t: t.get("time", ""))
        return out
    except Exception as e:  # noqa: BLE001
        logger.error("CashService list_takeaways(%s) failed: %s", date, e)
        return []


# ---------------------------------------------------------------------------
# Handover (shift change — custody transfer, balance-neutral)
# ---------------------------------------------------------------------------

def record_handover(amount, to_user_id: str, to_name: str, note: str, actor: dict,
                    *, water=None, cash_reason: str = "") -> dict:
    """Create a PENDING shift handover: the outgoing staff's counted cash + an
    optional water count, passed to the incoming staff. They confirm it with
    accept_handover(); only then is it 'accepted' (verified) and the stock
    trued-up. The cash is custody-only (balance-neutral — it doesn't change the
    drawer total), but the counted amount is checked against the running
    expected so a shortage at the shift change is recorded with a reason."""
    if _handovers_ref is None:
        return {"success": False, "message": "Service not initialised"}
    amt = _amt(amount)
    if amt < 0:
        return {"success": False, "message": "Amount cannot be negative"}
    to_name = str(to_name or "").strip()
    if not to_name:
        return {"success": False, "message": "Select the incoming staff"}
    water_rows, werr = _build_water(water)
    if werr:
        return {"success": False, "message": werr, "code": "water_reason_required"}
    expected = _amt(compute_day(today_ist())["expected_cash"])
    cash_diff = amt - expected
    if cash_diff != 0 and not str(cash_reason or "").strip():
        return {"success": False, "message": "A reason is required for a cash shortage or excess",
                "code": "reason_required"}
    try:
        row = {
            "date": today_ist(),
            "amount": amt,
            "cash_expected": expected,
            "cash_difference": cash_diff,
            "cash_reason": str(cash_reason or "").strip(),
            "water": water_rows,
            "from_user": {"userId": actor.get("userId", "system"),
                          "name": actor.get("name", "system")},
            "to_user": {"userId": str(to_user_id or "").strip(), "name": to_name},
            "to_name": to_name,                 # kept for display / back-compat
            "status": "pending",
            "note": str(note or "").strip(),
            "time": datetime.now(_IST).strftime("%H:%M"),
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        ref = _handovers_ref.document()
        ref.set(row)
        return {"success": True, "handover": {**row, "id": ref.id}}
    except Exception as e:  # noqa: BLE001
        logger.error("CashService record_handover failed: %s", e)
        return {"success": False, "message": str(e)}


def accept_handover(handover_id: str, actor: dict) -> dict:
    """Incoming staff confirms receipt → status 'accepted', recording who verified it."""
    if _handovers_ref is None:
        return {"success": False, "message": "Service not initialised"}
    if not handover_id:
        return {"success": False, "message": "handover_id is required"}
    ref = _handovers_ref.document(handover_id)
    try:
        snap = ref.get()
        if not snap.exists:
            return {"success": False, "message": "Handover not found"}
        h = snap.to_dict() or {}
        if h.get("status") == "accepted":
            return {"success": False, "message": "This handover is already accepted",
                    "code": "already_accepted"}
        upd = {
            "status": "accepted",
            "accepted_by": {"userId": actor.get("userId", "system"),
                            "name": actor.get("name", "system")},
            "accepted_at": _now_ist(),
        }
        ref.update(upd)
        # Verified by the incoming staff → true up counter stock to their count.
        _true_up_water(h.get("water") or [], actor.get("userId", "system"))
        return {"success": True, "handover": {**h, **upd, "id": handover_id}}
    except Exception as e:  # noqa: BLE001
        logger.error("CashService accept_handover failed: %s", e)
        return {"success": False, "message": str(e)}


def list_handovers(date: str) -> list:
    if _handovers_ref is None:
        return []
    try:
        q = _handovers_ref.where(filter=fa_firestore.FieldFilter("date", "==", date))
        out = [{**(s.to_dict() or {}), "id": s.id} for s in q.stream()]
        out.sort(key=lambda h: h.get("time", ""))
        return out
    except Exception as e:  # noqa: BLE001
        logger.error("CashService list_handovers(%s) failed: %s", date, e)
        return []


def list_pending_handovers() -> list:
    """All unaccepted handovers (any day), newest first — shown so the incoming
    staff can accept even one created late the previous night."""
    if _handovers_ref is None:
        return []
    try:
        q = _handovers_ref.where(filter=fa_firestore.FieldFilter("status", "==", "pending"))
        out = [{**(s.to_dict() or {}), "id": s.id} for s in q.stream()]
        out.sort(key=lambda h: (h.get("date", ""), h.get("time", "")), reverse=True)
        return out
    except Exception as e:  # noqa: BLE001
        logger.error("CashService list_pending_handovers failed: %s", e)
        return []


# ---------------------------------------------------------------------------
# History (viewable later)
# ---------------------------------------------------------------------------

def history(days: int = 30) -> dict:
    """Recent closed days + takeaway/handover history, newest first."""
    if _days_ref is None:
        return {"days": [], "takeaways": [], "handovers": []}
    try:
        days = max(1, min(int(days or 30), 180))
    except (TypeError, ValueError):
        days = 30
    start = (datetime.now(_IST) - timedelta(days=days)).strftime("%Y-%m-%d")
    try:
        day_q = _days_ref.where(filter=fa_firestore.FieldFilter("date", ">=", start))
        closed_days = sorted(
            ((s.to_dict() or {}) for s in day_q.stream()),
            key=lambda d: d.get("date", ""), reverse=True,
        )
        tk_q = _takeaways_ref.where(filter=fa_firestore.FieldFilter("date", ">=", start))
        takeaways = sorted(
            ((s.to_dict() or {}) for s in tk_q.stream()),
            key=lambda t: (t.get("date", ""), t.get("time", "")), reverse=True,
        )
        ho_q = _handovers_ref.where(filter=fa_firestore.FieldFilter("date", ">=", start))
        handovers = sorted(
            ((s.to_dict() or {}) for s in ho_q.stream()),
            key=lambda h: (h.get("date", ""), h.get("time", "")), reverse=True,
        )
        return {"days": closed_days, "takeaways": takeaways, "handovers": handovers}
    except Exception as e:  # noqa: BLE001
        logger.error("CashService history failed: %s", e)
        return {"days": [], "takeaways": [], "handovers": []}
