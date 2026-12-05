"""
Parity + logic tests for services.pricing_service.

The money-critical guarantee: seeded with DEFAULT_PRICING (no owner edits), the
new store-backed price_for() returns the SAME per-night rate as the legacy
hardcoded config.room_base_price did, for every room and guest count. Plus:
edits take effect, and date overrides win and fall back correctly.
"""
import config
from services import pricing_service as ps


# Frozen copy of the legacy hardcoded formula (pre-store), as the oracle.
def _legacy_price(room, guests):
    key = str(room)
    g = max(1, int(guests))
    cat = config.room_category(key)
    if cat == "single-non-attach":
        return 250
    if cat == "double-non-attach":
        return 350 if g == 1 else 500
    if cat == "premium":
        return 1200 + max(0, g - 2) * 300
    if cat == "regular":
        if key in ("220", "221", "222"):
            return 700 + max(0, g - 1) * 300
        return 450 if g == 1 else 700 + max(0, g - 2) * 300
    if cat == "deluxe":
        return 900 + max(0, g - 2) * 300
    if cat == "single-attach":
        return 450 if g == 1 else 700
    return 500


ALL_ROOMS = [str(n) for n in list(range(1, 29)) + list(range(200, 229))]


def test_defaults_match_legacy_prices_exactly(monkeypatch):
    # Bypass Firestore: force the resolved pricing to the seeded defaults.
    monkeypatch.setattr(ps, "get_pricing", lambda when=None: ps.DEFAULT_PRICING)
    for room in ALL_ROOMS:
        for g in (1, 2, 3, 4, 5):
            assert ps.price_for(room, g) == _legacy_price(room, g), (
                f"room {room} x{g}: {ps.price_for(room, g)} != {_legacy_price(room, g)}"
            )


def test_room_base_price_delegates_and_matches(monkeypatch):
    monkeypatch.setattr(ps, "get_pricing", lambda when=None: ps.DEFAULT_PRICING)
    assert config.room_base_price("201", 3) == _legacy_price("201", 3)   # premium
    assert config.room_base_price("221", 4) == _legacy_price("221", 4)   # regular-plus
    assert config.room_base_price("1", 2) == 250                          # single flat


def test_edited_base_price_takes_effect(monkeypatch):
    edited = {"categories": {**ps.DEFAULT_PRICING["categories"],
                             "premium": {"single": 1500, "double": 1500, "extra": 400}},
              "ac_surcharge": 600}
    monkeypatch.setattr(ps, "get_pricing", lambda when=None: edited)
    assert ps.price_for("200", 2) == 1500            # edited double
    assert ps.price_for("200", 4) == 1500 + 2 * 400  # edited extra-person
    assert ps.price_for("223", 2) == 900             # deluxe untouched


def test_regular_plus_is_separate_category():
    assert ps.category_of("221") == "regular-plus"
    assert ps.category_of("208") == config.room_category("208")  # unchanged


def test_date_override_wins_then_falls_back(monkeypatch):
    base = ps._merge_defaults(None)
    override = {"categories": {"premium": {"single": 2500, "double": 2500, "extra": 300}}}
    monkeypatch.setattr(ps, "_read_base", lambda: base)
    monkeypatch.setattr(ps, "_active_override", lambda when: override)
    ps.invalidate_cache()
    assert ps.price_for("200", 2, when="2026-10-11T12:00:00+05:30") == 2500  # festival
    assert ps.price_for("223", 2, when="2026-10-11T12:00:00+05:30") == 900   # not overridden

    monkeypatch.setattr(ps, "_active_override", lambda when: None)
    ps.invalidate_cache()
    assert ps.price_for("200", 2, when="2026-11-11T12:00:00+05:30") == 1200  # back to base


def test_read_failure_falls_back_to_defaults(monkeypatch):
    def boom():
        raise RuntimeError("firestore down")
    monkeypatch.setattr(config.settings_ref, "document", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("down")))
    monkeypatch.setattr(ps, "_active_override", lambda when: None)
    ps.invalidate_cache()
    # Never raises; returns seeded defaults.
    assert ps.price_for("200", 2) == 1200
    ps.invalidate_cache()
