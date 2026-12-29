"""
Backfill: stamp `id_doc_capturers` (names of staff who recorded each guest's
ID) onto customer summary docs that already have ID documents but predate the
field. Powers the Register "recorded by" filter for historical uploads.

Why: `_refresh_customer_summary` now stores the capturer names alongside the
count, but it only runs when a doc is added/removed. Guests whose ID was
uploaded earlier have no `id_doc_capturers`, so the filter would miss them.
This is the one-time catch-up.

Safe:
  * Guest ID documents only — never touches bills/credit notes/settlements/
    GST/folios or any money field (CLAUDE.md §6.5, §3c).
  * Per customer: adopt_legacy() first (so a pre-records legacy photo gets a
    subcollection record and is counted), then _refresh_customer_summary()
    recounts the active docs and writes count + capturers. adopt_legacy is
    idempotent (per-doc exists check + legacy_docs_adopted guard) and
    _refresh_customer_summary writes the true count, so the legacy-aware count
    is never wiped.
  * Idempotent: skips customers that already have `id_doc_capturers`, and
    those with no ID documents. Re-running is a no-op.

Run on UAT first (CIBARA_ENV=UAT), then prod (owner --commit). See CLAUDE.md §6.5.
"""
from __future__ import annotations

from services import id_docs

ID = "0003_id_doc_capturers"
DESCRIPTION = "backfill id_doc_capturers on existing customers with ID documents"


def up(db) -> dict:
    scanned = changed = skipped = failed = 0

    for snap in db.collection("customers").stream():
        cust = snap.to_dict() or {}
        # Already backfilled (or written by the new add/remove path).
        if "id_doc_capturers" in cust:
            continue
        # No ID on file — nothing to record (legacy-aware count).
        if id_docs.active_count(cust) <= 0:
            continue
        scanned += 1
        mobile = snap.id
        try:
            try:
                id_docs.adopt_legacy(mobile, cust)
            except Exception:
                pass  # best-effort; refresh still records whatever is on file
            n = id_docs._refresh_customer_summary(mobile)
            if n < 0:
                failed += 1
            else:
                changed += 1
        except Exception:
            failed += 1

    return {"scanned": scanned, "changed": changed,
            "skipped": skipped, "failed": failed}
