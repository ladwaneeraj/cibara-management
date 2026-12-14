"""
Guest ID documents: private storage, permissions, audit trail, soft delete,
legacy adoption, and regressions for the "documents go missing" bugs.
"""
from __future__ import annotations

import io
import time

import pytest
from PIL import Image

from tests.conftest import DB, F

M = "9876501234"
BASE = f"/api/v2/customers/{M}/id-docs"


def _jpeg(color=(200, 180, 160), size=(1200, 760), mark=0) -> bytes:
    img = Image.new("RGB", size, color)
    # a few dark "text" bars so images differ and compress like a document
    for i in range(6):
        for x in range(80, 900):
            for y in range(100 + i * 90 + mark, 112 + i * 90 + mark):
                img.putpixel((x, y), (20, 20, 20))
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=90)
    return out.getvalue()


def _upload(client, headers, data=None, side="front", source="auto_scan", context="checkin", room="204"):
    return client.post(BASE, headers=headers,
                       files={"file": ("scan.jpg", data or _jpeg(), "image/jpeg")},
                       data={"side": side, "source": source, "context": context, "room": room,
                             "scan": '{"detected": true, "enhance": "magic"}'})


def _records():
    return {p: d for p, d in DB._store.docs.items() if p.startswith(f"customers/{M}/id_docs/")}


def _objects():
    return F.FAKE_BUCKET._objects


def _audits(action):
    deadline = time.time() + 2
    while time.time() < deadline:
        rows = [d for p, d in DB._store.docs.items()
                if p.startswith("audit_logs/") and d.get("action") == action]
        if rows:
            return rows
        time.sleep(0.05)
    return []


# ─── capture ───────────────────────────────────────────────────────────────

def test_manager_capture_is_private_and_records_who(client, manager):
    r = _upload(client, manager)
    assert r.status_code == 200, r.text
    doc = r.json()["document"]
    assert doc["side"] == "front" and doc["status"] == "active" and doc["source"] == "auto_scan"
    assert doc["captured_by"]["userId"] == "manager1"
    assert doc["captured_by"]["role"] == "manager"
    assert doc["context"] == {"kind": "checkin", "room": "204"}
    assert doc["history"][0]["action"] == "captured"
    assert "path" not in doc and "sha256" not in doc  # no storage detail leaks

    (path, obj), = _objects().items()
    assert path.startswith(f"customer_docs/{M}/")
    assert "firebaseStorageDownloadTokens" not in (obj["metadata"] or {})
    # EXIF/metadata stripped and re-encoded
    assert Image.open(io.BytesIO(obj["data"])).format == "JPEG"

    cust = DB.collection("customers").document(M).get().to_dict()
    assert cust["id_doc_count"] == 1 and cust["has_id_docs"] is True
    assert cust["id_doc_urls"] == []  # never a public link
    assert _audits("customer_doc.capture")


def test_housekeeping_cannot_capture_or_view(client, staff, manager):
    assert _upload(client, staff).status_code == 403
    assert client.get(BASE, headers=staff).status_code == 403
    doc_id = _upload(client, manager).json()["document"]["id"]
    assert client.get(f"{BASE}/{doc_id}/image", headers=staff).status_code == 403


def test_anonymous_gets_nothing(client, manager):
    doc_id = _upload(client, manager).json()["document"]["id"]
    assert client.get(BASE).status_code == 401
    assert client.get(f"{BASE}/{doc_id}/image").status_code == 401


def test_rejects_non_images(client, manager):
    r = client.post(BASE, headers=manager, files={"file": ("x.jpg", b"not an image", "image/jpeg")})
    assert r.status_code == 400
    assert not _objects()


def test_duplicate_upload_returns_same_document(client, manager):
    data = _jpeg()
    a = _upload(client, manager, data).json()["document"]["id"]
    b = _upload(client, manager, data).json()["document"]["id"]
    assert a == b
    assert len(_objects()) == 1


def test_new_front_archives_old_front_never_deletes(client, manager):
    first = _upload(client, manager, _jpeg(mark=0)).json()["document"]["id"]
    back = _upload(client, manager, _jpeg(mark=5), side="back").json()["document"]["id"]
    second = _upload(client, manager, _jpeg(mark=9)).json()["document"]["id"]
    docs = {d["id"]: d for d in client.get(BASE, headers=manager).json()["documents"]}
    assert docs[first]["status"] == "archived"
    assert docs[second]["status"] == "active" and docs[back]["status"] == "active"
    assert docs[first]["history"][-1]["action"] == "archived"
    assert len(_objects()) == 3  # every file kept


# ─── viewing ───────────────────────────────────────────────────────────────

def test_view_is_watermarked_counted_and_audited(client, manager):
    doc_id = _upload(client, manager).json()["document"]["id"]
    original = next(iter(_objects().values()))["data"]

    r = client.get(f"{BASE}/{doc_id}/image", headers=manager)
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"
    assert "no-store" in r.headers["cache-control"]
    assert r.content != original  # watermark applied

    thumb = client.get(f"{BASE}/{doc_id}/image?variant=thumb", headers=manager)
    assert thumb.status_code == 200 and max(Image.open(io.BytesIO(thumb.content)).size) <= 360

    rec = DB.collection("customers").document(M).collection("id_docs").document(doc_id).get().to_dict()
    assert rec["views"] == 1  # thumbnails are not counted as views
    assert rec["last_viewed_by"]["userId"] == "manager1"
    assert _audits("customer_doc.view")


def test_view_and_thumb_are_cached_derivatives(client, manager, admin):
    """Resize-once: the first view/thumb builds a smaller cached copy, and later
    requests are served from it without re-reading the full-size original."""
    doc_id = _upload(client, manager, _jpeg(size=(2000, 1500), mark=3)).json()["document"]["id"]
    orig_path, = [p for p in _objects() if p.endswith(f"{doc_id}.jpg")]

    v = client.get(f"{BASE}/{doc_id}/image", headers=manager)   # default variant = view
    assert v.status_code == 200
    disp_path = orig_path[:-4] + "__display.jpg"
    assert disp_path in _objects()                              # cached on first view
    assert max(Image.open(io.BytesIO(_objects()[disp_path]["data"])).size) <= 1400

    t = client.get(f"{BASE}/{doc_id}/image?variant=thumb", headers=manager)
    assert t.status_code == 200 and orig_path[:-4] + "__thumb.jpg" in _objects()

    # Drop the full original: a view must still succeed from the cached copy …
    F.FAKE_BUCKET.blob(orig_path).delete()
    assert client.get(f"{BASE}/{doc_id}/image", headers=manager).status_code == 200
    # … while the download-only original is genuinely gone.
    assert client.get(f"{BASE}/{doc_id}/image?variant=original", headers=admin).status_code == 404


def test_display_variant_is_unwatermarked_resized_and_counted(client, manager):
    """The in-app viewer loads 'display': the cached small copy served as-is (no
    server watermark — that is drawn in the browser), but still counted/audited
    as a view."""
    doc_id = _upload(client, manager, _jpeg(size=(2000, 1500), mark=4)).json()["document"]["id"]
    orig_path, = [p for p in _objects() if p.endswith(f"{doc_id}.jpg")]

    d = client.get(f"{BASE}/{doc_id}/image?variant=display", headers=manager)
    assert d.status_code == 200 and d.headers["content-type"] == "image/jpeg"
    # served the cached display copy verbatim (no watermark burned in) …
    disp_path = orig_path[:-4] + "__display.jpg"
    assert disp_path in _objects() and d.content == _objects()[disp_path]["data"]
    # … resized for the screen …
    assert max(Image.open(io.BytesIO(d.content)).size) <= 1400
    # … and a full-size on-screen view is still counted + audited (unlike a thumb).
    rec = DB.collection("customers").document(M).collection("id_docs").document(doc_id).get().to_dict()
    assert rec["views"] == 1
    assert _audits("customer_doc.view")


def test_original_download_is_admin_only(client, manager, admin):
    doc_id = _upload(client, manager).json()["document"]["id"]
    assert client.get(f"{BASE}/{doc_id}/image?variant=original", headers=manager).status_code == 403
    r = client.get(f"{BASE}/{doc_id}/image?variant=original", headers=admin)
    assert r.status_code == 200
    assert r.content == next(iter(_objects().values()))["data"]
    assert "attachment" in r.headers["content-disposition"]
    assert _audits("customer_doc.download")


def test_cannot_read_another_guests_file(client, manager):
    doc_id = _upload(client, manager).json()["document"]["id"]
    # a record under another mobile that points into M's folder is refused
    other = "9876509999"
    rec = dict(DB.collection("customers").document(M).collection("id_docs").document(doc_id).get().to_dict())
    DB.collection("customers").document(other).collection("id_docs").document(doc_id).set(rec)
    r = client.get(f"/api/v2/customers/{other}/id-docs/{doc_id}/image", headers=manager)
    assert r.status_code == 404


# ─── remove / restore ─────────────────────────────────────────────────────

def test_remove_is_soft_admin_only_and_restorable(client, manager, admin):
    doc_id = _upload(client, manager).json()["document"]["id"]
    assert client.post(f"{BASE}/{doc_id}/remove", headers=manager,
                       json={"reason": "blurry"}).status_code == 403
    r = client.post(f"{BASE}/{doc_id}/remove", headers=admin, json={"reason": "blurry photo"})
    assert r.status_code == 200 and r.json()["document"]["status"] == "removed"
    assert len(_objects()) == 1  # file kept
    assert client.get(BASE, headers=manager).json()["documents"] == []
    listed = client.get(BASE + "?include_removed=true", headers=admin).json()["documents"]
    assert listed[0]["status"] == "removed" and listed[0]["remove_reason"] == "blurry photo"
    assert DB.collection("customers").document(M).get().to_dict()["id_doc_count"] == 0

    r = client.post(f"{BASE}/{doc_id}/restore", headers=admin)
    assert r.json()["document"]["status"] == "active"
    actions = [h["action"] for h in r.json()["document"]["history"]]
    assert actions == ["captured", "removed", "restored"]
    assert DB.collection("customers").document(M).get().to_dict()["id_doc_count"] == 1


# ─── legacy photos ────────────────────────────────────────────────────────

def _legacy(n=1):
    urls = []
    for i in range(n):
        path = f"customer_docs/{M}/doc_old{i}.jpg"
        F.FAKE_BUCKET.blob(path).upload_from_string(_jpeg(mark=i), content_type="image/jpeg")
        enc = path.replace("/", "%2F")
        urls.append(f"https://firebasestorage.googleapis.com/v0/b/cibara-dev.firebasestorage.app/o/{enc}"
                    f"?alt=media&token=tok{i}")
    DB.collection("customers").document(M).set({"mobile": M, "name": "Old Guest",
                                                "id_doc_urls": urls, "total_stays": 3})
    return urls


def test_old_photos_are_adopted_not_lost(client, manager):
    urls = _legacy(2)
    docs = client.get(BASE, headers=manager).json()["documents"]
    assert len(docs) == 2 and all(d["legacy"] and d["status"] == "active" for d in docs)
    assert docs[0]["captured_by"]["name"] == "Before audit trail"
    # the old array and the files are untouched
    assert DB.collection("customers").document(M).get().to_dict()["id_doc_urls"] == urls
    assert len(_objects()) == 2
    r = client.get(f"{BASE}/{docs[0]['id']}/image", headers=manager)
    assert r.status_code == 200
    # adoption is idempotent
    assert len(client.get(BASE, headers=manager).json()["documents"]) == 2


def test_legacy_scan_runs_once_then_skips(client, manager):
    """Perf: adopt_legacy stamps legacy_docs_adopted and short-circuits, so the
    check-in ID card does not re-scan legacy photos on every view (the delay the
    front desk saw). A second, genuinely adoptable photo is left untouched once
    the flag is set — proving the skip, not just idempotence."""
    from services import id_docs
    _legacy(1)
    assert id_docs.adopt_legacy(M) == 1            # first call adopts the legacy photo
    cust = DB.collection("customers").document(M).get().to_dict()
    assert cust.get("legacy_docs_adopted") is True
    # add a second REAL legacy file+url directly (no set(), so the flag survives)
    path = f"customer_docs/{M}/doc_oldX.jpg"
    F.FAKE_BUCKET.blob(path).upload_from_string(_jpeg(mark=9), content_type="image/jpeg")
    enc = path.replace("/", "%2F")
    url = (f"https://firebasestorage.googleapis.com/v0/b/cibara-dev.firebasestorage.app/o/{enc}"
           f"?alt=media&token=tokX")
    DB.collection("customers").document(M).update({"id_doc_urls": cust["id_doc_urls"] + [url]})
    assert id_docs.adopt_legacy(M) == 0            # flag set → skipped, not re-scanned
    assert len([d for d in id_docs.list_documents(M) if d["status"] == "active"]) == 1


def test_returning_guest_with_three_docs_keeps_new_scans(client, manager):
    """Bug 1: the old background 'trim to 3' deleted every new scan (and its
    file) for a guest who already had three documents on file."""
    _legacy(3)
    _upload(client, manager, _jpeg(mark=20))
    _upload(client, manager, _jpeg(mark=30), side="back")
    time.sleep(0.3)  # the old trim ran on a background thread
    assert len(_objects()) == 5
    docs = client.get(BASE, headers=manager).json()["documents"]
    assert len(docs) == 5
    assert DB.collection("customers").document(M).get().to_dict()["id_doc_count"] == 5


def test_checkin_upsert_cannot_wipe_a_parallel_upload(client, manager, monkeypatch):
    """Bug 2: a first-time guest's /checkin read 'no customer', the parallel
    ID upload then created the customer, and /checkin's set() replaced it."""
    from services import customer_service
    from tests.fakes import fake_firestore as FF

    real_get = FF.DocumentReference.get
    state = {"stale": True}

    def stale_get(self, *a, **kw):
        snap = real_get(self, *a, **kw)
        if self.path == f"customers/{M}" and state["stale"]:
            state["stale"] = False
            # simulate the upload landing right after this read
            _upload(client, manager)
            return FF.DocumentSnapshot(self, None)
        return snap

    monkeypatch.setattr(FF.DocumentReference, "get", stale_get)
    customer_service._upsert(M, {"name": "new guest", "mobile": M}, 1200)
    monkeypatch.setattr(FF.DocumentReference, "get", real_get)

    cust = DB.collection("customers").document(M).get().to_dict()
    assert cust["total_stays"] == 1 and cust["name"]
    assert cust["id_doc_count"] == 1
    assert len(_records()) == 1


# ─── legacy routes (older screens) ────────────────────────────────────────

def test_legacy_upload_route_is_private_and_permissioned(client, manager, staff):
    r = client.post("/upload_customer_document", headers=staff,
                    data={"mobile": M}, files={"document": ("a.jpg", _jpeg(), "image/jpeg")})
    assert r.status_code == 403
    r = client.post("/upload_customer_document", headers=manager,
                    data={"mobile": M, "context": "checkout"},
                    files={"document": ("a.jpg", _jpeg(), "image/jpeg")})
    body = r.json()
    assert body["success"], body
    assert body["url"].startswith(f"/api/v2/customers/{M}/id-docs/")
    assert "firebasestorage" not in body["url"]
    rec = next(iter(_records().values()))
    assert rec["captured_by"]["userId"] == "manager1" and rec["context"]["kind"] == "checkout"


def test_legacy_delete_route_is_soft(client, manager, admin):
    url = client.post("/upload_customer_document", headers=manager, data={"mobile": M},
                      files={"document": ("a.jpg", _jpeg(), "image/jpeg")}).json()["url"]
    r = client.post("/delete_customer_document", headers=admin, json={"mobile": M, "url": url})
    assert r.json()["success"] and r.json()["remaining"] == 0
    assert len(_objects()) == 1
    assert next(iter(_records().values()))["status"] == "removed"


def test_customer_payloads_carry_only_private_links(client, manager, staff):
    _legacy(1)
    r = client.get(f"/get_customer/{M}", headers=manager).json()["customer"]
    assert r["id_doc_count"] == 1
    (url,) = r["id_doc_urls"]
    assert url.startswith(f"/api/v2/customers/{M}/id-docs/legacy-") and url.endswith("/image")
    assert "token" not in url and "firebasestorage" not in url
    assert r["id_doc_meta"][0]["legacy"] is True
    assert client.get(url, headers=manager).status_code == 200
    assert client.get(url).status_code == 401
    # staff (housekeeping) get no links at all
    r = client.get(f"/get_customer/{M}", headers=staff).json()["customer"]
    assert r["id_doc_urls"] == []
    # search results never carry links
    r = client.post("/search_customers", headers=manager, json={"query": M}).json()
    assert all(c["id_doc_urls"] == [] for c in r["customers"])
    r = client.post("/batch_check_customer_docs", headers=manager, json={"mobiles": [M, "9000000000"]})
    assert r.json()["mobiles_with_docs"] == [M]


def test_repair_tokens_route_is_retired(client, manager, admin):
    assert client.post("/admin/repair_doc_tokens", headers=manager).status_code == 403
    assert client.post("/admin/repair_doc_tokens", headers=admin).status_code == 410


def test_unlabelled_photos_never_archive_each_other_until_the_limit(client, manager):
    for i in range(3):
        r = client.post("/upload_customer_document", headers=manager, data={"mobile": M},
                        files={"document": ("a.jpg", _jpeg(mark=i * 7), "image/jpeg")})
        assert r.json()["success"], r.text
    docs = client.get(BASE, headers=manager).json()["documents"]
    assert [d["status"] for d in docs] == ["active"] * 3
    assert {d["side"] for d in docs} == {"other"}


def test_thumb_link_returns_signed_url_and_is_not_a_view(client, manager):
    """variant=thumb&link=1 hands back a short-lived signed storage URL (JSON),
    builds the cached thumb derivative, and does NOT count or audit a view — the
    browser fetches the bytes itself, off the single worker."""
    doc_id = _upload(client, manager, _jpeg(size=(2000, 1500), mark=7)).json()["document"]["id"]
    orig_path, = [p for p in _objects() if p.endswith(f"{doc_id}.jpg")]

    r = client.get(f"{BASE}/{doc_id}/image?variant=thumb&link=1", headers=manager)
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/json")
    body = r.json()
    assert body["success"] is True
    assert body["url"].startswith("https://")           # signed storage link
    assert body["expires_in"] >= 1
    assert orig_path[:-4] + "__thumb.jpg" in _objects()  # derivative cached once

    rec = DB.collection("customers").document(M).collection("id_docs").document(doc_id).get().to_dict()
    assert rec.get("views", 0) == 0                      # handing out a link is not a view
    assert not _audits("customer_doc.view")


def test_display_link_returns_signed_url_and_is_counted(client, manager):
    """variant=display&link=1 hands back a signed storage URL (JSON) for the
    un-watermarked on-screen copy so the bytes load off the single worker, builds
    the cached display derivative, and — unlike a thumb — still counts + audits a
    view, because opening a document is a view whether the bytes are proxied or
    fetched straight from storage."""
    doc_id = _upload(client, manager, _jpeg(size=(2000, 1500), mark=9)).json()["document"]["id"]
    orig_path, = [p for p in _objects() if p.endswith(f"{doc_id}.jpg")]

    r = client.get(f"{BASE}/{doc_id}/image?variant=display&link=1", headers=manager)
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/json")
    body = r.json()
    assert body["success"] is True and body["url"].startswith("https://")
    assert orig_path[:-4] + "__display.jpg" in _objects()   # derivative cached once

    rec = DB.collection("customers").document(M).collection("id_docs").document(doc_id).get().to_dict()
    assert rec["views"] == 1                                  # a display IS a view
    assert _audits("customer_doc.view")


def test_thumb_without_link_still_streams_bytes(client, manager):
    """The signed-URL path is strictly opt-in: without &link=1 (an older client
    or the SPA) the thumb is still served as image bytes, exactly as before."""
    doc_id = _upload(client, manager).json()["document"]["id"]
    r = client.get(f"{BASE}/{doc_id}/image?variant=thumb", headers=manager)
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"
    assert max(Image.open(io.BytesIO(r.content)).size) <= 360


# ─── editable ID fields + edit history ───────────────────────────────────────

def test_edit_fields_records_per_field_history(client, manager):
    doc_id = _upload(client, manager).json()["document"]["id"]
    r = client.post(f"{BASE}/{doc_id}/fields", headers=manager,
                    json={"guest_name": "Chaitra K C", "id_type": "aadhaar",
                          "id_number": "2668 1216 2288", "birth_year": 1997})
    assert r.status_code == 200, r.text
    doc = r.json()["document"]
    assert doc["id_type"] == "Aadhaar"                 # normalised to the label
    assert doc["id_number"] == "2668 1216 2288"
    assert doc["birth_year"] == 1997
    edits = [h for h in doc["history"] if h.get("action") == "field_edited"]
    assert {h["field"] for h in edits} == {"guest_name", "id_type", "id_number", "birth_year"}
    assert any("2668 1216 2288" in h["note"] for h in edits)   # old → new recorded
    assert _audits("customer_doc.relabel")


def test_edit_fields_noop_when_unchanged(client, manager):
    doc_id = _upload(client, manager).json()["document"]["id"]
    client.post(f"{BASE}/{doc_id}/fields", headers=manager, json={"id_number": "ABC1234"})
    before = len(client.get(f"{BASE}", headers=manager).json()["documents"][0]["history"])
    client.post(f"{BASE}/{doc_id}/fields", headers=manager, json={"id_number": "ABC1234"})
    after = len(client.get(f"{BASE}", headers=manager).json()["documents"][0]["history"])
    assert after == before                             # same value → no new history


def test_edit_fields_validates_and_blocks_housekeeping(client, manager, staff):
    doc_id = _upload(client, manager).json()["document"]["id"]
    assert client.post(f"{BASE}/{doc_id}/fields", headers=staff,
                       json={"id_number": "X1234"}).status_code == 403
    # Service-level validation (passes Pydantic, rejected by set_fields):
    assert client.post(f"{BASE}/{doc_id}/fields", headers=manager,
                       json={"id_type": "NotAType"}).status_code == 400
    # Out-of-range year is rejected too (Pydantic 422 or service 400 — either is fine).
    assert client.post(f"{BASE}/{doc_id}/fields", headers=manager,
                       json={"birth_year": 1850}).status_code in (400, 422)


def test_ocr_prefill_fills_blanks_only(client, manager):
    from services import id_docs
    doc_id = _upload(client, manager).json()["document"]["id"]
    client.post(f"{BASE}/{doc_id}/fields", headers=manager, json={"id_number": "MANUAL99"})
    id_docs.set_ocr_fields(M, doc_id, {"name": "Scanned Name", "doc_kind": "aadhaar",
                                       "id_number": "OCR000", "birth_year": 1990})
    doc = client.get(f"{BASE}", headers=manager).json()["documents"][0]
    assert doc["id_number"] == "MANUAL99"              # manual value NOT overwritten
    assert doc["guest_name"] == "Scanned Name"         # blank field filled
    assert doc["birth_year"] == 1990


# ─── re-scan (viewer "Fetch details") ────────────────────────────────────────

def test_rescan_runs_ocr_fills_blanks_and_reports_filled(client, manager, monkeypatch):
    from services import ocr_service
    doc_id = _upload(client, manager).json()["document"]["id"]
    client.post(f"{BASE}/{doc_id}/fields", headers=manager, json={"id_number": "MANUAL99"})
    monkeypatch.setattr(ocr_service, "id_ocr_enabled", lambda: True)
    monkeypatch.setattr(ocr_service, "extract_id_fields", lambda data, mime: {
        "success": True, "fields": {"name": "Scanned Name", "doc_kind": "aadhaar",
                                    "id_number": "OCR000", "birth_year": 1990}})
    r = client.post(f"{BASE}/{doc_id}/rescan", headers=manager)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["success"] is True
    assert body["document"]["id_number"] == "MANUAL99"       # manual value kept
    assert body["document"]["guest_name"] == "Scanned Name"  # blank filled
    assert body["document"]["birth_year"] == 1990
    assert set(body["filled"]) == {"guest_name", "id_type", "birth_year"}


def test_rescan_reports_nothing_read(client, manager, monkeypatch):
    from services import ocr_service
    doc_id = _upload(client, manager).json()["document"]["id"]
    monkeypatch.setattr(ocr_service, "id_ocr_enabled", lambda: True)
    monkeypatch.setattr(ocr_service, "extract_id_fields",
                        lambda data, mime: {"success": False, "fields": None})
    body = client.post(f"{BASE}/{doc_id}/rescan", headers=manager).json()
    assert body["success"] is False and "read" in body["message"].lower()


def test_rescan_503_when_ocr_disabled(client, manager, monkeypatch):
    from services import ocr_service
    doc_id = _upload(client, manager).json()["document"]["id"]
    monkeypatch.setattr(ocr_service, "id_ocr_enabled", lambda: False)
    assert client.post(f"{BASE}/{doc_id}/rescan", headers=manager).status_code == 503


def test_rescan_blocks_housekeeping(client, manager, staff, monkeypatch):
    from services import ocr_service
    doc_id = _upload(client, manager).json()["document"]["id"]
    monkeypatch.setattr(ocr_service, "id_ocr_enabled", lambda: True)
    assert client.post(f"{BASE}/{doc_id}/rescan", headers=staff).status_code == 403
