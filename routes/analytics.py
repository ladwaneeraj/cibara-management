"""
Register-based analytics routes — admin-only decision/marketing analytics.

Thin HTTP layer over services/register_analytics_service.py (pure, unit-tested).
This file only fetches the ground-truth rows (rooms + bills + payments +
bookings + commission expenses + snapshots), enforces authorization and caches.

    GET /analytics/overview?from=YYYY-MM-DD&to=YYYY-MM-DD[&fresh=1]

Gated by @requires_permission("analytics.view") — admin only, like
/insights/summary. The structure deliberately mirrors routes/insights.py.

Performance
-----------
  * The independent Firestore reads run CONCURRENTLY on a small thread pool.
  * Every read is a field-path projection (.select) — only the fields the
    service consumes cross the wire. No composite index is needed: each query
    is a single-field range (expense category is filtered in Python).
  * The response is aggregates and chart series only. No per-bill or
    per-payment array ever reaches the browser.
  * Responses are cached per window for _CACHE_TTL seconds; `fresh=1` bypasses.

Data notes
----------
  * rooms    — config.get_all_rooms() (30s cached): live occupancy + room count.
  * bills    — checkin_time range. Wide on purpose: the 12-month seasonality
               line needs the trailing year, plus a 60-day lead buffer so a long
               stay that began before the range still apportions its nights.
  * payments — the window only (collections), de-duplicated the way the
               register does (payment_service._dedup_payments).
  * bookings — check_in_date range (window, plus 30 days ahead for pace and a
               look-back to link in-house stays to their planned checkout).
  * expenses — date range; only category == booking_commission is kept.
  * analytics_snapshots — the last two weeks of nightly pace snapshots.
"""

import hmac
import os
import time as _time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from threading import Lock

from flask import Blueprint, request, jsonify
from google.cloud.firestore_v1.base_query import FieldFilter

from config import db, bills_ref, bookings_ref, expenses_ref, IST, logger, get_all_rooms, room_category
from services import payment_service
from services import register_analytics_service as svc
from services import web_analytics_service as web_svc
from services import auth_service
from services.auth_service import requires_permission
from services.permissions import role_has_permission

analytics_bp = Blueprint("analytics", __name__, url_prefix="/analytics")

payments_ref = db.collection("payments")
snapshots_ref = db.collection("analytics_snapshots")
web_events_ref = db.collection("web_events")

# Website (first-party) analytics: fields the aggregator reads, and a tighter
# window than the register — event rows are one-per-hit, so a year is a lot.
_WEB_EVENT_FIELDS = ["type", "page", "room", "sid", "device", "country", "city", "ref", "source", "day"]
# Paid web bookings in the window, to show how the traffic converted. Filtered
# by source/status in Python (equality + a date range would need a composite
# index; CLAUDE.md §4 adds none).
_WEB_BOOKING_FIELDS = ["booking_source", "status", "total_amount", "booking_date", "source"]
_WEB_MAX_WINDOW_DAYS = 92

# Longest allowed window (guards Firestore reads and response size).
# One year: analytics is admin-only and cached, and a year of a single
# lodge's bills/payments is a modest scan.
_MAX_WINDOW_DAYS = 366
# Bills that began before the range but still overlap it.
_BILLS_LEAD_DAYS = 60
# Months of history the seasonality line needs (trailing, incl. current).
_SEASON_MONTHS = 12
# Bookings: look back this far to link in-house stays; look ahead for pace.
_BOOKINGS_LOOKBACK_DAYS = 45
_BOOKINGS_LOOKAHEAD_DAYS = max(svc.DEFAULT_HORIZONS)
# Pace snapshots read for the "vs a week ago" comparison.
_SNAPSHOT_LOOKBACK_DAYS = 14

# Only the fields register_analytics_service consumes.
_BILL_FIELDS = ["id", "status", "room", "stay_id", "checkin_time", "checkout_time",
                "room_charges_total", "room_price_per_night", "payment_source",
                "booking_source", "ota_commission", "ota_commission_gst",
                "total_amount", "cancelled_by_revert", "superseded_by_revert",
                # guest segmentation + revenue mix + cancellation reasons
                "guest_name", "guest_mobile", "services_total", "cancel_reason",
                # settle-later outstanding (unpaid balance on a checked-out bill)
                "balance"]
_PAYMENT_FIELDS = ["date", "method", "type", "amount", "voided",
                   # fingerprint fields payment_service._dedup_payments reads
                   "room", "name", "time", "migrated"]
_BOOKING_FIELDS = ["check_in_date", "check_out_date", "status", "room", "total_amount",
                   "booking_source", "booking_created", "booking_date", "createdAt",
                   "stay_id"]
_EXPENSE_FIELDS = ["category", "date", "commission_platform", "commission_amount",
                   "commission_gst", "booking_id"]
_SNAPSHOT_FIELDS = ["date", "horizons"]

# Small multi-window response cache (an admin flipping presets should not
# re-scan Firestore every click).
_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_CACHE_LOCK = Lock()
_CACHE_TTL = 120   # seconds
_CACHE_MAX = 8     # windows kept

# One instance, one worker, effectively one admin: never let two heavy analytics
# scans run at once. Concurrent year scans (a double-click, or an SPA retry on a
# slow first scan) spike this single instance's memory/CPU, the /api/v2/health
# ping is missed, and the uptime check reports PROD "down" (a false alarm).
# Serialising them means the second caller just gets the first's cached result.
# shortcut: a hung Firestore scan can block analytics for up to 60s before 503;
#           revisit if the app ever runs >1 worker/instance (then use a shared lock).
_COMPUTE_LOCK = Lock()

# 5 workers == the 5 independent Firestore reads.
_POOL = ThreadPoolExecutor(max_workers=5, thread_name_prefix="analytics")


def _cache_get(key):
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit and (_time.time() - hit["ts"] < _CACHE_TTL):
            _CACHE.move_to_end(key)
            return hit["payload"]
        if hit:
            _CACHE.pop(key, None)
    return None


def _cache_put(key, payload):
    with _CACHE_LOCK:
        _CACHE[key] = {"payload": payload, "ts": _time.time()}
        _CACHE.move_to_end(key)
        while len(_CACHE) > _CACHE_MAX:
            _CACHE.popitem(last=False)


def _parse_date(s):
    try:
        return datetime.strptime((s or "").strip(), "%Y-%m-%d").date()
    except ValueError:
        return None


def _iso(d):
    return d.strftime("%Y-%m-%d")


def _range(ref, field, lo, hi_exclusive, fields):
    """Single-field string range [lo, hi_exclusive) with a projection."""
    q = (ref.where(filter=FieldFilter(field, ">=", lo))
         .where(filter=FieldFilter(field, "<", hi_exclusive))
         .select(fields))
    out = []
    for doc in q.stream():
        d = doc.to_dict() or {}
        d.setdefault("id", doc.id)
        out.append(d)
    return out


# ── fetchers (each one projected; each runs on the pool) ────────────────

def _season_start(today):
    """First day of the month _SEASON_MONTHS-1 months before today's month."""
    idx = today.year * 12 + (today.month - 1) - (_SEASON_MONTHS - 1)
    return today.replace(year=idx // 12, month=idx % 12 + 1, day=1)


def _fetch_bills(from_date, to_date):
    """Bills whose stay may overlap the window OR the trailing-12-month line."""
    today = datetime.now(IST).date()
    lo = min(from_date, _season_start(today)) - timedelta(days=_BILLS_LEAD_DAYS)
    return _range(bills_ref, "checkin_time", _iso(lo), _iso(to_date + timedelta(days=1)),
                  _BILL_FIELDS)


def _fetch_payments(from_date, to_date):
    rows = _range(payments_ref, "date", _iso(from_date), _iso(to_date + timedelta(days=1)),
                  _PAYMENT_FIELDS)
    return payment_service._dedup_payments(rows)


def _fetch_bookings(from_date, to_date):
    today = datetime.now(IST).date()
    lo = min(from_date, today - timedelta(days=_BOOKINGS_LOOKBACK_DAYS))
    hi = max(to_date, today) + timedelta(days=_BOOKINGS_LOOKAHEAD_DAYS + 1)
    return _range(bookings_ref, "check_in_date", _iso(lo), _iso(hi), _BOOKING_FIELDS)


def _fetch_commission_expenses(from_date, to_date):
    rows = _range(expenses_ref, "date", _iso(from_date), _iso(to_date + timedelta(days=1)),
                  _EXPENSE_FIELDS)
    # Category is filtered here, not in the query: equality + range on two
    # fields would need a composite index (CLAUDE.md §4: none are added).
    return [r for r in rows if r.get("category") == "booking_commission"]


def _fetch_snapshots(today):
    lo = _iso(today - timedelta(days=_SNAPSHOT_LOOKBACK_DAYS))
    q = (snapshots_ref.where(filter=FieldFilter("date", ">=", lo)).select(_SNAPSHOT_FIELDS))
    return [doc.to_dict() or {} for doc in q.stream()]


# ── GET /analytics/overview ─────────────────────────────────────────────

@analytics_bp.route("/overview", methods=["GET"])
@requires_permission("analytics.view")
def analytics_overview():
    from_date = _parse_date(request.args.get("from"))
    to_date = _parse_date(request.args.get("to"))
    if from_date is None or to_date is None:
        return jsonify(success=False,
                       message="from and to (YYYY-MM-DD) are required"), 400
    if to_date < from_date:
        return jsonify(success=False, message="to must be >= from"), 400
    if (to_date - from_date).days + 1 > _MAX_WINDOW_DAYS:
        return jsonify(success=False,
                       message=f"Window too large (max {_MAX_WINDOW_DAYS} days)"), 400

    now = datetime.now(IST).replace(tzinfo=None)
    today = now.date()
    if to_date > today:
        to_date = today  # never report the future
        if to_date < from_date:
            from_date = to_date

    floor = (request.args.get("floor") or "").strip() or None
    category = (request.args.get("category") or "").strip() or None
    cache_key = (from_date.isoformat(), to_date.isoformat(), floor or "", category or "")
    fresh = request.args.get("fresh") in ("1", "true", "yes")
    if not fresh:
        cached = _cache_get(cache_key)
        if cached is not None:
            return jsonify(cached)

    if not _COMPUTE_LOCK.acquire(timeout=60):
        return jsonify(success=False, message="Analytics is busy, please retry"), 503
    try:
        # A concurrent request may have filled this exact window while we waited.
        if not fresh:
            cached = _cache_get(cache_key)
            if cached is not None:
                return jsonify(cached)
        t0 = _time.time()
        f_bills = _POOL.submit(_fetch_bills, from_date, to_date)
        f_payments = _POOL.submit(_fetch_payments, from_date, to_date)
        f_bookings = _POOL.submit(_fetch_bookings, from_date, to_date)
        f_expenses = _POOL.submit(_fetch_commission_expenses, from_date, to_date)
        f_snaps = _POOL.submit(_fetch_snapshots, today)
        rooms = get_all_rooms() or {}   # 30s-cached, usually instant

        payload = svc.compute_analytics_overview(
            rooms=rooms,
            bills=f_bills.result(),
            payments=f_payments.result() or [],
            bookings=f_bookings.result(),
            commission_expenses=f_expenses.result(),
            snapshots=f_snaps.result(),
            room_count=len(rooms),
            window_from=cache_key[0],
            window_to=cache_key[1],
            now=now,
            category_map={str(num): room_category(num) for num in rooms},
            floor=floor,
            category=category,
        )
        logger.info(f"analytics: window={cache_key} built in "
                    f"{(_time.time() - t0) * 1000:.0f}ms")
        _cache_put(cache_key, payload)
        return jsonify(payload)
    except Exception as e:
        logger.error(f"analytics_overview failed: {e}", exc_info=True)
        return jsonify(success=False, message="Failed to compute analytics"), 500
    finally:
        _COMPUTE_LOCK.release()


# ── GET /analytics/web — first-party website analytics ──────────────────
#
# Visitors, page views, clicks, locations and top pages/rooms from the
# `web_events` collection the website POSTs to /web/event. Same gate, cache and
# single-field range read as the register overview above; aggregation is the
# pure web_analytics_service. The cache key is prefixed so it never collides
# with the register overview's (same (from, to) window).

@analytics_bp.route("/web", methods=["GET"])
@requires_permission("analytics.view")
def analytics_web():
    from_date = _parse_date(request.args.get("from"))
    to_date = _parse_date(request.args.get("to"))
    if from_date is None or to_date is None:
        return jsonify(success=False,
                       message="from and to (YYYY-MM-DD) are required"), 400
    if to_date < from_date:
        return jsonify(success=False, message="to must be >= from"), 400
    if (to_date - from_date).days + 1 > _WEB_MAX_WINDOW_DAYS:
        return jsonify(success=False,
                       message=f"Window too large (max {_WEB_MAX_WINDOW_DAYS} days)"), 400

    today = datetime.now(IST).date()
    if to_date > today:
        to_date = today  # never report the future
        if to_date < from_date:
            from_date = to_date

    cache_key = ("web", from_date.isoformat(), to_date.isoformat())
    fresh = request.args.get("fresh") in ("1", "true", "yes")
    if not fresh:
        cached = _cache_get(cache_key)
        if cached is not None:
            return jsonify(cached)

    if not _COMPUTE_LOCK.acquire(timeout=60):
        return jsonify(success=False, message="Analytics is busy, please retry"), 503
    try:
        if not fresh:
            cached = _cache_get(cache_key)
            if cached is not None:
                return jsonify(cached)
        hi = _iso(to_date + timedelta(days=1))
        events = _range(web_events_ref, "day", _iso(from_date), hi, _WEB_EVENT_FIELDS)
        booking_rows = _range(bookings_ref, "booking_date", _iso(from_date), hi, _WEB_BOOKING_FIELDS)
        # A web booking counts once it is real — confirmed OR already checked
        # in/out. The old "confirmed"-only filter dropped web stays the guest
        # had since checked into, so their revenue read ₹0 in the web view.
        _WEB_COUNTED = {"confirmed", "checked_in", "checked_out", "completed"}
        paid = [b for b in booking_rows
                if b.get("booking_source") == "web" and b.get("status") in _WEB_COUNTED]
        payload = web_svc.compute_web_analytics(
            events, window_from=cache_key[1], window_to=cache_key[2], bookings=paid)
        _cache_put(cache_key, payload)
        return jsonify(payload)
    except Exception as e:
        logger.error(f"analytics_web failed: {e}", exc_info=True)
        return jsonify(success=False, message="Failed to compute website analytics"), 500
    finally:
        _COMPUTE_LOCK.release()


# ── POST /analytics/snapshot — nightly on-the-books snapshot ────────────
#
# Cloud Scheduler calls this once a night with the shared ingest secret (no
# JWT), exactly like /mmt/ingest, /agoda/ingest and /bank/settlements/ingest.
# It appends ONE small doc per date to `analytics_snapshots` (id == date, so a
# re-run overwrites that night's doc — idempotent). It never touches money or
# tax documents; the snapshots only feed the "vs a week ago" pace comparison.
#
# The global gate in app.py lets the request through when the secret matches;
# this route re-checks it so it is also safe on its own. A signed-in admin may
# trigger it by hand (useful the first night, before the scheduler exists).

def _ingest_secret():
    return (os.environ.get("ANALYTICS_INGEST_SECRET", "")
            or os.environ.get("AGODA_INGEST_SECRET", "")
            or os.environ.get("MMT_INGEST_SECRET", ""))


def _snapshot_denied():
    """None when allowed, else a (response, status) to return."""
    secret = _ingest_secret()
    provided = request.headers.get("X-Ingest-Secret", "")
    if secret and provided and hmac.compare_digest(provided, secret):
        return None
    user = auth_service.load_current_user()
    if not user:
        return jsonify(success=False, message="Authentication required"), 401
    if not role_has_permission(user["role"], "analytics.view"):
        return jsonify(success=False, message="Forbidden"), 403
    return None


@analytics_bp.route("/snapshot", methods=["POST"])
def analytics_snapshot():
    denied = _snapshot_denied()
    if denied is not None:
        return denied
    try:
        now = datetime.now(IST).replace(tzinfo=None)
        today = now.date()
        rooms = get_all_rooms() or {}
        bookings = _fetch_bookings(today, today)

        # Pace only needs who is in the building now + what is booked ahead,
        # so no bills are read at all.
        stays = svc.attach_expected_checkout(svc.build_stay_universe(rooms, [], today),
                                             bookings)
        # Pass all bookings; build_snapshot → compute_booking_pace excludes
        # cancelled/in-house statuses and clips each to the horizon itself, so
        # a booking that began before today but still spans it is not dropped.
        snap = svc.build_snapshot(stays, bookings, len(rooms), today)

        doc = {
            "date": snap["date"],
            # Firestore map keys must be strings.
            "horizons": {str(h): v for h, v in snap["horizons"].items()},
            "room_count": len(rooms),
            "created_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        }
        snapshots_ref.document(snap["date"]).set(doc)
        logger.info(f"analytics: snapshot written for {snap['date']}")
        return jsonify(success=True, date=doc["date"], horizons=doc["horizons"])
    except Exception as e:
        logger.error(f"analytics_snapshot failed: {e}", exc_info=True)
        return jsonify(success=False, message="Failed to write snapshot"), 500
