"""
Vendor Ledger Service — the `vendor_ledgers` Firestore collection.

Solves the "pay several times, one bill at month end" case (water is the
canonical example): the lodge pays a vendor three times through the month,
and the vendor hands over ONE GST bill at the end. Each payment is a real
cash-out and is recorded as an ordinary expense via /add_expense (so it hits
the cash counter and the transaction log exactly once). This service groups
those payments under a single {vendor, period} ledger, tracks the running
paid total, and — when the final bill arrives — reconciles billed-vs-paid and
remembers the GST invoice so the bill flows into the GST / ITC report.

Key accounting rule: the part-payments ARE the spend. The month-end bill is a
reconciliation document, NOT a second expense. So closing a ledger never
re-adds the whole bill to the counter — at most it books the *difference*
(a shortfall still owed), which the route writes as one final expense.

Ledger document id is deterministic — "<vendor_key>__<period>" — so repeated
"add payment" calls for the same vendor+month always find the same ledger
without a query race.

Independent of config.py (which imports the services): the Firestore client
is injected via init(db).
"""

import logging
import re
from datetime import datetime, timezone

from firebase_admin import firestore as fa_firestore

logger = logging.getLogger(__name__)

_ref = None
_db = None

STATUS_OPEN = "open"       # payments accumulating, no bill yet
STATUS_BILLED = "billed"   # bill entered, difference may still be payable
STATUS_SETTLED = "settled" # billed and square (difference booked / credited)


def init(db):
    global _ref, _db
    _db = db
    _ref = db.collection("vendor_ledgers")
    logger.info("VendorLedgerService initialised (vendor_ledgers collection)")


# ---------------------------------------------------------------------------
# Identity helpers
# ---------------------------------------------------------------------------

def vendor_key(name: str) -> str:
    """Slugify a vendor name into a stable key (case/space/punct-insensitive)."""
    s = (name or "").strip().lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s or "vendor"


def period_of(ymd: str) -> str:
    """'2026-12-18' → '2026-12'. Falls back to current month on bad input."""
    if ymd and isinstance(ymd, str) and len(ymd) >= 7 and ymd[4] == "-":
        return ymd[:7]
    return datetime.now(timezone.utc).strftime("%Y-%m")


def _ledger_id(vkey: str, period: str) -> str:
    return f"{vkey}__{period}"


# ---------------------------------------------------------------------------
# Read
# ---------------------------------------------------------------------------

def get_ledger(doc_id: str) -> dict | None:
    if _ref is None or not doc_id:
        return None
    try:
        snap = _ref.document(doc_id).get()
        if not snap.exists:
            return None
        d = snap.to_dict() or {}
        d["_doc_id"] = snap.id
        return d
    except Exception as e:
        logger.error(f"VendorLedgerService get({doc_id}) failed: {e}")
        return None


def list_ledgers(period: str = "", status: str = "") -> list:
    if _ref is None:
        return []
    try:
        q = _ref
        if period:
            q = q.where(filter=fa_firestore.FieldFilter("period", "==", period))
        if status:
            q = q.where(filter=fa_firestore.FieldFilter("status", "==", status))
        out = []
        for snap in q.stream():
            d = snap.to_dict() or {}
            d["_doc_id"] = snap.id
            out.append(d)
        # Open first, then most recent period, then vendor name.
        order = {STATUS_OPEN: 0, STATUS_BILLED: 1, STATUS_SETTLED: 2}
        out.sort(key=lambda l: (order.get(l.get("status"), 9),
                                "0" if l.get("status") == STATUS_OPEN else "1",
                                -_period_rank(l.get("period", "")),
                                l.get("vendor_name", "")))
        return out
    except Exception as e:
        logger.error(f"VendorLedgerService list failed: {e}")
        return []


def _period_rank(period: str) -> int:
    try:
        y, m = period.split("-")
        return int(y) * 12 + int(m)
    except Exception:
        return 0


def suggest_vendors(ledgers: list, q: str = "", limit: int = 8) -> list:
    """Rank and de-duplicate known vendors for the "paid to" autocomplete.

    Pure function — callers pass ``list_ledgers()``; no Firestore here. One
    entry per vendor key (periods collapsed); ``period_balance`` is the
    paid_total of the vendor's most-recent OPEN period (0 if none open).
    An empty ``q`` returns all known vendors (recency first)."""
    ql = (q or "").strip().lower()
    qkey = vendor_key(q) if ql else ""
    by_key: dict = {}
    for l in (ledgers or []):
        name = (l.get("vendor_name") or "").strip()
        if not name:
            continue
        k = vendor_key(name)
        agg = by_key.get(k)
        if agg is None:
            agg = {"name": name, "key": k, "gstin": "", "period_balance": 0,
                   "ledger_id": "", "_rank": -1, "_open_rank": -1}
            by_key[k] = agg
        gstin = (l.get("vendor_gstin") or "").strip()
        if gstin:
            agg["gstin"] = gstin
        rank = _period_rank(l.get("period", ""))
        if rank >= agg["_rank"]:
            agg["_rank"] = rank
            agg["name"] = name
        if l.get("status") == STATUS_OPEN and rank >= agg["_open_rank"]:
            agg["_open_rank"] = rank
            agg["period_balance"] = int(l.get("paid_total", 0) or 0)
            agg["ledger_id"] = l.get("_doc_id", "") or _ledger_id(k, l.get("period", ""))

    def _match_rank(agg) -> int:
        if not ql:
            return 1
        if agg["key"].startswith(qkey) or agg["name"].lower().startswith(ql):
            return 0
        if qkey in agg["key"] or ql in agg["name"].lower():
            return 1
        return 9

    rows = [(_match_rank(a), a) for a in by_key.values()]
    rows = [(mr, a) for mr, a in rows if mr < 9]
    rows.sort(key=lambda t: (t[0], -t[1]["period_balance"], -t[1]["_rank"],
                             t[1]["name"].lower()))
    return [{"name": a["name"], "key": a["key"], "gstin": a["gstin"],
             "period_balance": a["period_balance"], "ledger_id": a["ledger_id"]}
            for _, a in rows[:limit]]


# ---------------------------------------------------------------------------
# Write — link a part-payment
# ---------------------------------------------------------------------------

def link_payment(*, vendor_name: str, period: str, category: str,
                 expense_id: str, amount: int, date_str: str, method: str,
                 vendor_gstin: str = "", recurring_id: str = "",
                 actor: dict | None = None) -> dict | None:
    """
    Record that `expense_id` (already written to the expenses collection) is a
    payment toward this vendor's bill for `period`. Creates the ledger on first
    payment, otherwise appends and increments the running paid total. Returns
    the stored ledger dict (with _doc_id) or None on failure.
    """
    if _ref is None or not vendor_name:
        return None
    vkey = vendor_key(vendor_name)
    lid = _ledger_id(vkey, period)
    now_iso = datetime.now(timezone.utc).isoformat()
    try:
        amount = int(round(float(amount or 0)))
    except (ValueError, TypeError):
        amount = 0
    entry = {
        "expense_id": expense_id or "",
        "amount": amount,
        "date": date_str or "",
        "method": (method or "cash").lower(),
        "created_at": now_iso,
    }
    try:
        doc_ref = _ref.document(lid)
        snap = doc_ref.get()
        if snap.exists:
            doc_ref.update({
                "payments": fa_firestore.ArrayUnion([entry]),
                "paid_total": fa_firestore.Increment(amount),
                "updated_at": now_iso,
            })
        else:
            doc_ref.set({
                "vendor_name": vendor_name.strip(),
                "vendor_key": vkey,
                "vendor_gstin": (vendor_gstin or "").strip().upper(),
                "period": period,
                "category": category or "others",
                "status": STATUS_OPEN,
                "paid_total": amount,
                "payments": [entry],
                "recurring_id": recurring_id or "",
                "bill_number": "",
                "bill_date": "",
                "bill_amount": 0,
                "taxable_amount": 0.0,
                "gst_rate": 0.0,
                "gst_amount": 0.0,
                "difference": 0,
                "adjustment_expense_id": "",
                "created_by": {"userId": (actor or {}).get("userId", "system"),
                               "name": (actor or {}).get("name", "system")},
                "created_at": now_iso,
                "updated_at": now_iso,
            })
        return get_ledger(lid)
    except Exception as e:
        logger.error(f"VendorLedgerService link_payment failed: {e}")
        return None


def unlink_payment(expense_id: str) -> bool:
    """
    Remove a payment entry from whatever open/billed ledger holds it (used when
    the underlying expense is deleted). Decrements paid_total. Best-effort:
    returns True if a ledger was touched, False otherwise.
    """
    if _ref is None or not expense_id:
        return False
    try:
        q = _ref.where(
            filter=fa_firestore.FieldFilter("status", "in", [STATUS_OPEN, STATUS_BILLED])
        )
        for snap in q.stream():
            d = snap.to_dict() or {}
            payments = d.get("payments") or []
            keep, removed_amt = [], 0
            for p in payments:
                if p.get("expense_id") == expense_id:
                    removed_amt += int(p.get("amount", 0) or 0)
                else:
                    keep.append(p)
            if removed_amt or len(keep) != len(payments):
                _ref.document(snap.id).update({
                    "payments": keep,
                    "paid_total": max(0, int(d.get("paid_total", 0) or 0) - removed_amt),
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                })
                return True
        return False
    except Exception as e:
        logger.error(f"VendorLedgerService unlink_payment failed: {e}")
        return False


# ---------------------------------------------------------------------------
# Close with the month-end bill — reconcile
# ---------------------------------------------------------------------------

def reconcile_preview(ledger: dict, bill_amount: int) -> dict:
    """
    Pure helper (no I/O) that computes the reconciliation outcome so the UI and
    the route agree. Positive difference = shortfall still owed; negative =
    the vendor was overpaid and the excess is a carry-forward credit.
    """
    paid = int((ledger or {}).get("paid_total", 0) or 0)
    try:
        bill = int(round(float(bill_amount or 0)))
    except (ValueError, TypeError):
        bill = 0
    diff = bill - paid
    return {
        "paid_total": paid,
        "bill_amount": bill,
        "difference": diff,
        "shortfall": diff if diff > 0 else 0,     # extra expense to book
        "credit": -diff if diff < 0 else 0,       # advance carried forward
        "balanced": diff == 0,
    }


def apply_bill(doc_id: str, *, bill_number: str, bill_date: str,
               bill_amount: int, taxable_amount: float, gst_rate: float,
               gst_amount: float, vendor_gstin: str = "",
               adjustment_expense_id: str = "", invoice_photo_url: str = "",
               actor: dict | None = None) -> bool:
    """
    Attach the final bill to a ledger and mark it billed/settled. The route is
    responsible for writing any shortfall as a real expense (and passing its id
    as adjustment_expense_id) BEFORE calling this, so paid_total is already
    current. A fully-covered or overpaid ledger is marked settled; a ledger
    still carrying a shortfall that the operator chose NOT to book now stays
    'billed'.
    """
    if _ref is None or not doc_id:
        return False
    ledger = get_ledger(doc_id)
    if not ledger:
        return False
    rec = reconcile_preview(ledger, bill_amount)
    status = STATUS_SETTLED if rec["difference"] <= 0 or adjustment_expense_id else STATUS_BILLED
    now_iso = datetime.now(timezone.utc).isoformat()
    try:
        _ref.document(doc_id).update({
            "status": status,
            "bill_number": (bill_number or "").strip(),
            "bill_date": (bill_date or "").strip(),
            "bill_amount": rec["bill_amount"],
            "taxable_amount": float(taxable_amount or 0),
            "gst_rate": float(gst_rate or 0),
            "gst_amount": float(gst_amount or 0),
            "vendor_gstin": (vendor_gstin or ledger.get("vendor_gstin", "")).strip().upper(),
            "difference": rec["difference"],
            "credit_carry": rec["credit"],
            "adjustment_expense_id": adjustment_expense_id or "",
            "invoice_photo_url": invoice_photo_url or ledger.get("invoice_photo_url", ""),
            "billed_by": {"userId": (actor or {}).get("userId", "system"),
                          "name": (actor or {}).get("name", "system")},
            "billed_at": now_iso,
            "updated_at": now_iso,
        })
        return True
    except Exception as e:
        logger.error(f"VendorLedgerService apply_bill({doc_id}) failed: {e}")
        return False


def set_status(doc_id: str, status: str) -> bool:
    if _ref is None or not doc_id or status not in (STATUS_OPEN, STATUS_BILLED, STATUS_SETTLED):
        return False
    try:
        _ref.document(doc_id).update({
            "status": status,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        return True
    except Exception as e:
        logger.error(f"VendorLedgerService set_status({doc_id}) failed: {e}")
        return False
