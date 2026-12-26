/* expenses-pro.js — SaaS Expenses workspace.
 *
 * A dedicated expense hub that sits in its own bottom-nav tab (#expenses-tab).
 * It REUSES the proven backend:
 *   • plain expenses       → POST /add_expense           (unchanged contract)
 *   • history list/totals  → POST /expenses/browse
 *   • recurring templates  → /recurring*                 (routes/recurring.py)
 *   • vendor consolidation → /vendor_ledger*              (routes/recurring.py)
 * Advanced entry (GST tiers, split, OCR, salary/staff, presets) delegates to
 * the existing, battle-tested modal via window.showExpenseModal so no working
 * feature is lost.
 *
 * All DOM ids/classes are namespaced (xp-*) and the module is a single IIFE
 * exposing window.ExpensesPro.
 */
(function () {
  "use strict";

  // ── Config ────────────────────────────────────────────────────────────
  var CATEGORIES = [
    { v: "rent",               label: "Rent",                icon: "fa-building",       color: "#4361ee" },
    { v: "utilities",          label: "Utilities (Water/Power)", icon: "fa-bolt",       color: "#f08c00" },
    { v: "purchase",           label: "Purchase / Inventory", icon: "fa-box",           color: "#7048e8" },
    { v: "maintenance",        label: "Maintenance",         icon: "fa-screwdriver-wrench", color: "#1098ad" },
    { v: "sanitary",           label: "Sanitary / Cleaning", icon: "fa-broom",          color: "#0ca678" },
    { v: "salary",             label: "Salary",              icon: "fa-user-tie",       color: "#e8590c" },
    { v: "staff_advance",      label: "Staff Advance",       icon: "fa-hand-holding-dollar", color: "#e64980" },
    { v: "petty_cash",         label: "Petty Cash",          icon: "fa-coins",          color: "#f59f00" },
    { v: "booking_commission", label: "Booking Commission",  icon: "fa-percent",        color: "#4263eb" },
    { v: "others",             label: "Others",              icon: "fa-receipt",        color: "#868e96" }
  ];
  // Categories that need the advanced modal's special pickers.
  var ADVANCED_ONLY = { salary: 1, staff_advance: 1, booking_commission: 1 };
  var FREQ_LABEL = { weekly: "Weekly", monthly: "Monthly", quarterly: "Quarterly", half_yearly: "Half-yearly", yearly: "Yearly" };
  var WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  function catMeta(v) {
    for (var i = 0; i < CATEGORIES.length; i++) if (CATEGORIES[i].v === v) return CATEGORIES[i];
    return { v: v, label: (v || "Other"), icon: "fa-receipt", color: "#868e96" };
  }

  // ── Small utils ─────────────────────────────────────────────────────────
  var esc = (typeof window.escapeHtmlInline === "function")
    ? window.escapeHtmlInline
    : function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };

  function money(n) {
    n = Math.round(Number(n) || 0);
    return "₹" + n.toLocaleString("en-IN");
  }
  function todayYmd() {
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function thisMonth() { return todayYmd().slice(0, 7); }
  function monthLabel(ym) {
    if (!ym || ym.length < 7) return ym || "";
    var p = ym.split("-"), d = new Date(+p[0], +p[1] - 1, 1);
    return d.toLocaleDateString("en-IN", { month: "long", year: "numeric" });
  }
  function fmtDate(ymd) {
    if (!ymd) return "";
    var p = String(ymd).slice(0, 10).split("-");
    return p.length === 3 ? p[2] + "-" + p[1] + "-" + p[0] : ymd;
  }
  function relDue(days) {
    if (days == null) return "";
    if (days < 0) return Math.abs(days) + "d overdue";
    if (days === 0) return "due today";
    if (days === 1) return "due tomorrow";
    return "in " + days + "d";
  }
  function toast(msg, type) {
    if (typeof window.showNotification === "function") window.showNotification(msg, type || "info");
    else if (typeof window.showToast === "function") window.showToast(msg);
  }
  function can(perm) {
    try { return !!(window.CibaraAuth && window.CibaraAuth.userCan && window.CibaraAuth.userCan(perm)); }
    catch (e) { return false; }
  }
  var api = (typeof window.apiFetch === "function") ? window.apiFetch
    : function (u, o) { return fetch(u, o); };

  async function getJSON(url) {
    var r = await api(url, { method: "GET" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  }
  async function sendJSON(url, method, body) {
    var r = await api(url, {
      method: method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {})
    });
    var data = {};
    try { data = await r.json(); } catch (e) {}
    if (!r.ok && data.success == null) throw new Error((data && data.message) || ("HTTP " + r.status));
    return data;
  }

  // ── State ────────────────────────────────────────────────────────────
  var S = {
    built: false,
    view: "overview",
    period: thisMonth(),
    expenses: null,       // {expense_logs, totals}
    recurring: null,      // {items, monthly_committed}
    vendors: null         // {items}
  };

  // ── Build the workspace shell once ─────────────────────────────────────
  function ensureBuilt() {
    if (S.built) return;
    var root = document.getElementById("expenses-tab");
    if (!root) return;
    root.classList.add("xp");
    root.innerHTML =
      '<div class="xp-head">' +
        '<div class="xp-head-top">' +
          '<div class="xp-title"><i class="fas fa-wallet"></i> Expenses</div>' +
          '<label class="xp-period" title="Choose month">' +
            '<i class="fas fa-calendar-day"></i>' +
            '<input type="month" id="xp-period-input" value="' + S.period + '">' +
          '</label>' +
        '</div>' +
        '<div class="xp-kpis" id="xp-kpis"></div>' +
      '</div>' +
      '<div class="xp-tabs" id="xp-tabs">' +
        tabBtn("overview", "Overview", "fa-chart-pie") +
        tabBtn("list", "Expenses", "fa-list-ul") +
        tabBtn("recurring", "Recurring", "fa-rotate") +
        tabBtn("vendors", "Vendor Bills", "fa-file-invoice-dollar") +
      '</div>' +
      '<div class="xp-body">' +
        '<div class="xp-panel" id="xp-panel-overview"></div>' +
        '<div class="xp-panel" id="xp-panel-list"></div>' +
        '<div class="xp-panel" id="xp-panel-recurring"></div>' +
        '<div class="xp-panel" id="xp-panel-vendors"></div>' +
      '</div>' +
      '<button class="xp-add-fab" id="xp-fab"><i class="fas fa-plus"></i> New expense</button>';

    // Wire tab pills
    root.querySelectorAll(".xp-tab").forEach(function (b) {
      b.addEventListener("click", function () { setView(b.dataset.xpview); });
    });
    // Period
    var pin = document.getElementById("xp-period-input");
    if (pin) pin.addEventListener("change", function () {
      S.period = pin.value || thisMonth();
      S.expenses = S.vendors = null;      // period-scoped caches
      refresh(true);
    });
    // FAB — the module keeps its own add button so it works regardless of tab.
    var fab = document.getElementById("xp-fab");
    if (fab) fab.addEventListener("click", function () { openQuickAdd(); });

    buildModals();
    S.built = true;
  }

  function tabBtn(v, label, icon) {
    return '<button class="xp-tab" data-xpview="' + v + '"><i class="fas ' + icon + '"></i> ' +
      label + ' <span class="pill" id="xp-pill-' + v + '" style="display:none"></span></button>';
  }

  function setView(v) {
    S.view = v;
    document.querySelectorAll("#expenses-tab .xp-tab").forEach(function (b) {
      b.classList.toggle("is-active", b.dataset.xpview === v);
    });
    document.querySelectorAll("#expenses-tab .xp-panel").forEach(function (p) {
      p.classList.toggle("is-active", p.id === "xp-panel-" + v);
    });
    var fab = document.getElementById("xp-fab");
    if (fab) fab.style.display = (v === "recurring" || v === "vendors") ? "none" : "inline-flex";
    renderView(v);
  }

  // ── Data loading ───────────────────────────────────────────────────────
  async function loadExpenses(force) {
    if (S.expenses && !force) return S.expenses;
    var start = S.period + "-01";
    var p = S.period.split("-");
    var last = new Date(+p[0], +p[1], 0).getDate();
    var end = S.period + "-" + String(last).padStart(2, "0");
    var data = await sendJSON("/expenses/browse", "POST", { start_date: start, end_date: end });
    S.expenses = data && data.success ? data : { expense_logs: [], expense_total: 0, transaction_expense_total: 0, report_expense_total: 0 };
    return S.expenses;
  }
  async function loadRecurring(force) {
    if (S.recurring && !force) return S.recurring;
    var data = await getJSON("/recurring/list");
    S.recurring = data && data.success ? data : { items: [], monthly_committed: 0 };
    return S.recurring;
  }
  async function loadVendors(force) {
    if (S.vendors && !force) return S.vendors;
    var data = await getJSON("/vendor_ledgers?period=" + encodeURIComponent(S.period));
    S.vendors = data && data.success ? data : { items: [] };
    return S.vendors;
  }

  // ── Top-level refresh: KPIs + current view ──────────────────────────────
  async function refresh(force) {
    ensureBuilt();
    var pin = document.getElementById("xp-period-input");
    if (pin && pin.value !== S.period) pin.value = S.period;
    renderKpis();            // paints skeleton immediately
    try {
      await Promise.all([loadExpenses(force), loadRecurring(force), loadVendors(force)]);
    } catch (e) {
      console.warn("ExpensesPro load failed:", e);
    }
    renderKpis();
    renderPills();
    renderView(S.view);
  }

  function renderPills() {
    setPill("list", S.expenses ? (S.expenses.expense_logs || []).length : 0);
    var dueN = 0;
    if (S.recurring) (S.recurring.items || []).forEach(function (t) {
      if (t.active !== false && t.due && (t.due.state === "overdue" || t.due.state === "due_today" || t.due.state === "due_soon")) dueN++;
    });
    setPill("recurring", dueN);
    var openN = 0;
    if (S.vendors) (S.vendors.items || []).forEach(function (l) { if (l.status === "open") openN++; });
    setPill("vendors", openN);
  }
  function setPill(v, n) {
    var el = document.getElementById("xp-pill-" + v);
    if (!el) return;
    if (n > 0) { el.textContent = n; el.style.display = ""; } else el.style.display = "none";
  }

  function renderKpis() {
    var el = document.getElementById("xp-kpis");
    if (!el) return;
    if (!S.expenses) {
      el.innerHTML = kpi("This month", "…", "") + kpi("Daily (cash)", "…", "") +
        kpi("From account", "…", "") + kpi("Recurring/mo", "…", "");
      return;
    }
    var e = S.expenses;
    var committed = S.recurring ? S.recurring.monthly_committed : 0;
    el.innerHTML =
      kpi("This month", money(e.expense_total), (e.expense_logs || []).length + " entries") +
      kpi("Daily (cash)", money(e.transaction_expense_total), "drawer") +
      kpi("From account", money(e.report_expense_total), "bank / UPI") +
      kpi("Recurring / mo", money(committed), "committed");
  }
  function kpi(label, value, sub) {
    return '<div class="xp-kpi"><div class="k-label">' + esc(label) + '</div>' +
      '<div class="k-value">' + esc(value) + '</div>' +
      (sub ? '<div class="k-sub">' + esc(sub) + '</div>' : '') + '</div>';
  }

  // ── Views ────────────────────────────────────────────────────────────
  function renderView(v) {
    if (v === "overview") return renderOverview();
    if (v === "list") return renderList();
    if (v === "recurring") return renderRecurring();
    if (v === "vendors") return renderVendors();
  }

  function renderOverview() {
    var el = document.getElementById("xp-panel-overview");
    if (!el) return;
    if (!S.expenses) { el.innerHTML = skeletons(3); return; }
    var logs = S.expenses.expense_logs || [];

    // Category breakdown
    var byCat = {};
    logs.forEach(function (x) { byCat[x.category] = (byCat[x.category] || 0) + (Number(x.amount) || 0); });
    var cats = Object.keys(byCat).map(function (k) { return { k: k, v: byCat[k] }; })
      .sort(function (a, b) { return b.v - a.v; });
    var max = cats.length ? cats[0].v : 1;
    var total = S.expenses.expense_total || 0;

    var breakHtml = cats.length ? cats.map(function (c) {
      var m = catMeta(c.k);
      return '<div class="xp-break-row">' +
        '<div class="cat"><i class="fas ' + m.icon + '" style="color:' + m.color + ';margin-right:.35rem"></i>' + esc(m.label) + '</div>' +
        '<div class="xp-bar"><span style="width:' + Math.max(5, Math.round(c.v / max * 100)) + '%"></span></div>' +
        '<div class="amt">' + money(c.v) + '</div></div>';
    }).join("") : emptyBlock("fa-chart-pie", "No expenses yet", "Tap “New expense” to record your first one for " + monthLabel(S.period) + ".");

    // Due-soon strip
    var due = [];
    if (S.recurring) (S.recurring.items || []).forEach(function (t) {
      if (t.active !== false && t.due && t.due.state !== "upcoming") due.push(t);
    });
    due.sort(function (a, b) { return (a.due.days || 0) - (b.due.days || 0); });

    var openVendors = S.vendors ? (S.vendors.items || []).filter(function (l) { return l.status === "open"; }) : [];

    el.innerHTML =
      (due.length ?
        '<div class="xp-card" style="padding:.9rem 1rem;margin-bottom:.75rem">' +
          '<div class="xp-section-title">Payments due <span class="muted">' + due.length + '</span></div>' +
          due.slice(0, 4).map(dueLine).join("") +
          (due.length > 4 ? '<div class="xp-adv-link" data-go="recurring"><i class="fas fa-arrow-right"></i> See all recurring</div>' : '') +
        '</div>' : "") +
      (openVendors.length ?
        '<div class="xp-card" style="padding:.9rem 1rem;margin-bottom:.75rem">' +
          '<div class="xp-section-title">Open vendor bills <span class="muted">' + openVendors.length + '</span></div>' +
          openVendors.slice(0, 3).map(function (l) {
            return '<div class="xp-break-row" style="grid-template-columns:1fr auto auto;gap:.6rem">' +
              '<div class="cat"><i class="fas fa-store" style="color:#4361ee;margin-right:.35rem"></i>' + esc(l.vendor_name) + '</div>' +
              '<span class="xp-chip blue">' + (l.payments || []).length + ' paid</span>' +
              '<div class="amt">' + money(l.paid_total) + '</div></div>';
          }).join("") +
          '<div class="xp-adv-link" data-go="vendors"><i class="fas fa-arrow-right"></i> Manage vendor bills</div>' +
        '</div>' : "") +
      '<div class="xp-card xp-break">' +
        '<div class="xp-section-title">Spend by category <span class="muted">' + money(total) + '</span></div>' +
        breakHtml +
      '</div>';

    el.querySelectorAll("[data-go]").forEach(function (a) {
      a.addEventListener("click", function () { setView(a.dataset.go); });
    });
  }

  function dueLine(t) {
    var m = catMeta(t.category);
    var st = t.due.state;
    var chip = st === "overdue" ? "red" : (st === "due_today" || st === "due_soon") ? "amber" : "gray";
    return '<div class="xp-break-row" style="grid-template-columns:1fr auto auto;gap:.6rem">' +
      '<div class="cat"><i class="fas ' + m.icon + '" style="color:' + m.color + ';margin-right:.35rem"></i>' + esc(t.name) + '</div>' +
      '<span class="xp-chip ' + chip + '">' + relDue(t.due.days) + '</span>' +
      '<div class="amt">' + (t.amount ? money(t.amount) : "—") + '</div></div>';
  }

  function renderList() {
    var el = document.getElementById("xp-panel-list");
    if (!el) return;
    if (!S.expenses) { el.innerHTML = skeletons(5); return; }
    var logs = (S.expenses.expense_logs || []).slice().sort(function (a, b) {
      var ad = (a.date || "") + (a.time || ""), bd = (b.date || "") + (b.time || "");
      return bd < ad ? -1 : bd > ad ? 1 : 0;
    });
    if (!logs.length) { el.innerHTML = emptyBlock("fa-receipt", "No expenses in " + monthLabel(S.period), "Record one with the New expense button."); return; }

    var mayManage = can("expense.manage");
    el.innerHTML = '<div class="xp-list">' + logs.map(function (x) {
      var m = catMeta(x.category);
      var method = (x.payment_method || "cash");
      var typeChip = x.expense_type === "report" ? '<span class="xp-chip blue">Account</span>' : '<span class="xp-chip gray">Cash</span>';
      var gstChip = x.has_gst ? '<span class="xp-chip green">GST</span>' : "";
      return '<div class="xp-row">' +
        '<div class="ic" style="background:' + m.color + '22;color:' + m.color + '"><i class="fas ' + m.icon + '"></i></div>' +
        '<div class="mid">' +
          '<div class="desc">' + esc(x.description || m.label) + '</div>' +
          '<div class="meta"><span>' + esc(m.label) + '</span>·<span>' + fmtDate(x.date) + (x.time ? " " + esc(x.time) : "") + '</span>' +
            typeChip + gstChip + (x.vendor_name ? '<span>· ' + esc(x.vendor_name) + '</span>' : "") + '</div>' +
        '</div>' +
        '<div class="amt">' + money(x.amount) + '<small>' + esc(method) + '</small></div>' +
        (mayManage && x._doc_id ? '<div class="xp-row-actions">' +
          '<button class="xp-icon-btn" data-edit="' + esc(x._doc_id) + '" title="Edit"><i class="fas fa-pen"></i></button>' +
          '</div>' : "") +
        '</div>';
    }).join("") + '</div>';

    el.querySelectorAll("[data-edit]").forEach(function (b) {
      b.addEventListener("click", function () { openAdvancedEdit(b.dataset.edit); });
    });
  }

  function renderRecurring() {
    var el = document.getElementById("xp-panel-recurring");
    if (!el) return;
    if (!S.recurring) { el.innerHTML = skeletons(3); return; }
    var items = S.recurring.items || [];
    var mayManage = can("expense.manage");

    var header = '<div class="xp-section-title" style="margin-bottom:.6rem">Recurring expenses' +
      (mayManage ? ' <button class="xp-btn soft sm" id="xp-new-recurring"><i class="fas fa-plus"></i> New</button>' : '') + '</div>';

    if (!items.length) {
      el.innerHTML = header + emptyBlock("fa-rotate", "No recurring expenses",
        "Set up rent, salaries, internet or water once and we’ll remind you each cycle." +
        (mayManage ? "" : ""));
    } else {
      el.innerHTML = header + '<div class="xp-cards">' + items.map(recurringTile).join("") + '</div>';
    }
    var nb = document.getElementById("xp-new-recurring");
    if (nb) nb.addEventListener("click", function () { openRecurringEditor(null); });
    el.querySelectorAll("[data-rec-pay]").forEach(function (b) { b.addEventListener("click", function () { openPayRecurring(b.dataset.recPay); }); });
    el.querySelectorAll("[data-rec-edit]").forEach(function (b) { b.addEventListener("click", function () { openRecurringEditor(b.dataset.recEdit); }); });
    el.querySelectorAll("[data-rec-del]").forEach(function (b) { b.addEventListener("click", function () { delRecurring(b.dataset.recDel); }); });
  }

  function recurringTile(t) {
    var m = catMeta(t.category);
    var st = (t.due && t.due.state) || "upcoming";
    var cls = t.active === false ? "" : st;
    var chip = !t.active ? '<span class="xp-chip gray">Paused</span>' :
      st === "overdue" ? '<span class="xp-chip red">' + relDue(t.due.days) + '</span>' :
      (st === "due_today" || st === "due_soon") ? '<span class="xp-chip amber">' + relDue(t.due.days) + '</span>' :
      '<span class="xp-chip gray">' + relDue(t.due.days) + '</span>';
    var mode = t.billing_mode === "consolidated"
      ? '<span class="xp-chip blue">Pay → monthly bill</span>' : '';
    var mayManage = can("expense.manage");
    var id = esc(t._doc_id);
    return '<div class="xp-tile ' + cls + '">' +
      '<div class="xp-tile-top">' +
        '<div class="xp-tile-name"><i class="fas ' + m.icon + '" style="color:' + m.color + '"></i> ' + esc(t.name) +
          (t.vendor_name ? ' <span class="sub">· ' + esc(t.vendor_name) + '</span>' : '') + '</div>' +
        '<div style="font-weight:800">' + (t.amount ? money(t.amount) : '<span style="color:#94a3b8;font-size:.8rem">variable</span>') + '</div>' +
      '</div>' +
      '<div class="xp-tile-meta">' +
        '<span><i class="fas fa-rotate"></i> ' + (FREQ_LABEL[t.frequency] || t.frequency) + '</span>' +
        '<span><i class="fas fa-calendar-day"></i> next ' + fmtDate(t.next_due) + '</span>' +
        chip + mode +
      '</div>' +
      (mayManage ? '<div class="xp-tile-foot">' +
        '<button class="xp-btn primary sm" data-rec-pay="' + id + '"><i class="fas fa-circle-check"></i> ' +
          (t.billing_mode === "consolidated" ? "Add payment" : "Mark paid") + '</button>' +
        '<button class="xp-btn ghost sm" data-rec-edit="' + id + '"><i class="fas fa-pen"></i></button>' +
        '<button class="xp-btn ghost sm" data-rec-del="' + id + '" style="color:#e5484d"><i class="fas fa-trash"></i></button>' +
      '</div>' : '') +
      '</div>';
  }

  function renderVendors() {
    var el = document.getElementById("xp-panel-vendors");
    if (!el) return;
    if (!S.vendors) { el.innerHTML = skeletons(3); return; }
    var items = S.vendors.items || [];
    var mayManage = can("expense.manage");
    var header = '<div class="xp-section-title" style="margin-bottom:.4rem">Vendor bills · ' + esc(monthLabel(S.period)) +
      (mayManage ? ' <button class="xp-btn soft sm" id="xp-new-vendorpay"><i class="fas fa-plus"></i> Payment</button>' : '') + '</div>' +
      '<div class="xp-hint" style="margin-bottom:.4rem">Pay a vendor several times through the month, then enter the one bill they give you at month-end — we reconcile it for you.</div>';

    if (!items.length) {
      el.innerHTML = header + emptyBlock("fa-file-invoice-dollar", "No vendor bills this month",
        "Use “Payment” to log a part-payment (e.g. water), or set up a recurring vendor.");
    } else {
      el.innerHTML = header + '<div class="xp-cards">' + items.map(vendorTile).join("") + '</div>';
    }
    var nb = document.getElementById("xp-new-vendorpay");
    if (nb) nb.addEventListener("click", function () { openVendorPayment(null); });
    el.querySelectorAll("[data-ven-add]").forEach(function (b) { b.addEventListener("click", function () { openVendorPayment(b.dataset.venAdd); }); });
    el.querySelectorAll("[data-ven-close]").forEach(function (b) { b.addEventListener("click", function () { openVendorClose(b.dataset.venClose); }); });
  }

  function vendorTile(l) {
    var paid = Number(l.paid_total) || 0;
    var bill = Number(l.bill_amount) || 0;
    var statusChip = l.status === "open" ? '<span class="xp-chip amber">Open</span>' :
      l.status === "billed" ? '<span class="xp-chip blue">Billed</span>' :
      '<span class="xp-chip green">Settled</span>';
    var pct = bill > 0 ? Math.min(100, Math.round(paid / bill * 100)) : 0;
    var over = paid > bill && bill > 0;
    var mayManage = can("expense.manage");
    var id = esc(l._doc_id);
    var progress = (l.status !== "open" && bill > 0)
      ? '<div class="xp-progress ' + (over ? "over" : "") + '"><span style="width:' + (over ? 100 : pct) + '%"></span></div>'
      : '';
    var diffLine = "";
    if (l.status !== "open") {
      var diff = Number(l.difference) || 0;
      diffLine = '<div class="xp-tile-meta"><span>Bill ' + money(bill) + '</span>' +
        (diff > 0 ? '<span style="color:#e5484d">Short ' + money(diff) + '</span>' :
         diff < 0 ? '<span style="color:#0ca678">Credit ' + money(-diff) + '</span>' :
         '<span style="color:#0ca678">Reconciled ✓</span>') +
        (l.bill_number ? '<span>· #' + esc(l.bill_number) + '</span>' : '') + '</div>';
    }
    return '<div class="xp-tile">' +
      '<div class="xp-tile-top">' +
        '<div class="xp-tile-name"><i class="fas fa-store" style="color:#4361ee"></i> ' + esc(l.vendor_name) + '</div>' +
        statusChip +
      '</div>' +
      '<div class="xp-tile-meta">' +
        '<span><i class="fas fa-coins"></i> paid ' + money(paid) + '</span>' +
        '<span>' + (l.payments || []).length + ' payment' + ((l.payments || []).length === 1 ? '' : 's') + '</span>' +
        (l.category ? '<span>· ' + esc(catMeta(l.category).label) + '</span>' : '') +
      '</div>' +
      progress + diffLine +
      (mayManage ? '<div class="xp-tile-foot">' +
        (l.status === "open" ? '<button class="xp-btn primary sm" data-ven-add="' + id + '"><i class="fas fa-plus"></i> Add payment</button>' +
          '<button class="xp-btn ok sm" data-ven-close="' + id + '"><i class="fas fa-file-invoice"></i> Enter bill</button>'
          : '<button class="xp-btn ghost sm" data-ven-close="' + id + '"><i class="fas fa-eye"></i> View / re-bill</button>') +
      '</div>' : '') +
      '</div>';
  }

  // ── Shared small renderers ───────────────────────────────────────────
  function skeletons(n) {
    var s = ""; for (var i = 0; i < n; i++) s += '<div class="xp-skeleton" style="margin-bottom:.5rem"></div>';
    return s;
  }
  function emptyBlock(icon, big, sub) {
    return '<div class="xp-empty"><i class="fas ' + icon + '"></i><div class="big">' + esc(big) + '</div><div>' + esc(sub) + '</div></div>';
  }

  // ════════════════════════════════════════════════════════════════════
  //  MODALS
  // ════════════════════════════════════════════════════════════════════
  function buildModals() {
    if (document.getElementById("xp-modal")) return;
    var host = document.createElement("div");
    host.id = "xp-modal";
    host.className = "xp-modal xp";
    host.innerHTML =
      '<div class="xp-sheet">' +
        '<div class="xp-sheet-head"><h3 id="xp-modal-title"></h3><button class="xp-x" id="xp-modal-x"><i class="fas fa-xmark"></i></button></div>' +
        '<div class="xp-sheet-body" id="xp-modal-body"></div>' +
        '<div class="xp-sheet-foot" id="xp-modal-foot"></div>' +
      '</div>';
    document.body.appendChild(host);
    host.addEventListener("click", function (e) { if (e.target === host) closeModal(); });
    document.getElementById("xp-modal-x").addEventListener("click", closeModal);
  }
  function openModal(title, bodyHtml, footHtml) {
    buildModals();
    document.getElementById("xp-modal-title").innerHTML = title;
    document.getElementById("xp-modal-body").innerHTML = bodyHtml;
    document.getElementById("xp-modal-foot").innerHTML = footHtml || "";
    document.getElementById("xp-modal").classList.add("open");
  }
  function closeModal() {
    var m = document.getElementById("xp-modal");
    if (m) m.classList.remove("open");
  }
  function val(id) { var e = document.getElementById(id); return e ? e.value : ""; }
  function num(id) { return Math.round(parseFloat(val(id)) || 0); }

  function categoryOptions(sel, all) {
    return CATEGORIES.filter(function (c) { return all || !ADVANCED_ONLY[c.v]; })
      .map(function (c) { return '<option value="' + c.v + '"' + (c.v === sel ? ' selected' : '') + '>' + esc(c.label) + '</option>'; }).join("");
  }

  // ── Quick add (plain expense) ────────────────────────────────────────
  function openQuickAdd() {
    var allowType = can("expense.manage") || can("data.export"); // admins toggle daily/report
    openModal('<i class="fas fa-plus"></i> New expense',
      '<div class="xp-field"><label>Date</label><input type="date" id="xp-q-date" value="' + todayYmd() + '"></div>' +
      '<div class="xp-field"><label>Category</label><select id="xp-q-cat">' + categoryOptions("utilities", false) + '</select></div>' +
      '<div class="xp-field"><label>Description</label><input type="text" id="xp-q-desc" placeholder="e.g. Water tanker"></div>' +
      '<div class="xp-grid2">' +
        '<div class="xp-field"><label>Amount (₹)</label><input type="number" id="xp-q-amt" inputmode="numeric" placeholder="0"></div>' +
        '<div class="xp-field"><label>Paid by</label><div class="xp-seg" id="xp-q-method"><button type="button" class="on" data-m="cash">Cash</button><button type="button" data-m="online">UPI/Bank</button></div></div>' +
      '</div>' +
      (allowType ? '<div class="xp-field"><label>Books as</label><div class="xp-seg" id="xp-q-type"><button type="button" class="on" data-t="transaction">Daily (drawer)</button><button type="button" data-t="report">From account</button></div></div>' : '') +
      '<div class="xp-adv-link" id="xp-q-adv"><i class="fas fa-sliders"></i> Need GST, bill, split or salary? Advanced entry</div>',
      '<button class="xp-btn ghost" id="xp-q-cancel">Cancel</button><button class="xp-btn primary" id="xp-q-save"><i class="fas fa-check"></i> Save expense</button>');

    segment("xp-q-method"); segment("xp-q-type");
    document.getElementById("xp-q-cancel").addEventListener("click", closeModal);
    document.getElementById("xp-q-adv").addEventListener("click", function () { closeModal(); openAdvancedAdd(); });
    // Jump to advanced if an advanced-only category is somehow needed
    document.getElementById("xp-q-save").addEventListener("click", saveQuickAdd);
    setTimeout(function () { var a = document.getElementById("xp-q-amt"); if (a) a.focus(); }, 60);
  }

  function segment(id) {
    var wrap = document.getElementById(id);
    if (!wrap) return;
    wrap.querySelectorAll("button").forEach(function (b) {
      b.addEventListener("click", function () {
        wrap.querySelectorAll("button").forEach(function (x) { x.classList.remove("on"); });
        b.classList.add("on");
      });
    });
  }
  function segVal(id, attr) {
    var wrap = document.getElementById(id);
    if (!wrap) return "";
    var on = wrap.querySelector("button.on");
    return on ? on.getAttribute(attr) : "";
  }

  async function saveQuickAdd() {
    var payload = {
      date: val("xp-q-date"),
      category: val("xp-q-cat"),
      description: (val("xp-q-desc") || "").trim(),
      amount: num("xp-q-amt"),
      payment_method: segVal("xp-q-method", "data-m") || "cash",
      type: segVal("xp-q-type", "data-t") || "transaction"
    };
    if (!payload.description) payload.description = catMeta(payload.category).label;
    if (payload.amount <= 0) { toast("Enter an amount", "error"); return; }
    var btn = document.getElementById("xp-q-save"); if (btn) btn.disabled = true;
    try {
      var d = await sendJSON("/add_expense", "POST", payload);
      if (d && d.success) { toast("Expense saved", "success"); closeModal(); S.expenses = null; refresh(true); }
      else toast((d && d.message) || "Could not save", "error");
    } catch (e) { toast("Could not save expense", "error"); }
    finally { if (btn) btn.disabled = false; }
  }

  // Delegate rich entry/edit to the existing proven modal.
  function openAdvancedAdd() {
    if (typeof window.showExpenseModal === "function") {
      window.showExpenseModal("transaction", { allowTypeToggle: can("expense.manage") || can("data.export") });
      watchModalClose();
    } else { toast("Advanced entry unavailable", "error"); }
  }
  function openAdvancedEdit(docId) {
    // The existing editor expects the full expense log object (it pre-fills
    // every field and reads _doc_id / split_group_id off it).
    var log = S.expenses ? (S.expenses.expense_logs || []).find(function (x) { return x._doc_id === docId; }) : null;
    if (log && typeof window.openExpenseEditModal === "function") {
      window.openExpenseEditModal(log);
      // The existing modal refreshes the old transaction view on save, not
      // ours — re-pull when the modal closes so our list reflects the edit.
      watchModalClose();
    } else toast("Edit unavailable", "error");
  }

  // The legacy expense modal (#expense-modal) doesn't know about our tab, so
  // after an advanced add/edit we re-pull once it closes.
  var _modalWatch = null;
  function watchModalClose() {
    var m = document.getElementById("expense-modal");
    if (!m || _modalWatch) return;
    _modalWatch = new MutationObserver(function () {
      var hidden = !m.classList.contains("show");
      if (hidden) {
        _modalWatch.disconnect(); _modalWatch = null;
        S.expenses = S.vendors = null;
        if (document.getElementById("expenses-tab") && !document.getElementById("expenses-tab").classList.contains("hidden")) refresh(true);
      }
    });
    _modalWatch.observe(m, { attributes: true, attributeFilter: ["class", "style"] });
  }

  // ── Recurring editor ─────────────────────────────────────────────────
  function openRecurringEditor(id) {
    var t = id && S.recurring ? (S.recurring.items || []).find(function (x) { return x._doc_id === id; }) : null;
    t = t || {};
    var isNew = !id;
    openModal('<i class="fas fa-rotate"></i> ' + (isNew ? "New recurring expense" : "Edit recurring"),
      '<div class="xp-field"><label>Name</label><input type="text" id="xp-r-name" placeholder="e.g. Office rent, Water supply" value="' + esc(t.name || "") + '"></div>' +
      '<div class="xp-grid2">' +
        '<div class="xp-field"><label>Category</label><select id="xp-r-cat">' + categoryOptions(t.category || "rent", true) + '</select></div>' +
        '<div class="xp-field"><label>Amount (₹)</label><input type="number" id="xp-r-amt" inputmode="numeric" placeholder="0 = variable" value="' + (t.amount ? esc(t.amount) : "") + '"></div>' +
      '</div>' +
      '<div class="xp-grid2">' +
        '<div class="xp-field"><label>Frequency</label><select id="xp-r-freq">' +
          Object.keys(FREQ_LABEL).map(function (f) { return '<option value="' + f + '"' + ((t.frequency || "monthly") === f ? ' selected' : '') + '>' + FREQ_LABEL[f] + '</option>'; }).join("") +
        '</select></div>' +
        '<div class="xp-field" id="xp-r-dom-wrap"><label>Day of month</label><input type="number" id="xp-r-dom" min="1" max="31" value="' + esc(t.day_of_month || 1) + '"></div>' +
        '<div class="xp-field" id="xp-r-wd-wrap" style="display:none"><label>Weekday</label><select id="xp-r-wd">' +
          WEEKDAYS.map(function (w, i) { return '<option value="' + i + '"' + ((t.weekday || 0) === i ? ' selected' : '') + '>' + w + '</option>'; }).join("") +
        '</select></div>' +
      '</div>' +
      '<div class="xp-field"><label>Billing mode</label><div class="xp-seg" id="xp-r-mode">' +
        '<button type="button" data-m="fixed" class="' + (t.billing_mode !== "consolidated" ? "on" : "") + '">Fixed each cycle</button>' +
        '<button type="button" data-m="consolidated" class="' + (t.billing_mode === "consolidated" ? "on" : "") + '">Pay many → 1 bill</button>' +
      '</div><div class="xp-hint">“Pay many → 1 bill” is for vendors like water: log each payment, then enter one bill at month-end.</div></div>' +
      '<div id="xp-r-vendor-wrap" style="display:' + (t.billing_mode === "consolidated" ? "block" : "none") + '">' +
        '<div class="xp-grid2">' +
          '<div class="xp-field"><label>Vendor name</label><input type="text" id="xp-r-vendor" placeholder="e.g. AquaPure" value="' + esc(t.vendor_name || "") + '"></div>' +
          '<div class="xp-field"><label>Vendor GSTIN <span style="font-weight:500">(optional)</span></label><input type="text" id="xp-r-gstin" value="' + esc(t.vendor_gstin || "") + '"></div>' +
        '</div></div>' +
      '<div class="xp-grid2">' +
        '<div class="xp-field"><label>Default paid by</label><select id="xp-r-method"><option value="cash"' + ((t.payment_method || "cash") === "cash" ? " selected" : "") + '>Cash</option><option value="online"' + (t.payment_method === "online" ? " selected" : "") + '>UPI/Bank</option></select></div>' +
        '<div class="xp-field"><label>Status</label><select id="xp-r-active"><option value="1"' + (t.active !== false ? " selected" : "") + '>Active</option><option value="0"' + (t.active === false ? " selected" : "") + '>Paused</option></select></div>' +
      '</div>',
      '<button class="xp-btn ghost" id="xp-r-cancel">Cancel</button><button class="xp-btn primary" id="xp-r-save"><i class="fas fa-check"></i> ' + (isNew ? "Create" : "Save") + '</button>');

    segment("xp-r-mode");
    var modeWrap = document.getElementById("xp-r-mode");
    modeWrap.querySelectorAll("button").forEach(function (b) {
      b.addEventListener("click", function () {
        document.getElementById("xp-r-vendor-wrap").style.display = b.dataset.m === "consolidated" ? "block" : "none";
      });
    });
    function syncFreq() {
      var f = val("xp-r-freq");
      document.getElementById("xp-r-wd-wrap").style.display = f === "weekly" ? "block" : "none";
      document.getElementById("xp-r-dom-wrap").style.display = f === "weekly" ? "none" : "block";
    }
    document.getElementById("xp-r-freq").addEventListener("change", syncFreq); syncFreq();
    document.getElementById("xp-r-cancel").addEventListener("click", closeModal);
    document.getElementById("xp-r-save").addEventListener("click", function () { saveRecurring(id); });
  }

  async function saveRecurring(id) {
    var mode = segVal("xp-r-mode", "data-m") || "fixed";
    var body = {
      name: (val("xp-r-name") || "").trim(),
      category: val("xp-r-cat"),
      amount: num("xp-r-amt"),
      frequency: val("xp-r-freq"),
      day_of_month: num("xp-r-dom") || 1,
      weekday: parseInt(val("xp-r-wd") || "0", 10),
      billing_mode: mode,
      vendor_name: mode === "consolidated" ? (val("xp-r-vendor") || "").trim() : "",
      vendor_gstin: mode === "consolidated" ? (val("xp-r-gstin") || "").trim() : "",
      payment_method: val("xp-r-method"),
      active: val("xp-r-active") === "1"
    };
    if (!body.name) { toast("Give it a name", "error"); return; }
    if (mode === "consolidated" && !body.vendor_name) { toast("Vendor name required for consolidated billing", "error"); return; }
    var btn = document.getElementById("xp-r-save"); if (btn) btn.disabled = true;
    try {
      var d = id ? await sendJSON("/recurring/" + id, "PATCH", body)
                 : await sendJSON("/recurring", "POST", body);
      if (d && d.success) { toast("Saved", "success"); closeModal(); S.recurring = null; refresh(true); }
      else toast((d && d.message) || "Could not save", "error");
    } catch (e) { toast("Could not save", "error"); }
    finally { if (btn) btn.disabled = false; }
  }

  async function delRecurring(id) {
    if (!window.confirm("Delete this recurring expense? Past payments stay in your records.")) return;
    try {
      var d = await sendJSON("/recurring/" + id, "DELETE", {});
      if (d && d.success) { toast("Deleted", "success"); S.recurring = null; refresh(true); }
      else toast("Could not delete", "error");
    } catch (e) { toast("Could not delete", "error"); }
  }

  // ── Pay a recurring template ─────────────────────────────────────────
  function openPayRecurring(id) {
    var t = (S.recurring.items || []).find(function (x) { return x._doc_id === id; });
    if (!t) return;
    var consolidated = t.billing_mode === "consolidated";
    openModal('<i class="fas fa-circle-check"></i> ' + (consolidated ? "Add payment" : "Mark paid") + ' — ' + esc(t.name),
      '<div class="xp-field"><label>Date</label><input type="date" id="xp-p-date" value="' + todayYmd() + '"></div>' +
      '<div class="xp-grid2">' +
        '<div class="xp-field"><label>Amount (₹)</label><input type="number" id="xp-p-amt" inputmode="numeric" value="' + (t.amount || "") + '"></div>' +
        '<div class="xp-field"><label>Paid by</label><select id="xp-p-method"><option value="cash"' + ((t.payment_method || "cash") === "cash" ? " selected" : "") + '>Cash</option><option value="online"' + (t.payment_method === "online" ? " selected" : "") + '>UPI/Bank</option></select></div>' +
      '</div>' +
      '<div class="xp-field"><label>Note <span style="font-weight:500">(optional)</span></label><input type="text" id="xp-p-desc" placeholder="' + esc(t.name) + '"></div>' +
      (consolidated ? '<div class="xp-hint"><i class="fas fa-circle-info"></i> This adds to ' + esc(t.vendor_name || t.name) + '’s running total for this month. Enter the final bill from the Vendor Bills tab.</div>' : ''),
      '<button class="xp-btn ghost" id="xp-p-cancel">Cancel</button><button class="xp-btn primary" id="xp-p-save"><i class="fas fa-check"></i> Record</button>');
    document.getElementById("xp-p-cancel").addEventListener("click", closeModal);
    document.getElementById("xp-p-save").addEventListener("click", async function () {
      var amt = num("xp-p-amt");
      if (amt <= 0) { toast("Enter an amount", "error"); return; }
      var btn = this; btn.disabled = true;
      try {
        var d = await sendJSON("/recurring/" + id + "/pay", "POST", {
          date: val("xp-p-date"), amount: amt, payment_method: val("xp-p-method"),
          description: (val("xp-p-desc") || "").trim()
        });
        if (d && d.success) { toast("Payment recorded", "success"); closeModal(); S.recurring = S.vendors = S.expenses = null; refresh(true); }
        else toast((d && d.message) || "Could not record", "error");
      } catch (e) { toast("Could not record", "error"); }
      finally { btn.disabled = false; }
    });
  }

  // ── Vendor payment (ad-hoc, not tied to a template) ──────────────────
  function openVendorPayment(ledgerId) {
    var l = ledgerId && S.vendors ? (S.vendors.items || []).find(function (x) { return x._doc_id === ledgerId; }) : null;
    openModal('<i class="fas fa-store"></i> Vendor part-payment',
      '<div class="xp-field"><label>Vendor name</label><input type="text" id="xp-v-name" placeholder="e.g. AquaPure Water" value="' + esc(l ? l.vendor_name : "") + '"' + (l ? " readonly" : "") + '></div>' +
      '<div class="xp-grid2">' +
        '<div class="xp-field"><label>Date</label><input type="date" id="xp-v-date" value="' + todayYmd() + '"></div>' +
        '<div class="xp-field"><label>Amount (₹)</label><input type="number" id="xp-v-amt" inputmode="numeric" placeholder="0"></div>' +
      '</div>' +
      '<div class="xp-grid2">' +
        '<div class="xp-field"><label>Category</label><select id="xp-v-cat">' + categoryOptions(l ? l.category : "utilities", false) + '</select></div>' +
        '<div class="xp-field"><label>Paid by</label><select id="xp-v-method"><option value="cash">Cash</option><option value="online">UPI/Bank</option></select></div>' +
      '</div>' +
      '<div class="xp-hint"><i class="fas fa-circle-info"></i> Each part-payment is a real expense now. At month-end, use “Enter bill” to reconcile with the single invoice.</div>',
      '<button class="xp-btn ghost" id="xp-v-cancel">Cancel</button><button class="xp-btn primary" id="xp-v-save"><i class="fas fa-check"></i> Record payment</button>');
    document.getElementById("xp-v-cancel").addEventListener("click", closeModal);
    document.getElementById("xp-v-save").addEventListener("click", async function () {
      var name = (val("xp-v-name") || "").trim(), amt = num("xp-v-amt");
      if (!name) { toast("Vendor name required", "error"); return; }
      if (amt <= 0) { toast("Enter an amount", "error"); return; }
      var btn = this; btn.disabled = true;
      try {
        var d = await sendJSON("/vendor_ledger/payment", "POST", {
          vendor_name: name, date: val("xp-v-date"), amount: amt,
          category: val("xp-v-cat"), payment_method: val("xp-v-method")
        });
        if (d && d.success) { toast("Payment recorded", "success"); closeModal(); S.vendors = S.expenses = null; refresh(true); }
        else toast((d && d.message) || "Could not record", "error");
      } catch (e) { toast("Could not record", "error"); }
      finally { btn.disabled = false; }
    });
  }

  // ── Close vendor ledger with the month-end bill (reconcile) ──────────
  function openVendorClose(ledgerId) {
    var l = (S.vendors.items || []).find(function (x) { return x._doc_id === ledgerId; });
    if (!l) return;
    var paid = Number(l.paid_total) || 0;
    var readOnly = l.status !== "open";
    openModal('<i class="fas fa-file-invoice"></i> Month-end bill — ' + esc(l.vendor_name),
      '<div class="xp-recon">' +
        '<div class="xp-recon-row"><span>Paid so far (' + (l.payments || []).length + ' payments)</span><strong>' + money(paid) + '</strong></div>' +
        '<div class="xp-recon-row"><span>Bill amount (gross)</span><strong id="xp-c-billshow">' + money(l.bill_amount || 0) + '</strong></div>' +
        '<div class="xp-recon-row big"><span id="xp-c-difflabel">Difference</span><strong id="xp-c-diff">—</strong></div>' +
      '</div>' +
      '<div class="xp-grid2">' +
        '<div class="xp-field"><label>Bill no.</label><input type="text" id="xp-c-billno" value="' + esc(l.bill_number || "") + '"></div>' +
        '<div class="xp-field"><label>Bill date</label><input type="date" id="xp-c-billdate" value="' + esc((l.bill_date || todayYmd()).slice(0,10)) + '"></div>' +
      '</div>' +
      '<div class="xp-field"><label>Bill amount — total incl. GST (₹)</label><input type="number" id="xp-c-bill" inputmode="numeric" value="' + (l.bill_amount || "") + '" placeholder="0"></div>' +
      '<div class="xp-grid2">' +
        '<div class="xp-field"><label>Taxable (₹)</label><input type="number" id="xp-c-taxable" value="' + (l.taxable_amount || "") + '" placeholder="optional"></div>' +
        '<div class="xp-field"><label>GST rate (%)</label><select id="xp-c-rate"><option value="0">—</option>' +
          [5,12,18,28].map(function (r) { return '<option value="' + r + '"' + (Number(l.gst_rate) === r ? " selected" : "") + '>' + r + '%</option>'; }).join("") + '</select></div>' +
      '</div>' +
      '<div class="xp-field"><label>GST amount (₹) — for input-tax credit</label><input type="number" id="xp-c-gst" value="' + (l.gst_amount || "") + '" placeholder="optional"></div>' +
      '<div class="xp-field"><label>Vendor GSTIN <span style="font-weight:500">(optional)</span></label><input type="text" id="xp-c-gstin" value="' + esc(l.vendor_gstin || "") + '"></div>' +
      '<div class="xp-field" id="xp-c-short-wrap" style="display:none"><label style="display:flex;align-items:center;gap:.5rem"><input type="checkbox" id="xp-c-book" checked style="width:16px;height:16px"> Book the shortfall now as a final payment</label><div class="xp-hint">Adds one expense so your cash total matches the bill.</div></div>',
      readOnly
        ? '<button class="xp-btn ghost" id="xp-c-cancel">Close</button><button class="xp-btn primary" id="xp-c-save"><i class="fas fa-rotate"></i> Update bill</button>'
        : '<button class="xp-btn ghost" id="xp-c-cancel">Cancel</button><button class="xp-btn ok" id="xp-c-save"><i class="fas fa-check"></i> Save bill &amp; reconcile</button>');

    function recompute() {
      var bill = num("xp-c-bill");
      var diff = bill - paid;
      var el = document.getElementById("xp-c-diff");
      var lbl = document.getElementById("xp-c-difflabel");
      document.getElementById("xp-c-billshow").textContent = money(bill);
      var shortWrap = document.getElementById("xp-c-short-wrap");
      if (bill <= 0) { el.textContent = "—"; el.className = ""; lbl.textContent = "Difference"; shortWrap.style.display = "none"; return; }
      if (diff > 0) { el.textContent = money(diff) + " short"; el.style.color = "#e5484d"; lbl.textContent = "Still to pay"; shortWrap.style.display = "block"; }
      else if (diff < 0) { el.textContent = money(-diff) + " credit"; el.style.color = "#0ca678"; lbl.textContent = "Overpaid — carry forward"; shortWrap.style.display = "none"; }
      else { el.textContent = "Reconciled ✓"; el.style.color = "#0ca678"; lbl.textContent = "Balanced"; shortWrap.style.display = "none"; }
    }
    // Auto-fill GST amount from taxable×rate if GST blank
    function autoGst() {
      var g = document.getElementById("xp-c-gst");
      var tx = num("xp-c-taxable"), rate = parseFloat(val("xp-c-rate")) || 0;
      if (tx > 0 && rate > 0 && !g.value) g.value = Math.round(tx * rate / 100);
    }
    document.getElementById("xp-c-bill").addEventListener("input", recompute);
    document.getElementById("xp-c-taxable").addEventListener("input", autoGst);
    document.getElementById("xp-c-rate").addEventListener("change", autoGst);
    recompute();
    document.getElementById("xp-c-cancel").addEventListener("click", closeModal);
    document.getElementById("xp-c-save").addEventListener("click", async function () {
      var bill = num("xp-c-bill");
      if (bill <= 0) { toast("Enter the bill amount", "error"); return; }
      var bookEl = document.getElementById("xp-c-book");
      var btn = this; btn.disabled = true;
      try {
        var d = await sendJSON("/vendor_ledger/" + ledgerId + "/close", "POST", {
          bill_amount: bill, bill_number: (val("xp-c-billno") || "").trim(), bill_date: val("xp-c-billdate"),
          taxable_amount: num("xp-c-taxable"), gst_rate: parseFloat(val("xp-c-rate")) || 0,
          gst_amount: num("xp-c-gst"), vendor_gstin: (val("xp-c-gstin") || "").trim(),
          book_shortfall: bookEl ? bookEl.checked : false
        });
        if (d && d.success) {
          var r = d.reconcile || {};
          toast(r.shortfall > 0 ? "Bill saved · " + money(r.shortfall) + " shortfall booked"
            : r.credit > 0 ? "Bill saved · " + money(r.credit) + " credit carried"
            : "Bill reconciled ✓", "success");
          closeModal(); S.vendors = S.expenses = null; refresh(true);
        } else toast((d && d.message) || "Could not save bill", "error");
      } catch (e) { toast("Could not save bill", "error"); }
      finally { btn.disabled = false; }
    });
  }

  // ── Activation ────────────────────────────────────────────────────────
  function onNavActivate() {
    ensureBuilt();
    if (!S.view) S.view = "overview";
    setView(S.view);
    refresh(true);
  }

  function boot() {
    var nav = document.querySelector('.nav-item[data-tab="expenses"]');
    if (nav) nav.addEventListener("click", function () { setTimeout(onNavActivate, 0); });
    // If the tab is already visible on load (deep link), build it.
    var tab = document.getElementById("expenses-tab");
    if (tab && !tab.classList.contains("hidden")) onNavActivate();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  window.ExpensesPro = { open: onNavActivate, refresh: function () { refresh(true); }, setView: setView };
})();
