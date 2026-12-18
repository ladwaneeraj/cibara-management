"""
Pure aggregation for first-party website analytics.

routes/analytics.py fetches the raw `web_events` rows (ingested by
routes/web.py's POST /web/event); this turns them into the dashboard payload.
No Firestore, no Flask — unit tested in tests/test_web_analytics_service.py.

An event row is a dict with any of: type, page, room, sid, device, country,
city, ref, source, day. Only `type` is relied on; everything else is best effort
(the browser omits what it does not have).
"""
from __future__ import annotations

from collections import Counter, defaultdict

# Events that are not a "click" worth counting as engagement.
_NON_CLICK = frozenset({"page_view", "scroll_depth"})

# A session's acquisition source (set by the website on every event, and on the
# booking at /web/hold) counts as paid when it is a Google Ads click or any
# "<source>_paid" utm medium. Mirrors the vocabulary in the website's
# web-source.ts, so the two stay in step.
_PAID_SOURCES = frozenset({"google_ads", "paid"})


def _is_paid(source):
    return bool(source) and (source in _PAID_SOURCES or source.endswith("_paid"))


def _ranked(counter, limit):
    return [{"name": name, "value": value} for name, value in counter.most_common(limit)]


def compute_web_analytics(events, *, window_from, window_to, bookings=None):
    """Aggregate raw event rows into the website-analytics dashboard payload.

    `bookings`, when given, is the list of PAID web bookings in the window
    (already filtered to confirmed + booking_source == "web" by the caller);
    their count and ₹ total become the `bookings` / `revenue` totals, so the
    owner sees how the traffic converted.
    """
    page_views = 0
    visitors = set()
    visitor_by_day: dict[str, set] = defaultdict(set)
    views_by_day: dict[str, int] = defaultdict(int)
    pages = Counter()
    rooms = Counter()
    event_types = Counter()
    countries = Counter()
    cities = Counter()
    devices = Counter()
    referrers = Counter()
    sources_by_sid: dict[str, str] = {}
    ad_leads = 0

    for e in events:
        etype = e.get("type")
        if not etype:
            continue
        event_types[etype] += 1
        sid, day = e.get("sid"), e.get("day")
        if sid:
            visitors.add(sid)
            if day:
                visitor_by_day[day].add(sid)
        src = e.get("source")
        if sid and src and sid not in sources_by_sid:
            sources_by_sid[sid] = src
        if etype not in _NON_CLICK and _is_paid(src):
            ad_leads += 1
        if etype == "page_view":
            page_views += 1
            if day:
                views_by_day[day] += 1
            if e.get("page"):
                pages[e["page"]] += 1
        if e.get("room"):
            rooms[e["room"]] += 1
        if e.get("country"):
            countries[e["country"]] += 1
        if e.get("city"):
            cities[e["city"]] += 1
        if e.get("device"):
            devices[e["device"]] += 1
        if e.get("ref"):
            referrers[e["ref"]] += 1

    clicks = sum(v for k, v in event_types.items() if k not in _NON_CLICK)

    paid = bookings or []
    def _amount(b):
        try:
            return int(b.get("total_amount") or 0)
        except (TypeError, ValueError):
            return 0
    revenue = sum(_amount(b) for b in paid)

    # Google Ads slice: unique sessions per source, and how paid traffic
    # converted. ad_leads was counted in the loop; bookings carry the source
    # the website stamped at /web/hold.
    source_sessions = Counter(sources_by_sid.values())
    paid_visitors = sum(1 for s in sources_by_sid.values() if _is_paid(s))
    ad_bookings = [b for b in paid if _is_paid(b.get("source"))]
    ad_revenue = sum(_amount(b) for b in ad_bookings)

    days = sorted(set(views_by_day) | set(visitor_by_day))
    daily = [{"day": d, "views": views_by_day.get(d, 0),
              "visitors": len(visitor_by_day.get(d, ()))} for d in days]

    return {
        "window": {"from": window_from, "to": window_to},
        "totals": {
            "events": len(events),
            "page_views": page_views,
            "visitors": len(visitors),
            "clicks": clicks,
            "bookings": len(paid),
            "revenue": revenue,
        },
        "daily": daily,
        "top_pages": _ranked(pages, 15),
        "by_room": _ranked(rooms, 10),
        "by_event": _ranked(event_types, 20),
        "by_country": _ranked(countries, 10),
        "by_city": _ranked(cities, 12),
        "by_device": _ranked(devices, 5),
        "by_referrer": _ranked(referrers, 10),
        "by_source": _ranked(source_sessions, 8),
        "ads": {
            "paid_visitors": paid_visitors,
            "ad_leads": ad_leads,
            "ad_bookings": len(ad_bookings),
            "ad_revenue": ad_revenue,
        },
    }
