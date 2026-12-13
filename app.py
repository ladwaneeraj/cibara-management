from flask import Flask, render_template, send_from_directory, send_file, jsonify, request, Response
from flask_compress import Compress
import mimetypes
from config import (
    initialize_data, logger, db, UPLOAD_FOLDER,
    CIBARA_ENV, FIREBASE_WEB_CONFIG, FIRESTORE_DB_WEB,
)
from routes.rooms import rooms_bp
from routes.bookings import bookings_bp
from routes.billing import billing_bp
from routes.settlements import settlements_bp
from routes.reports import reports_bp
from routes.expense_presets import expense_presets_bp
from routes.cash import cash_bp
from routes.ocr import ocr_bp
from routes.customers import customers_bp
from routes.utils import utils_bp
from routes.laundry import laundry_bp
from routes.users import users_bp
from routes.mmt_ingest import mmt_ingest_bp
from routes.agoda_ingest import agoda_ingest_bp
from routes.bank_settlement import bank_settlement_bp
from routes.maintenance import maintenance_bp
from routes.insights import insights_bp
from routes.analytics import analytics_bp
from routes.staff import staff_bp
from routes.manual_bill import manual_bill_bp
from routes.guest import guest_bp
from routes.web import web_bp
from routes.pricing import pricing_bp
from flask_cors import CORS
from services.auth_service import load_current_user, login_required
from services import push_service
from flask import g
import os
import threading
import json

BASE_DIR   = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, 'static')

app = Flask(__name__,
            static_folder=STATIC_DIR,
            static_url_path='/static',
            template_folder=os.path.join(BASE_DIR, 'templates'))

Compress(app)

# Cross-origin access for the guest website: /web/* only, from the origins in
# WEB_ALLOWED_ORIGINS (comma-separated, read once at init). Unset/empty → no
# origin is allowed. No credentials: the public endpoints never use cookies.
def _origins_from_env():
    raw = os.environ.get("WEB_ALLOWED_ORIGINS", "")
    return [o.strip() for o in raw.split(",") if o.strip()]

_web_origins = _origins_from_env()

# DEPLOY RULE: this Flask app is mounted under the FastAPI app, whose own
# CORSMiddleware uses CORS_ORIGINS. A website origin must be in
# WEB_ALLOWED_ORIGINS OR CORS_ORIGINS, never both -- otherwise /web/* responses
# carry duplicate Access-Control-Allow-Origin headers and browsers reject them.
# We only warn (no hard failure) so a misconfig can never brick startup.
_overlap = sorted(set(_web_origins) & {
    o.strip() for o in os.environ.get("CORS_ORIGINS", "").split(",") if o.strip()})
if _overlap:
    logger.warning(
        "CORS MISCONFIGURATION: origin(s) %s are in BOTH WEB_ALLOWED_ORIGINS and "
        "CORS_ORIGINS. A website origin must be in WEB_ALLOWED_ORIGINS OR "
        "CORS_ORIGINS, never both, or /web/* returns duplicate CORS headers and "
        "browsers will reject every guest call.", ", ".join(_overlap))

CORS(app, resources={r"/web/*": {"origins": _web_origins}})


# ---------------------------------------------------------------------------
# Static asset cache-busting
# ---------------------------------------------------------------------------
# Browsers cache /static/*.css and *.js aggressively (Flask sends a 12h
# max-age by default), so a deployed CSS/JS change wouldn't show until the
# cache expired or the user manually cleared it. `asset_url` appends the
# file's modification time as a ?v= query, which changes whenever the file
# changes — forcing exactly one reload after each deploy and full caching
# otherwise. Templates use {{ asset_url('style.css') }}.
@app.template_global()
def asset_url(filename: str) -> str:
    try:
        full = os.path.join(STATIC_DIR, filename)
        ver = int(os.path.getmtime(full))
    except OSError:
        ver = 0
    return f"/static/{filename}?v={ver}"

# ---------------------------------------------------------------------------
# Startup warnings for missing env vars (non-fatal locally)
# ---------------------------------------------------------------------------
for _var in ["API_KEY"]:
    if not os.environ.get(_var):
        logger.warning(f"[WARN] Env var {_var} not set - running in dev mode for this feature")

# ---------------------------------------------------------------------------
# Auth: anything not in these lists requires either a valid Firebase ID
# token (preferred — issued via /login) OR the legacy API_KEY header
# (kept for backwards compat with any external integrations). Per-route
# role checks are applied via @requires_permission inside each blueprint.
# ---------------------------------------------------------------------------
_PUBLIC_PREFIXES = ("/static/", "/uploads/", "/firebase-config.js", "/firebase-messaging-sw.js", "/web/")
_PUBLIC_EXACT    = ("/", "/login", "/health", "/verify-pin", "/sw.js", "/manifest.webmanifest")

@app.before_request
def _serve_static():
    if request.path.startswith('/static/'):
        filename = request.path[8:]
        if filename and '..' not in filename:
            filepath = os.path.join(STATIC_DIR, filename)
            if os.path.isfile(filepath):
                mime, _ = mimetypes.guess_type(filepath)
                return send_file(filepath, mimetype=mime or 'application/octet-stream')

@app.before_request
def require_auth():
    """
    Global gate.

    Order of acceptance:
      1. Public path → allow.
      2. Valid Firebase ID token (preferred path — set by the frontend
         via static/auth.js) → allow and stash user on flask.g.
      3. Legacy API_KEY header → allow (kept so external integrations
         and CLI scripts keep working during migration).
      4. Otherwise → 401.

    Per-route ROLE checks happen inside the blueprints via the
    @requires_permission decorator. This middleware only enforces
    authentication, not authorization.
    """
    path = request.path
    if path in _PUBLIC_EXACT:
        return None
    if any(path.startswith(p) for p in _PUBLIC_PREFIXES):
        return None

    # 1b. MMT ingestion endpoint — Cloud Scheduler calls this without a
    # Firebase token. Authenticate via a shared secret header instead, so we
    # don't have to mint tokens for an automated job. Only valid when the
    # secret is configured AND matches; otherwise we fall through to the
    # normal auth paths (a logged-in operator can still trigger it manually).
    if path in ("/mmt/ingest", "/mmt/create_test_booking"):
        _ingest_secret = os.environ.get("MMT_INGEST_SECRET", "")
        if _ingest_secret:
            _provided = request.headers.get("X-Ingest-Secret", "")
            if _provided == _ingest_secret:
                return None

    # 1c. Agoda ingestion endpoint — same shared-secret scheme as MMT. Accepts
    # AGODA_INGEST_SECRET, falling back to MMT_INGEST_SECRET so a single
    # scheduler secret can drive both OTA pollers.
    if path == "/agoda/ingest":
        _agoda_secret = os.environ.get("AGODA_INGEST_SECRET", "") or os.environ.get("MMT_INGEST_SECRET", "")
        if _agoda_secret:
            _provided = request.headers.get("X-Ingest-Secret", "")
            if _provided == _agoda_secret:
                return None

    # 1d. Bank payment-advice settlement endpoint — same shared-secret scheme.
    if path == "/bank/settlements/ingest":
        _bank_secret = os.environ.get("AGODA_INGEST_SECRET", "") or os.environ.get("MMT_INGEST_SECRET", "")
        if _bank_secret:
            _provided = request.headers.get("X-Ingest-Secret", "")
            if _provided == _bank_secret:
                return None

    # 1e. Nightly analytics snapshot — same shared-secret scheme (a dedicated
    # ANALYTICS_INGEST_SECRET wins; else the scheduler secret used by the OTA
    # pollers). The route re-checks the secret itself.
    if path == "/analytics/snapshot":
        _snap_secret = (os.environ.get("ANALYTICS_INGEST_SECRET", "")
                        or os.environ.get("AGODA_INGEST_SECRET", "")
                        or os.environ.get("MMT_INGEST_SECRET", ""))
        if _snap_secret:
            _provided = request.headers.get("X-Ingest-Secret", "")
            if _provided == _snap_secret:
                return None

    # 2. Firebase ID token
    user = load_current_user()
    if user:
        g.current_user = user
        return None

    # 2b. A request that PRESENTED a token but failed verification (almost
    # always an expired hourly token) is a browser session, not a script.
    # It must not fall through to the API-key path below: that path has no
    # user, so the write would be accepted and attributed to "system" (the
    # "System" chip on transactions). A 401 makes static/auth.js refresh
    # the token and retry the same request with the real user attached.
    if request.headers.get("Authorization", "").startswith("Bearer "):
        logger.info(f"require_auth: rejected stale token on {request.method} {path}")
        return jsonify(success=False, message="Session expired, retrying"), 401

    # 3. Legacy API key fallback (scripts, integrations, pre-login boot)
    api_key = os.environ.get("API_KEY", "")
    if api_key:
        provided = request.headers.get("X-API-Key", "") or request.args.get("api_key", "")
        if provided == api_key:
            if request.method != "GET":
                # Surfaced so any remaining unattributed writes are visible
                # in the log instead of silently becoming "System".
                logger.warning(f"require_auth: {request.method} {path} accepted via API key with no user")
            return None
    elif not api_key and request.method == "GET":
        # Dev mode (no API_KEY set, no token): allow GETs so a fresh
        # checkout works on localhost. Mutating verbs still require auth.
        logger.warning("require_auth: dev-mode GET without auth allowed")
        return None

    return jsonify(success=False, message="Unauthorized"), 401

# ---------------------------------------------------------------------------
# Core routes
# ---------------------------------------------------------------------------

@app.route("/login")
def login_page():
    """Server-renders the login page. Frontend (static/login.js) drives the
    actual sign-in via Firebase Auth and redirects to "/" on success."""
    return render_template("login.html")


@app.route("/")
def index():
    # Server-render the initial UI config so visibility flags (e.g.
    # hide_register_tab) are applied on first paint. Without this, the
    # Register tab would briefly flash before the client-side fetch hides
    # it. A read failure here falls back to defaults — the page still
    # renders, just with everything visible.
    try:
        from config import get_ui_config
        ui_cfg = get_ui_config()
    except Exception as e:
        logger.warning(f"index: ui_config read failed, using defaults: {e}")
        ui_cfg = {"hide_register_tab": False}
    return render_template(
        "index.html",
        api_key=os.environ.get("API_KEY", ""),
        ui_config=ui_cfg,
    )

@app.route("/sw.js")
def service_worker():
    """Serve the service worker from the site root so its scope covers the
    whole origin (a SW's scope is limited to the path it's served from).
    Sent with a JS mimetype, Service-Worker-Allowed: / and no-cache so the
    browser re-checks it on each load and picks up new versions promptly."""
    resp = send_from_directory(STATIC_DIR, "sw.js", mimetype="application/javascript")
    resp.headers["Service-Worker-Allowed"] = "/"
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/manifest.webmanifest")
def web_manifest():
    """PWA manifest, served at root with the correct mimetype."""
    resp = send_from_directory(STATIC_DIR, "manifest.webmanifest",
                               mimetype="application/manifest+json")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/uploads/<path:filename>")
def uploaded_file(filename):
    return send_from_directory(UPLOAD_FOLDER, filename)

@app.route("/health")
def health():
    try:
        db.collection("settings").document("app_settings").get()
        return jsonify(status="healthy", db="connected"), 200
    except Exception as e:
        logger.error(f"Health check failed: {e}")
        return jsonify(status="unhealthy", error=str(e)), 503

# ---------------------------------------------------------------------------
# Firebase WEB config — public values, served as JS so the frontend can boot.
#
# Firebase web API keys are intentionally public; they identify the project
# and let the SDK find Auth + Firestore. The actual security boundary is
# Firestore Security Rules + the Auth provider configuration in the
# Firebase console — NOT this key. So shipping a hardcoded fallback for
# local dev is safe and standard.
#
# Order of resolution (env vars win so prod can swap projects without code
# changes; fallback keeps local dev working out of the box):
#   1. environment variable
#   2. hardcoded fallback for the cibara-software-61512 project
# ---------------------------------------------------------------------------
# Web Firebase config served to browsers. The fallback comes from
# config.FIREBASE_WEB_CONFIG (driven by the CIBARA_ENV toggle in config.py),
# so flipping the toggle there flips both Admin SDK and front-end at once.
# Per-field FIREBASE_* env vars still win for one-off overrides on Cloud Run.
_FIREBASE_WEB_FALLBACK = FIREBASE_WEB_CONFIG

def _web_firebase_config():
    """The public Firebase web SDK config (env vars override the baked fallback)."""
    def pick(env_key, fallback_key):
        return os.environ.get(env_key) or _FIREBASE_WEB_FALLBACK.get(fallback_key, "")

    return {
        "apiKey":            pick("FIREBASE_WEB_API_KEY",         "apiKey"),
        "authDomain":        pick("FIREBASE_AUTH_DOMAIN",         "authDomain"),
        "projectId":         pick("FIREBASE_PROJECT_ID",          "projectId"),
        "storageBucket":     pick("FIREBASE_STORAGE_BUCKET",      "storageBucket"),
        "messagingSenderId": pick("FIREBASE_MESSAGING_SENDER_ID", "messagingSenderId"),
        "appId":             pick("FIREBASE_APP_ID",              "appId"),
        "measurementId":     pick("FIREBASE_MEASUREMENT_ID",      "measurementId"),
    }


@app.route("/firebase-config.js")
def firebase_config_js():
    config = {
        **_web_firebase_config(),
        # Named Firestore DB for browser listeners (region move). Resolved in
        # config (env var, else the env's canonical DB — PROD → cibara-mum);
        # empty = the project's (default) DB. google_sync.js reads this.
        "firestoreDb": FIRESTORE_DB_WEB,
        # FCM Web Push public VAPID key (Firebase console -> Cloud Messaging ->
        # Web Push certificates). Empty disables push. push.js reads this.
        "vapidKey": os.environ.get("FCM_VAPID_KEY", ""),
    }
    js = (
        f"// Firebase web config — CIBARA_ENV={CIBARA_ENV} "
        f"(env vars override fallback)\n"
        f"window.FIREBASE_CONFIG = {json.dumps(config)};\n"
    )
    return Response(js, mimetype="application/javascript",
                    headers={"Cache-Control": "no-store"})


@app.route("/firebase-messaging-sw.js")
def firebase_messaging_sw():
    """FCM background service worker, served from root so it has app-wide scope.

    Config is injected from env (public web config only). Shows a notification
    for pushes that arrive while the ERP is closed / backgrounded."""
    cfg = json.dumps(_web_firebase_config())
    js = (
        'importScripts("https://www.gstatic.com/firebasejs/10.13.0/firebase-app-compat.js");\n'
        'importScripts("https://www.gstatic.com/firebasejs/10.13.0/firebase-messaging-compat.js");\n'
        f'firebase.initializeApp({cfg});\n'
        'const messaging = firebase.messaging();\n'
        # Pushes are webpush NOTIFICATION messages (services/push_service.py), so
        # FCM/the OS auto-displays them reliably even with the app closed — and
        # does NOT call onBackgroundMessage for them. This handler is a required
        # no-op (its presence stops the SDK warning); it must NOT showNotification,
        # or a notification message would double-render.
        'messaging.onBackgroundMessage(function () { /* FCM auto-displays it */ });\n'
        # Take over as soon as this updated worker installs, so a push-code change
        # reaches the phone on the next app open instead of waiting for every tab
        # to close first.
        'self.addEventListener("install", function () { self.skipWaiting(); });\n'
        'self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });\n'
        # Action buttons land in one tap:
        #   confirm -> WhatsApp to the guest with the message prefilled
        #   renew   -> the ERP focused on that room (data.room) — its Renew
        #              button is in the room modal; money is never moved here.
        # A plain tap focuses/opens the ERP (data.link). Reads the card\'s own data.
        'self.addEventListener("notificationclick", function (e) {\n'
        '  var d = e.notification.data || {};\n'
        '  e.notification.close();\n'
        '  if (e.action === "confirm" && d.wa) {\n'
        '    e.waitUntil(clients.openWindow("https://wa.me/" + d.wa +\n'
        '      (d.wa_text ? "?text=" + encodeURIComponent(d.wa_text) : "")));\n'
        '    return;\n'
        '  }\n'
        '  var navTo = (e.action === "renew" && d.room) ? ("/?room=" + encodeURIComponent(d.room)) : "";\n'
        '  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (wins) {\n'
        '    for (var i = 0; i < wins.length; i++) { var w = wins[i];\n'
        '      if ("focus" in w) { if (navTo && w.navigate) { try { w.navigate(navTo); } catch (_) {} } return w.focus(); } }\n'
        '    if (clients.openWindow) return clients.openWindow(navTo || d.link || "/");\n'
        '  }));\n'
        '});\n'
    )
    return Response(js, mimetype="application/javascript",
                    headers={"Cache-Control": "no-store"})


@app.route("/register_push_token", methods=["POST"])
@login_required
def register_push_token():
    """Store this device's FCM token so new-booking pushes reach it."""
    data = request.get_json(silent=True) or {}
    user = getattr(g, "current_user", None) or {}
    uid = user.get("userId") or user.get("uid") or user.get("id") or ""
    role = user.get("role") or ""
    if not push_service.register_token(data.get("token") or "", uid, role):
        return jsonify(success=False, message="Invalid token"), 400
    return jsonify(success=True)

# ---------------------------------------------------------------------------
# DEPRECATED: PIN verification.
# Kept as a 410 stub so any cached client that still POSTs here gets a
# clear signal to reload, instead of silently succeeding.
# Authentication has moved to /login (Firebase ID tokens).
# ---------------------------------------------------------------------------
@app.route("/verify-pin", methods=["POST", "GET"])
def verify_pin_deprecated():
    return (
        jsonify(
            success=False,
            deprecated=True,
            message="PIN auth has been replaced by user login. Please reload.",
            redirect="/login",
        ),
        410,
    )

# ---------------------------------------------------------------------------
# Blueprints
# ---------------------------------------------------------------------------
app.register_blueprint(rooms_bp,       url_prefix="")
app.register_blueprint(bookings_bp,    url_prefix="")
app.register_blueprint(billing_bp,     url_prefix="")
app.register_blueprint(settlements_bp, url_prefix="")
app.register_blueprint(reports_bp,     url_prefix="")
app.register_blueprint(expense_presets_bp, url_prefix="")
app.register_blueprint(cash_bp,            url_prefix="")  # /cash/*, /inventory/*
app.register_blueprint(ocr_bp,             url_prefix="")
app.register_blueprint(customers_bp,   url_prefix="")
app.register_blueprint(utils_bp,       url_prefix="")
app.register_blueprint(laundry_bp,    url_prefix="")
app.register_blueprint(users_bp,      url_prefix="")
app.register_blueprint(guest_bp)         # /api/guest-portal/*, /api/guest-requests/* (prefix set in the blueprint)
app.register_blueprint(mmt_ingest_bp, url_prefix="")  # /mmt/ingest, /mmt/ingest_status
app.register_blueprint(agoda_ingest_bp, url_prefix="")  # /agoda/ingest, /agoda/ingest_status
app.register_blueprint(bank_settlement_bp, url_prefix="")  # /bank/settlements/ingest
app.register_blueprint(maintenance_bp)   # /maintenance/* — deep-check rounds, issues, analytics
app.register_blueprint(insights_bp)      # /insights/* — admin-only daily operations analytics
app.register_blueprint(analytics_bp)     # /analytics/* — admin-only register-based analytics + nightly snapshot
app.register_blueprint(staff_bp)         # /staff/* — attendance, advances, salary payroll
app.register_blueprint(pricing_bp,    url_prefix="")  # /settings/room_pricing, /price_overrides
app.register_blueprint(manual_bill_bp)   # /manual_bill/* — operator-authored backdated bills
app.register_blueprint(web_bp)           # /web/* — public guest-website endpoints (CORS via WEB_ALLOWED_ORIGINS)

# ---------------------------------------------------------------------------
# Error handlers
# ---------------------------------------------------------------------------
@app.errorhandler(404)
def not_found(error):
    return jsonify(success=False, message="Route not found"), 404

@app.errorhandler(500)
def internal_error(error):
    logger.error(f"Internal server error: {error}")
    return jsonify(success=False, message="Internal server error"), 500

# ---------------------------------------------------------------------------
# Startup
# ---------------------------------------------------------------------------
threading.Thread(target=initialize_data, daemon=True).start()

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    # Jinja compiles a template once and keeps it for the life of the
    # process unless auto-reload is on, and auto-reload follows app.debug,
    # which is off here. So editing index.html changed nothing on screen
    # until the server was restarted, while edited JS and CSS appeared
    # immediately (static files are read per request) — the same page then
    # showed new behaviour on old markup, which reads as "my change did not
    # apply". This is the dev entry point only; gunicorn serves production
    # and never runs this block.
    app.config["TEMPLATES_AUTO_RELOAD"] = True
    app.jinja_env.auto_reload = True
    # threaded=True: the Werkzeug dev server handles ONE request at a
    # time by default, so the ~8 API calls a page fires queue single
    # file — a trivial endpoint then "takes" 9s because it spent 9s
    # waiting, not working. threaded=True serves them concurrently.
    # Local dev only; production is served by gunicorn (gunicorn_config.py).
    app.run(host="0.0.0.0", port=port, threaded=True)
