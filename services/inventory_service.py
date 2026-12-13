"""
Inventory Service — sellable counter stock (Water 2L / Water 1L, …).

A tiny, admin-curated list of priced items with a running stock count.
Items are sold two ways and BOTH decrement stock through this service:

  • Quick Sale (Rooms tab)   → routes/cash.py /inventory/sell  (walk-in, no room)
  • Room add-on (counter)    → routes/rooms.py /add_on          (billed to a stay)

Data model
──────────
Firestore collection: `inventory`
Document id          : item id (uuid-12 hex)
Document fields      :
    { "name", "unit_price" (int ₹), "stock" (int), "active" (bool),
      "created_at", "updated_at", "updated_by" }

Design notes
────────────
• Stock is decremented inside a transaction so two concurrent sales can't
  both read the same starting count. Sales are NOT blocked when stock would
  go negative (a lodge may sell faster than it restocks the count) — the new
  value is returned so the UI can warn.
• Every public function is defensive and never raises on a Firestore hiccup:
  a stock-count glitch must never block a real sale or an add-on.
• Seeds Water 2L / Water 1L on first init so the feature works out of the box.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timezone

from firebase_admin import firestore as fa_firestore

logger = logging.getLogger(__name__)

_COLLECTION_NAME = "inventory"
_ref = None
_db = None

# Items seeded on first run (owner can edit price / restock / add more later).
_SEED_ITEMS = [
    {"name": "Water 2L", "unit_price": 50, "stock": 0},
    {"name": "Water 1L", "unit_price": 30, "stock": 0},
]


def init(db):
    """Call once at app startup to inject the Firestore client + seed."""
    global _ref, _db
    _db = db
    _ref = db.collection(_COLLECTION_NAME)
    try:
        if not any(True for _ in _ref.limit(1).stream()):
            for it in _SEED_ITEMS:
                add_item(it["name"], it["unit_price"], it["stock"], actor="system")
            logger.info("InventoryService seeded default items")
    except Exception as e:  # noqa: BLE001
        logger.warning("InventoryService seed skipped: %s", e)
    logger.info("InventoryService initialised (%s collection)", _COLLECTION_NAME)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _coerce_int(raw, default=0) -> int:
    try:
        return int(round(float(raw)))
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# Read
# ---------------------------------------------------------------------------

def list_items(include_inactive: bool = False) -> list:
    """Return items as dicts with their id, newest price/stock. [] on error."""
    if _ref is None:
        return []
    try:
        out = []
        for snap in _ref.stream():
            d = snap.to_dict() or {}
            if not include_inactive and d.get("active") is False:
                continue
            out.append({
                "id": snap.id,
                "name": d.get("name") or "",
                "unit_price": _coerce_int(d.get("unit_price")),
                "stock": _coerce_int(d.get("stock")),
                "active": d.get("active", True),
            })
        # Stable, human order: by name.
        out.sort(key=lambda x: x["name"].lower())
        return out
    except Exception as e:  # noqa: BLE001
        logger.error("InventoryService list_items failed: %s", e)
        return []


def get_item(item_id: str) -> dict | None:
    if _ref is None or not item_id:
        return None
    try:
        snap = _ref.document(item_id).get()
        if not snap.exists:
            return None
        d = snap.to_dict() or {}
        d["id"] = snap.id
        return d
    except Exception as e:  # noqa: BLE001
        logger.error("InventoryService get_item(%s) failed: %s", item_id, e)
        return None


# ---------------------------------------------------------------------------
# Write — admin
# ---------------------------------------------------------------------------

def add_item(name: str, unit_price, stock=0, *, actor: str = "system") -> dict:
    if _ref is None:
        return {"success": False, "message": "Service not initialised"}
    clean = " ".join(str(name or "").split())
    if not clean:
        return {"success": False, "message": "Name is required"}
    if len(clean) > 60:
        return {"success": False, "message": "Name too long (max 60)"}
    price = _coerce_int(unit_price, -1)
    if price < 0:
        return {"success": False, "message": "Valid price is required"}
    try:
        item_id = uuid.uuid4().hex[:12]
        _ref.document(item_id).set({
            "name": clean,
            "unit_price": price,
            "stock": _coerce_int(stock),
            "active": True,
            "created_at": _now_iso(),
            "updated_at": _now_iso(),
            "updated_by": actor,
        })
        return {"success": True, "id": item_id}
    except Exception as e:  # noqa: BLE001
        logger.error("InventoryService add_item failed: %s", e)
        return {"success": False, "message": str(e)}


def update_item(item_id: str, *, name=None, unit_price=None,
                stock=None, restock=None, active=None,
                actor: str = "system") -> dict:
    """
    Update an item. `stock` sets an absolute count; `restock` adds to it
    (atomic increment) — pass one or the other, not both.
    """
    if _ref is None:
        return {"success": False, "message": "Service not initialised"}
    if not item_id:
        return {"success": False, "message": "item_id is required"}
    doc_ref = _ref.document(item_id)
    try:
        if not doc_ref.get().exists:
            return {"success": False, "message": "Item not found"}
        fields = {"updated_at": _now_iso(), "updated_by": actor}
        if name is not None:
            clean = " ".join(str(name).split())
            if not clean:
                return {"success": False, "message": "Name cannot be empty"}
            fields["name"] = clean[:60]
        if unit_price is not None:
            p = _coerce_int(unit_price, -1)
            if p < 0:
                return {"success": False, "message": "Invalid price"}
            fields["unit_price"] = p
        if restock is not None:
            fields["stock"] = fa_firestore.Increment(_coerce_int(restock))
        elif stock is not None:
            fields["stock"] = _coerce_int(stock)
        if active is not None:
            fields["active"] = bool(active)
        doc_ref.update(fields)
        return {"success": True}
    except Exception as e:  # noqa: BLE001
        logger.error("InventoryService update_item(%s) failed: %s", item_id, e)
        return {"success": False, "message": str(e)}


# ---------------------------------------------------------------------------
# Stock decrement (sale) — transactional
# ---------------------------------------------------------------------------

def sell(item_id: str, qty: int) -> dict:
    """
    Decrement stock for a sale, atomically. Returns
    {"success", "item": {id,name,unit_price,stock}, "message"}.

    Does not block when stock would go negative — the caller/UI decides.
    """
    if _ref is None:
        return {"success": False, "message": "Service not initialised"}
    qty = _coerce_int(qty, 0)
    if qty <= 0:
        return {"success": False, "message": "Quantity must be at least 1"}
    doc_ref = _ref.document(item_id)

    @fa_firestore.transactional
    def _txn(txn):
        snap = doc_ref.get(transaction=txn)
        if not snap.exists:
            return None
        d = snap.to_dict() or {}
        new_stock = _coerce_int(d.get("stock")) - qty
        txn.update(doc_ref, {"stock": new_stock, "updated_at": _now_iso()})
        return {
            "id": item_id,
            "name": d.get("name") or "",
            "unit_price": _coerce_int(d.get("unit_price")),
            "stock": new_stock,
        }

    try:
        item = _txn(_db.transaction())
        if item is None:
            return {"success": False, "message": "Item not found"}
        return {"success": True, "item": item}
    except Exception as e:  # noqa: BLE001
        logger.error("InventoryService sell(%s) failed: %s", item_id, e)
        return {"success": False, "message": str(e)}


def decrement_by_name(name: str, qty: int) -> None:
    """
    Best-effort stock decrement by item NAME, for the room add-on path
    (/add_on sends an item label, not an inventory id). No-op — never raises —
    when the name matches no active item, so AC / Extra Bed / custom add-ons
    pass straight through and only tracked items (Water 2L/1L) decrement.
    """
    if _ref is None or not name:
        return
    try:
        target = " ".join(str(name).split()).lower()
        match_id = None
        for snap in _ref.stream():
            d = snap.to_dict() or {}
            if d.get("active") is False:
                continue
            if (d.get("name") or "").strip().lower() == target:
                match_id = snap.id
                break
        if match_id:
            sell(match_id, qty)
    except Exception as e:  # noqa: BLE001
        logger.warning("InventoryService decrement_by_name(%s) skipped: %s", name, e)
