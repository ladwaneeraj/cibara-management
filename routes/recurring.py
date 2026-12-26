"""
Recurring expenses + vendor consolidated-billing routes.

These power the new Expenses workspace's "Recurring" and "Vendor Bills"
sections. Every rupee that actually moves is still written through the same
expenses collection + totals counter that /add_expense uses, so GST reports,
analytics, the transaction log and the cash tally are unaffected — this
module only adds the scheduling (recurring_service) and the pay-then-bill
grouping (vendor_ledger_service) on top.

Write endpoints are admin-gated (expense.manage); reads need expense.view.
"""

import logging
from flask import Blueprint, request, jsonify
from datetime import datetime
from firebase_admin import firestore

from config import db, totals_ref, IST, invalidate_rooms_and_totals
from services import expense_service, recurring_service, vendor_ledger_service
from services.auth_service import requires_permission, load_current_user

logger = logging.getLogger(__name__)

recurring_bp = Blueprint("recurring", __name__)


# ---------------------------------------------------------------------------
# Shared: book one real expense (expenses collection + totals) in one batch.
# Mirrors routes/reports.py::add_expense so cash tally stays consistent.
# ---------------------------------------------------------------------------

def _book_expense(fields: dict) -> str | None:
    """Write an expense doc + (for transaction type) bump the counter, atomically.
    Returns the new doc id, or None on failure."""
    entry = dict(fields)
    entry.setdefault("time", datetime.now(IST).strftime("%H:%M"))
    amount = int(round(float(entry.get("amount", 0) or 0)))
    entry["amount"] = amount
    expense_type = entry.get("expense_type", "transaction")
    try:
        batch = db.batch()
        doc_id = expense_service.write_expense(entry, batch=batch)
        if expense_type == "transaction":
            batch.update(totals_ref.document("current_totals"),
                         {"expenses": firestore.Increment(amount)})
        batch.commit()
        invalidate_rooms_and_totals()
        return doc_id if isinstance(doc_id, str) else None
    except Exception as e:
        logger.error(f"recurring._book_expense failed: {e}")
        return None


def _actor() -> dict:
    return load_current_user() or {}


# ===========================================================================
# RECURRING TEMPLATES
# ===========================================================================

@recurring_bp.route("/recurring/list", methods=["GET"])
@requires_permission("expense.view")
def recurring_list():
    try:
        include_inactive = request.args.get("all", "1") != "0"
        items = recurring_service.list_recurring(include_inactive=include_inactive)
        for t in items:
            t["due"] = recurring_service.due_state(t.get("next_due", ""))
        # Light summary for the dashboard header.
        monthly_committed = 0
        for t in items:
            if not t.get("active", True):
                continue
            amt = int(t.get("amount", 0) or 0)
            freq = t.get("frequency", "monthly")
            factor = {"weekly": 4.33, "monthly": 1, "quarterly": 1 / 3,
                      "half_yearly": 1 / 6, "yearly": 1 / 12}.get(freq, 1)
            monthly_committed += int(round(amt * factor))
        return jsonify(success=True, items=items,
                       monthly_committed=monthly_committed)
    except Exception as e:
        logger.error(f"recurring_list failed: {e}")
        return jsonify(success=False, message=str(e)), 500


@recurring_bp.route("/recurring", methods=["POST"])
@requires_permission("expense.manage")
def recurring_create():
    try:
        data = request.json or {}
        doc_id = recurring_service.create_recurring(data, actor=_actor())
        if not doc_id:
            return jsonify(success=False, message="Could not create (name required)"), 400
        return jsonify(success=True, id=doc_id, item=recurring_service.get_recurring(doc_id))
    except Exception as e:
        logger.error(f"recurring_create failed: {e}")
        return jsonify(success=False, message=str(e)), 500


@recurring_bp.route("/recurring/<doc_id>", methods=["PATCH"])
@requires_permission("expense.manage")
def recurring_update(doc_id):
    try:
        data = request.json or {}
        ok = recurring_service.update_recurring(doc_id, data)
        if not ok:
            return jsonify(success=False, message="Update failed"), 400
        return jsonify(success=True, item=recurring_service.get_recurring(doc_id))
    except Exception as e:
        logger.error(f"recurring_update failed: {e}")
        return jsonify(success=False, message=str(e)), 500


@recurring_bp.route("/recurring/<doc_id>", methods=["DELETE"])
@requires_permission("expense.manage")
def recurring_delete(doc_id):
    try:
        ok = recurring_service.delete_recurring(doc_id)
        return jsonify(success=ok)
    except Exception as e:
        logger.error(f"recurring_delete failed: {e}")
        return jsonify(success=False, message=str(e)), 500


@recurring_bp.route("/recurring/<doc_id>/pay", methods=["POST"])
@requires_permission("expense.manage")
def recurring_pay(doc_id):
    """
    Book one cycle's payment from a template.

    fixed mode        → writes one expense of the template amount (or an
                        overridden amount) and advances next_due.
    consolidated mode → writes the expense AND links it to this month's vendor
                        ledger (so it counts toward the month-end bill); the
                        schedule is advanced when the ledger is closed.
    """
    try:
        tpl = recurring_service.get_recurring(doc_id)
        if not tpl:
            return jsonify(success=False, message="Template not found"), 404
        data = request.json or {}
        date_str = (data.get("date") or datetime.now(IST).strftime("%Y-%m-%d"))[:10]
        amount = int(round(float(data.get("amount", tpl.get("amount", 0)) or 0)))
        if amount <= 0:
            return jsonify(success=False, message="Amount must be greater than zero"), 400
        method = (data.get("payment_method") or tpl.get("payment_method") or "cash").lower()
        exp_type = data.get("expense_type") or tpl.get("expense_type") or "transaction"
        actor = _actor()

        entry = {
            "date": date_str,
            "category": tpl.get("category", "others"),
            "description": data.get("description") or tpl.get("name", "Recurring expense"),
            "amount": amount,
            "payment_method": method,
            "expense_type": exp_type,
            "recurring_id": doc_id,
            "created_by": {"userId": actor.get("userId", "system"),
                           "name": actor.get("name", "system")},
        }
        if tpl.get("paid_to"):
            entry["paid_to"] = tpl["paid_to"]
        if tpl.get("vendor_name"):
            entry["vendor_name"] = tpl["vendor_name"]

        doc_id_exp = _book_expense(entry)
        if not doc_id_exp:
            return jsonify(success=False, message="Could not record expense"), 500

        ledger = None
        if tpl.get("billing_mode") == "consolidated" and tpl.get("vendor_name"):
            period = vendor_ledger_service.period_of(date_str)
            ledger = vendor_ledger_service.link_payment(
                vendor_name=tpl["vendor_name"], period=period,
                category=tpl.get("category", "others"), expense_id=doc_id_exp,
                amount=amount, date_str=date_str, method=method,
                vendor_gstin=tpl.get("vendor_gstin", ""), recurring_id=doc_id,
                actor=actor,
            )
            new_due = tpl.get("next_due", "")
        else:
            new_due = recurring_service.advance_after_payment(doc_id, date_str)

        return jsonify(success=True, expense_id=doc_id_exp, next_due=new_due,
                       ledger=ledger)
    except Exception as e:
        logger.error(f"recurring_pay failed: {e}")
        return jsonify(success=False, message=str(e)), 500


# ===========================================================================
# VENDOR LEDGERS (pay-then-bill consolidation)
# ===========================================================================

@recurring_bp.route("/vendor_ledgers", methods=["GET"])
@requires_permission("expense.view")
def vendor_ledgers_list():
    try:
        period = request.args.get("period", "")
        status = request.args.get("status", "")
        items = vendor_ledger_service.list_ledgers(period=period, status=status)
        open_due = sum(int(l.get("paid_total", 0) or 0)
                       for l in items if l.get("status") == "open")
        return jsonify(success=True, items=items, open_paid_total=open_due)
    except Exception as e:
        logger.error(f"vendor_ledgers_list failed: {e}")
        return jsonify(success=False, message=str(e)), 500


@recurring_bp.route("/expenses/vendors/suggest", methods=["GET"])
@requires_permission("expense.view")
def vendor_suggest():
    """Autocomplete the 'paid to' field from known vendors (their ledgers),
    so the same vendor is reused by one name instead of re-typed."""
    try:
        q = request.args.get("q", "")
        try:
            limit = max(1, min(20, int(request.args.get("limit", 8) or 8)))
        except (TypeError, ValueError):
            limit = 8
        ledgers = vendor_ledger_service.list_ledgers()
        vendors = vendor_ledger_service.suggest_vendors(ledgers, q, limit)
        return jsonify(success=True, vendors=vendors)
    except Exception as e:
        logger.error(f"vendor_suggest failed: {e}")
        return jsonify(success=False, message=str(e)), 500


@recurring_bp.route("/vendor_ledger/<doc_id>", methods=["GET"])
@requires_permission("expense.view")
def vendor_ledger_detail(doc_id):
    try:
        ledger = vendor_ledger_service.get_ledger(doc_id)
        if not ledger:
            return jsonify(success=False, message="Not found"), 404
        return jsonify(success=True, ledger=ledger)
    except Exception as e:
        logger.error(f"vendor_ledger_detail failed: {e}")
        return jsonify(success=False, message=str(e)), 500


@recurring_bp.route("/vendor_ledger/payment", methods=["POST"])
@requires_permission("expense.manage")
def vendor_ledger_add_payment():
    """
    Record one part-payment toward a vendor's month. Writes a real expense and
    links it to the {vendor, period} ledger (created on first payment).
    """
    try:
        data = request.json or {}
        vendor_name = (data.get("vendor_name") or "").strip()
        if not vendor_name:
            return jsonify(success=False, message="Vendor name is required"), 400
        amount = int(round(float(data.get("amount", 0) or 0)))
        if amount <= 0:
            return jsonify(success=False, message="Amount must be greater than zero"), 400
        date_str = (data.get("date") or datetime.now(IST).strftime("%Y-%m-%d"))[:10]
        category = data.get("category") or "others"
        method = (data.get("payment_method") or "cash").lower()
        exp_type = data.get("expense_type") or "transaction"
        actor = _actor()

        entry = {
            "date": date_str,
            "category": category,
            "description": data.get("description") or f"{vendor_name} — part payment",
            "amount": amount,
            "payment_method": method,
            "expense_type": exp_type,
            "vendor_name": vendor_name,
            "created_by": {"userId": actor.get("userId", "system"),
                           "name": actor.get("name", "system")},
        }
        doc_id_exp = _book_expense(entry)
        if not doc_id_exp:
            return jsonify(success=False, message="Could not record expense"), 500

        period = vendor_ledger_service.period_of(date_str)
        ledger = vendor_ledger_service.link_payment(
            vendor_name=vendor_name, period=period, category=category,
            expense_id=doc_id_exp, amount=amount, date_str=date_str,
            method=method, vendor_gstin=data.get("vendor_gstin", ""),
            recurring_id=data.get("recurring_id", ""), actor=actor,
        )
        return jsonify(success=True, expense_id=doc_id_exp, ledger=ledger)
    except Exception as e:
        logger.error(f"vendor_ledger_add_payment failed: {e}")
        return jsonify(success=False, message=str(e)), 500


@recurring_bp.route("/vendor_ledger/<doc_id>/close", methods=["POST"])
@requires_permission("expense.manage")
def vendor_ledger_close(doc_id):
    """
    Enter the month-end bill and reconcile.

    The part-payments already counted as spend. If the bill exceeds what was
    paid, the shortfall is booked as ONE final expense (when book_shortfall is
    true) so the counter squares with the invoice; if the bill is less, the
    excess is remembered as a carry-forward credit (no counter change). The
    full GST invoice is stored on the ledger, and — so the bill's input-tax
    credit shows up in the GST/ITC report without double-counting the spend —
    the GST breakdown is stamped onto one representative expense leg.
    """
    try:
        ledger = vendor_ledger_service.get_ledger(doc_id)
        if not ledger:
            return jsonify(success=False, message="Not found"), 404
        data = request.json or {}
        bill_amount = int(round(float(data.get("bill_amount", 0) or 0)))
        if bill_amount <= 0:
            return jsonify(success=False, message="Bill amount is required"), 400
        bill_number = (data.get("bill_number") or "").strip()
        bill_date = (data.get("bill_date") or datetime.now(IST).strftime("%Y-%m-%d"))[:10]
        taxable = float(data.get("taxable_amount", 0) or 0)
        gst_rate = float(data.get("gst_rate", 0) or 0)
        gst_amount = float(data.get("gst_amount", 0) or 0)
        vendor_gstin = (data.get("vendor_gstin") or ledger.get("vendor_gstin", "")).strip().upper()
        book_shortfall = bool(data.get("book_shortfall", True))
        actor = _actor()

        rec = vendor_ledger_service.reconcile_preview(ledger, bill_amount)
        adj_id = ""

        # Book the shortfall (bill > paid) as one final balancing expense so
        # the cash tally matches the invoice total.
        if rec["shortfall"] > 0 and book_shortfall:
            adj_entry = {
                "date": bill_date,
                "category": ledger.get("category", "others"),
                "description": f"{ledger.get('vendor_name','Vendor')} — bill balance "
                               f"({ledger.get('period','')})",
                "amount": rec["shortfall"],
                "payment_method": (data.get("payment_method") or "cash").lower(),
                "expense_type": data.get("expense_type") or "transaction",
                "vendor_name": ledger.get("vendor_name", ""),
                "vendor_ledger_id": doc_id,
                "created_by": {"userId": actor.get("userId", "system"),
                               "name": actor.get("name", "system")},
            }
            adj_id = _book_expense(adj_entry) or ""

        # Stamp the GST invoice onto one leg (the shortfall leg if we just made
        # one, else the latest part-payment) so /expenses_gst reports the ITC
        # exactly once, without re-adding the amount.
        if gst_amount > 0 or taxable > 0:
            stamp_target = adj_id
            if not stamp_target:
                payments = ledger.get("payments") or []
                for p in reversed(payments):
                    if p.get("expense_id"):
                        stamp_target = p["expense_id"]
                        break
            if stamp_target:
                expense_service.update_expense(stamp_target, {
                    "has_gst": True,
                    "vendor_name": ledger.get("vendor_name", ""),
                    "vendor_gstin": vendor_gstin,
                    "taxable_amount": taxable,
                    "gst_rate": gst_rate,
                    "gst_amount": gst_amount,
                    "invoice_number": bill_number,
                    "invoice_date": bill_date,
                    "vendor_ledger_id": doc_id,
                })

        ok = vendor_ledger_service.apply_bill(
            doc_id, bill_number=bill_number, bill_date=bill_date,
            bill_amount=bill_amount, taxable_amount=taxable, gst_rate=gst_rate,
            gst_amount=gst_amount, vendor_gstin=vendor_gstin,
            adjustment_expense_id=adj_id,
            invoice_photo_url=data.get("invoice_photo_url", ""), actor=actor,
        )
        if not ok:
            return jsonify(success=False, message="Could not save bill"), 500

        # Advance the linked recurring template's schedule now that the month
        # is closed.
        rid = ledger.get("recurring_id", "")
        if rid:
            recurring_service.advance_after_payment(rid, bill_date)

        return jsonify(success=True, reconcile=rec, adjustment_expense_id=adj_id,
                       ledger=vendor_ledger_service.get_ledger(doc_id))
    except Exception as e:
        logger.error(f"vendor_ledger_close failed: {e}")
        return jsonify(success=False, message=str(e)), 500


@recurring_bp.route("/vendor_ledger/<doc_id>/status", methods=["POST"])
@requires_permission("expense.manage")
def vendor_ledger_status(doc_id):
    try:
        status = (request.json or {}).get("status", "")
        ok = vendor_ledger_service.set_status(doc_id, status)
        return jsonify(success=ok)
    except Exception as e:
        logger.error(f"vendor_ledger_status failed: {e}")
        return jsonify(success=False, message=str(e)), 500
