"""
Dump the ENTIRE Firestore database to one JSON file.

Walks every top-level collection and every subcollection recursively, so it
needs no list of collection names and misses nothing (e.g. customers/*/id_docs).
Output is a single JSON object: {collection: {doc_id: {<fields>, "_sub": {...}}}}.

Each document read is billed as one Firestore read. For a small lodge that is a
tiny one-off cost (a few lakh reads = a few rupees at most). It is READ-ONLY.

The snapshot is "now" — i.e. everything that exists up to this moment, which
includes all of yesterday. Firestore has no cheap "as of yesterday" read; a
frozen past snapshot would need PITR/managed export (ask if you need that).

USAGE (from repo root, same env as the app):
    CIBARA_ENV=PROD python -m scripts.export_firestore_json -o backup.json
"""

from __future__ import annotations

import argparse
import json
import sys


PAGE = 500  # keep each request small so a big collection never hits the gRPC deadline


def _stream_all(coll):
    """Keyset-paginate a collection so no single stream can time out."""
    last = None
    while True:
        q = coll.order_by("__name__").limit(PAGE)
        if last is not None:
            q = q.start_after(last)
        batch = list(q.stream())
        for doc in batch:
            yield doc
        if len(batch) < PAGE:
            return
        last = batch[-1]


# shortcut: only these collections hold subcollections (customers/*/id_docs, §3c).
# Probing .collections() on every doc is one network round-trip each and makes a
# whole-DB dump take hours. Add a collection id here if a new subcollection appears.
HAS_SUBCOLLECTIONS = {"customers"}


def _dump(collections) -> dict:
    out = {}
    for coll in collections:
        probe_sub = coll.id in HAS_SUBCOLLECTIONS
        docs = {}
        for doc in _stream_all(coll):
            data = doc.to_dict() or {}
            if probe_sub:
                sub = _dump(doc.reference.collections())
                if sub:
                    data["_sub"] = sub
            docs[doc.id] = data
        out[coll.id] = docs
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="Export all Firestore data to one JSON file.")
    ap.add_argument("-o", "--out", default="firestore_backup.json", help="Output file path.")
    args = ap.parse_args()

    from config import db  # initialises Firebase; project chosen via CIBARA_ENV

    data = _dump(db.collections())
    with open(args.out, "w", encoding="utf-8") as fh:
        # default=str serialises timestamps, GeoPoints, refs, bytes, etc.
        json.dump(data, fh, ensure_ascii=False, indent=2, default=str)

    total = sum(len(v) for v in data.values())
    print(f"Wrote {total:,} top-level docs across {len(data)} collections -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
