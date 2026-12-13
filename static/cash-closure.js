/* ───────────────────────────────────────────────────────────────────────────
 * cash-closure.js — End-of-day cash closure, takeaway, shift handover, and the
 * walk-in Quick Sale (counter stock: Water 2L / 1L, …).
 *
 * Backend: routes/cash.py (/cash/*, /inventory/*). Permissions gate every
 * write server-side; the UI only hides what the user can't use.
 * Self-contained: injects its own styles + two overlays on first use.
 * ─────────────────────────────────────────────────────────────────────── */
(function () {
  "use strict";

  // ── Helpers ────────────────────────────────────────────────────────────
  function _notify(msg, type = "success") {
    if (typeof showNotification === "function") showNotification(msg, type);
    else alert(msg);
  }
  async function _fetch(url, opts = {}) {
    const res = typeof apiFetch === "function" ? await apiFetch(url, opts) : await fetch(url, opts);
    return res.json();
  }
  async function _post(url, body) {
    return _fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  }
  async function _put(url, body) {
    return _fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  }
  function _inr(n) { return "₹" + Number(n || 0).toLocaleString("en-IN"); }
  function _esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function _can(perm) {
    try {
      return !window.CibaraAuth || typeof window.CibaraAuth.userCan !== "function"
        || window.CibaraAuth.userCan(perm);
    } catch (e) { return true; }
  }
  function _toInt(v) { const n = parseInt(v, 10); return isNaN(n) ? 0 : n; }
  function _me() {
    try {
      return window.CibaraAuth && typeof window.CibaraAuth.currentUser === "function"
        ? window.CibaraAuth.currentUser() : null;
    } catch (e) { return null; }
  }
  // shortcut: device clock is treated as IST (India front desks); good enough
  // for defaulting the date picker — the server stamps the authoritative date.
  function _todayISO() {
    const d = new Date(), p = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }
  let _usersCache = null;
  async function _loadUsers() {
    if (_usersCache) return _usersCache;
    try { const r = await _fetch("/cash/users"); _usersCache = (r && r.users) || []; }
    catch (e) { _usersCache = []; }
    return _usersCache;
  }

  // ── One-time styles ──────────────────────────────────────────────────────
  function _injectStyles() {
    if (document.getElementById("cc-styles")) return;
    const s = document.createElement("style");
    s.id = "cc-styles";
    s.textContent = `
      .cc-overlay{position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:5000;
        display:none;align-items:flex-end;justify-content:center;}
      .cc-overlay.show{display:flex;}
      @media(min-width:640px){.cc-overlay{align-items:center;}}
      .cc-sheet{background:#fff;width:100%;max-width:520px;max-height:92vh;overflow:auto;
        border-radius:16px 16px 0 0;box-shadow:0 -8px 40px rgba(0,0,0,.25);}
      @media(min-width:640px){.cc-sheet{border-radius:16px;}}
      .cc-head{display:flex;align-items:center;justify-content:space-between;
        padding:16px 18px;border-bottom:1px solid #eef0f4;position:sticky;top:0;background:#fff;z-index:2;}
      .cc-head h3{margin:0;font-size:1.05rem;font-weight:700;color:#0f172a;}
      .cc-x{background:none;border:none;font-size:1.4rem;line-height:1;color:#94a3b8;cursor:pointer;padding:4px 8px;}
      .cc-body{padding:16px 18px;}
      .cc-row{display:flex;align-items:center;justify-content:space-between;padding:7px 0;font-size:.92rem;color:#334155;}
      .cc-row.cc-sub{color:#64748b;font-size:.85rem;padding:4px 0 4px 10px;}
      .cc-row.cc-exp{border-top:2px solid #e2e8f0;margin-top:6px;padding-top:12px;font-weight:700;font-size:1.05rem;color:#0f172a;}
      .cc-amt-in{color:#16a34a;} .cc-amt-out{color:#dc2626;}
      .cc-label{display:block;font-size:.8rem;font-weight:600;color:#475569;margin:14px 0 6px;}
      .cc-input{width:100%;box-sizing:border-box;padding:13px 14px;border:1.5px solid #cbd5e1;border-radius:10px;
        font-size:1.15rem;font-weight:700;color:#0f172a;}
      .cc-input:focus{outline:none;border-color:#2563eb;}
      textarea.cc-input{font-size:.95rem;font-weight:500;min-height:60px;resize:vertical;}
      .cc-diff{margin:12px 0;padding:12px 14px;border-radius:10px;text-align:center;font-weight:700;font-size:1.05rem;}
      .cc-diff.ok{background:#ecfdf5;color:#047857;}
      .cc-diff.short{background:#fef2f2;color:#b91c1c;}
      .cc-diff.excess{background:#fffbeb;color:#b45309;}
      .cc-btn{display:block;width:100%;box-sizing:border-box;padding:15px;border:none;border-radius:12px;
        font-size:1.05rem;font-weight:700;cursor:pointer;margin-top:14px;}
      .cc-btn-primary{background:#2563eb;color:#fff;}
      .cc-btn-primary:disabled{background:#cbd5e1;cursor:not-allowed;}
      .cc-btn-ghost{background:#f1f5f9;color:#334155;}
      .cc-btn-danger{background:#dc2626;color:#fff;}
      .cc-locked{background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:14px;margin-bottom:12px;}
      .cc-locked .cc-row.cc-exp{border:none;margin:0;padding:8px 0 0;}
      .cc-pill{display:inline-block;background:#dcfce7;color:#166534;border-radius:999px;padding:2px 10px;font-size:.75rem;font-weight:700;}
      .cc-section{margin-top:18px;border-top:1px solid #eef0f4;padding-top:14px;}
      .cc-section h4{margin:0 0 8px;font-size:.9rem;font-weight:700;color:#0f172a;}
      .cc-list{margin:0 0 6px;font-size:.85rem;color:#475569;}
      .cc-list .cc-li{display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px dashed #eef0f4;}
      .cc-muted{color:#94a3b8;font-size:.82rem;}
      .cc-mini{display:flex;gap:8px;margin-top:8px;}
      .cc-mini input{flex:1;min-width:0;padding:11px 12px;border:1.5px solid #cbd5e1;border-radius:9px;font-size:.95rem;box-sizing:border-box;}
      .cc-mini button{flex:none;padding:11px 16px;}
      /* Quick sale */
      .cc-tiles{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:6px 0 4px;}
      .cc-tile{border:2px solid #e2e8f0;border-radius:12px;padding:14px 10px;text-align:center;cursor:pointer;background:#fff;}
      .cc-tile.sel{border-color:#2563eb;background:#eff6ff;}
      .cc-tile .nm{font-weight:700;color:#0f172a;font-size:1rem;}
      .cc-tile .pr{color:#2563eb;font-weight:700;margin-top:3px;}
      .cc-tile .st{font-size:.76rem;margin-top:4px;color:#64748b;}
      .cc-tile .st.low{color:#b45309;font-weight:700;}
      .cc-qty{display:flex;align-items:center;justify-content:center;gap:16px;margin:14px 0;}
      .cc-qty button{width:46px;height:46px;border-radius:12px;border:1.5px solid #cbd5e1;background:#f8fafc;font-size:1.4rem;font-weight:700;cursor:pointer;color:#334155;}
      .cc-qty span{min-width:46px;text-align:center;font-size:1.5rem;font-weight:800;color:#0f172a;}
      .cc-seg{display:flex;gap:8px;margin:10px 0;}
      .cc-seg button{flex:1;padding:13px;border:1.5px solid #cbd5e1;border-radius:11px;background:#fff;font-weight:700;font-size:1rem;cursor:pointer;color:#475569;}
      .cc-seg button.sel{border-color:#2563eb;background:#2563eb;color:#fff;}
      .cc-total{text-align:center;font-size:1.3rem;font-weight:800;color:#0f172a;margin:6px 0;}
      /* Colour-coded pay method: cash = green, online/UPI = blue */
      .cc-seg button[data-m="cash"]{color:#15803d;border-color:#bbf7d0;}
      .cc-seg button[data-m="online"]{color:#1d4ed8;border-color:#bfdbfe;}
      .cc-seg button[data-m="cash"].sel{background:#16a34a;border-color:#16a34a;color:#fff;}
      .cc-seg button[data-m="online"].sel{background:#2563eb;border-color:#2563eb;color:#fff;}
      /* Business-day picker */
      .cc-daterow{display:flex;align-items:center;gap:10px;margin:0 0 14px;}
      .cc-daterow label{font-size:.8rem;font-weight:600;color:#475569;white-space:nowrap;}
      .cc-dateinput{flex:1;min-width:0;padding:11px 12px;border:1.5px solid #cbd5e1;border-radius:9px;
        font-size:.95rem;font-weight:700;color:#0f172a;background:#fff;}
      .cc-dateinput:focus{outline:none;border-color:#2563eb;}
      .cc-select{appearance:auto;-webkit-appearance:menulist;background:#fff;}
      /* Incoming (pending) handover to accept */
      .cc-pending{background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;padding:12px 14px;margin-bottom:14px;}
      .cc-pending h4{margin:0 0 6px;font-size:.9rem;font-weight:700;color:#1e40af;}
      .cc-pend-row{display:flex;align-items:center;justify-content:space-between;gap:10px;
        padding:9px 0;border-top:1px dashed #bfdbfe;font-size:.9rem;color:#334155;}
      .cc-pend-row:first-of-type{border-top:none;}
      .cc-pend-row button{flex:none;width:auto;margin:0;padding:10px 16px;border:none;border-radius:9px;
        background:#2563eb;color:#fff;font-weight:700;font-size:.9rem;cursor:pointer;}
      .cc-ho-ok{color:#16a34a;font-weight:700;} .cc-ho-pend{color:#b45309;font-weight:700;}
      /* Manage stock — one card per item, full-width labelled fields (mobile-safe) */
      .cc-mitem{border:1px solid #e2e8f0;border-radius:12px;padding:13px 14px;margin-bottom:12px;background:#fff;}
      .cc-mhead{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:10px;}
      .cc-mhead .nm{font-weight:700;color:#0f172a;font-size:1rem;}
      .cc-mfield{margin-bottom:11px;}
      .cc-mfield label{display:block;font-size:.76rem;font-weight:600;color:#64748b;margin-bottom:5px;}
      .cc-mfield input{width:100%;box-sizing:border-box;padding:13px 14px;border:1.5px solid #cbd5e1;
        border-radius:10px;font-size:1.1rem;font-weight:700;color:#0f172a;}
      .cc-mfield input:focus{outline:none;border-color:#2563eb;}
      .cc-stepper{display:flex;align-items:stretch;}
      .cc-stepper input{flex:1;min-width:0;text-align:center;border-radius:0;}
      .cc-stepper button{width:54px;flex:none;border:1.5px solid #cbd5e1;background:#f8fafc;
        font-size:1.4rem;font-weight:700;color:#334155;cursor:pointer;}
      .cc-stepper button:first-child{border-radius:10px 0 0 10px;border-right:none;}
      .cc-stepper button:last-child{border-radius:0 10px 10px 0;border-left:none;}
      /* Take-home button per closed day in history */
      .cc-takebtn{display:inline-block;margin-top:6px;background:#16a34a;color:#fff;border:none;
        border-radius:8px;padding:8px 14px;font-size:.84rem;font-weight:700;cursor:pointer;}
      .cc-takebtn:disabled{background:#cbd5e1;cursor:not-allowed;}
      /* Water count cards (shift close) */
      .cc-wcard{border:1px solid #e2e8f0;border-radius:12px;padding:13px 14px;margin-bottom:12px;background:#fff;}
      .cc-wcard.touched{border-color:#bfdbfe;}
      .cc-whead{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:9px;}
      .cc-whead .nm{font-weight:700;color:#0f172a;font-size:1rem;}
      .cc-wseg{display:flex;gap:8px;margin-bottom:9px;}
      .cc-wseg button{flex:1;padding:9px;border:1.5px solid #cbd5e1;border-radius:9px;background:#fff;
        font-weight:700;font-size:.9rem;cursor:pointer;color:#475569;}
      .cc-wseg button.sel{border-color:#2563eb;background:#2563eb;color:#fff;}
      .cc-wrow{display:flex;align-items:center;gap:10px;margin-bottom:9px;}
      .cc-wrow label{flex:none;width:92px;font-size:.82rem;font-weight:600;color:#64748b;}
      .cc-wrow .cc-stepper{flex:1;}
      .cc-wcount{text-align:center;font-size:.95rem;color:#334155;padding:6px 0;font-weight:600;}
      .cc-wcount .cc-wvar.ok{color:#16a34a;} .cc-wcount .cc-wvar.short{color:#b91c1c;}
      .cc-wcount .cc-wvar.excess{color:#b45309;}
      .cc-wreason textarea{width:100%;box-sizing:border-box;padding:10px 12px;border:1.5px solid #fca5a5;
        border-radius:9px;font-size:.9rem;min-height:46px;resize:vertical;margin-top:4px;}
      /* Hand-over / close chooser */
      .cc-chooser{margin-top:18px;border-top:1px solid #eef0f4;padding-top:14px;}
    `;
    document.head.appendChild(s);
  }

  function _overlay(id) {
    let ov = document.getElementById(id);
    if (ov) return ov;
    _injectStyles();
    ov = document.createElement("div");
    ov.id = id;
    ov.className = "cc-overlay";
    ov.innerHTML = `<div class="cc-sheet"><div class="cc-head"><h3></h3>
      <button class="cc-x" type="button" aria-label="Close">&times;</button></div>
      <div class="cc-body"></div></div>`;
    document.body.appendChild(ov);
    ov.addEventListener("click", (e) => { if (e.target === ov) _close(ov); });
    ov.querySelector(".cc-x").addEventListener("click", () => _close(ov));
    return ov;
  }
  function _open(ov) { ov.classList.add("show"); }
  function _close(ov) { ov.classList.remove("show"); }

  // ═══════════════════════════════════════════════════════════════════════
  // End-of-day cash closure
  // ═══════════════════════════════════════════════════════════════════════
  const EOD = { date: null, data: null, users: [] };

  async function openEOD() {
    const ov = _overlay("cc-eod");
    ov.querySelector(".cc-head h3").innerHTML = `<i class="fas fa-cash-register"></i> Shift Close`;
    ov.querySelector(".cc-body").innerHTML = `<p class="cc-muted">Loading…</p>`;
    _open(ov);
    await _loadEOD();
  }

  async function _loadEOD(date) {
    const ov = document.getElementById("cc-eod");
    try {
      const d = await _fetch("/cash/day" + (date ? ("?date=" + encodeURIComponent(date)) : ""));
      if (!d.success) { ov.querySelector(".cc-body").innerHTML = `<p class="cc-muted">${_esc(d.message || "Could not load")}</p>`; return; }
      EOD.date = d.date; EOD.data = d;
      // Staff list for the hand-over dropdown (open view only).
      if (d.status !== "closed") { try { EOD.users = await _loadUsers(); } catch (e) { EOD.users = []; } }
      ov.querySelector(".cc-head h3").innerHTML =
        `<i class="fas fa-cash-register"></i> Shift Close · ${_esc(_ddmmyyyy(d.date))}`;
      ov.querySelector(".cc-body").innerHTML =
        _datePickerHTML(d) + _pendingHTML(d) +
        ((d.status === "closed") ? _renderClosed(d) : _renderOpen(d, EOD.users || []));
      _wireEOD(ov);
    } catch (e) {
      ov.querySelector(".cc-body").innerHTML = `<p class="cc-muted">Error loading. ${_esc(e.message || "")}</p>`;
    }
  }

  function _datePickerHTML(d) {
    return `<div class="cc-daterow">
      <label for="cc-date"><i class="far fa-calendar"></i> Business day</label>
      <input id="cc-date" class="cc-dateinput" type="date" value="${_esc(d.date)}" max="${_todayISO()}" />
    </div>`;
  }

  function _pendingHTML(d) {
    const pend = d.pending_handovers || [];
    if (!pend.length) return "";
    return `<div class="cc-pending">
      <h4><i class="fas fa-inbox"></i> Incoming handover${pend.length > 1 ? "s" : ""} to accept</h4>
      ` + pend.map(h => `
        <div class="cc-pend-row">
          <div><strong>${_inr(h.amount)}</strong> from ${_esc((h.from_user || {}).name || "—")}
            <div class="cc-muted">to ${_esc((h.to_user || {}).name || h.to_name || "—")} · ${_esc(_ddmmyyyy(h.date))} ${_esc(h.time || "")}</div>
            ${_waterSummaryHTML(h.water)}
            ${h.note ? `<div class="cc-muted">“${_esc(h.note)}”</div>` : ""}</div>
          <button type="button" data-accept="${_esc(h.id)}">Accept</button>
        </div>`).join("") + `</div>`;
  }

  function _breakdownHTML(d) {
    const ci = d.cash_in, co = d.cash_out;
    return `
      <div class="cc-row"><span>Opening balance (carried over)</span><span>${_inr(d.opening_balance)}</span></div>
      <div class="cc-row"><span>+ Cash receipts (rooms &amp; services)</span><span class="cc-amt-in">${_inr(ci.receipts)}</span></div>
      <div class="cc-row"><span>+ Water / counter sales (cash)</span><span class="cc-amt-in">${_inr(ci.water_sales)}</span></div>
      <div class="cc-row"><span>− Cash expenses</span><span class="cc-amt-out">${_inr(co.expenses)}</span></div>
      <div class="cc-row"><span>− Cash refunds</span><span class="cc-amt-out">${_inr(co.refunds)}</span></div>
      <div class="cc-row cc-exp"><span>Expected in drawer</span><span>${_inr(d.expected_cash)}</span></div>`;
  }

  // Compact read-only water summary (for pending banner / history / closed view).
  function _waterSummaryHTML(rows) {
    if (!rows || !rows.length) return "";
    const parts = rows.map(w => {
      const diff = _toInt(w.difference);
      const tag = diff === 0 ? "" : diff < 0 ? ` (short ${-diff})` : ` (over ${diff})`;
      return _esc(w.name) + " " + _toInt(w.counted) + tag;
    });
    return `<div class="cc-muted"><i class="fas fa-tint"></i> ${parts.join(" · ")}</div>`;
  }

  // One count card per active counter-stock item.
  function _waterCardsHTML(items) {
    if (!items || !items.length) return `<p class="cc-muted">No counter stock to count.</p>`;
    return items.map(it => `
      <div class="cc-wcard" data-wid="${_esc(it.item_id)}" data-exp="${_toInt(it.stock)}" data-size="12" data-touched="0">
        <div class="cc-whead"><span class="nm">${_esc(it.name)}</span>
          <span class="cc-muted">Expected <strong>${_toInt(it.stock)}</strong></span></div>
        <div class="cc-wseg">
          <button type="button" data-wsize="9">9 / carton</button>
          <button type="button" data-wsize="12" class="sel">12 / carton</button>
        </div>
        <div class="cc-wrow"><label>Cartons</label>
          <div class="cc-stepper">
            <button type="button" data-wstep="-1" data-wt="c">−</button>
            <input type="number" inputmode="numeric" min="0" placeholder="0" data-wc />
            <button type="button" data-wstep="1" data-wt="c">+</button>
          </div></div>
        <div class="cc-wrow"><label>Loose bottles</label>
          <div class="cc-stepper">
            <button type="button" data-wstep="-1" data-wt="l">−</button>
            <input type="number" inputmode="numeric" min="0" placeholder="0" data-wl />
            <button type="button" data-wstep="1" data-wt="l">+</button>
          </div></div>
        <div class="cc-wcount">Counted <strong class="cc-wcval">0</strong> · <span class="cc-wvar"></span></div>
        <div class="cc-wreason" style="display:none;">
          <textarea data-wreason placeholder="Reason for the difference (short/over)"></textarea>
        </div>
      </div>`).join("");
  }

  function _chooserHTML(users) {
    const me = _me();
    const opts = (users || [])
      .filter((u) => !me || u.userId !== me.userId)
      .map((u) => `<option value="${_esc(u.userId)}" data-name="${_esc(u.name)}">${_esc(u.name)}${u.role ? " (" + _esc(u.role) + ")" : ""}</option>`)
      .join("");
    return `
      <div class="cc-chooser">
        <h4 style="margin:0 0 8px;font-size:.9rem;font-weight:700;color:#0f172a;">
          <i class="fas fa-exchange-alt"></i> Hand over &amp; close</h4>
        <label class="cc-label" for="cc-ho-to">Hand over to</label>
        <select id="cc-ho-to" class="cc-input cc-select">
          <option value="__eod__">— End of day · keep cash in drawer —</option>
          ${opts}
        </select>
        <label class="cc-label" for="cc-ho-note">Note (optional)</label>
        <textarea id="cc-ho-note" class="cc-input" placeholder=""></textarea>
      </div>`;
  }

  function _renderOpen(d, users) {
    const manage = _can("inventory.manage");
    return `
      ${_breakdownHTML(d)}
      <label class="cc-label" for="cc-counted">Cash counted in drawer</label>
      <input id="cc-counted" class="cc-input" type="number" inputmode="numeric" min="0" placeholder="0" />
      <div class="cc-diff ok" id="cc-diff">Enter the counted amount</div>
      <div id="cc-reason-wrap" style="display:none;">
        <label class="cc-label" for="cc-reason">Reason for the difference</label>
        <textarea id="cc-reason" class="cc-input" placeholder="e.g. ₹20 short — change given"></textarea>
      </div>

      <div class="cc-section">
        <h4><i class="fas fa-tint"></i> Count water stock</h4>
        <p class="cc-muted" style="margin:0 0 10px;">Count only what you check. Cartons × size + loose bottles.</p>
        ${_waterCardsHTML(d.water_expected)}
        ${manage ? `<button id="cc-manage-open" class="cc-btn cc-btn-ghost" type="button" style="margin-top:0;">
          <i class="fas fa-boxes-stacked"></i> Edit items &amp; prices</button>` : ""}
      </div>

      ${_chooserHTML(users)}
      <button id="cc-shift-close" class="cc-btn cc-btn-primary" type="button" disabled>Shift Close</button>
      <button id="cc-history-open" class="cc-btn cc-btn-ghost" type="button">
        <i class="fas fa-history"></i> History</button>`;
  }

  function _renderClosed(d) {
    const c = d.closure || {};
    const diff = _toInt(c.difference);
    const diffTxt = diff === 0 ? "Balanced"
      : diff < 0 ? `Short ${_inr(-diff)}` : `Excess ${_inr(diff)}`;
    const diffCls = diff === 0 ? "ok" : diff < 0 ? "short" : "excess";
    const takeaways = d.takeaways || [];
    const tkTotal = takeaways.reduce((s, t) => s + _toInt(t.amount), 0);
    const left = _toInt(c.counted_cash) - tkTotal;
    const showTakeaway = _can("cash.takeaway");
    return `
      <div class="cc-locked">
        <div class="cc-row"><span class="cc-pill"><i class="fas fa-lock"></i> Day closed</span>
          <span class="cc-muted">by ${_esc((c.closed_by || {}).name || "—")}, ${_esc(c.closed_at || "")}</span></div>
        <div class="cc-row"><span>Expected</span><span>${_inr(c.expected_cash)}</span></div>
        <div class="cc-row"><span>Counted</span><span>${_inr(c.counted_cash)}</span></div>
        <div class="cc-row cc-exp"><span>Difference</span><span>${diffTxt}</span></div>
        ${c.reason ? `<div class="cc-row cc-sub">“${_esc(c.reason)}”</div>` : ""}
        ${c.water && c.water.length ? `<div class="cc-row cc-sub" style="padding-left:0;">Water counted</div>${_waterSummaryHTML(c.water)}` : ""}
      </div>
      <div class="cc-diff ${diffCls}">${diffTxt}</div>

      ${showTakeaway ? `
      <div class="cc-section">
        <h4><i class="fas fa-wallet"></i> Cash taken home</h4>
        ${_tkListHTML(takeaways)}
        <div class="cc-row cc-sub"><span>Left in drawer (opens tomorrow)</span><span>${_inr(left)}</span></div>
        <div class="cc-mini">
          <input id="cc-tk-amt" type="number" inputmode="numeric" min="1" placeholder="Amount ₹" />
          <input id="cc-tk-note" type="text" placeholder="Note (optional)" />
        </div>
        <button id="cc-tk-save" class="cc-btn cc-btn-primary" type="button">Record takeaway</button>
      </div>` : ""}

      <div class="cc-section">
        <h4><i class="fas fa-exchange-alt"></i> Shift handover</h4>
        ${_hoListHTML(d.handovers || [])}
        <button id="cc-handover-open" class="cc-btn cc-btn-ghost" type="button">Record handover</button>
      </div>
      <button id="cc-history-open" class="cc-btn cc-btn-ghost" type="button">
        <i class="fas fa-history"></i> History</button>`;
  }

  function _tkListHTML(rows) {
    if (!rows.length) return `<div class="cc-muted">None yet.</div>`;
    return `<div class="cc-list">` + rows.map(t =>
      `<div class="cc-li"><span>${_esc((t.admin || {}).name || "—")}${t.note ? " · " + _esc(t.note) : ""} <span class="cc-muted">${_esc(t.time || "")}</span></span><span>${_inr(t.amount)}</span></div>`
    ).join("") + `</div>`;
  }
  function _hoListHTML(rows) {
    if (!rows.length) return `<div class="cc-muted">None today.</div>`;
    return `<div class="cc-list">` + rows.map(h => {
      const to = (h.to_user || {}).name || h.to_name || "—";
      const st = h.status === "accepted"
        ? `<span class="cc-ho-ok">✓ accepted${(h.accepted_by && h.accepted_by.name) ? " by " + _esc(h.accepted_by.name) : ""}</span>`
        : `<span class="cc-ho-pend">pending</span>`;
      return `<div class="cc-li"><span>${_esc((h.from_user || {}).name || "—")} → ${_esc(to)} ${st} <span class="cc-muted">${_esc(h.time || "")}</span></span><span>${_inr(h.amount)}</span></div>`;
    }).join("") + `</div>`;
  }

  function _recalcWater(card) {
    const size = _toInt(card.getAttribute("data-size")) || 12;
    const cartons = Math.max(0, _toInt(card.querySelector("[data-wc]").value));
    const loose = Math.max(0, _toInt(card.querySelector("[data-wl]").value));
    const counted = cartons * size + loose;
    const expected = _toInt(card.getAttribute("data-exp"));
    const diff = counted - expected;
    card.querySelector(".cc-wcval").textContent = counted;
    const varEl = card.querySelector(".cc-wvar");
    if (diff === 0) { varEl.className = "cc-wvar ok"; varEl.textContent = "matches ✓"; }
    else if (diff < 0) { varEl.className = "cc-wvar short"; varEl.textContent = "short " + (-diff); }
    else { varEl.className = "cc-wvar excess"; varEl.textContent = "over " + diff; }
    card.querySelector(".cc-wreason").style.display = diff === 0 ? "none" : "block";
  }

  // Collect counted (touched) water cards; returns {rows, error}.
  function _gatherWater(ov) {
    const rows = []; let error = null;
    ov.querySelectorAll(".cc-wcard").forEach((card) => {
      if (card.getAttribute("data-touched") !== "1") return;  // only what they counted
      const size = _toInt(card.getAttribute("data-size")) || 12;
      const cartons = Math.max(0, _toInt(card.querySelector("[data-wc]").value));
      const loose = Math.max(0, _toInt(card.querySelector("[data-wl]").value));
      const counted = cartons * size + loose;
      const expected = _toInt(card.getAttribute("data-exp"));
      const reason = ((card.querySelector("[data-wreason]") || {}).value || "").trim();
      const nm = (card.querySelector(".nm") || {}).textContent || "item";
      if (counted !== expected && !reason) {
        error = "Add a reason for " + nm + (counted < expected ? " (short " + (expected - counted) : " (over " + (counted - expected)) + ")";
      }
      rows.push({ item_id: card.getAttribute("data-wid"), carton_size: size, cartons, loose, reason });
    });
    return { rows, error };
  }

  function _wireEOD(ov) {
    const counted = ov.querySelector("#cc-counted");
    if (counted) {
      const recalc = () => {
        const val = counted.value === "" ? null : _toInt(counted.value);
        const diffEl = ov.querySelector("#cc-diff");
        const btn = ov.querySelector("#cc-shift-close");
        const reasonWrap = ov.querySelector("#cc-reason-wrap");
        if (val === null) {
          diffEl.className = "cc-diff ok"; diffEl.textContent = "Enter the counted amount";
          if (btn) btn.disabled = true; reasonWrap.style.display = "none"; return;
        }
        const diff = val - _toInt(EOD.data.expected_cash);
        if (diff === 0) { diffEl.className = "cc-diff ok"; diffEl.textContent = "Balanced ✓"; }
        else if (diff < 0) { diffEl.className = "cc-diff short"; diffEl.textContent = "Short " + _inr(-diff); }
        else { diffEl.className = "cc-diff excess"; diffEl.textContent = "Excess " + _inr(diff); }
        reasonWrap.style.display = diff === 0 ? "none" : "block";
        if (btn) btn.disabled = false;
      };
      counted.addEventListener("input", recalc);
      counted.focus();
    }

    // Water count cards.
    ov.querySelectorAll(".cc-wcard").forEach((card) => {
      const mark = () => { card.setAttribute("data-touched", "1"); card.classList.add("touched"); };
      card.querySelectorAll("[data-wsize]").forEach((b) => b.addEventListener("click", () => {
        card.setAttribute("data-size", b.getAttribute("data-wsize"));
        card.querySelectorAll("[data-wsize]").forEach((x) => x.classList.remove("sel"));
        b.classList.add("sel"); mark(); _recalcWater(card);
      }));
      card.querySelectorAll("[data-wstep]").forEach((b) => b.addEventListener("click", () => {
        const inp = card.querySelector(b.getAttribute("data-wt") === "c" ? "[data-wc]" : "[data-wl]");
        inp.value = Math.max(0, _toInt(inp.value) + _toInt(b.getAttribute("data-wstep")));
        mark(); _recalcWater(card);
      }));
      card.querySelectorAll("[data-wc],[data-wl]").forEach((inp) =>
        inp.addEventListener("input", () => { mark(); _recalcWater(card); }));
    });

    // Hand over / close — the single Shift Close action.
    const shiftBtn = ov.querySelector("#cc-shift-close");
    const hoSel = ov.querySelector("#cc-ho-to");
    const updLabel = () => {
      if (!shiftBtn) return;
      const eod = !hoSel || hoSel.value === "__eod__";
      const opt = hoSel && hoSel.options[hoSel.selectedIndex];
      const nm = opt ? opt.getAttribute("data-name") : "";
      shiftBtn.textContent = eod ? "Close day & keep in drawer" : ("Hand over to " + (nm || "…"));
    };
    if (hoSel) hoSel.addEventListener("change", updLabel);
    updLabel();
    if (shiftBtn) shiftBtn.addEventListener("click", async () => {
      const cEl = ov.querySelector("#cc-counted");
      if (!cEl || cEl.value === "") { _notify("Enter the cash counted", "error"); return; }
      const cashCounted = _toInt(cEl.value);
      const cashDiff = cashCounted - _toInt(EOD.data.expected_cash);
      const cashReason = ((ov.querySelector("#cc-reason") || {}).value || "").trim();
      if (cashDiff !== 0 && !cashReason) { _notify("Add a reason for the cash difference", "error"); return; }
      const w = _gatherWater(ov);
      if (w.error) { _notify(w.error, "error"); return; }
      const eod = !hoSel || hoSel.value === "__eod__";
      let to_user_id = "", to_name = "", note = "";
      if (!eod) {
        to_user_id = hoSel.value;
        const opt = hoSel.options[hoSel.selectedIndex];
        to_name = opt ? (opt.getAttribute("data-name") || "") : "";
        note = (ov.querySelector("#cc-ho-note") || {}).value || "";
        if (!to_user_id || !to_name) { _notify("Select who you are handing over to", "error"); return; }
      }
      shiftBtn.disabled = true; shiftBtn.textContent = "Saving…";
      const r = eod
        ? await _post("/cash/close", { date: EOD.date, counted_cash: cashCounted, reason: cashReason, water: w.rows })
        : await _post("/cash/handover", { amount: cashCounted, to_user_id, to_name, note, cash_reason: cashReason, water: w.rows });
      if (r.success) {
        _notify(eod ? "Day closed" : ("Handover sent — ask " + to_name + " to accept"), "success");
        await _loadEOD(EOD.date); _refreshTxn();
      } else {
        _notify(r.message || "Could not save", "error");
        shiftBtn.disabled = false; updLabel();
      }
    });

    const tkSave = ov.querySelector("#cc-tk-save");
    if (tkSave) tkSave.addEventListener("click", async () => {
      const amt = _toInt(ov.querySelector("#cc-tk-amt").value);
      const note = ov.querySelector("#cc-tk-note").value || "";
      if (amt <= 0) { _notify("Enter an amount", "error"); return; }
      tkSave.disabled = true;
      const r = await _post("/cash/takeaway", { date: EOD.date, amount: amt, note });
      if (r.success) { _notify("Takeaway recorded", "success"); await _loadEOD(); }
      else { _notify(r.message || "Failed", "error"); tkSave.disabled = false; }
    });

    const hoBtn = ov.querySelector("#cc-handover-open");
    if (hoBtn) hoBtn.addEventListener("click", openHandover);
    const mgBtn = ov.querySelector("#cc-manage-open");
    if (mgBtn) mgBtn.addEventListener("click", openManage);
    const histBtn = ov.querySelector("#cc-history-open");
    if (histBtn) histBtn.addEventListener("click", openHistory);

    const dateInp = ov.querySelector("#cc-date");
    if (dateInp) dateInp.addEventListener("change", () => _loadEOD(dateInp.value || undefined));

    ov.querySelectorAll("[data-accept]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true; b.textContent = "…";
      const r = await _post("/cash/handover/" + b.getAttribute("data-accept") + "/accept", {});
      if (r.success) { _notify("Handover accepted — verified", "success"); _loadEOD(EOD.date); }
      else { _notify(r.message || "Could not accept", "error"); b.disabled = false; b.textContent = "Accept"; }
    }));
  }

  // ── Handover ───────────────────────────────────────────────────────────
  async function openHandover() {
    const ov = _overlay("cc-handover");
    const running = EOD.data ? _toInt(EOD.data.expected_cash) : 0;
    ov.querySelector(".cc-head h3").innerHTML = `<i class="fas fa-exchange-alt"></i> Shift handover`;
    ov.querySelector(".cc-body").innerHTML = `<p class="cc-muted">Loading staff…</p>`;
    _open(ov);
    const users = await _loadUsers();
    const me = _me();
    const opts = users
      .filter((u) => !me || u.userId !== me.userId)
      .map((u) => `<option value="${_esc(u.userId)}" data-name="${_esc(u.name)}">${_esc(u.name)}${u.role ? " (" + _esc(u.role) + ")" : ""}</option>`)
      .join("");
    ov.querySelector(".cc-body").innerHTML = `
      <p class="cc-muted">Pass the running cash to the incoming staff. They confirm it on their own screen — it doesn't change the drawer total.</p>
      <div class="cc-row cc-sub"><span>From (you)</span><span>${_esc(me ? (me.name || me.userId) : "—")}</span></div>
      <label class="cc-label" for="cc-ho-to">Hand over to</label>
      <select id="cc-ho-to" class="cc-input cc-select">${opts || `<option value="">No other staff found</option>`}</select>
      <label class="cc-label" for="cc-ho-amt">Cash handed over</label>
      <input id="cc-ho-amt" class="cc-input" type="number" inputmode="numeric" min="0" value="${running}" />
      <label class="cc-label" for="cc-ho-note">Note (optional)</label>
      <textarea id="cc-ho-note" class="cc-input" placeholder=""></textarea>
      <button id="cc-ho-save" class="cc-btn cc-btn-primary" type="button">Send handover</button>`;
    const saveBtn = ov.querySelector("#cc-ho-save");
    saveBtn.addEventListener("click", async () => {
      const sel = ov.querySelector("#cc-ho-to");
      const to_user_id = sel.value;
      const opt = sel.options[sel.selectedIndex];
      const to_name = opt ? (opt.getAttribute("data-name") || "") : "";
      const amount = _toInt(ov.querySelector("#cc-ho-amt").value);
      const note = ov.querySelector("#cc-ho-note").value || "";
      if (!to_user_id || !to_name) { _notify("Select the incoming staff", "error"); return; }
      saveBtn.disabled = true;
      const r = await _post("/cash/handover", { amount, to_user_id, to_name, note });
      if (r.success) { _notify("Handover sent — ask " + to_name + " to accept", "success"); _close(ov); if (document.getElementById("cc-eod")) _loadEOD(EOD.date); }
      else { _notify(r.message || "Failed", "error"); saveBtn.disabled = false; }
    });
  }

  // ── History ──────────────────────────────────────────────────────────────
  async function openHistory() {
    const ov = _overlay("cc-history");
    ov.querySelector(".cc-head h3").innerHTML = `<i class="fas fa-history"></i> Cash history`;
    ov.querySelector(".cc-body").innerHTML = `<p class="cc-muted">Loading…</p>`;
    _open(ov);
    const h = await _fetch("/cash/history?days=30");
    if (!h.success) { ov.querySelector(".cc-body").innerHTML = `<p class="cc-muted">Could not load.</p>`; return; }
    const canTake = _can("cash.takeaway");
    const takeaways = h.takeaways || [];
    const leftFor = (date, counted) =>
      counted - takeaways.filter((t) => t.date === date).reduce((s, t) => s + _toInt(t.amount), 0);
    const days = (h.days || []).map((d) => {
      const diff = _toInt(d.difference);
      const txt = diff === 0 ? "✓" : diff < 0 ? `short ${_inr(-diff)}` : `excess ${_inr(diff)}`;
      const left = leftFor(d.date, _toInt(d.counted_cash));
      return `<div class="cc-li">
        <span>${_esc(_ddmmyyyy(d.date))} <span class="cc-muted">${_esc(txt)}</span>
          <div class="cc-muted">In drawer: ${_inr(left)}</div>
          ${canTake && left > 0 ? `<button class="cc-takebtn" data-take="${_esc(d.date)}" data-left="${left}">Take ${_inr(left)} home</button>` : ""}
        </span>
        <span>${_inr(d.counted_cash)}</span></div>`;
    }).join("") || `<div class="cc-muted">No closed days yet.</div>`;
    const tk = takeaways.map((t) =>
      `<div class="cc-li"><span>${_esc(_ddmmyyyy(t.date))} cash · ${_esc((t.admin || {}).name || "—")}${t.taken_on && t.taken_on !== t.date ? ` <span class="cc-muted">taken ${_esc(_ddmmyyyy(t.taken_on))}</span>` : ""}</span><span>${_inr(t.amount)}</span></div>`
    ).join("") || `<div class="cc-muted">None.</div>`;
    const ho = (h.handovers || []).map((x) => {
      const to = (x.to_user || {}).name || x.to_name || "—";
      const st = x.status === "accepted" ? "✓ accepted" : "pending";
      return `<div class="cc-li"><span>${_esc(_ddmmyyyy(x.date))} · ${_esc((x.from_user || {}).name || "—")} → ${_esc(to)} <span class="cc-muted">${_esc(st)}</span></span><span>${_inr(x.amount)}</span></div>`;
    }).join("") || `<div class="cc-muted">None.</div>`;
    ov.querySelector(".cc-body").innerHTML = `
      <div class="cc-section" style="border:none;margin:0;padding:0;"><h4>Closed days</h4><div class="cc-list">${days}</div></div>
      <div class="cc-section"><h4>Cash taken home</h4><div class="cc-list">${tk}</div></div>
      <div class="cc-section"><h4>Handovers</h4><div class="cc-list">${ho}</div></div>`;
    ov.querySelectorAll("[data-take]").forEach((b) => b.addEventListener("click", async () => {
      const date = b.getAttribute("data-take");
      const left = _toInt(b.getAttribute("data-left"));
      if (!window.confirm(`Take ${_inr(left)} from ${_ddmmyyyy(date)}'s drawer? This is recorded against your name.`)) return;
      b.disabled = true; b.textContent = "…";
      const r = await _post("/cash/takeaway", { date: date, amount: left, note: "Taken home" });
      if (r.success) { _notify("Takeaway recorded", "success"); openHistory(); }
      else { _notify(r.message || "Failed", "error"); b.disabled = false; }
    }));
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Quick sale (counter stock)
  // ═══════════════════════════════════════════════════════════════════════
  const SALE = { items: [], sel: null, qty: 1, method: "cash" };
  const MANAGE = { items: [] };

  async function openSale() {
    const ov = _overlay("cc-sale");
    ov.querySelector(".cc-head h3").innerHTML = `<i class="fas fa-tint"></i> Quick Sale`;
    ov.querySelector(".cc-body").innerHTML = `<p class="cc-muted">Loading…</p>`;
    _open(ov);
    SALE.sel = null; SALE.qty = 1; SALE.method = "cash";
    const r = await _fetch("/inventory");
    SALE.items = (r && r.items) || [];
    _renderSale(ov);
  }

  function _renderSale(ov) {
    const tiles = SALE.items.length ? SALE.items.map(it => `
      <div class="cc-tile${SALE.sel === it.id ? " sel" : ""}" data-id="${_esc(it.id)}">
        <div class="nm">${_esc(it.name)}</div>
        <div class="pr">${_inr(it.unit_price)}</div>
        <div class="st${it.stock <= 0 ? " low" : ""}">Stock: ${_toInt(it.stock)}</div>
      </div>`).join("") : `<p class="cc-muted">No items to sell.</p>`;
    ov.querySelector(".cc-body").innerHTML = `
      <div class="cc-tiles">${tiles}</div>
      <div class="cc-qty">
        <button type="button" data-q="-1">−</button>
        <span id="cc-qty-val">${SALE.qty}</span>
        <button type="button" data-q="1">+</button>
      </div>
      <div class="cc-seg">
        <button type="button" data-m="cash" class="${SALE.method === "cash" ? "sel" : ""}">Cash</button>
        <button type="button" data-m="online" class="${SALE.method === "online" ? "sel" : ""}">UPI / Online</button>
      </div>
      <div class="cc-total" id="cc-sale-total">${_inr(0)}</div>
      <button id="cc-sale-go" class="cc-btn cc-btn-primary" type="button" disabled>Record Sale</button>`;
    _wireSale(ov);
    _updateSaleTotal(ov);
  }

  function _updateSaleTotal(ov) {
    const it = SALE.items.find(x => x.id === SALE.sel);
    const total = it ? it.unit_price * SALE.qty : 0;
    ov.querySelector("#cc-sale-total").textContent = _inr(total);
    const go = ov.querySelector("#cc-sale-go");
    if (go) go.disabled = !it || SALE.qty < 1;
  }

  function _wireSale(ov) {
    ov.querySelectorAll(".cc-tile").forEach(t => t.addEventListener("click", () => {
      SALE.sel = t.getAttribute("data-id");
      ov.querySelectorAll(".cc-tile").forEach(x => x.classList.remove("sel"));
      t.classList.add("sel");
      _updateSaleTotal(ov);
    }));
    ov.querySelectorAll("[data-q]").forEach(b => b.addEventListener("click", () => {
      SALE.qty = Math.max(1, SALE.qty + _toInt(b.getAttribute("data-q")));
      ov.querySelector("#cc-qty-val").textContent = SALE.qty;
      _updateSaleTotal(ov);
    }));
    ov.querySelectorAll("[data-m]").forEach(b => b.addEventListener("click", () => {
      SALE.method = b.getAttribute("data-m");
      ov.querySelectorAll("[data-m]").forEach(x => x.classList.remove("sel"));
      b.classList.add("sel");
    }));
    const go = ov.querySelector("#cc-sale-go");
    if (go) go.addEventListener("click", async () => {
      if (!SALE.sel) return;
      go.disabled = true; go.textContent = "Saving…";
      const r = await _post("/inventory/sell", { item_id: SALE.sel, quantity: SALE.qty, method: SALE.method });
      if (r.success) {
        _notify(r.message || "Sale recorded", "success");
        _refreshTxn();
        // Refresh stock counts, keep the sheet open for the next sale.
        const inv = await _fetch("/inventory"); SALE.items = (inv && inv.items) || [];
        SALE.sel = null; SALE.qty = 1; _renderSale(ov);
      } else { _notify(r.message || "Could not record sale", "error"); go.disabled = false; go.textContent = "Record Sale"; }
    });
  }

  // ── Manage items & prices (admin) — reached from Shift Close ──────────────
  async function openManage() {
    const ov = _overlay("cc-manage");
    ov.querySelector(".cc-head h3").innerHTML = `<i class="fas fa-boxes-stacked"></i> Items &amp; prices`;
    ov.querySelector(".cc-body").innerHTML = `<p class="cc-muted">Loading…</p>`;
    // Refresh the Shift Close sheet's expected counts when this closes.
    if (!ov._ccManageClose) {
      ov._ccManageClose = true;
      const reload = () => { if (document.getElementById("cc-eod")) _loadEOD(EOD.date); };
      ov.querySelector(".cc-x").addEventListener("click", reload);
      ov.addEventListener("click", (e) => { if (e.target === ov) reload(); });
    }
    _open(ov);
    await _renderManage(ov);
  }

  async function _renderManage(ov) {
    const wrap = ov.querySelector(".cc-body");
    const inv = await _fetch("/inventory?all=1");
    MANAGE.items = (inv && inv.items) || [];
    const rows = MANAGE.items.map(it => `
      <div class="cc-mitem">
        <div class="cc-mhead"><span class="nm">${_esc(it.name)}</span>
          <span class="cc-muted">In stock: <strong>${_toInt(it.stock)}</strong></span></div>
        <div class="cc-mfield">
          <label>Price (₹)</label>
          <input type="number" min="0" inputmode="numeric" value="${_toInt(it.unit_price)}" data-price="${_esc(it.id)}" />
        </div>
        <div class="cc-mfield">
          <label>Add stock</label>
          <div class="cc-stepper">
            <button type="button" data-rstep="-1" data-id="${_esc(it.id)}">−</button>
            <input type="number" inputmode="numeric" value="0" data-restock="${_esc(it.id)}" />
            <button type="button" data-rstep="1" data-id="${_esc(it.id)}">+</button>
          </div>
        </div>
        <button class="cc-btn cc-btn-primary" style="margin-top:4px;" type="button" data-save="${_esc(it.id)}">Save ${_esc(it.name)}</button>
      </div>`).join("");
    wrap.innerHTML = `
      <div class="cc-section"><h4><i class="fas fa-boxes-stacked"></i> Manage stock &amp; price</h4></div>
      ${rows}
      <div class="cc-mitem">
        <div class="cc-mhead"><span class="nm">Add a new item</span></div>
        <div class="cc-mfield"><label>Name</label><input type="text" id="cc-new-name" placeholder="e.g. Cold drink" style="font-size:1rem;font-weight:600;" /></div>
        <div class="cc-mfield"><label>Price (₹)</label><input type="number" min="0" inputmode="numeric" id="cc-new-price" placeholder="0" /></div>
        <div class="cc-mfield"><label>Opening stock</label><input type="number" inputmode="numeric" id="cc-new-stock" value="0" /></div>
        <button id="cc-new-add" class="cc-btn cc-btn-ghost" style="margin-top:4px;" type="button">Add item</button>
      </div>`;
    wrap.querySelectorAll("[data-rstep]").forEach(b => b.addEventListener("click", () => {
      const id = b.getAttribute("data-id");
      const inp = wrap.querySelector(`[data-restock="${id}"]`);
      inp.value = _toInt(inp.value) + _toInt(b.getAttribute("data-rstep"));
    }));
    wrap.querySelectorAll("[data-save]").forEach(b => b.addEventListener("click", async () => {
      const id = b.getAttribute("data-save");
      const price = wrap.querySelector(`[data-price="${id}"]`).value;
      const restock = _toInt(wrap.querySelector(`[data-restock="${id}"]`).value);
      const body = { unit_price: price };
      if (restock) body.restock = restock;
      const r = await _put("/inventory/" + id, body);
      if (r.success) { _notify("Saved", "success"); _renderManage(ov); }
      else _notify(r.message || "Failed", "error");
    }));
    const addBtn = wrap.querySelector("#cc-new-add");
    if (addBtn) addBtn.addEventListener("click", async () => {
      const name = wrap.querySelector("#cc-new-name").value;
      const unit_price = wrap.querySelector("#cc-new-price").value;
      const stock = wrap.querySelector("#cc-new-stock").value;
      if (!name.trim() || unit_price === "") { _notify("Name and price required", "error"); return; }
      const r = await _post("/inventory", { name, unit_price, stock });
      if (r.success) { _notify("Item added", "success"); _renderManage(ov); }
      else _notify(r.message || "Failed", "error");
    });
  }

  // ── Shared ─────────────────────────────────────────────────────────────
  function _ddmmyyyy(ymd) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ""));
    return m ? m[3] + "-" + m[2] + "-" + m[1] : String(ymd || "");
  }
  function _refreshTxn() { try { if (typeof fetchData === "function") fetchData(); } catch (e) {} }

  // ── Wire the entry buttons ───────────────────────────────────────────────
  function _wireButtons() {
    const eodBtn = document.getElementById("eod-close-btn");
    if (eodBtn && !eodBtn._ccBound) {
      eodBtn._ccBound = true;
      if (!_can("cash.closure")) eodBtn.style.display = "none";
      eodBtn.addEventListener("click", openEOD);
    }
    const sellBtn = document.getElementById("quick-sale-btn");
    if (sellBtn && !sellBtn._ccBound) {
      sellBtn._ccBound = true;
      if (!_can("inventory.sell")) sellBtn.style.display = "none";
      sellBtn.addEventListener("click", openSale);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", _wireButtons);
  } else { _wireButtons(); }
  // Perms/auth may resolve after DOM load; re-check shortly after.
  setTimeout(_wireButtons, 1500);

  window.CibaraCash = { openEOD, openSale, openHandover, openHistory, openManage };
})();
