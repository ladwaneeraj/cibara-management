"""
Room pricing settings + seasonal overrides (admin).

Thin HTTP layer over services/pricing_service.py (pure, unit-tested). Lets the
owner edit base rates per category (single / double / extra-person) and create
festival / wedding / seasonal date-range overrides — mirroring room Blocks.

    GET    /settings/room_pricing      base rates + today's resolved rates +
                                       overrides + category labels  (room.view)
    POST   /settings/room_pricing      save base rates               (settings.update)
    POST   /price_overrides            create a seasonal override     (settings.update)
    DELETE /price_overrides/<id>       remove an override             (settings.update)

No money is computed here: pricing_service is the single source, seeded to the
legacy prices, so nothing changes until the owner edits a number.
"""
from flask import Blueprint, request, jsonify

from config import IST, logger
from services import pricing_service as ps
from services.auth_service import requires_permission
from services.audit_log import write_log, _safe_user

pricing_bp = Blueprint("pricing", __name__, url_prefix="")


def _uid():
    return (_safe_user() or {}).get("userId") or "system"


@pricing_bp.route("/settings/room_pricing", methods=["GET"])
@requires_permission("room.view")
def get_room_pricing():
    try:
        return jsonify(
            success=True,
            base=ps._read_base(),               # editable base (no override applied)
            pricing=ps.get_pricing(),           # today's effective rates (for the grid)
            overrides=ps.list_overrides(),
            categories=ps.CATEGORY_LABELS,
        )
    except Exception as e:
        logger.error(f"get_room_pricing failed: {e}", exc_info=True)
        return jsonify(success=False, message=str(e)), 500


@pricing_bp.route("/settings/room_pricing", methods=["POST"])
@requires_permission("settings.update")
def save_room_pricing():
    try:
        resolved = ps.save_base(request.get_json(silent=True) or {}, _uid())
    except (ValueError, TypeError) as ve:
        return jsonify(success=False, message=str(ve)), 400
    except Exception as e:
        logger.error(f"save_room_pricing failed: {e}", exc_info=True)
        return jsonify(success=False, message=str(e)), 500
    write_log("settings.room_pricing_update", target_collection="settings",
              target_id="room_pricing")
    return jsonify(success=True, pricing=resolved, message="Prices saved")


@pricing_bp.route("/price_overrides", methods=["POST"])
@requires_permission("settings.update")
def create_price_override():
    try:
        data = request.get_json(silent=True) or {}
        oid = ps.create_override(
            label=data.get("label") or "",
            start=data.get("start") or "",
            end=data.get("end") or None,
            categories=data.get("categories") or {},
            ac_surcharge=data.get("ac_surcharge"),
            created_by=_uid(),
        )
    except (ValueError, TypeError, KeyError) as ve:
        return jsonify(success=False, message=str(ve)), 400
    except Exception as e:
        logger.error(f"create_price_override failed: {e}", exc_info=True)
        return jsonify(success=False, message=str(e)), 500
    write_log("settings.price_override_create", target_collection="price_overrides",
              target_id=oid, metadata={"label": data.get("label"),
                                       "start": data.get("start"), "end": data.get("end")})
    return jsonify(success=True, override_id=oid, message="Override created")


@pricing_bp.route("/price_overrides/<override_id>", methods=["DELETE"])
@requires_permission("settings.update")
def delete_price_override(override_id):
    try:
        if not ps.delete_override(override_id):
            return jsonify(success=False, message="Override not found"), 404
    except Exception as e:
        logger.error(f"delete_price_override failed: {e}", exc_info=True)
        return jsonify(success=False, message=str(e)), 500
    write_log("settings.price_override_delete", target_collection="price_overrides",
              target_id=override_id)
    return jsonify(success=True, message="Override removed")
