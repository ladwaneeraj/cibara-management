/* ─────────────────────────────────────────────────────────────────────────
 * Settings → Room pricing (admins, settings.update).
 *
 * Edit base rates per category (single / double / extra-person) + the Premium
 * AC surcharge, and create festival / wedding / seasonal date-range overrides
 * (like Block Rooms). Backend: legacy routes in routes/pricing.py
 *   GET  /settings/room_pricing   POST /settings/room_pricing
 *   POST /price_overrides         DELETE /price_overrides/<id>
 * Prices feed config.room_base_price → bills, the room grid, and the website's
 * live booking price all follow automatically.
 * Self-contained: builds its own dialog, like invoice-settings.js.
 * ──────────────────────────────────────────────────────────────────── */
(function () {
  "use strict";

  // Which knobs are meaningful per category. Hidden knobs are derived on save
  // so the stored {single,double,extra} keeps the exact legacy price semantics
  // (a single-only room stays flat: double := single, extra := 0).
  const SHAPE = {
    "premium": ["single", "double", "extra"],
    "deluxe": ["single", "double", "extra"],
    "regular": ["single", "double", "extra"],
    "regular-plus": ["single", "double", "extra"],
    "single-attach": ["single", "double"],
    "double-non-attach": ["single", "double"],
    "single-non-attach": ["single"],
    "party-hall": ["single"],
  };

  const api = (url, opts) =>
    (window.apiFetch ? window.apiFetch(url, opts) : fetch(url, Object.assign({ credentials: "include" }, opts)));

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  async function jsonOrThrow(r) {
    let b = {};
    try { b = await r.json(); } catch (_) { /* empty */ }
    if (!r.ok || b.success === false) throw new Error(b.message || ("Request failed (" + r.status + ")"));
    return b;
  }
  const fmtRange = (o) => {
    const d = (s) => (s ? new Date(s).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "");
    return o.end ? d(o.start) + " → " + d(o.end) : "From " + d(o.start);
  };
  const ymd = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");

  // styles
  const INP = "font:600 .85rem inherit;width:84px;padding:6px 8px;border:1px solid #cbd5e1;border-radius:7px;box-sizing:border-box;text-align:right";
  const TXT = "font:400 .88rem inherit;width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;box-sizing:border-box";
  const LBL = "display:block;font-size:.7rem;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin:10px 0 4px";
  const BTN = "padding:8px 14px;border:0;background:#2449d8;color:#fff;border-radius:8px;font-weight:600;cursor:pointer";
  const GHOST = "padding:7px 12px;border:1px solid #cbd5e1;background:#fff;border-radius:8px;font-weight:600;cursor:pointer";

  // one editable price row; `prefix` namespaces the input ids (base vs override)
  function priceRow(cat, label, rates, prefix, withPick) {
    const knobs = SHAPE[cat] || ["single", "double", "extra"];
    const cell = (knob) => {
      if (knobs.indexOf(knob) === -1) return '<td style="text-align:center;color:#cbd5e1">—</td>';
      const v = rates && rates[knob] != null ? rates[knob] : "";
      return '<td style="text-align:right"><input type="number" min="0" step="1" inputmode="numeric" ' +
        'data-k="' + prefix + ":" + cat + ":" + knob + '" value="' + esc(v) + '" style="' + INP + '"></td>';
    };
    const pick = withPick
      ? '<td style="text-align:center"><input type="checkbox" data-pick="' + cat + '" aria-label="Override ' + esc(label) + '"></td>'
      : "";
    return '<tr data-cat="' + cat + '"><td style="padding:7px 8px;font-weight:600;white-space:nowrap">' + esc(label) + "</td>" +
      cell("single") + cell("double") + cell("extra") + pick + "</tr>";
  }

  function priceTable(categories, ratesOf, prefix, withPick) {
    const head = '<tr style="font-size:.68rem;text-transform:uppercase;letter-spacing:.04em;color:#64748b">' +
      '<th style="text-align:left;padding:4px 8px">Category</th>' +
      '<th style="text-align:right;padding:4px 8px">Single</th>' +
      '<th style="text-align:right;padding:4px 8px">Double</th>' +
      '<th style="text-align:right;padding:4px 8px">Extra person</th>' +
      (withPick ? '<th style="text-align:center;padding:4px 8px">Override?</th>' : "") + "</tr>";
    const rows = categories.map((c) => priceRow(c[0], c[1], ratesOf(c[0]), prefix, withPick)).join("");
    return '<table style="width:100%;border-collapse:collapse;font-size:.85rem"><thead>' + head +
      "</thead><tbody>" + rows + "</tbody></table>";
  }

  let CATS = [];   // [[key,label],...] from the server (order + labels)

  async function open() {
    const old = document.getElementById("pr-set-modal");
    if (old) old.remove();

    let data;
    try {
      data = await jsonOrThrow(await api("/settings/room_pricing"));
    } catch (e) {
      alert("Could not load pricing: " + e.message);
      return;
    }
    CATS = data.categories || [];
    const base = data.base || { categories: {}, ac_surcharge: 600 };

    const wrap = document.createElement("div");
    wrap.id = "pr-set-modal";
    wrap.setAttribute("style", "position:fixed;inset:0;z-index:100000;display:grid;place-items:center;background:rgba(15,23,42,.55);padding:16px;font-family:inherit");
    wrap.innerHTML =
      '<div role="dialog" aria-modal="true" aria-labelledby="pr-set-title" style="width:100%;max-width:620px;max-height:92vh;overflow:auto;background:#fff;color:#1e293b;border-radius:14px;box-shadow:0 25px 50px -12px rgba(0,0,0,.4)">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;padding:16px 18px;border-bottom:1px solid #e2e8f0;position:sticky;top:0;background:#fff;z-index:1">' +
      '<h3 id="pr-set-title" style="margin:0;font-size:1.05rem">Room pricing</h3>' +
      '<button type="button" data-close aria-label="Close" style="border:0;background:none;font-size:22px;cursor:pointer;color:#64748b">&times;</button></div>' +

      '<div style="padding:14px 18px">' +
      '<div style="font-size:.8rem;color:#64748b;margin-bottom:8px">Per-night rates. Prices flow to the room grid, bills and the website automatically.</div>' +
      priceTable(CATS, (k) => (base.categories || {})[k], "base", false) +
      '<div style="display:flex;align-items:center;gap:8px;margin-top:10px">' +
      '<label style="font-size:.8rem;font-weight:600;color:#334155">Premium AC surcharge ₹</label>' +
      '<input type="number" min="0" step="1" id="pr-ac" value="' + esc(base.ac_surcharge != null ? base.ac_surcharge : 600) + '" style="' + INP + '"></div>' +
      '<div id="pr-base-msg" role="alert" style="margin-top:8px;font-size:.82rem"></div>' +
      '<div style="display:flex;justify-content:flex-end;margin-top:6px"><button type="button" id="pr-base-save" style="' + BTN + '">Save base prices</button></div>' +

      '<hr style="border:0;border-top:1px solid #e2e8f0;margin:18px 0">' +
      '<div style="display:flex;justify-content:space-between;align-items:center">' +
      '<h4 style="margin:0;font-size:.95rem">Seasonal / festival overrides</h4>' +
      '<button type="button" id="pr-add-btn" style="' + GHOST + '">+ Add override</button></div>' +
      '<div style="font-size:.78rem;color:#64748b;margin:4px 0 10px">Higher prices for a date range (festival, wedding, peak season). Active override wins for stays in its dates.</div>' +
      '<div id="pr-ov-list"></div>' +
      '<div id="pr-ov-form" hidden></div>' +
      "</div>" +

      '<div style="display:flex;justify-content:flex-end;gap:8px;padding:12px 18px;border-top:1px solid #e2e8f0;background:#f8fafc;border-radius:0 0 14px 14px;position:sticky;bottom:0">' +
      '<button type="button" data-close style="' + GHOST + '">Close</button></div></div>';
    document.body.appendChild(wrap);

    const $ = (id) => wrap.querySelector("#" + id);
    const close = () => { wrap.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    wrap.addEventListener("click", (e) => { if (e.target === wrap || e.target.hasAttribute("data-close")) close(); });

    function readTable(prefix, onlyPicked) {
      const out = {};
      CATS.forEach((c) => {
        const cat = c[0];
        if (onlyPicked) {
          const pick = wrap.querySelector('[data-pick="' + cat + '"]');
          if (!pick || !pick.checked) return;
        }
        const knobs = SHAPE[cat] || ["single", "double", "extra"];
        const get = (k) => {
          const el = wrap.querySelector('[data-k="' + prefix + ":" + cat + ":" + k + '"]');
          return el && el.value !== "" ? Math.max(0, Math.round(Number(el.value))) : null;
        };
        const single = get("single");
        if (single == null) return;
        const row = { single: single };
        row.double = knobs.indexOf("double") !== -1 ? (get("double") != null ? get("double") : single) : single;
        row.extra = knobs.indexOf("extra") !== -1 ? (get("extra") != null ? get("extra") : 0) : 0;
        out[cat] = row;
      });
      return out;
    }

    // ── base save ──
    $("pr-base-save").addEventListener("click", async function () {
      const msg = $("pr-base-msg");
      msg.textContent = ""; this.disabled = true; const t = this.textContent; this.textContent = "Saving…";
      try {
        const body = { categories: readTable("base", false), ac_surcharge: Math.max(0, Math.round(Number($("pr-ac").value) || 0)) };
        await jsonOrThrow(await api("/settings/room_pricing", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        }));
        msg.style.color = "#166534"; msg.textContent = "Saved. Room grid, bills and the website now use these prices.";
      } catch (e) {
        msg.style.color = "#b91c1c"; msg.textContent = e.message;
      } finally { this.disabled = false; this.textContent = t; }
    });

    // ── overrides list ──
    function renderOverrides(list) {
      const box = $("pr-ov-list");
      if (!list || !list.length) { box.innerHTML = '<div style="font-size:.82rem;color:#94a3b8;padding:6px 0">No overrides yet.</div>'; return; }
      box.innerHTML = list.map((o) => {
        const cats = Object.keys(o.categories || {}).map((k) => {
          const lbl = (CATS.find((c) => c[0] === k) || [k, k])[1];
          return esc(lbl) + " ₹" + o.categories[k].single;
        }).join(" · ");
        return '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:9px 10px;border:1px solid #e2e8f0;border-radius:9px;margin-bottom:6px">' +
          '<div style="min-width:0"><div style="font-weight:600;font-size:.88rem">' + esc(o.label || "Override") + "</div>" +
          '<div style="font-size:.76rem;color:#64748b">' + fmtRange(o) + "</div>" +
          '<div style="font-size:.76rem;color:#334155;margin-top:2px">' + cats + "</div></div>" +
          '<button type="button" data-del="' + esc(o.id) + '" style="border:1px solid #fecaca;color:#b91c1c;background:#fff;border-radius:7px;padding:5px 10px;font-size:.78rem;font-weight:600;cursor:pointer;flex-shrink:0">Remove</button></div>';
      }).join("");
      box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
        if (!confirm("Remove this override?")) return;
        try { await jsonOrThrow(await api("/price_overrides/" + b.getAttribute("data-del"), { method: "DELETE" })); await reload(); }
        catch (e) { alert(e.message); }
      }));
    }
    async function reload() {
      try { renderOverrides((await jsonOrThrow(await api("/settings/room_pricing"))).overrides); } catch (_) { /* keep */ }
    }
    renderOverrides(data.overrides);

    // ── override add form ──
    $("pr-add-btn").addEventListener("click", function () {
      const f = $("pr-ov-form");
      if (!f.hidden) { f.hidden = true; f.innerHTML = ""; return; }
      const today = new Date();
      f.innerHTML =
        '<div style="border:1px solid #cbd5e1;border-radius:10px;padding:12px;margin-top:4px;background:#f8fafc">' +
        '<label style="' + LBL + '">Name (e.g. Dasara, Wedding season)</label>' +
        '<input id="pr-ov-label" style="' + TXT + '" maxlength="60" placeholder="Festival / season name">' +
        '<div style="display:flex;gap:10px"><div style="flex:1"><label style="' + LBL + '">First day</label>' +
        '<input type="date" id="pr-ov-start" value="' + ymd(today) + '" style="' + TXT + '"></div>' +
        '<div style="flex:1"><label style="' + LBL + '">Last day (blank = open-ended)</label>' +
        '<input type="date" id="pr-ov-end" style="' + TXT + '"></div></div>' +
        '<label style="' + LBL + '">Prices during this period (tick the ones to change)</label>' +
        priceTable(CATS, (k) => (base.categories || {})[k], "ov", true) +
        '<div id="pr-ov-msg" role="alert" style="margin-top:8px;font-size:.82rem"></div>' +
        '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px">' +
        '<button type="button" id="pr-ov-cancel" style="' + GHOST + '">Cancel</button>' +
        '<button type="button" id="pr-ov-save" style="' + BTN + '">Create override</button></div></div>';
      f.hidden = false;
      $("pr-ov-cancel").addEventListener("click", () => { f.hidden = true; f.innerHTML = ""; });
      $("pr-ov-save").addEventListener("click", async function () {
        const msg = $("pr-ov-msg"); msg.textContent = "";
        const label = $("pr-ov-label").value.trim();
        const startD = $("pr-ov-start").value, endD = $("pr-ov-end").value;
        const cats = readTable("ov", true);
        if (!label) { msg.style.color = "#b91c1c"; msg.textContent = "Give it a name."; return; }
        if (!startD) { msg.style.color = "#b91c1c"; msg.textContent = "Pick a first day."; return; }
        if (!Object.keys(cats).length) { msg.style.color = "#b91c1c"; msg.textContent = "Tick at least one category to override."; return; }
        // end date is inclusive → store the following midnight
        let endISO = null;
        if (endD) { const d = new Date(endD + "T00:00:00"); d.setDate(d.getDate() + 1); endISO = ymd(d) + "T00:00:00"; }
        this.disabled = true; const t = this.textContent; this.textContent = "Creating…";
        try {
          await jsonOrThrow(await api("/price_overrides", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ label: label, start: startD + "T00:00:00", end: endISO, categories: cats }),
          }));
          f.hidden = true; f.innerHTML = "";
          await reload();
        } catch (e) { msg.style.color = "#b91c1c"; msg.textContent = e.message; }
        finally { this.disabled = false; this.textContent = t; }
      });
    });
  }

  window.CibaraPricingSettings = { open: open };
})();
