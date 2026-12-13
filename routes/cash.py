"""
Cash & counter-sales routes.

End-of-day cash closure, cash takeaway, shift handover (cash_service) and
the sellable counter stock / quick-sale (inventory_service).

Permissions (services/permissions.py):
    cash.closure     view the day, close it, record a handover, see history
    cash.takeaway    record who took the day's cash home (admin)
    inventory.sell   quick-sell a stock item (walk-in)
    inventory.manage edit items, price and stock (admin)
Reading the item list is open to any logged-in user (needed to render the
quick-sale sheet).
"""

from __future__ import annotations

from flask import Blueprint, request, jsonify, g
from firebase_admin import firestore

from config import db, logger, totals_ref, invalidate_rooms_and_totals
from services import cash_service, inventory_service
from services.auth_service import requires_permission, login_required, load_current_user
from services.audit_log import write_log
from services.request_guard import guard_duplicate_submit

cash_bp = Blueprint("cash", __name__)


def _actor() -> dict:
    try:
        u = getattr(g, "current_user", None)
        if u and u.get("userId"):
            return u
    except Exception:
        pass
    return load_current_user() or {}


def _date_arg(default=None) -> str:
    d = (request.args.get("date") or (request.get_json(silent=True) or {}).get("date") or "").strip()
    return d or (default if default is not None else cash_service.today_ist())


def _water_audit(rows) -> list:
    """Compact water-count summary for the audit log (name/counted/variance)."""
    return [{"item": w.get("name"), "counted": w.get("counted"),
             "difference": w.get("difference")} for w in (rows or [])]


# ═══════════════════════════════════════════════════════════════════════════
# End-of-day cash
# ═══════════════════════════════════════════════════════════════════════════

@cash_bp.route("/cash/day", methods=["GET"])
@requires_permission("cash.closure")
def cash_day():
    try:
        day = cash_service.compute_day(_date_arg())
        # Pending handovers are global (not date-bound) so the incoming staff
        # sees one even if it was created late the previous night.
        day["pending_handovers"] = cash_service.list_pending_handovers()
        return jsonify(success=True, **day)
    except Exception as e:
        logger.error("cash_day failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


@cash_bp.route("/cash/users", methods=["GET"])
@requires_permission("cash.closure")
def cash_users():
    """Active staff for the handover 'hand over to' dropdown (managers need this,
    so it is gated by cash.closure, not the admin-only /api/users)."""
    try:
        out = []
        for d in db.collection("users").stream():
            u = d.to_dict() or {}
            if u.get("isActive") is False:
                continue
            out.append({"userId": d.id, "name": u.get("name") or d.id,
                        "role": u.get("role") or ""})
        out.sort(key=lambda x: x["name"].lower())
        return jsonify(success=True, users=out)
    except Exception as e:
        logger.error("cash_users failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


@cash_bp.route("/cash/close", methods=["POST"])
@requires_permission("cash.closure")
@guard_duplicate_submit()
def cash_close():
    try:
        body = request.get_json(silent=True) or {}
        result = cash_service.close_day(
            _date_arg(),
            body.get("counted_cash"),
            body.get("reason", ""),
            _actor(),
            water=body.get("water"),
        )
        if result.get("success"):
            d = result["day"]
            write_log("cash.close", target_collection="cash_days", target_id=d["date"],
                      metadata={"expected": d["expected_cash"], "counted": d["counted_cash"],
                                "difference": d["difference"], "reason": d["reason"],
                                "water": _water_audit(d.get("water"))})
            return jsonify(result)
        return jsonify(result), 409 if result.get("code") == "already_closed" else 400
    except Exception as e:
        logger.error("cash_close failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


@cash_bp.route("/cash/takeaway", methods=["POST"])
@requires_permission("cash.takeaway")
@guard_duplicate_submit()
def cash_takeaway():
    try:
        body = request.get_json(silent=True) or {}
        result = cash_service.record_takeaway(
            _date_arg(), body.get("amount"), body.get("note", ""), _actor())
        if result.get("success"):
            write_log("cash.takeaway", target_collection="cash_takeaways",
                      target_id=_date_arg(),
                      metadata={"amount": result["takeaway"]["amount"],
                                "note": result["takeaway"]["note"]})
            return jsonify(result)
        return jsonify(result), 400
    except Exception as e:
        logger.error("cash_takeaway failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


@cash_bp.route("/cash/handover", methods=["POST"])
@requires_permission("cash.closure")
@guard_duplicate_submit()
def cash_handover():
    try:
        body = request.get_json(silent=True) or {}
        result = cash_service.record_handover(
            body.get("amount"), body.get("to_user_id", ""),
            body.get("to_name", ""), body.get("note", ""), _actor(),
            water=body.get("water"), cash_reason=body.get("cash_reason", ""))
        if result.get("success"):
            h = result["handover"]
            write_log("cash.handover", target_collection="cash_handovers",
                      target_id=h.get("id") or h["date"],
                      metadata={"amount": h["amount"], "to": h["to_name"], "status": h["status"],
                                "cash_difference": h.get("cash_difference"),
                                "water": _water_audit(h.get("water"))})
            return jsonify(result)
        return jsonify(result), 400
    except Exception as e:
        logger.error("cash_handover failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


@cash_bp.route("/cash/handover/<handover_id>/accept", methods=["POST"])
@requires_permission("cash.closure")
@guard_duplicate_submit()
def cash_handover_accept(handover_id):
    try:
        result = cash_service.accept_handover(handover_id, _actor())
        if result.get("success"):
            h = result["handover"]
            write_log("cash.handover_accept", target_collection="cash_handovers",
                      target_id=handover_id,
                      metadata={"amount": h.get("amount"),
                                "accepted_by": (h.get("accepted_by") or {}).get("name"),
                                "water": _water_audit(h.get("water"))})
            return jsonify(result)
        return jsonify(result), 409 if result.get("code") == "already_accepted" else 400
    except Exception as e:
        logger.error("cash_handover_accept failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


@cash_bp.route("/cash/history", methods=["GET"])
@requires_permission("cash.closure")
def cash_history():
    try:
        return jsonify(success=True, **cash_service.history(request.args.get("days", 30)))
    except Exception as e:
        logger.error("cash_history failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


# ═══════════════════════════════════════════════════════════════════════════
# Inventory / quick-sale
# ═══════════════════════════════════════════════════════════════════════════

@cash_bp.route("/inventory", methods=["GET"])
@login_required
def inventory_list():
    try:
        # Admins managing stock want inactive items too (?all=1).
        inc = request.args.get("all") in ("1", "true", "yes")
        return jsonify(success=True, items=inventory_service.list_items(include_inactive=inc))
    except Exception as e:
        logger.error("inventory_list failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


@cash_bp.route("/inventory/sell", methods=["POST"])
@requires_permission("inventory.sell")
@guard_duplicate_submit()
def inventory_sell():
    try:
        body = request.get_json(silent=True) or {}
        item_id = (body.get("item_id") or "").strip()
        try:
            qty = int(body.get("quantity") or body.get("qty") or 1)
        except (TypeError, ValueError):
            qty = 0
        method = (body.get("method") or "cash").lower()
        if method not in ("cash", "online"):
            method = "cash"
        if not item_id or qty <= 0:
            return jsonify(success=False, message="Item and quantity are required"), 400

        sold = inventory_service.sell(item_id, qty)
        if not sold.get("success"):
            return jsonify(sold), 400
        item = sold["item"]
        amount = item["unit_price"] * qty
        actor = _actor()

        sale = {
            "item_id": item_id,
            "item": item["name"],
            "quantity": qty,
            "unit_price": item["unit_price"],
            "amount": amount,
            "method": method,
            "note": (body.get("note") or "").strip(),
            "sold_by": {"userId": actor.get("userId", "system"),
                        "name": actor.get("name", "system")},
        }
        sale_id = cash_service.record_counter_sale(sale)

        # Keep the running tally in step (same counter /add_on and /add_expense use).
        try:
            totals_ref.document("current_totals").update({method: firestore.Increment(amount)})
            invalidate_rooms_and_totals()
        except Exception as e:  # noqa: BLE001
            logger.warning("inventory_sell totals update skipped: %s", e)

        write_log("inventory.sell", target_collection="counter_sales", target_id=sale_id or "",
                  metadata={"item": item["name"], "qty": qty, "amount": amount, "method": method})
        return jsonify(success=True, sale={**sale, "id": sale_id},
                       stock=item["stock"],
                       message=f"Sold {qty}× {item['name']} (₹{amount})")
    except Exception as e:
        logger.error("inventory_sell failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


@cash_bp.route("/inventory", methods=["POST"])
@requires_permission("inventory.manage")
def inventory_add():
    try:
        body = request.get_json(silent=True) or {}
        result = inventory_service.add_item(
            body.get("name", ""), body.get("unit_price"),
            body.get("stock", 0), actor=_actor().get("userId", "system"))
        if result.get("success"):
            write_log("inventory.item_add", target_collection="inventory",
                      target_id=result.get("id", ""),
                      metadata={"name": body.get("name"), "unit_price": body.get("unit_price")})
            return jsonify(result)
        return jsonify(result), 400
    except Exception as e:
        logger.error("inventory_add failed: %s", e)
        return jsonify(success=False, message=str(e)), 500


@cash_bp.route("/inventory/<item_id>", methods=["PUT"])
@requires_permission("inventory.manage")
def inventory_update(item_id):
    try:
        body = request.get_json(silent=True) or {}
        kwargs = {"actor": _actor().get("userId", "system")}
        for f in ("name", "unit_price", "stock", "restock", "active"):
            if f in body:
                kwargs[f] = body.get(f)
        result = inventory_service.update_item(item_id, **kwargs)
        if result.get("success"):
            write_log("inventory.item_update", target_collection="inventory",
                      target_id=item_id, metadata={k: v for k, v in body.items()})
            return jsonify(result)
        return jsonify(result), 400
    except Exception as e:
        logger.error("inventory_update failed: %s", e)
        return jsonify(success=False, message=str(e)), 500
