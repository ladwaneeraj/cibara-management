"""
Editable, date-aware room pricing — the single source of base rates.

Prices used to be hardcoded in two mirrored places (``config.room_base_price``
in Python and ``roomPricing.calculatePrice`` in ``static/script.js``). This
service makes them owner-editable without a code change, and adds festival /
wedding / seasonal overrides for date ranges — exactly like room Blocks.

Model (per category, the three knobs the owner sets):
    single : rate for 1 guest
    double : rate for 2 guests
    extra  : added per guest beyond the 2nd

    price(guests) = single                     if guests <= 1
                    double + (guests-2)*extra   if guests >= 2

That formula reproduces every current hardcoded price exactly (see
tests/test_pricing_service.py), so seeding the store with DEFAULT_PRICING is a
no-op until the owner actually edits a number.

Storage
    settings/room_pricing  — base rates:
        { categories: { <cat>: {single, double, extra}, ... },
          ac_surcharge: int }
    price_overrides        — one doc per seasonal override (like `blocks`):
        { label, start (ISO IST), end (ISO IST | None),
          categories: { <cat>: {single, double, extra}, ... },   # only changed
          ac_surcharge: int | None,
          created_by, created_at }

Resolution for a stay: the override active on the stay date wins per category;
categories it doesn't mention fall back to the base doc; the base doc falls
back to DEFAULT_PRICING. Any read failure falls back to DEFAULT_PRICING, so a
Firestore outage can never break a bill.

220/221/222 are their own category ("regular-plus") because they are priced
differently from the rest of Regular.
"""
from __future__ import annotations

import threading
from datetime import datetime
from typing import Optional, Union

import config

_PRICING_DOC = "room_pricing"
_OVERRIDES_COLLECTION = "price_overrides"
_REGULAR_PLUS_ROOMS = ("220", "221", "222")

DT = Union[datetime, str]

# Seed = today's prices, exactly. KEEP the numbers equal to the legacy
# config.room_base_price / roomPricing.calculatePrice values (parity test).
DEFAULT_PRICING = {
    "categories": {
        "premium":            {"single": 1200, "double": 1200, "extra": 300},
        "deluxe":             {"single": 900,  "double": 900,  "extra": 300},
        "regular":            {"single": 450,  "double": 700,  "extra": 300},
        "regular-plus":       {"single": 700,  "double": 1000, "extra": 300},
        "single-attach":      {"single": 450,  "double": 700,  "extra": 0},
        "double-non-attach":  {"single": 350,  "double": 500,  "extra": 0},
        "single-non-attach":  {"single": 250,  "double": 250,  "extra": 0},
        "party-hall":         {"single": 500,  "double": 500,  "extra": 0},
        "other":              {"single": 500,  "double": 500,  "extra": 0},
    },
    "ac_surcharge": 600,  # premium with AC toggle on
}

# Order + labels for the Settings UI (admins edit these rows).
CATEGORY_LABELS = [
    ("premium",           "Premium (AC)"),
    ("deluxe",            "Deluxe"),
    ("regular",           "Regular"),
    ("regular-plus",      "Regular+ (220–222)"),
    ("single-attach",     "Single (attached)"),
    ("double-non-attach", "Double"),
    ("single-non-attach", "Single"),
    ("party-hall",        "Party hall"),
]

_cache: dict = {}
_cache_lock = threading.Lock()
_CACHE_TTL = 30  # seconds


# ── category resolution ──────────────────────────────────────────────────────
def category_of(room) -> str:
    """Pricing category for a room, splitting 220/221/222 into 'regular-plus'."""
    key = str(room)
    if key in _REGULAR_PLUS_ROOMS:
        return "regular-plus"
    return config.room_category(key)


def _rates(cats: dict, cat: str) -> dict:
    return cats.get(cat) or cats.get("other") or DEFAULT_PRICING["categories"]["other"]


def _price(rates: dict, guests: int) -> int:
    g = max(1, int(guests or 1))
    if g <= 1:
        return int(rates.get("single", 0))
    return int(rates.get("double", 0)) + max(0, g - 2) * int(rates.get("extra", 0))


# ── store reads (fail-safe to DEFAULT_PRICING) ───────────────────────────────
def _merge_defaults(doc: Optional[dict]) -> dict:
    """Overlay a stored base-pricing doc on DEFAULT_PRICING (per category)."""
    cats = {k: dict(v) for k, v in DEFAULT_PRICING["categories"].items()}
    ac = DEFAULT_PRICING["ac_surcharge"]
    if isinstance(doc, dict):
        for cat, r in (doc.get("categories") or {}).items():
            if cat in cats and isinstance(r, dict):
                for knob in ("single", "double", "extra"):
                    if r.get(knob) is not None:
                        try:
                            cats[cat][knob] = int(r[knob])
                        except (TypeError, ValueError):
                            pass
        if doc.get("ac_surcharge") is not None:
            try:
                ac = int(doc["ac_surcharge"])
            except (TypeError, ValueError):
                pass
    return {"categories": cats, "ac_surcharge": ac}


def _read_base() -> dict:
    try:
        snap = config.settings_ref.document(_PRICING_DOC).get()
        return _merge_defaults(snap.to_dict() if snap.exists else None)
    except Exception:
        return _merge_defaults(None)


def _aware(value: DT) -> datetime:
    if isinstance(value, str):
        value = datetime.fromisoformat(value.strip())
    if value.tzinfo is None:
        return config.IST.localize(value)
    return value.astimezone(config.IST)


def _active_override(when: datetime) -> Optional[dict]:
    """The override doc in force on ``when`` (earliest-created wins), or None."""
    try:
        docs = list(config.db.collection(_OVERRIDES_COLLECTION).stream())
    except Exception:
        return None
    hits = []
    for d in docs:
        o = d.to_dict() or {}
        try:
            start = _aware(o["start"])
            end = _aware(o["end"]) if o.get("end") else None
        except Exception:
            continue
        if start <= when and (end is None or end > when):
            hits.append((o.get("created_at") or "", o))
    if not hits:
        return None
    hits.sort(key=lambda t: t[0])
    return hits[0][1]


# ── public API ───────────────────────────────────────────────────────────────
def get_pricing(when: Optional[DT] = None) -> dict:
    """Resolved pricing ({categories, ac_surcharge}) effective on ``when``
    (default: now, IST). Base rates with any active date-override applied."""
    at = _aware(when) if when is not None else datetime.now(config.IST)
    key = at.date().isoformat()
    now = datetime.now(config.IST).timestamp()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < _CACHE_TTL:
            return hit[1]
    base = _read_base()
    override = _active_override(at)
    if override:
        cats = {k: dict(v) for k, v in base["categories"].items()}
        for cat, r in (override.get("categories") or {}).items():
            if cat in cats and isinstance(r, dict):
                for knob in ("single", "double", "extra"):
                    if r.get(knob) is not None:
                        try:
                            cats[cat][knob] = int(r[knob])
                        except (TypeError, ValueError):
                            pass
        ac = base["ac_surcharge"]
        if override.get("ac_surcharge") is not None:
            try:
                ac = int(override["ac_surcharge"])
            except (TypeError, ValueError):
                pass
        resolved = {"categories": cats, "ac_surcharge": ac}
    else:
        resolved = base
    with _cache_lock:
        _cache[key] = (now, resolved)
    return resolved


def price_for(room, guests: int = 1, when: Optional[DT] = None) -> int:
    """Per-night base rate (AC surcharge NOT included) for a room + guest count
    on a given date. Mirrors the legacy formula; date-override aware."""
    pricing = get_pricing(when)
    return _price(_rates(pricing["categories"], category_of(room)), guests)


def ac_surcharge(when: Optional[DT] = None) -> int:
    return int(get_pricing(when)["ac_surcharge"])


def invalidate_cache() -> None:
    with _cache_lock:
        _cache.clear()


# ── writes (admin) ───────────────────────────────────────────────────────────
_KNOBS = ("single", "double", "extra")
_VALID_CATEGORIES = set(DEFAULT_PRICING["categories"])


def _clean_categories(raw) -> dict:
    """Keep only known categories and integer knobs >= 0. Raises ValueError."""
    if not isinstance(raw, dict):
        raise ValueError("categories must be an object")
    out: dict = {}
    for cat, r in raw.items():
        if cat not in _VALID_CATEGORIES or not isinstance(r, dict):
            continue
        row = {}
        for knob in _KNOBS:
            if r.get(knob) is None:
                continue
            try:
                v = int(r[knob])
            except (TypeError, ValueError):
                raise ValueError(f"{cat}.{knob} must be a number")
            if v < 0:
                raise ValueError(f"{cat}.{knob} cannot be negative")
            row[knob] = v
        if row:
            out[cat] = row
    if not out:
        raise ValueError("no valid category prices provided")
    return out


def save_base(data: dict, user: Optional[str]) -> dict:
    """Persist base prices to settings/room_pricing (merge). Returns the
    resolved pricing for today. Raises ValueError on bad input."""
    doc = {"categories": _clean_categories((data or {}).get("categories"))}
    if (data or {}).get("ac_surcharge") is not None:
        try:
            ac = int(data["ac_surcharge"])
        except (TypeError, ValueError):
            raise ValueError("ac_surcharge must be a number")
        if ac < 0:
            raise ValueError("ac_surcharge cannot be negative")
        doc["ac_surcharge"] = ac
    doc["updated_by"] = user or "system"
    doc["updated_at"] = datetime.now(config.IST).isoformat()
    config.settings_ref.document(_PRICING_DOC).set(doc, merge=True)
    invalidate_cache()
    return get_pricing()


def create_override(*, label: str, start: DT, end: Optional[DT],
                    categories: dict, ac_surcharge=None, created_by: str) -> str:
    """Create a seasonal/festival price override (like a Block). Returns its id."""
    start_dt = _aware(start)
    end_dt = _aware(end) if end not in (None, "") else None
    if end_dt is not None and end_dt <= start_dt:
        raise ValueError("end must be after start")
    doc = {
        "label": str(label or "").strip(),
        "start": start_dt.isoformat(),
        "end": end_dt.isoformat() if end_dt else None,
        "categories": _clean_categories(categories),
        "created_by": created_by or "system",
        "created_at": datetime.now(config.IST).isoformat(),
    }
    if ac_surcharge is not None:
        try:
            doc["ac_surcharge"] = int(ac_surcharge)
        except (TypeError, ValueError):
            raise ValueError("ac_surcharge must be a number")
    import uuid
    oid = uuid.uuid4().hex
    config.db.collection(_OVERRIDES_COLLECTION).document(oid).set(doc)
    invalidate_cache()
    return oid


def list_overrides(now: Optional[DT] = None) -> list:
    """Overrides that are current or upcoming (not ended), soonest first."""
    at = _aware(now) if now is not None else datetime.now(config.IST)
    out = []
    try:
        docs = list(config.db.collection(_OVERRIDES_COLLECTION).stream())
    except Exception:
        return []
    for d in docs:
        o = d.to_dict() or {}
        try:
            end = _aware(o["end"]) if o.get("end") else None
        except Exception:
            end = None
        if end is not None and end <= at:
            continue  # already over
        o["id"] = d.id
        out.append(o)
    out.sort(key=lambda o: o.get("start") or "")
    return out


def delete_override(override_id: str) -> bool:
    ref = config.db.collection(_OVERRIDES_COLLECTION).document(override_id)
    if not ref.get().exists:
        return False
    ref.delete()
    invalidate_cache()
    return True
