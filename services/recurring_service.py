"""
Recurring Expense Service — manages the `recurring_expenses` Firestore collection.

A recurring expense is a TEMPLATE for a cost that repeats on a schedule (rent,
salaries, internet, water, subscriptions). The template never moves money by
itself — it only remembers the shape of the expense and when it is next due.
Each actual payment is written through the normal /add_expense path (so cash
counter, GST reports, analytics and the transaction log all keep working),
and this service is told about it so it can advance `next_due`.

Two billing modes:
  • "fixed"        — the same amount leaves each cycle (rent, internet). One
                     tap on "Mark paid" books one expense of `amount`.
  • "consolidated" — the vendor is paid several times in a period and issues
                     ONE bill at the end (the water case). Payments flow through
                     vendor_ledger_service; the template is just the schedule
                     + vendor identity that seeds the monthly ledger.

This service deliberately imports nothing from config.py (config imports the
services, so the reverse would be a circular import). The Firestore client is
injected via init(db), exactly like expense_service.
"""

import calendar
import logging
import re
from datetime import datetime, timedelta, timezone, date

from firebase_admin import firestore as fa_firestore

logger = logging.getLogger(__name__)

# India Standard Time, defined locally so the service stays independent of config.
IST = timezone(timedelta(hours=5, minutes=30))

_ref = None
_db = None

FREQUENCIES = ("weekly", "monthly", "quarterly", "half_yearly", "yearly")
BILLING_MODES = ("fixed", "consolidated")


def init(db):
    """Call once at app startup to inject the Firestore client."""
    global _ref, _db
    _db = db
    _ref = db.collection("recurring_expenses")
    logger.info("RecurringService initialised (recurring_expenses collection)")


# ---------------------------------------------------------------------------
# Date helpers
# ---------------------------------------------------------------------------

def _today() -> date:
    return datetime.now(IST).date()


def _ymd(d: date) -> str:
    return d.strftime("%Y-%m-%d")


def _parse(ymd: str) -> date | None:
    if not ymd or not isinstance(ymd, str):
        return None
    try:
        return datetime.strptime(ymd[:10], "%Y-%m-%d").date()
    except ValueError:
        return None


def _clamp_day(year: int, month: int, day: int) -> date:
    """Return a valid date for (year, month, day), clamping day to month length
    (e.g. a 31st-of-month rent on February lands on the 28th/29th)."""
    last = calendar.monthrange(year, month)[1]
    return date(year, month, min(max(1, day), last))


def _add_months(d: date, months: int, day_of_month: int) -> date:
    """Move `d` forward `months` months, landing on day_of_month (clamped)."""
    total = (d.year * 12 + (d.month - 1)) + months
    year, month = divmod(total, 12)
    return _clamp_day(year, month + 1, day_of_month)


def compute_next_due(frequency: str, *, day_of_month: int = 1, weekday: int = 0,
                     anchor: str = "", after: date | None = None) -> str:
    """
    Compute the next due date (YYYY-MM-DD) strictly ON OR AFTER `after`
    (defaults to today).

      weekly       → next matching weekday (0=Mon … 6=Sun)
      monthly      → next day_of_month
      quarterly    → day_of_month, stepping 3 months from the anchor month
      half_yearly  → day_of_month, stepping 6 months from the anchor month
      yearly       → anchor's month + day_of_month, once a year

    `anchor` (YYYY-MM-DD) pins the cycle for quarterly/half-yearly/yearly so a
    quarterly bill due in Jan stays Jan/Apr/Jul/Oct rather than drifting.
    """
    after = after or _today()
    freq = (frequency or "monthly").lower()

    if freq == "weekly":
        wd = int(weekday) % 7
        delta = (wd - after.weekday()) % 7
        return _ymd(after + timedelta(days=delta))

    dom = int(day_of_month or 1)

    if freq == "monthly":
        cand = _clamp_day(after.year, after.month, dom)
        if cand < after:
            cand = _add_months(after.replace(day=1), 1, dom)
        return _ymd(cand)

    # Stepped cycles pin to the anchor's month so they don't drift.
    step = {"quarterly": 3, "half_yearly": 6, "yearly": 12}.get(freq, 3)
    a = _parse(anchor) or after
    base_month_index = a.year * 12 + (a.month - 1)
    cand = _clamp_day(a.year, a.month, dom)
    guard = 0
    while cand < after and guard < 64:
        base_month_index += step
        y, m = divmod(base_month_index, 12)
        cand = _clamp_day(y, m + 1, dom)
        guard += 1
    return _ymd(cand)


def due_state(next_due: str, *, soon_days: int = 5, today: date | None = None) -> dict:
    """
    Classify a template's next_due relative to today.
      overdue   → due date has passed and it hasn't been paid
      due_today → due exactly today
      due_soon  → within `soon_days`
      upcoming  → later
    Returns {"state": ..., "days": <signed days until due>}.
    """
    today = today or _today()
    nd = _parse(next_due)
    if not nd:
        return {"state": "upcoming", "days": None}
    days = (nd - today).days
    if days < 0:
        state = "overdue"
    elif days == 0:
        state = "due_today"
    elif days <= soon_days:
        state = "due_soon"
    else:
        state = "upcoming"
    return {"state": state, "days": days}


# ---------------------------------------------------------------------------
# Normalisation
# ---------------------------------------------------------------------------

def _normalise(data: dict) -> dict:
    doc = dict(data)
    doc["name"] = (doc.get("name") or "").strip()
    doc["category"] = (doc.get("category") or "others").strip()
    doc["vendor_name"] = (doc.get("vendor_name") or "").strip()
    doc["vendor_gstin"] = (doc.get("vendor_gstin") or "").strip().upper()
    doc["frequency"] = (doc.get("frequency") or "monthly").lower()
    if doc["frequency"] not in FREQUENCIES:
        doc["frequency"] = "monthly"
    doc["billing_mode"] = (doc.get("billing_mode") or "fixed").lower()
    if doc["billing_mode"] not in BILLING_MODES:
        doc["billing_mode"] = "fixed"
    doc["payment_method"] = (doc.get("payment_method") or "cash").lower()
    doc["expense_type"] = doc.get("expense_type") or "transaction"
    try:
        doc["amount"] = int(round(float(doc.get("amount", 0) or 0)))
    except (ValueError, TypeError):
        doc["amount"] = 0
    try:
        doc["day_of_month"] = int(doc.get("day_of_month", 1) or 1)
    except (ValueError, TypeError):
        doc["day_of_month"] = 1
    doc["day_of_month"] = min(31, max(1, doc["day_of_month"]))
    try:
        doc["weekday"] = int(doc.get("weekday", 0) or 0) % 7
    except (ValueError, TypeError):
        doc["weekday"] = 0
    doc["active"] = bool(doc.get("active", True))
    doc["notes"] = (doc.get("notes") or "").strip()
    doc["paid_to"] = (doc.get("paid_to") or "").strip()
    return doc


# ---------------------------------------------------------------------------
# CRUD
# ---------------------------------------------------------------------------

def create_recurring(data: dict, actor: dict | None = None) -> str | None:
    if _ref is None:
        return None
    doc = _normalise(data)
    if not doc["name"]:
        return None
    now_iso = datetime.now(timezone.utc).isoformat()
    doc["created_at"] = now_iso
    doc["updated_at"] = now_iso
    doc["created_by"] = {
        "userId": (actor or {}).get("userId", "system"),
        "name": (actor or {}).get("name", "system"),
    }
    # Seed next_due from an explicit value, else compute it.
    nd = (data.get("next_due") or "").strip()
    if not _parse(nd):
        nd = compute_next_due(
            doc["frequency"], day_of_month=doc["day_of_month"],
            weekday=doc["weekday"], anchor=data.get("anchor", ""),
        )
    doc["next_due"] = nd
    doc["anchor"] = (data.get("anchor") or nd)
    doc["last_paid"] = ""
    try:
        ref = _ref.document()
        ref.set(doc)
        return ref.id
    except Exception as e:
        logger.error(f"RecurringService create failed: {e}")
        return None


def list_recurring(include_inactive: bool = True) -> list:
    if _ref is None:
        return []
    try:
        out = []
        for snap in _ref.stream():
            d = snap.to_dict() or {}
            if not include_inactive and not d.get("active", True):
                continue
            d["_doc_id"] = snap.id
            out.append(d)
        # Overdue first, then by next_due ascending, then by name.
        out.sort(key=lambda t: (t.get("next_due") or "9999-99-99", t.get("name") or ""))
        return out
    except Exception as e:
        logger.error(f"RecurringService list failed: {e}")
        return []


def get_recurring(doc_id: str) -> dict | None:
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
        logger.error(f"RecurringService get({doc_id}) failed: {e}")
        return None


def update_recurring(doc_id: str, fields: dict) -> bool:
    if _ref is None or not doc_id or not isinstance(fields, dict):
        return False
    try:
        clean = _normalise({**(get_recurring(doc_id) or {}), **fields})
        clean.pop("_doc_id", None)
        clean.pop("created_at", None)
        clean.pop("created_by", None)
        # Preserve schedule-tracking fields unless explicitly changed.
        if "next_due" in fields and _parse(fields["next_due"]):
            clean["next_due"] = fields["next_due"][:10]
        if "last_paid" in fields:
            clean["last_paid"] = fields["last_paid"]
        clean["updated_at"] = datetime.now(timezone.utc).isoformat()
        _ref.document(doc_id).update(clean)
        return True
    except Exception as e:
        logger.error(f"RecurringService update({doc_id}) failed: {e}")
        return False


def delete_recurring(doc_id: str) -> bool:
    if _ref is None or not doc_id:
        return False
    try:
        _ref.document(doc_id).delete()
        return True
    except Exception as e:
        logger.error(f"RecurringService delete({doc_id}) failed: {e}")
        return False


def advance_after_payment(doc_id: str, paid_date: str) -> str:
    """
    After a payment is booked against a fixed-mode template, move next_due to
    the following cycle and stamp last_paid. Returns the new next_due ("" on
    failure). For consolidated templates the schedule advances at month close.
    """
    tpl = get_recurring(doc_id)
    if not tpl:
        return ""
    pd = _parse(paid_date) or _today()
    # Next cycle is computed strictly AFTER the paid date so the same cycle is
    # not offered again the instant it's paid.
    new_due = compute_next_due(
        tpl.get("frequency", "monthly"),
        day_of_month=tpl.get("day_of_month", 1),
        weekday=tpl.get("weekday", 0),
        anchor=tpl.get("anchor", ""),
        after=pd + timedelta(days=1),
    )
    update_recurring(doc_id, {"next_due": new_due, "last_paid": _ymd(pd)})
    return new_due
