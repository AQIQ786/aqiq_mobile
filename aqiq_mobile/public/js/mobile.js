/* Aqiq Pulse — single-page mobile app for ERPNext (served at /m), with the Jawhar AI assistant. No build step. */
(function () {
  "use strict";

  const CFG = window.AQIQ || {};
  const API = "/api/method/aqiq_mobile.api.";
  const app = document.getElementById("app");
  const S = { boot: null, cache: {}, approvals: null, deferredInstall: null };

  // ------------------------------------------------------------------ utilities
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };   // the phone's own date, not UTC

  function money(v, cur, opts) {
    const n = Number(v || 0);
    const o = opts || {};
    const compact = o.compact && Math.abs(n) >= 100000;
    let s;
    if (compact) {
      s = Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M" : (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
    } else {
      s = n.toLocaleString("en-KE", { minimumFractionDigits: o.dp == null ? (Number.isInteger(n) ? 0 : 2) : o.dp, maximumFractionDigits: o.dp == null ? 2 : o.dp });
    }
    return (cur ? cur + " " : "") + s;
  }
  function fmtDate(d) {
    if (!d) return "";
    const dt = new Date(String(d).slice(0, 10) + "T00:00:00");
    if (isNaN(dt)) return d;
    return dt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  }
  function fmtTime(d) {
    if (!d) return "";
    const dt = new Date(String(d).replace(" ", "T"));
    return isNaN(dt) ? d : dt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  }
  function initials(name) {
    return String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
  }
  function greeting() {
    const h = new Date().getHours();
    return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
  }
  function chipFor(state) {
    const s = String(state || "").toLowerCase();
    let c = "";
    if (/unpaid|overdue/.test(s)) c = "red";
    else if (/approved|paid|submitted|completed|to deliver|claimed|^in$/.test(s)) c = "green";
    else if (/reject|cancel|overdue|unpaid|^out$/.test(s)) c = "red";
    else if (/review|pending|open|draft|initiated|to bill|partly/.test(s)) c = "amber";
    else c = "blue";
    return `<span class="chip ${c}">${esc(state || "—")}</span>`;
  }
  function docUrl(doctype, name) {
    return "/app/" + doctype.toLowerCase().replace(/ /g, "-") + "/" + encodeURIComponent(name);
  }

  // ------------------------------------------------------------------ API
  function parseError(body, status) {
    try {
      if (body && body._server_messages) {
        const msgs = JSON.parse(body._server_messages).map((m) => { try { return JSON.parse(m).message; } catch (e) { return m; } });
        return msgs.join(" ").replace(/<[^>]+>/g, "");
      }
      if (body && body.exception) return String(body.exception).split(":").slice(1).join(":").trim() || body.exception;
      if (body && body.message && typeof body.message === "string") return body.message;
    } catch (e) { /* fall through */ }
    return status === 403 ? "You don't have permission to do that." : "Something went wrong (" + status + ").";
  }
  async function call(method, args, post) {
    let url = (method.indexOf(".") > -1 ? "/api/method/aqiq_mobile." : API) + method;
    const init = { credentials: "same-origin", headers: { Accept: "application/json", "X-Frappe-CSRF-Token": CFG.csrf || "" } };
    if (post) {
      init.method = "POST";
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(args || {});
    } else if (args) {
      url += "?" + new URLSearchParams(args).toString();
    }
    let res;
    try { res = await fetch(url, init); } catch (e) { throw new Error("No connection. Check your internet and try again."); }
    let body = null;
    try { body = await res.json(); } catch (e) { /* not json */ }
    if (res.status === 401 || (body && /SessionExpired|AuthenticationError/.test(body.exc_type || "")) || (res.status === 403 && body && /Login|Authentication/i.test(body.exc_type || ""))) {
      signOutTo("expired", true); throw new Error("Your session has ended. Please sign in again.");
    }
    if (res.status === 423 || (body && body.exc_type === "BiometricRequired")) {
      showLock();
      throw new Error("Unlock with your fingerprint or face to continue.");
    }
    if (!res.ok) throw new Error(parseError(body, res.status));
    S.lastServer = Date.now();
    return body ? body.message : null;
  }

  // ------------------------------------------------------------------ UI helpers
  function toast(msg, kind) {
    $$(".toast").forEach((t) => t.remove());
    const t = document.createElement("div");
    t.className = "toast " + (kind || "");
    t.textContent = msg;
    if (kind === "ok") buzz([10, 40, 10]); else if (kind === "err") buzz([30, 50, 30]);
    document.body.appendChild(t);
    setTimeout(() => t.remove(), kind === "err" ? 5200 : 2600);
  }
  function sheet(html, onMount) {
    const scrim = document.createElement("div");
    scrim.className = "scrim";
    scrim.innerHTML = `<div class="sheet"><div class="grab"></div>${html}</div>`;
    let closed = false;
    const close = () => {
      if (closed) return; closed = true;
      if (REDUCED) { scrim.remove(); return; }
      scrim.classList.add("closing");
      setTimeout(() => scrim.remove(), 220);
    };
    scrim.addEventListener("click", (e) => { if (e.target === scrim) close(); });
    document.body.appendChild(scrim);
    buzz(5);
    if (onMount) onMount(scrim, close);
    return close;
  }
  function confirmSheet(title, text, okLabel, okClass) {
    return new Promise((resolve) => {
      sheet(`<h3>${esc(title)}</h3><p>${esc(text)}</p>
        <div class="btns two"><button class="btn line" data-no>Cancel</button><button class="btn ${okClass || ""}" data-yes>${esc(okLabel || "Confirm")}</button></div>`,
        (el, close) => {
          $("[data-no]", el).onclick = () => { close(); resolve(false); };
          $("[data-yes]", el).onclick = () => { close(); resolve(true); };
        });
    });
  }
  async function busy(btn, fn) {
    const label = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spin" style="width:18px;height:18px;border-width:2px;border-color:rgba(255,255,255,.4);border-top-color:#fff"></span> Please wait';
    try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = label; }
  }
  const skel = (n) => Array.from({ length: n || 3 }, () => '<div class="skel"></div>').join("");
  function formData(form) {
    const o = {};
    new FormData(form).forEach((v, k) => { o[k] = typeof v === "string" ? v.trim() : v; });
    $$("input[type=checkbox]", form).forEach((c) => { o[c.name] = c.checked ? 1 : 0; });
    return o;
  }

  // icons (inline SVG, stroke style)
  const I = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
  const ICON = {
    home: I('<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>'),
    receipt: I('<path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2z"/><path d="M9 8h6M9 12h6"/>'),
    check: I('<path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"/>'),
    user: I('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'),
    cart: I('<path d="M3 4h2l2.4 11.2a2 2 0 0 0 2 1.6h7.7a2 2 0 0 0 2-1.5L21 8H6"/><circle cx="10" cy="20" r="1"/><circle cx="17" cy="20" r="1"/>'),
    camera: I('<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>'),
    clock: I('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    plane: I('<path d="M2 16l20-8-20-6 4 7-4 7z"/><path d="M6 9l6 3"/>'),
    cash: I('<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/>'),
    doc: I('<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>'),
    search: I('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>'),
    chart: I('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
    hand: I('<path d="M12 2v6M8 5l4-3 4 3"/><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M12 14v2"/>'),
  };

  // ------------------------------------------------------------------ motion
  const REDUCED = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  function buzz(ms) { try { if (!REDUCED && navigator.vibrate) navigator.vibrate(ms || 8); } catch (e) { /* ignore */ } }

  // Swap the whole screen with a direction-aware transition. The DOM updates
  // synchronously (so later code always sees the new screen); a snapshot of the
  // old content animates away on top while the new content animates in.
  function swap(html, after) {
    const dir = S.navDir || "none";
    S.navDir = null;
    const oldMain = $("main");
    let ghost = null;
    if (!REDUCED && oldMain && (dir === "fwd" || dir === "back" || dir === "tab")) {
      const r = oldMain.getBoundingClientRect();
      ghost = oldMain.cloneNode(true);
      ghost.querySelectorAll("[id]").forEach((e) => e.removeAttribute("id"));
      ghost.querySelectorAll("[name]").forEach((e) => e.removeAttribute("name"));
      ghost.className = "page-ghost page-ghost-" + dir;
      ghost.setAttribute("aria-hidden", "true");
      ghost.style.cssText = `top:${r.top}px;left:${r.left}px;width:${r.width}px;height:${Math.min(r.height, window.innerHeight - r.top)}px`;
    }
    app.innerHTML = html;
    window.scrollTo(0, 0);
    if (ghost) {
      document.body.appendChild(ghost);
      setTimeout(() => ghost.remove(), 420);
    }
    if (!REDUCED && dir !== "none") {
      const m = $("main");
      if (m) { m.classList.add("enter-" + dir); setTimeout(() => m.classList.remove("enter-" + dir), 520); }
      const h = $(".top h1");
      if (h && dir !== "fade") h.classList.add("title-in");
    }
    if (after) after();
  }

  // Count numbers up from zero (dashboard figures).
  function countUp(root) {
    $$("[data-count]", root).forEach((el) => {
      const target = Number(el.dataset.count) || 0;
      const fmt = (v) => money(v, el.dataset.cur || "", el.dataset.compact ? { compact: true, dp: 0 } : { dp: 0 });
      if (REDUCED) { el.textContent = fmt(target); return; }
      const t0 = performance.now(), dur = 900;
      const step = (now) => {
        const p = Math.min(1, (now - t0) / dur);
        const e = 1 - Math.pow(1 - p, 3);
        el.textContent = fmt(target * e);
        if (p < 1) requestAnimationFrame(step); else el.textContent = fmt(target);
      };
      requestAnimationFrame(step);
    });
  }

  // Animated success tick for "saved" sheets.
  const TICK = `<div class="tick"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="24"/><path d="M15 27l7 7 15-16"/></svg></div>`;

  // Material-style ripple + haptic on tappable things.
  document.addEventListener("pointerdown", (e) => {
    const el = e.target.closest(".btn, .quick a, .list a.row, .tabs a, .punch, .seg button, .back, .avatar");
    if (!el || REDUCED) return;
    const r = el.getBoundingClientRect();
    const size = Math.max(r.width, r.height) * 1.2;
    const s = document.createElement("span");
    s.className = "ripple";
    s.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
    if (getComputedStyle(el).position === "static") el.style.position = "relative";
    el.style.overflow = "hidden";
    el.appendChild(s);
    setTimeout(() => s.remove(), 600);
    if (el.matches(".tabs a, .quick a, .punch")) buzz(6);
  }, { passive: true });

  // Header gets a shadow once you scroll.
  window.addEventListener("scroll", () => {
    const t = $(".top");
    if (t) t.classList.toggle("scrolled", window.scrollY > 6);
  }, { passive: true });

  // Pull down to refresh (on any screen, from the very top).
  (function pullToRefresh() {
    let y0 = null, pulling = false, ind = null;
    const TH = 72;
    document.addEventListener("touchstart", (e) => {
      if (window.scrollY > 0 || $(".scrim") || e.touches.length !== 1) return;
      y0 = e.touches[0].clientY; pulling = false;
    }, { passive: true });
    document.addEventListener("touchmove", (e) => {
      if (y0 == null) return;
      const dy = e.touches[0].clientY - y0;
      if (dy <= 0) { if (ind) ind.style.transform = "translate(-50%,-60px)"; return; }
      pulling = true;
      if (!ind) { ind = document.createElement("div"); ind.className = "ptr"; ind.innerHTML = '<div class="spin"></div>'; document.body.appendChild(ind); }
      const d = Math.min(dy * 0.5, TH + 20);
      ind.style.transform = `translate(-50%, ${d - 40}px) rotate(${d * 4}deg)`;
      ind.classList.toggle("ready", d >= TH * 0.8);
    }, { passive: true });
    document.addEventListener("touchend", () => {
      if (ind && pulling && ind.classList.contains("ready")) {
        buzz(10);
        ind.classList.add("go");
        S.approvals = null; S.cache = {};
        Promise.resolve(route()).finally(() => setTimeout(() => { if (ind) { ind.remove(); ind = null; } }, 500));
      } else if (ind) { ind.remove(); ind = null; }
      y0 = null; pulling = false;
    });
  })();

  // ------------------------------------------------------------------ brand
  // the animated jewel: heartbeat turning into a rising business chart (still image if the phone asks for less motion)
  function pulseMark(cls) {
    const v = "?v=" + encodeURIComponent(CFG.version || ""), base = "/assets/aqiq_mobile/icons/";
    return `<picture><source srcset="${base}aqiq-pulse-mark.svg${v}" media="(prefers-reduced-motion: reduce)"><img class="${cls}" src="${base}aqiq-pulse-mark-animated.svg${v}" alt="Aqiq Pulse"></picture>`;
  }

  // ------------------------------------------------------------------ shell
  function can(k) { return !!(S.boot && S.boot.can && S.boot.can[k]); }
  function tabs(active) {
    const all = [["home", "Home", ICON.home], can("sales") && ["sales", "Sales", ICON.cart], can("crm") && ["crm", "CRM", IC2.people], (can("approve") || can("expenses")) && ["approvals", "Approvals", ICON.check], can("expenses") && ["expenses", "Expenses", ICON.receipt], can("hr") && ["hr", "Me", ICON.user]].filter(Boolean);
    const t = all.length > 5 ? [...all.slice(0, 4), ["more", "More", IC2.grid]] : all;
    if (!t.some(([k]) => k === active)) active = "more";
    const n = S.approvals ? S.approvals.length : 0;
    return `<nav class="tabs">${t.map(([k, l, ic]) => `<a href="#/${k}" class="${active === k ? "on" : ""}">${ic}<span>${l}</span>${k === "approvals" && n ? `<span class="dot">${n > 99 ? "99+" : n}</span>` : ""}</a>`).join("")}</nav>`;
  }
  function header(title, sub, back) {
    const b = S.boot || {};
    const av = b.user_image ? `<img src="${esc(b.user_image)}" alt="">` : esc(initials(b.full_name));
    return `<header class="top">${back ? `<button class="back" onclick="history.length>1?history.back():location.hash='#/${back}'" aria-label="Back">‹</button>` : ""}
      <div style="flex:1;min-width:0"><h1>${esc(title)}</h1>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</div>
      ${back ? "" : `<button class="avatar" data-profile aria-label="Profile">${av}</button>`}</header>`;
  }
  function page(active, headHtml, body) {
    swap(`${headHtml}<main>${body}</main>${tabs(active)}`, () => {
      const p = $("[data-profile]");
      if (p) p.onclick = profileSheet;
    });
  }
  async function profileSheet() {
    const b = S.boot;
    const bioHtml = await bioSettingsHtml();
    sheet(`<div style="text-align:center;margin:4px 0 14px"><img class="sheet-mark" src="/assets/aqiq_mobile/icons/aqiq-pulse-mark-light.svg?v=${encodeURIComponent(CFG.version || "")}" alt=""><div class="pulse-word on-light">Aqiq <b>Pulse</b></div></div><h3>${esc(b.full_name)}</h3><p>${esc(b.user)}${b.employee ? " · " + esc(b.employee.designation || b.employee.name) : ""}<br>${esc(b.company)}</p>
      ${bioHtml}
      <div class="btns" style="margin-top:14px"><a class="btn line" href="/app" data-desk>Open full ERPNext</a><button class="btn red" data-logout>Log out</button></div>
      <div class="credit"><b>Powered by <i>Jawhar AI</i></b><span>A product of Aqiq Solutions Limited</span></div><p class="note" style="text-align:center;margin-top:4px">Aqiq Pulse v${esc(CFG.version || "")}</p>`, (el, close) => {
      $("[data-logout]", el).onclick = async () => {
        try { await fetch("/api/method/logout", { credentials: "same-origin" }); } catch (e) { /* ignore */ }
        location.href = "/m";
      };
      const en = $("[data-enrol]", el);
      if (en) en.onclick = async () => { close(); await enrollThisPhone(); };
      $$("[data-rm]", el).forEach((btn) => btn.onclick = async () => {
        close();
        const pw = await askPassword("Remove this phone?", "Confirm your password to remove biometric unlock for this device.");
        if (!pw) return;
        try { await call("bio.remove_device", { name: btn.dataset.rm, password: pw }, true); S.boot.bio = await call("bio.status"); toast("Phone removed", "ok"); }
        catch (e) { toast(e.message, "err"); }
      });
    });
  }

  // ------------------------------------------------------------------ HOME
  async function viewHome() {
    const b = S.boot;
    const first = String(b.full_name || "").split(" ")[0];
    const dateStr = new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
    const q = [];
    if (can("pos")) q.push(["#/pos", "Point of sale", IC2.till, "c-blue"]);
    if (can("invoice")) q.push(["#/sell/invoice", "New invoice", ICON.receipt, "c-teal"]);
    if (can("crm")) q.push(["#/crm/visit", "Visit check-in", IC2.pin, "c-gold"]);
    if (can("approve") || can("expenses")) q.push(["#/approvals", "Approvals", ICON.check, "c-teal", "approvals"]);
    if (can("sales")) q.push(["#/dues", "Dues", IC2.dues, "c-coral"]);
    if (can("expenses")) q.push(["#/expenses/new", "New expense", ICON.camera, "c-blue"]);
    if (can("delivery") && !can("invoice")) q.push(["#/sell/delivery", "Delivery note", IC2.truck, "c-sky"]);
    if (can("hr")) q.push(["#/hr", "Check in / out", ICON.clock, "c-gold"]);
    if (can("hr")) q.push(["#/hr/leave", "Apply leave", ICON.plane, "c-violet"]);
    if (can("crm")) q.push(["#/crm/new-lead", "New lead", IC2.plus, "c-blue"]);
    if (can("sales")) q.push(["#/sell/Quotation", "Quotation", ICON.doc, "c-teal"]);
    if (can("sales")) q.push(["#/sales", "Customers", IC2.people, "c-sky"]);
    q.push(["#/more", "All features", IC2.grid, "c-sky"]);
    const n = S.approvals ? S.approvals.length : 0;
    const quick = `<div class="quick">${(q.length > 9 ? [...q.slice(0, 8), q[q.length - 1]] : q).map(([h, l, ic, c, badge]) => `<a href="${h}"><span class="ic ${c}">${ic}</span>${esc(l)}${badge && n ? `<span class="badge">${n}</span>` : ""}</a>`).join("")}</div>`;

    const install = S.deferredInstall ? `<div class="card install"><div class="main"><b>Install Aqiq on this phone</b>Opens full screen from your home screen.</div><button class="btn" data-install>Install</button></div>` : "";

    swap(`<header class="top home-top"><div style="flex:1;min-width:0;display:flex;align-items:center;gap:10px">${pulseMark("head-mark")}<h1 class="pulse-word">Aqiq <b>Pulse</b></h1></div><button class="avatar" data-profile>${b.user_image ? `<img src="${esc(b.user_image)}" alt="">` : esc(initials(b.full_name))}</button></header>
      <div class="hero"><div class="stripes"></div><div class="hello">${greeting()}, ${esc(first)}</div><div class="date">${esc(dateStr)}</div><div class="orn"><i></i></div></div>
      <main>${quick}${install}<div id="dash"></div><div id="home-more"></div></main>${tabs("home")}`);
    $("[data-profile]").onclick = profileSheet;
    const ib = $("[data-install]");
    if (ib) ib.onclick = async () => { S.deferredInstall.prompt(); S.deferredInstall = null; ib.closest(".card").remove(); };

    if (can("dashboard")) loadDashboard();
    else if (can("expenses")) loadHomeExpenses();
  }

  async function loadDashboard() {
    const box = $("#dash");
    box.innerHTML = `<div class="sec">Business today</div>${skel(3)}`;
    try {
      const d = await call("dashboard");
      const c = d.currency;
      const net = d.month.revenue - d.month.expenses;
      const maxBal = Math.max(1, ...d.accounts.map((a) => Math.abs(a.base_balance)));
      box.innerHTML = `<div class="sec">Business today <span style="float:right;text-transform:none;letter-spacing:0;font-weight:500">as of ${esc(fmtTime(d.as_of))}</span></div>
        <div class="kpis">
          <div class="kpi big"><div class="stripes"></div><div class="l">Cash &amp; bank</div><div class="v" data-count="${d.cash_total}" data-cur="${esc(c)}">${money(0, c, { dp: 0 })}</div><div class="s">${d.accounts.length} accounts</div></div>
          <div class="kpi k-teal"><div class="l">Revenue · ${esc(d.month.label.split(" ")[0])}</div><div class="v" data-count="${d.month.revenue}" data-compact="1">0</div><div class="s">Today ${money(d.today.revenue, "", { compact: true })}</div></div>
          <div class="kpi k-coral"><div class="l">Expenses · ${esc(d.month.label.split(" ")[0])}</div><div class="v" data-count="${d.month.expenses}" data-compact="1">0</div><div class="s">Today ${money(d.today.expenses, "", { compact: true })}</div></div>
          <div class="kpi k-violet"><div class="l">Net (before payroll)</div><div class="v ${net >= 0 ? "pos" : "neg"}" data-count="${net}" data-compact="1">0</div><div class="s">Month to date</div></div>
          <div class="kpi k-gold"><div class="l">VAT owed (KRA)</div><div class="v" data-count="${d.vat_owed}" data-compact="1">0</div><div class="s">Set aside</div></div>
          <a class="kpi k-sky" href="#/dues"><div class="l">Owed by customers ›</div><div class="v" data-count="${d.receivable}" data-compact="1">0</div><div class="s">Unpaid invoices</div></a>
          <div class="kpi k-blue"><div class="l">Orders to invoice</div><div class="v" data-count="${d.unbilled_orders}" data-compact="1">0</div><div class="s">Confirmed, unbilled</div></div>
        </div>
        ${d.pending_approvals ? `<a class="card" href="#/approvals" style="display:flex;align-items:center;gap:12px;margin-top:12px;color:inherit"><span class="chip red">${d.pending_approvals}</span><div style="flex:1;font-weight:650">Waiting for your approval</div><span style="color:var(--muted)">›</span></a>` : ""}
        <div class="sec">Cash by account</div>
        <div class="card"><ul class="list">${d.accounts.map((a) => `<li><div class="main"><div class="t">${esc(a.label)}</div><div class="bar"><i style="width:${Math.max(2, (Math.abs(a.base_balance) / maxBal) * 100).toFixed(1)}%"></i></div></div><div class="r">${money(a.balance, a.currency, { dp: 0 })}${a.currency !== c ? `<div class="m">${money(a.base_balance, c, { dp: 0 })}</div>` : ""}</div></li>`).join("") || '<li class="empty">No bank or cash accounts</li>'}</ul></div>
        <p class="note">Amounts in ${esc(c)} unless shown. Net excludes payroll until salary slips are posted.</p>`;
      countUp(box);
    } catch (e) {
      box.innerHTML = `<div class="card empty"><b>Couldn't load the dashboard</b>${esc(e.message)}</div>`;
    }
  }

  async function loadHomeExpenses() {
    const box = $("#home-more");
    box.innerHTML = `<div class="sec">My recent expenses</div>${skel(2)}`;
    try {
      const rows = await call("my_expenses");
      box.innerHTML = `<div class="sec">My recent expenses</div><div class="card">${expenseList(rows.slice(0, 5))}</div>`;
    } catch (e) { box.innerHTML = ""; }
  }

  // ------------------------------------------------------------------ EXPENSES
  function expenseList(rows) {
    if (!rows || !rows.length) return `<div class="empty"><b>No expenses yet</b>Tap “New expense” and snap the receipt.</div>`;
    return `<ul class="list">${rows.map((r) => `<li><a class="row" href="${docUrl("Purchase Invoice", r.name)}"><div class="main"><div class="t">${esc(r.supplier_name)}</div><div class="m">${esc(r.name)} · ${esc(fmtDate(r.posting_date))}</div></div><div class="r">${money(r.grand_total, r.currency)}<div class="m">${chipFor(r.docstatus == 2 ? "Cancelled" : r.workflow_state || r.status)}</div></div></a></li>`).join("")}</ul>`;
  }
  async function viewExpenses() {
    page("expenses", header("Expenses", "Purchase invoices you raised"), `<a class="btn" href="#/expenses/new" style="margin-bottom:14px">${ICON.camera} New expense</a><div id="exp">${skel(4)}</div>`);
    try {
      const rows = await call("my_expenses");
      $("#exp").innerHTML = `<div class="card">${expenseList(rows)}</div>`;
    } catch (e) { $("#exp").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; }
  }

  async function readFile(file) {
    if (!file) return null;
    if (/^image\//.test(file.type) && !/gif|svg/.test(file.type)) {
      const url = URL.createObjectURL(file);
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
      const max = 1600;
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const cv = document.createElement("canvas");
      cv.width = Math.round(img.naturalWidth * scale); cv.height = Math.round(img.naturalHeight * scale);
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      const data = cv.toDataURL("image/jpeg", 0.75);
      return { name: (file.name || "receipt").replace(/\.[^.]+$/, "") + ".jpg", data, preview: data };
    }
    if (file.size > 6 * 1024 * 1024) throw new Error("That file is over 6 MB. Please take a photo instead.");
    const data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
    return { name: file.name || "receipt.pdf", data, preview: null };
  }
  function photoField(label) {
    return `<label class="photo" data-photo>${ICON.camera}<span>${esc(label || "Snap or upload the receipt")}</span><small>Photo or PDF · optional but recommended</small><input type="file" accept="image/*,application/pdf" capture="environment"></label>`;
  }
  function wirePhoto(root, holder) {
    const box = $("[data-photo]", root);
    const input = $("input", box);
    input.onchange = async () => {
      try {
        const f = await readFile(input.files[0]);
        holder.file = f;
        if (!f) return;
        box.innerHTML = (f.preview ? `<img src="${f.preview}" alt="">` : `${ICON.doc}<span>${esc(f.name)}</span>`) + `<button type="button" class="x" aria-label="Remove">×</button>`;
        $(".x", box).onclick = (e) => { e.preventDefault(); e.stopPropagation(); holder.file = null; box.outerHTML = photoField(); wirePhoto(root, holder); };
      } catch (e) { toast(e.message, "err"); }
    };
  }

  async function viewNewExpense() {
    page("expenses", header("New expense", "Saved as a draft for approval", "expenses"), skel(5));
    let opt;
    try { opt = S.cache.expOpt || (S.cache.expOpt = await call("expense_options")); }
    catch (e) { $("main").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; return; }
    const holder = { file: null };
    $("main").innerHTML = `<form id="f" autocomplete="off">
      ${photoField()}
      <div class="card">
        <div class="field amount"><label>Amount (${esc(opt.currency)})</label><input name="amount" inputmode="decimal" placeholder="0" required></div>
        <label class="toggle"><span>Price includes VAT<small>Turn off if VAT is added on top</small></span><input type="checkbox" name="vat_inclusive" checked></label>
        <div class="field"><label>Supplier</label><input name="supplier" list="sup" placeholder="Start typing…" required>
          <datalist id="sup">${opt.suppliers.map((s) => `<option value="${esc(s.name)}">${s.supplier_name !== s.name ? esc(s.supplier_name) : ""}</option>`).join("")}</datalist>
          <div class="hint">Use “General Supplier” for small cash/M-PESA spends.</div></div>
        <div class="field"><label>What was it for?</label><select name="item_code" required><option value="">Choose…</option>${opt.items.map((i) => `<option value="${esc(i.name)}">${esc(i.item_name || i.name)}</option>`).join("")}</select></div>
        <div class="field"><label>Description</label><textarea name="description" placeholder="e.g. Tea for directors' meeting"></textarea></div>
      </div>
      <div class="card">
        <div class="field"><label>Paid from</label><select name="paid_from"><option value="">Not paid yet (pay later)</option>${opt.accounts.map((a) => `<option value="${esc(a.name)}">${esc(a.account_name)}${a.account_currency !== opt.currency ? " (" + esc(a.account_currency) + ")" : ""}</option>`).join("")}</select></div>
        <div class="row2"><div class="field"><label>Date</label><input type="date" name="posting_date" value="${today()}" max="${today()}"></div>
        <div class="field"><label>Receipt / M-PESA ref</label><input name="bill_no" placeholder="Optional"></div></div>
      </div>
      <button class="btn" type="submit">Save expense</button>
      <p class="note">It's saved as a draft. Managers then approve it in the Approvals tab.</p></form>`;
    wirePhoto($("#f"), holder);
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const d = formData(e.target);
      d.amount = String(d.amount).replace(/[, ]/g, "");
      if (!(Number(d.amount) > 0)) { toast("Enter the amount", "err"); return; }
      if (!opt.suppliers.some((s) => s.name === d.supplier)) { toast("Pick a supplier from the list", "err"); return; }
      if (holder.file) { d.file_name = holder.file.name; d.file_data = holder.file.data; }
      const btn = $("button[type=submit]", e.target);
      try {
        const r = await busy(btn, () => call("create_expense", { data: d }, true));
        S.approvals = null;
        sheet(`${TICK}<h3 class="center">Expense saved</h3><p><b>${esc(r.name)}</b> · ${money(r.grand_total, r.currency)}<br>Status: ${esc(r.state)}. ${can("approve") ? "You can approve it now." : "Your manager will be notified."}</p>
          <div class="btns">${can("approve") ? `<a class="btn green" href="#/approvals" data-close>Go to approvals</a>` : ""}<a class="btn line" href="#/expenses/new" data-again>Add another</a><a class="btn ghost" href="#/expenses" data-close>Done</a></div>`,
          (el, close) => { $$("[data-close],[data-again]", el).forEach((a) => a.addEventListener("click", () => { close(); if (a.hasAttribute("data-again")) setTimeout(viewNewExpense, 0); })); });
      } catch (err) { toast(err.message, "err"); }
    };
  }

  // ------------------------------------------------------------------ APPROVALS
  async function loadApprovals(force) {
    if (!S.approvals || force) S.approvals = await call("approvals");
    return S.approvals;
  }
  async function viewApprovals() {
    page("approvals", header("Approvals", "Documents waiting for your action"), skel(4));
    try {
      const rows = await loadApprovals(true);
      page("approvals", header("Approvals", rows.length ? `${rows.length} waiting for your action` : "Nothing waiting"),
        rows.length ? `<div class="card"><ul class="list">${rows.map((r, i) => `<li><a class="row" href="#/approvals/${i}"><div class="main"><div class="t">${esc(r.title)}</div><div class="m">${esc(r.doctype)} · ${esc(r.name)} · ${esc(r.owner)}</div></div><div class="r">${money(r.amount, r.currency)}<div class="m">${chipFor(r.state)}</div></div></a></li>`).join("")}</ul></div>`
          : `<div class="card empty"><b>All caught up 🎉</b>There's nothing waiting for you.</div>`);
    } catch (e) { $("main").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; }
  }
  async function viewApproval(idx) {
    let rows;
    try { rows = await loadApprovals(); } catch (e) { toast(e.message, "err"); return; }
    const r = rows[Number(idx)];
    if (!r) { location.hash = "#/approvals"; return; }
    const actClass = (a) => /approve/i.test(a) ? "green" : /reject|cancel/i.test(a) ? "red" : /review|return|back/i.test(a) ? "amber" : "";
    const files = r.files.length ? `<div class="card"><h2>Attachments</h2><div class="files">${r.files.map((f) => /\.(jpe?g|png|webp|gif)$/i.test(f.file_url) ? `<a href="${esc(f.file_url)}" target="_blank"><img src="${esc(f.file_url)}" alt=""></a>` : `<a href="${esc(f.file_url)}" target="_blank">${esc(f.file_name)}</a>`).join("")}</div></div>` : "";
    page("approvals", header(r.name, r.doctype, "approvals"), `<div class="card detail">
        ${chipFor(r.state)}<div class="amt">${money(r.amount, r.currency)}</div><div style="font-weight:650;font-size:16px">${esc(r.title)}</div>
        <dl class="kv" style="margin-top:14px"><dt>Date</dt><dd>${esc(fmtDate(r.date))}</dd><dt>Raised by</dt><dd>${esc(r.owner)}</dd></dl>
        ${r.remarks ? `<p style="margin:12px 0 0;color:var(--muted);font-size:14px">${esc(r.remarks)}</p>` : ""}</div>
      ${r.items.length ? `<div class="card"><h2>Items</h2><ul class="list">${r.items.map((it) => `<li><div class="main"><div class="t">${esc(it.item)}</div>${it.description && it.description !== it.item ? `<div class="m">${esc(it.description)}</div>` : ""}</div><div class="r">${money(it.amount)}</div></li>`).join("")}</ul></div>` : ""}
      ${files}
      <div class="btns ${r.actions.length === 3 ? "three" : r.actions.length === 2 ? "two" : ""}">${r.actions.map((a) => `<button class="btn ${actClass(a)}" data-act="${esc(a)}">${esc(a)}</button>`).join("")}</div>
      <a class="btn line" style="margin-top:10px" href="${docUrl(r.doctype, r.name)}">Open in ERPNext</a>`);
    $$("[data-act]").forEach((b) => b.onclick = async () => {
      const a = b.dataset.act;
      const ok = await confirmSheet(a + "?", `${a} ${r.doctype} ${r.name} (${money(r.amount, r.currency)}) from ${r.title}.${/approve/i.test(a) ? " This posts it to the books." : ""}`, a, actClass(a));
      if (!ok) return;
      try {
        const res = await busy(b, () => call("apply_action", { doctype: r.doctype, name: r.name, action: a }, true));
        if (res.delivery_note || res.delivery_error) approvedToast(res); else toast(`${r.name}: ${res.state}`, "ok");
        S.approvals = null;
        location.hash = "#/approvals";
      } catch (e) { toast(e.message, "err"); }
    });
  }

  // ------------------------------------------------------------------ HR
  function getPosition() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition((p) => resolve(p.coords), () => resolve(null), { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 });
    });
  }
  async function viewHR() {
    page("hr", header("Me", S.boot.employee ? S.boot.employee.employee_name : ""), skel(4));
    let d;
    try { d = await call("hr_home"); } catch (e) { $("main").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; return; }
    S.cache.hr = d;
    const next = d.last_log && d.last_log.log_type === "IN" && String(d.last_log.time).slice(0, 10) === today() ? "OUT" : "IN";
    const c = d.currency;
    const slipFmt = d.slip_format ? "&format=" + encodeURIComponent(d.slip_format) : "";
    $("main").innerHTML = `
      <div class="card clock"><div class="time" id="clk">${fmtTime(new Date().toISOString())}</div><div class="d">${esc(new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" }))}</div>
        <button class="punch ${next === "OUT" ? "out" : ""}" id="punch">${ICON.clock.replace("<svg", '<svg style="width:34px;height:34px"')}<span>Check ${next === "IN" ? "in" : "out"}</span><small>${next === "OUT" ? "You're checked in" : "Start your day"}</small></button>
        <div class="logs">${d.today_logs.map((l) => `<span class="chip ${l.log_type === "IN" ? "green" : "red"}">${esc(l.log_type)} ${esc(fmtTime(l.time))}</span>`).join("") || '<span class="chip">No check-ins today</span>'}</div></div>

      <div class="card"><h2>Leave balance <a href="#/hr/leave">Apply</a></h2>${d.balances.length ? `<ul class="list">${d.balances.map((b) => `<li><div class="main"><div class="t">${esc(b.leave_type)}</div><div class="bar"><i style="width:${b.total ? Math.min(100, (b.remaining / b.total) * 100).toFixed(0) : 0}%;background:var(--green)"></i></div><div class="m">${b.taken} taken${b.pending ? " · " + b.pending + " pending" : ""} of ${b.total}</div></div><div class="r">${b.remaining}<div class="m">days left</div></div></li>`).join("")}</ul>` : `<div class="empty">No leave allocated yet</div>`}</div>

      ${d.leaves.length ? `<div class="card"><h2>My leave requests</h2><ul class="list">${d.leaves.map((l) => `<li><div class="main"><div class="t">${esc(l.leave_type)}</div><div class="m">${esc(fmtDate(l.from_date))} – ${esc(fmtDate(l.to_date))} · ${esc(l.total_leave_days)} day(s)</div></div><div class="r">${chipFor(l.docstatus == 2 ? "Cancelled" : l.status)}</div></li>`).join("")}</ul></div>` : ""}

      <div class="card"><h2>Payslips</h2>${d.salary_slips.length ? `<ul class="list">${d.salary_slips.map((s) => `<li><a class="row" target="_blank" href="/api/method/frappe.utils.print_format.download_pdf?doctype=Salary%20Slip&name=${encodeURIComponent(s.name)}${slipFmt}"><div class="main"><div class="t">${esc(new Date(s.start_date + "T00:00:00").toLocaleDateString("en-GB", { month: "long", year: "numeric" }))}</div><div class="m">Gross ${money(s.gross_pay, "", { dp: 0 })} · tap for PDF</div></div><div class="r">${money(s.net_pay, s.currency || c, { dp: 0 })}<div class="m">net</div></div></a></li>`).join("")}</ul>` : `<div class="empty">Payslips appear here once payroll is posted.</div>`}</div>

      <div class="card"><h2>Salary advances <a href="#/hr/advance">Request</a></h2>${d.advances.length ? `<ul class="list">${d.advances.map((a) => `<li><div class="main"><div class="t">${money(a.advance_amount, a.currency || c)}</div><div class="m">${esc(fmtDate(a.posting_date))} · ${esc(a.purpose)}</div></div><div class="r">${chipFor(a.status)}</div></li>`).join("")}</ul>` : `<div class="empty">No advance requests</div>`}</div>`;
    const tick = setInterval(() => { const el = $("#clk"); if (!el) return clearInterval(tick); el.textContent = fmtTime(new Date().toISOString()); }, 15000);
    $("#punch").onclick = async (e) => {
      const btn = e.currentTarget;
      const ok = await confirmSheet(`Check ${next === "IN" ? "in" : "out"} now?`, `Time: ${fmtTime(new Date().toISOString())}. Your location is recorded if you allow it.`, `Check ${next === "IN" ? "in" : "out"}`, next === "OUT" ? "red" : "");
      if (!ok) return;
      try {
        btn.disabled = true;
        const pos = await getPosition();
        const r = await call("checkin", { log_type: next, latitude: pos ? pos.latitude : "", longitude: pos ? pos.longitude : "" }, true);
        toast(`Checked ${r.log_type === "IN" ? "in" : "out"} at ${fmtTime(r.time)}`, "ok");
        viewHR();
      } catch (err) { btn.disabled = false; toast(err.message, "err"); }
    };
  }
  async function viewLeave() {
    page("hr", header("Apply for leave", "Goes to your leave approver", "hr"), skel(3));
    let d = S.cache.hr;
    try { if (!d) d = S.cache.hr = await call("hr_home"); } catch (e) { $("main").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; return; }
    const bal = Object.fromEntries(d.balances.map((b) => [b.leave_type, b.remaining]));
    $("main").innerHTML = `<form id="f" class="card">
      <div class="field"><label>Leave type</label><select name="leave_type" required><option value="">Choose…</option>${d.leave_types.map((t) => `<option value="${esc(t)}">${esc(t)}${bal[t] != null ? ` — ${bal[t]} days left` : ""}</option>`).join("")}</select></div>
      <div class="row2"><div class="field"><label>From</label><input type="date" name="from_date" value="${today()}" required></div><div class="field"><label>To</label><input type="date" name="to_date" value="${today()}" required></div></div>
      <label class="toggle"><span>Half day<small>For a single half day</small></span><input type="checkbox" name="half_day"></label>
      <div class="field"><label>Reason</label><textarea name="reason" placeholder="Optional"></textarea></div>
      <button class="btn" type="submit">Send request</button></form>`;
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const v = formData(e.target);
      if (v.to_date < v.from_date) { toast("'To' date is before 'From' date", "err"); return; }
      try {
        const r = await busy($("button[type=submit]", e.target), () => call("apply_leave", { data: v }, true));
        S.cache.hr = null;
        toast(`Leave request ${r.name} sent`, "ok");
        location.hash = "#/hr";
      } catch (err) { toast(err.message, "err"); }
    };
  }
  async function viewAdvance() {
    page("hr", header("Salary advance", "Recovered from your salary", "hr"), `<form id="f" class="card">
      <div class="field amount"><label>Amount (${esc(S.boot.currency)})</label><input name="amount" inputmode="decimal" placeholder="0" required></div>
      <div class="field"><label>Reason</label><textarea name="purpose" placeholder="e.g. School fees" required></textarea></div>
      <button class="btn" type="submit">Send request</button>
      <p class="note">Your request is saved as a draft for the directors to approve and pay. It is deducted from your salary.</p></form>`);
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const v = formData(e.target);
      v.amount = String(v.amount).replace(/[, ]/g, "");
      if (!(Number(v.amount) > 0)) { toast("Enter the amount", "err"); return; }
      try {
        const r = await busy($("button[type=submit]", e.target), () => call("request_advance", v, true));
        S.cache.hr = null;
        toast(`Advance request ${r.name} sent`, "ok");
        location.hash = "#/hr";
      } catch (err) { toast(err.message, "err"); }
    };
  }

  // ------------------------------------------------------------------ SALES
  async function viewSales() {
    page("sales", header("Sales", "Customers, orders and receipts"), skel(5));
    let d;
    try { d = S.cache.sales = await call("sales_home"); } catch (e) { $("main").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; return; }
    const owed = d.customers.filter((c) => c.outstanding > 0).reduce((s, c) => s + c.outstanding, 0);
    const render = (q) => {
      const ql = (q || "").toLowerCase();
      const rows = d.customers.filter((c) => !ql || (c.customer_name || c.name).toLowerCase().includes(ql)).sort((a, b) => b.outstanding - a.outstanding || String(a.customer_name).localeCompare(b.customer_name));
      $("#cl").innerHTML = rows.length ? `<ul class="list">${rows.slice(0, 80).map((c) => `<li><a class="row" href="#/sales/c/${encodeURIComponent(c.name)}"><span class="avatar" style="background:var(--blue-l);color:var(--blue);width:36px;height:36px;font-size:13px">${esc(initials(c.customer_name))}</span><div class="main"><div class="t">${esc(c.customer_name)}</div><div class="m">${esc(c.default_currency || "")}</div></div><div class="r">${c.outstanding ? `<span class="neg">${money(c.outstanding, "", { dp: 0 })}</span><div class="m">owed</div>` : '<span style="color:var(--muted)">›</span>'}</div></a></li>`).join("")}</ul>` : `<div class="empty">No customer matches “${esc(q)}”</div>`;
    };
    $("main").innerHTML = `<div class="quick" style="margin-bottom:12px">${[[can("pos"), "#/pos", "Point of sale", IC2.till], [can("invoice"), "#/sell/invoice", "Invoice", ICON.receipt], [can("delivery"), "#/sell/delivery", "Delivery note", IC2.truck], [1, "#/sell/Quotation", "Quotation", ICON.doc], [1, "#/sell/Sales%20Order", "Sales order", ICON.cart], [1, "#/sales/pay", "Receipt", ICON.cash]].filter((x) => x[0]).map(([, h, l, ic]) => `<a href="${h}"><span class="ic">${ic}</span>${l}</a>`).join("")}</div>
      ${owed ? `<div class="kpis" style="margin-bottom:12px"><a class="kpi big" href="#/dues"><div class="l">Owed by customers</div><div class="v">${money(owed, S.boot.currency, { dp: 0 })}</div><div class="s">${d.customers.filter((c) => c.outstanding > 0).length} customers with unpaid invoices · see ageing ›</div></a></div>` : ""}
      <div class="search">${ICON.search}<input id="q" type="search" placeholder="Search ${d.customers.length} customers"></div>
      <div class="card" id="cl"></div>
      ${d.recent.length ? `<div class="sec">Recent quotations &amp; orders</div><div class="card"><ul class="list">${d.recent.map((r) => `<li><a class="row" href="#/sales/doc/${encodeURIComponent(r.doctype)}/${encodeURIComponent(r.name)}"><div class="main"><div class="t">${esc(r.party)}</div><div class="m">${esc(r.doctype)} · ${esc(r.name)} · ${esc(fmtDate(r.transaction_date))}</div></div><div class="r">${money(r.grand_total, r.currency, { dp: 0 })}<div class="m">${chipFor(r.docstatus == 0 ? "Draft" : r.status)}</div></div></a></li>`).join("")}</ul></div>` : ""}`;
    render("");
    $("#q").oninput = (e) => render(e.target.value);
  }
  async function viewCustomer(name) {
    page("sales", header(name, "Customer", "sales"), skel(4));
    let c;
    try { c = await call("customer_detail", { customer: name }); } catch (e) { $("main").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; return; }
    const enc = encodeURIComponent(c.name);
    $("main").innerHTML = `<div class="kpis" style="margin-bottom:12px"><div class="kpi big"><div class="l">Owed by ${esc(c.customer_name)}</div><div class="v">${money(c.outstanding, c.currency, { dp: 0 })}</div><div class="s">${c.unallocated ? money(c.unallocated, c.currency, { dp: 0 }) + " received in advance (not yet matched)" : c.tax_id ? "KRA PIN " + esc(c.tax_id) : "No KRA PIN on file"}</div></div></div>
      <div class="btns three" style="margin-bottom:12px"><a class="btn sm" href="#/sell/${can("invoice") ? "invoice" : "Quotation"}/${enc}">${can("invoice") ? "Invoice" : "Quote"}</a><a class="btn sm" href="#/sell/Sales%20Order/${enc}">Order</a><a class="btn sm green" href="#/sales/pay/${enc}">Receipt</a></div><div class="btns two" style="margin-bottom:12px"><a class="btn sm line" href="#/dues/${enc}">Dues &amp; ageing</a>${can("crm") ? `<a class="btn sm line" href="#/crm/p/Customer/${enc}">Visits &amp; deals</a>` : `<a class="btn sm line" href="#/sell/Quotation/${enc}">Quote</a>`}</div>
      <div class="card"><h2>Invoices</h2>${c.invoices.length ? `<ul class="list">${c.invoices.map((i) => `<li><a class="row" href="#/sales/doc/Sales%20Invoice/${encodeURIComponent(i.name)}"><div class="main"><div class="t">${esc(i.name)}</div><div class="m">${esc(fmtDate(i.posting_date))} · due ${esc(fmtDate(i.due_date))}</div></div><div class="r">${money(i.grand_total, i.currency, { dp: 0 })}<div class="m">${i.outstanding_amount > 0 ? `<span class="chip ${i.due_date < today() ? "red" : "amber"}">${money(i.outstanding_amount, "", { dp: 0 })} due</span>` : chipFor("Paid")}</div></div></a></li>`).join("")}</ul>` : `<div class="empty">No invoices yet</div>`}</div>
      ${c.orders.length ? `<div class="card"><h2>Sales orders</h2><ul class="list">${c.orders.map((o) => `<li><a class="row" href="#/sales/doc/Sales%20Order/${encodeURIComponent(o.name)}"><div class="main"><div class="t">${esc(o.name)}</div><div class="m">${esc(fmtDate(o.transaction_date))} · ${Math.round(o.per_billed || 0)}% invoiced</div></div><div class="r">${money(o.grand_total, o.currency, { dp: 0 })}<div class="m">${chipFor(o.status)}</div></div></a></li>`).join("")}</ul></div>` : ""}
      <div class="card"><h2>Payments received</h2>${c.payments.length ? `<ul class="list">${c.payments.map((p) => `<li><a class="row" href="${docUrl("Payment Entry", p.name)}"><div class="main"><div class="t">${esc(p.name)}</div><div class="m">${esc(fmtDate(p.posting_date))}${p.reference_no ? " · " + esc(p.reference_no) : ""}</div></div><div class="r">${money(p.paid_amount, p.currency, { dp: 0 })}<div class="m">${chipFor(p.docstatus == 0 ? "Draft" : p.docstatus == 2 ? "Cancelled" : "Submitted")}</div></div></a></li>`).join("")}</ul>` : `<div class="empty">No payments yet</div>`}</div>`;
  }
  async function salesOptions() { return S.cache.salesOpt || (S.cache.salesOpt = await call("sales_options")); }
  async function customersList() { return (S.cache.sales || (S.cache.sales = await call("sales_home"))).customers; }

  async function viewPayment(customer) {
    page("sales", header("Record a receipt", "Saved as a draft payment entry", customer ? "sales/c/" + encodeURIComponent(customer) : "sales"), skel(4));
    let opt, customers, detail = null;
    try {
      [opt, customers] = await Promise.all([salesOptions(), customersList()]);
      if (customer) detail = await call("customer_detail", { customer });
    } catch (e) { $("main").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; return; }
    const holder = { file: null };
    const invOpts = (d) => d && d.invoices.filter((i) => i.outstanding_amount > 0).map((i) => `<option value="${esc(i.name)}" data-out="${i.outstanding_amount}">${esc(i.name)} — ${money(i.outstanding_amount, i.currency, { dp: 0 })} due</option>`).join("");
    $("main").innerHTML = `<form id="f" autocomplete="off">
      ${photoField("Photo of the cheque or slip")}
      <div class="card">
        <div class="field"><label>Customer</label><input name="customer" list="cust" value="${esc(customer || "")}" placeholder="Start typing…" required><datalist id="cust">${customers.map((c) => `<option value="${esc(c.name)}">`).join("")}</datalist></div>
        <div class="field"><label>Against invoice</label><select name="invoice" id="inv"><option value="">Advance / not matched to an invoice</option>${invOpts(detail) || ""}</select></div>
        <div class="field amount"><label>Amount (${esc(opt.currency)})</label><input name="amount" inputmode="decimal" placeholder="0" required></div>
      </div>
      <div class="card">
        <div class="field"><label>Received into</label><select name="paid_to" required>${opt.accounts.filter((a) => a.account_currency === opt.currency).map((a) => `<option value="${esc(a.name)}"${a.name === opt.default_account ? " selected" : ""}>${esc(a.account_name)}</option>`).join("")}</select></div>
        <div class="row2"><div class="field"><label>Cheque / ref no.</label><input name="reference_no" placeholder="e.g. 028436"></div><div class="field"><label>Date</label><input type="date" name="posting_date" value="${today()}"></div></div>
        <div class="field"><label>Remarks</label><textarea name="remarks" placeholder="e.g. Against implementation down payment"></textarea></div>
      </div>
      <button class="btn green" type="submit">Save receipt</button>
      <p class="note">Saved as a draft. Submit it in ERPNext once the money has cleared.</p></form>`;
    wirePhoto($("#f"), holder);
    const custIn = $("[name=customer]");
    custIn.onchange = async () => {
      if (!customers.some((c) => c.name === custIn.value)) return;
      try { detail = await call("customer_detail", { customer: custIn.value }); $("#inv").innerHTML = `<option value="">Advance / not matched to an invoice</option>${invOpts(detail) || ""}`; } catch (e) { /* ignore */ }
    };
    $("#inv").onchange = (e) => { const o = e.target.selectedOptions[0]; if (o && o.dataset.out && !$("[name=amount]").value) $("[name=amount]").value = o.dataset.out; };
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const v = formData(e.target);
      v.amount = String(v.amount).replace(/[, ]/g, "");
      if (!customers.some((c) => c.name === v.customer)) { toast("Pick a customer from the list", "err"); return; }
      if (!(Number(v.amount) > 0)) { toast("Enter the amount", "err"); return; }
      v.reference_date = v.posting_date;
      if (holder.file) { v.file_name = holder.file.name; v.file_data = holder.file.data; }
      try {
        const r = await busy($("button[type=submit]", e.target), () => call("record_payment", { data: v }, true));
        S.cache.sales = null;
        sheet(`${TICK}<h3 class="center">Receipt saved</h3><p><b>${esc(r.name)}</b> · ${money(v.amount, opt.currency)} from ${esc(v.customer)}${Number(r.unallocated_amount) > 0 ? `<br>${money(r.unallocated_amount, opt.currency)} recorded as an advance.` : ""}</p>
          <div class="btns"><a class="btn" href="${docUrl("Payment Entry", r.name)}">Open in ERPNext</a><a class="btn line" href="#/sales/c/${encodeURIComponent(v.customer)}" data-close>Back to customer</a></div>`,
          (el, close) => $$("[data-close]", el).forEach((a) => a.addEventListener("click", close)));
      } catch (err) { toast(err.message, "err"); }
    };
  }


  // ------------------------------------------------------------------ JAWHAR AI ASSISTANT
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const GEM = I('<path d="M6 3h12l4 6-10 12L2 9z"/><path d="M2 9h20M12 21 8 9l4-6 4 6-4 12"/>');
  const SPARK = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9z"/><path d="M19 14l.9 2.6 2.6.9-2.6.9L19 21l-.9-2.6-2.6-.9 2.6-.9z" opacity=".8"/></svg>`;
  S.ai = { messages: [], busy: false, image: null, open: false };

  function aiName() { return (S.boot && S.boot.ai && S.boot.ai.name) || "Jawhar"; }
  function aiAvailable() { const a = S.boot && S.boot.ai; return !!(a && (a.enabled || a.setup)); }

  function mdLite(text) {
    let h = esc(text || "");
    h = h.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");
    const lines = h.split(/\n/);
    let out = "", inList = false;
    lines.forEach((ln) => {
      const m = ln.match(/^\s*(?:[-•*]|\d+\.)\s+(.*)$/);
      if (m) { if (!inList) { out += "<ul>"; inList = true; } out += `<li>${m[1]}</li>`; }
      else { if (inList) { out += "</ul>"; inList = false; } out += ln.trim() ? `<p>${ln}</p>` : ""; }
    });
    if (inList) out += "</ul>";
    return out;
  }

  function suggestions() {
    const s = [];
    if (can("dashboard")) s.push("How much cash do we have across all accounts?", "What did we spend this month?");
    if (can("approve")) s.push("What's waiting for my approval?");
    if (can("expenses")) s.push("Record KES 500 transport paid from petty cash");
    if (can("hr")) s.push("How many leave days do I have left?", "Check me in");
    if (can("sales")) s.push("Who owes us money?");
    return s.slice(0, 5);
  }

  function mountFab() {
    if (!aiAvailable() || $(".ai-fab")) return;
    const b = document.createElement("button");
    b.className = "ai-fab";
    b.setAttribute("aria-label", "Ask " + aiName());
    b.innerHTML = `<span class="ring"></span><span class="ring r2"></span>${SPARK}`;
    b.onclick = () => { buzz(10); openAssistant(); };
    document.body.appendChild(b);
  }

  function openAssistant(prefill) {
    if ($(".ai")) return;
    S.ai.open = true;
    const panel = document.createElement("div");
    panel.className = "ai";
    panel.innerHTML = `
      <div class="ai-head">
        <span class="ai-av">${SPARK}</span>
        <div style="flex:1;min-width:0"><b>${esc(aiName())}</b><small>Aqiq Pulse assistant · ${S.boot.ai.enabled ? "online" : "not set up"}</small></div>
        <button class="ai-x" data-new title="New chat">${I('<path d="M12 5v14M5 12h14"/>')}</button>
        <button class="ai-x" data-close aria-label="Close">${I('<path d="M6 6l12 12M18 6 6 18"/>')}</button>
      </div>
      <div class="ai-body" id="ai-body"></div>
      <div class="ai-photo" id="ai-photo" hidden></div>
      <form class="ai-bar" id="ai-form" autocomplete="off">
        <label class="ai-btn" title="Attach receipt photo">${ICON.camera}<input type="file" accept="image/*" capture="environment" hidden id="ai-file"></label>
        <textarea id="ai-in" rows="1" placeholder="Message ${esc(aiName())}…"></textarea>
        ${SR ? `<button type="button" class="ai-btn" id="ai-mic" title="Speak">${I('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>')}</button>` : ""}
        <button type="submit" class="ai-send" id="ai-send" aria-label="Send">${I('<path d="M5 12h14M13 6l6 6-6 6"/>')}</button>
      </form>`;
    document.body.appendChild(panel);
    document.body.classList.add("ai-open");
    const close = () => {
      S.ai.open = false;
      panel.classList.add("closing");
      document.body.classList.remove("ai-open");
      setTimeout(() => panel.remove(), 260);
      if (rec) try { rec.stop(); } catch (e) { /* ignore */ }
    };
    $("[data-close]", panel).onclick = close;
    $("[data-new]", panel).onclick = () => { S.ai.messages = []; S.ai.image = null; renderAI(); };
    const input = $("#ai-in", panel);
    const grow = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 120) + "px"; };
    input.addEventListener("input", grow);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#ai-form").requestSubmit(); } });
    $("#ai-file", panel).onchange = async (e) => {
      try {
        const f = await readFile(e.target.files[0]);
        if (!f || !f.preview) { toast("Please choose a photo", "err"); return; }
        S.ai.image = f.data;
        const box = $("#ai-photo");
        box.hidden = false;
        box.innerHTML = `<img src="${f.preview}" alt=""><span>Receipt photo attached</span><button type="button" aria-label="Remove">×</button>`;
        $("button", box).onclick = () => { S.ai.image = null; box.hidden = true; box.innerHTML = ""; };
        if (!input.value) input.value = "Record this receipt as an expense";
        grow(); input.focus();
      } catch (err) { toast(err.message, "err"); }
    };
    let rec = null;
    const mic = $("#ai-mic", panel);
    if (mic) mic.onclick = () => {
      if (rec) { rec.stop(); return; }
      rec = new SR();
      rec.lang = (navigator.language || "en-KE");
      rec.interimResults = true;
      rec.continuous = false;
      const base = input.value ? input.value + " " : "";
      mic.classList.add("live"); buzz(12);
      rec.onresult = (ev) => {
        let t = "";
        for (let i = 0; i < ev.results.length; i++) t += ev.results[i][0].transcript;
        input.value = base + t; grow();
        if (ev.results[ev.results.length - 1].isFinal) setTimeout(() => { if (input.value.trim()) $("#ai-form").requestSubmit(); }, 350);
      };
      rec.onerror = (ev) => { if (ev.error === "not-allowed") toast("Allow microphone access to talk to " + aiName(), "err"); };
      rec.onend = () => { mic.classList.remove("live"); rec = null; };
      try { rec.start(); } catch (e) { mic.classList.remove("live"); rec = null; }
    };
    $("#ai-form", panel).onsubmit = (e) => { e.preventDefault(); sendAI(input.value); input.value = ""; grow(); };
    renderAI();
    if (prefill) { input.value = prefill; grow(); }
    setTimeout(() => input.focus(), 300);
  }

  function renderAI() {
    const body = $("#ai-body");
    if (!body) return;
    const first = String(S.boot.full_name || "").split(" ")[0];
    if (!S.ai.messages.length) {
      body.innerHTML = `<div class="ai-hello"><span class="ai-gem">${SPARK}</span><h3>Hi ${esc(first)}, I'm ${esc(aiName())}</h3>
        <p>Ask me about your business, or tell me what to record. You can type, speak, or snap a receipt. I'll always ask before saving anything.</p>
        ${S.boot.ai.enabled ? `<div class="ai-chips">${suggestions().map((s) => `<button type="button" class="ai-chip">${esc(s)}</button>`).join("")}</div>` :
          `<div class="card" style="text-align:left;font-size:13.5px"><b>Not switched on yet.</b> An administrator adds the Claude API key on the server:<br><code>bench --site &lt;site&gt; set-config anthropic_api_key "sk-ant-…"</code></div>`}</div>`;
      $$(".ai-chip", body).forEach((c) => c.onclick = () => sendAI(c.textContent));
      return;
    }
    body.innerHTML = S.ai.messages.map((m, i) => {
      if (m.role === "user") return `<div class="msg me">${m.image ? `<img src="${m.image}" alt="">` : ""}${mdLite(m.content)}</div>`;
      let html = `<div class="msg bot"><span class="ai-av sm">${SPARK}</span><div class="bubble">${mdLite(m.content)}`;
      if (m.pending) {
        const p = m.pending;
        html += `<div class="ai-card ${p.state || ""}"><div class="t">${esc(p.title)}</div><dl>${p.lines.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
          ${p.state ? `<div class="st">${p.state === "done" ? "✓ Confirmed" : p.state === "cancelled" ? "Cancelled" : "Expired"}</div>` :
          `<div class="btns two"><button class="btn line sm" data-cancel="${i}">Cancel</button><button class="btn green sm" data-ok="${i}">Confirm</button></div>`}</div>`;
      }
      if (m.doc) html += `<a class="ai-doc" href="${esc(m.doc.url)}">${ICON.doc}<span>Open ${esc(m.doc.name)}</span></a>`;
      return html + "</div></div>";
    }).join("") + (S.ai.busy ? `<div class="msg bot"><span class="ai-av sm">${SPARK}</span><div class="bubble typing"><i></i><i></i><i></i></div></div>` : "");
    $$("[data-ok]", body).forEach((b) => b.onclick = () => confirmAI(Number(b.dataset.ok), true, b));
    $$("[data-cancel]", body).forEach((b) => b.onclick = () => confirmAI(Number(b.dataset.cancel), false, b));
    requestAnimationFrame(() => body.scrollTo({ top: body.scrollHeight, behavior: REDUCED ? "auto" : "smooth" }));
  }

  async function sendAI(text) {
    text = String(text || "").trim();
    if (!text || S.ai.busy) return;
    const image = S.ai.image;
    S.ai.image = null;
    const ph = $("#ai-photo"); if (ph) { ph.hidden = true; ph.innerHTML = ""; }
    S.ai.messages.push({ role: "user", content: text, image: image || null });
    S.ai.busy = true; renderAI(); buzz(6);
    const history = S.ai.messages.map((m) => ({ role: m.role, content: m.content }));
    try {
      const r = await call("ai.chat", { messages: history, image: image || "" }, true);
      S.ai.messages.push({ role: "assistant", content: r.reply || "", pending: r.pending || null });
      if (r.pending) buzz([8, 30, 8]);
    } catch (e) {
      S.ai.messages.push({ role: "assistant", content: "Sorry — " + e.message });
    } finally { S.ai.busy = false; renderAI(); }
  }

  async function confirmAI(idx, approve, btn) {
    const m = S.ai.messages[idx];
    if (!m || !m.pending || m.pending.state) return;
    try {
      const r = await busy(btn, () => call("ai.confirm", { token: m.pending.token, approve: approve ? 1 : 0 }, true));
      m.pending.state = r.ok ? "done" : approve ? "expired" : "cancelled";
      S.ai.messages.push({ role: "assistant", content: r.reply, doc: r.doc || null });
      if (r.ok) { buzz([10, 40, 10]); S.approvals = null; S.cache = {}; }
    } catch (e) {
      m.pending.state = "expired";
      S.ai.messages.push({ role: "assistant", content: "That didn't go through: " + e.message });
    }
    renderAI();
  }


  // ------------------------------------------------------------------ BIOMETRIC LOCK (fingerprint / Face ID)
  const B64 = {
    enc(buf) { const b = new Uint8Array(buf); let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); },
    dec(str) { const s = String(str).replace(/-/g, "+").replace(/_/g, "/"); const bin = atob(s + "===".slice((s.length + 3) % 4)); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out.buffer; },
  };
  const FP = I('<path d="M12 11v3a8 8 0 0 1-1.5 4.6"/><path d="M8.5 7.5A5 5 0 0 1 17 11v1.5a12 12 0 0 1-.8 4.2"/><path d="M5.3 9.8A7.5 7.5 0 0 1 19.5 11v1"/><path d="M9 11a3 3 0 0 1 6 0v2a10 10 0 0 1-2 6"/><path d="M6 14.5a14 14 0 0 0 1.3 4.5"/><path d="M3.5 7.5A10.5 10.5 0 0 1 12 3a10.5 10.5 0 0 1 8.5 4.3"/>');
  async function bioSupported() {
    try { return !!(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); } catch (e) { return false; }
  }
  function thisPhoneEnrolled(devs) {
    let id = null; try { id = localStorage.getItem("aqiq_bio_cred"); } catch (e) { /* ignore */ }
    return !!id && (devs || []).some((d) => d.credential_id === id);
  }
  function bioNeeded() { const b = S.boot && S.boot.bio; return !!(b && b.required && !b.unlocked); }

  function askPassword(title, text) {
    return new Promise((resolve) => {
      sheet(`<h3>${esc(title)}</h3><p>${esc(text)}</p><form id="pw"><div class="field"><input type="password" name="pw" autocomplete="current-password" placeholder="Your ERPNext password" required></div>
        <div class="btns two"><button type="button" class="btn line" data-no>Cancel</button><button class="btn" type="submit">Continue</button></div></form>`,
        (el, close) => {
          const f = $("#pw", el); setTimeout(() => $("input", f).focus(), 250);
          $("[data-no]", el).onclick = () => { close(); resolve(null); };
          f.onsubmit = (e) => { e.preventDefault(); const v = $("input", f).value; close(); resolve(v); };
        });
    });
  }

  async function enrollThisPhone() {
    if (!(await bioSupported())) { toast("This phone doesn't support fingerprint / Face ID unlock in the browser.", "err"); return false; }
    const pw = await askPassword("Set up fingerprint / Face ID", "Confirm your ERPNext password once to link this phone.");
    if (!pw) return false;
    try {
      const o = await call("bio.register_options", {}, true);
      const cred = await navigator.credentials.create({ publicKey: {
        challenge: B64.dec(o.challenge), rp: o.rp,
        user: { id: B64.dec(o.user.id), name: o.user.name, displayName: o.user.displayName },
        pubKeyCredParams: o.pubKeyCredParams, authenticatorSelection: o.authenticatorSelection,
        excludeCredentials: (o.excludeCredentials || []).map((c) => ({ type: "public-key", id: B64.dec(c.id) })),
        timeout: o.timeout, attestation: o.attestation,
      } });
      const r = cred.response;
      const pk = r.getPublicKey ? r.getPublicKey() : null;
      if (!pk) throw new Error("This browser is too old for fingerprint unlock. Please update it.");
      await call("bio.register", { password: pw, credential: {
        id: cred.id, clientDataJSON: B64.enc(r.clientDataJSON), publicKey: B64.enc(pk), alg: r.getPublicKeyAlgorithm(),
      } }, true);
      try { localStorage.setItem("aqiq_bio_cred", cred.id); localStorage.setItem("aqiq_bio_user", S.boot.user); } catch (e) { /* ignore */ }
      S.boot.bio = await call("bio.status");
      buzz([10, 40, 10]);
      toast("Fingerprint / Face ID lock is on for this phone", "ok");
      return true;
    } catch (e) {
      toast(e.name === "NotAllowedError" ? "Cancelled" : e.name === "InvalidStateError" ? "This phone is already set up" : e.message, "err");
      return false;
    }
  }

  async function unlockNow() {
    const msg = $("#lock-msg");
    try {
      const o = await call("bio.auth_options", {}, true);
      if (!o.enrolled) { if (msg) msg.textContent = "Set up fingerprint / Face ID on this phone to continue."; return false; }
      const a = await navigator.credentials.get({ publicKey: {
        challenge: B64.dec(o.challenge), rpId: o.rpId, userVerification: "required", timeout: o.timeout,
        allowCredentials: o.allowCredentials.map((c) => ({ type: "public-key", id: B64.dec(c.id) })),
      } });
      const r = a.response;
      await call("bio.verify", { assertion: {
        id: a.id, clientDataJSON: B64.enc(r.clientDataJSON), authenticatorData: B64.enc(r.authenticatorData), signature: B64.enc(r.signature),
      } }, true);
      S.boot.bio.unlocked = true;
      S.lastActive = Date.now();
      try { localStorage.setItem("aqiq_bio_cred", a.id); localStorage.setItem("aqiq_bio_user", S.boot.user); } catch (e) { /* ignore */ }
      buzz([8, 30, 8]);
      return true;
    } catch (e) {
      if (msg) msg.textContent = e.name === "NotAllowedError" ? "Not recognised or cancelled. Tap to try again, or set up this phone." : e.message;
      buzz([30, 50, 30]);
      return false;
    }
  }

  function showLock(onUnlock) {
    if ($(".lock")) return;
    if (S.boot && S.boot.bio) S.boot.bio.unlocked = false;
    const b = S.boot || {};
    const policyNoDevice = b.bio && b.bio.policy && !(b.bio.devices || []).length;
    const el = document.createElement("div");
    el.className = "lock";
    el.innerHTML = `<div class="lock-stripes"></div>
      <div class="lock-in">${pulseMark("lock-mark")}
        <div class="lock-hello">${esc(greeting())}, ${esc(String(b.full_name || "").split(" ")[0])}</div><div class="orn" style="width:240px"><i></i></div>
        <button class="lock-fp" id="lock-go" aria-label="Unlock">${FP}</button>
        <div class="lock-title">${policyNoDevice ? "Set up fingerprint / Face ID" : "Unlock Aqiq Pulse"}</div>
        <div class="lock-msg" id="lock-msg">${policyNoDevice ? "Your company requires biometric unlock. It takes a few seconds." : "Use your fingerprint or face to continue."}</div>
        <div class="lock-links"><button id="lock-enrol">${policyNoDevice ? "Set up now" : "Set up this phone"}</button><span>·</span><button id="lock-out">Log out</button></div>
      </div>`;
    document.body.appendChild(el);
    document.body.classList.add("locked");
    const done = () => {
      el.classList.add("opening");
      document.body.classList.remove("locked");
      setTimeout(() => el.remove(), 450);
      if (onUnlock) onUnlock(); else route();
    };
    const go = async () => {
      const btn = $("#lock-go"); btn.classList.add("scan");
      const ok = await unlockNow();
      btn.classList.remove("scan");
      if (ok) { btn.classList.add("ok"); setTimeout(done, 380); }
    };
    $("#lock-go").onclick = go;
    $("#lock-enrol").onclick = async () => { if (await enrollThisPhone()) done(); };
    $("#lock-out").onclick = async () => { try { await fetch("/api/method/logout", { credentials: "same-origin" }); } catch (e) { /* ignore */ } location.href = "/m"; };
    if (!policyNoDevice) setTimeout(go, 450);
  }

  async function bioSettingsHtml() {
    const b = S.boot.bio || { devices: [] };
    const supported = await bioSupported();
    const devs = b.devices || [];
    return `<div class="bio-box"><div class="bio-h">${FP}<div><b>Fingerprint / Face ID lock</b><small>${devs.length ? `On · asks again after ${b.idle_minutes || 10} min idle` : b.policy ? "Required by your company" : "Off"}</small></div></div>
      ${devs.map((d) => `<div class="bio-dev"><span>${esc(d.device_name)}<small>Added ${esc(d.added)}${d.last_used ? " · last used " + esc(String(d.last_used).slice(0, 16)) : ""}</small></span><button data-rm="${esc(d.name)}">Remove</button></div>`).join("")}
      ${!supported ? `<p class="note" style="margin:6px 0 0">This phone or browser doesn't support biometric unlock.</p>` : thisPhoneEnrolled(devs) ? `<p class="note" style="margin:6px 0 0">✓ This phone is set up.</p>` : `<button class="btn ghost sm" data-enrol>${devs.length ? "Add this phone" : "Turn on for this phone"}</button>`}</div>`;
  }

  function refreshBadges() {
    const n = S.approvals ? S.approvals.length : 0;
    const t = $(".tabs");
    if (t) {
      const on = $(".tabs a.on");
      t.outerHTML = tabs(on ? on.getAttribute("href").slice(2) : "home");
    }
    $$('.quick a[href="#/approvals"]').forEach((a) => {
      const old = $(".badge", a);
      if (old) old.remove();
      if (n) a.insertAdjacentHTML("beforeend", `<span class="badge">${n}</span>`);
    });
  }

  // ==================================================================== SHARED: pickers, cart, location
  const IC2 = {
    grid: I('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
    pin: I('<path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>'),
    people: I('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 5a3.5 3.5 0 0 1 0 6.6M18 14.4a6.5 6.5 0 0 1 3.5 5.6"/>'),
    till: I('<rect x="3" y="10" width="18" height="10" rx="2"/><path d="M7 10V4h10v6M10 7h4M7 14h.01M11 14h.01M15 14h2M7 17h10"/>'),
    truck: I('<path d="M2 6h12v10H2zM14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="18" r="2"/>'),
    dues: I('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/><path d="M4 4l2 2M20 4l-2 2"/>'),
    phone: I('<path d="M5 3h4l2 5-2.5 1.5a11 11 0 0 0 6 6L16 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 5a2 2 0 0 1 2-2z"/>'),
    chat: I('<path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"/>'),
    mail: I('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>'),
    scan: I('<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M8 8v8M12 8v8M16 8v8"/>'),
    plus: I('<path d="M12 5v14M5 12h14"/>'),
    print: I('<path d="M7 8V3h10v5M7 17H4v-7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7h-3"/><rect x="7" y="14" width="10" height="7"/>'),
  };
  const mapUrl = (lat, lng) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(lat + "," + lng)}`;
  const enc = encodeURIComponent;
  const failCard = (e) => { const m = $("main"); if (m) m.innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; };
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const num = (v) => Number(String(v == null ? "" : v).replace(/,/g, "")) || 0;
  const metres = (m) => m == null ? "" : m < 1000 ? m + " m" : (m / 1000).toFixed(m < 10000 ? 1 : 0) + " km";

  // Search-and-tap list in a bottom sheet. rows: [{id,title,sub,right}]
  function pickSheet(title, rows, onPick, extra) {
    sheet(`<h3>${esc(title)}</h3><div class="search">${ICON.search}<input type="search" data-q placeholder="Search ${rows.length}"></div>${extra || ""}<div class="picklist" data-l></div>`, (el, close) => {
      const draw = (q) => {
        const ql = (q || "").toLowerCase();
        const hit = rows.filter((r) => !ql || (r.title + " " + r.id + " " + (r.find || "")).toLowerCase().includes(ql)).slice(0, 60);
        $("[data-l]", el).innerHTML = hit.length ? hit.map((r) => `<button type="button" data-id="${esc(r.id)}"><span><b>${esc(r.title)}</b>${r.sub ? `<small>${esc(r.sub)}</small>` : ""}</span>${r.right ? `<em>${esc(r.right)}</em>` : ""}</button>`).join("") : `<div class="empty">Nothing matches</div>`;
        $$("[data-id]", el).forEach((b) => b.onclick = () => { close(); onPick(rows.find((r) => r.id === b.dataset.id)); });
      };
      draw("");
      $("[data-q]", el).oninput = (e) => draw(e.target.value);
      const x = $("[data-extra]", el); if (x) x.addEventListener("click", close);
    });
  }
  const itemRows = (items, cur) => items.map((i) => ({ id: i.name, title: i.item_name || i.name, sub: i.stock == null ? "Service" : `${i.stock} in stock`, right: i.rate ? money(i.rate, cur) : "", find: (i.barcodes || []).join(" "), item: i }));

  // Editable lines with quantity steppers. lines: [{item_code,item_name,qty,rate,stock}]
  function cartHtml(lines, cur, editRate) {
    return lines.length ? lines.map((l, i) => `<div class="cl-row" data-i="${i}"><div class="cl-top"><b>${esc(l.item_name)}</b><button type="button" class="cl-x" data-del aria-label="Remove">×</button></div>
      <div class="cl-bot"><span class="step"><button type="button" data-dec aria-label="Less">−</button><input data-qty inputmode="decimal" value="${esc(l.qty)}" aria-label="Quantity"><button type="button" data-inc aria-label="More">+</button></span>
      ${editRate ? `<label class="rate">@ <input data-rate inputmode="decimal" value="${esc(l.rate || "")}" placeholder="Price" aria-label="Price"></label>` : `<span class="rate">@ ${money(l.rate)}</span>`}<strong data-amt>${money(l.qty * l.rate, cur)}</strong></div>
      ${l.stock != null && l.qty > l.stock ? `<div class="cl-warn">Only ${l.stock} in stock</div>` : ""}</div>`).join("") : `<div class="empty">No items yet</div>`;
  }
  function wireCart(box, lines, cur, editRate, changed) {
    const draw = () => { box.innerHTML = cartHtml(lines, cur, editRate); wire(); changed(); };
    const wire = () => $$(".cl-row", box).forEach((row) => {
      const i = Number(row.dataset.i), l = lines[i];
      $("[data-del]", row).onclick = () => { lines.splice(i, 1); draw(); };
      $("[data-inc]", row).onclick = () => { l.qty = r2(l.qty + 1); buzz(5); draw(); };
      $("[data-dec]", row).onclick = () => { l.qty = r2(l.qty - 1); if (l.qty <= 0) lines.splice(i, 1); draw(); };
      $("[data-qty]", row).onchange = (e) => { l.qty = r2(num(e.target.value)); if (l.qty <= 0) lines.splice(i, 1); draw(); };
      const rt = $("[data-rate]", row); if (rt) rt.onchange = (e) => { l.rate = r2(num(e.target.value)); draw(); };
    });
    draw();
    return draw;
  }
  function addLine(lines, item, qty) {
    const l = lines.find((x) => x.item_code === item.name);
    if (l) l.qty = r2(l.qty + (qty || 1)); else lines.push({ item_code: item.name, item_name: item.item_name || item.name, qty: qty || 1, rate: item.rate || 0, stock: item.stock });
  }

  async function needPosition(btn) {
    const go = async () => { const p = await getPosition(); if (!p) throw new Error("Your location is needed. Allow location for Aqiq Pulse in the phone's settings, then try again."); return p; };
    return btn ? busy(btn, go) : go();
  }

  // Barcode by camera, where the phone's browser supports it
  const canScan = "BarcodeDetector" in window && navigator.mediaDevices;
  function scanSheet(onCode) {
    sheet(`<h3>Scan a barcode</h3><video class="scanv" playsinline muted></video><p class="note">Hold the barcode inside the picture.</p>`, async (el, close) => {
      const v = $("video", el); let stream = null, live = true;
      const stop = () => { live = false; if (stream) stream.getTracks().forEach((t) => t.stop()); };
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        v.srcObject = stream; await v.play();
        const det = new window.BarcodeDetector();
        while (live && el.isConnected) {
          const hits = await det.detect(v).catch(() => []);
          if (hits.length) { stop(); close(); buzz(20); onCode(hits[0].rawValue); return; }
          await new Promise((r) => setTimeout(r, 200));
        }
      } catch (e) { close(); toast("The camera couldn't be opened. Search by name instead.", "err"); }
      stop();
    });
  }

  // ==================================================================== MORE: every module in one place
  function viewMore() {
    const sec = (t, items) => { const on = items.filter((x) => x[0]); return on.length ? `<div class="sec">${t}</div><div class="quick">${on.map(([, h, l, ic]) => `<a href="${h}"><span class="ic">${ic}</span>${esc(l)}</a>`).join("")}</div>` : ""; };
    page("more", header("All features", "Everything you can use"),
      sec("Sell", [[can("pos"), "#/pos", "Point of sale", IC2.till], [can("invoice"), "#/sell/invoice", "Invoice", ICON.receipt], [can("delivery"), "#/sell/delivery", "Delivery note", IC2.truck], [can("sales"), "#/sell/Quotation", "Quotation", ICON.doc], [can("sales"), "#/sell/Sales%20Order", "Sales order", ICON.cart], [can("sales"), "#/sales/pay", "Record receipt", ICON.cash]])
      + sec("Customers", [[can("crm"), "#/crm", "CRM", IC2.people], [can("crm"), "#/crm/visit", "Visit check-in", IC2.pin], [can("crm"), "#/crm/new-lead", "New lead", IC2.plus], [can("sales"), "#/dues", "Dues & ageing", IC2.dues], [can("sales"), "#/sales", "Customers", ICON.user], [can("team"), "#/crm/team", "Team visits", IC2.pin]])
      + sec("Spend and approve", [[can("expenses"), "#/expenses/new", "New expense", ICON.camera], [can("expenses"), "#/expenses", "My expenses", ICON.receipt], [can("approve") || can("expenses"), "#/approvals", "Approvals", ICON.check]])
      + sec("Me", [[can("hr"), "#/hr", "Check in / out", ICON.clock], [can("hr"), "#/hr/leave", "Apply leave", ICON.plane], [can("hr"), "#/hr/advance", "Salary advance", ICON.hand]]));
  }

  // ==================================================================== DUES AND AGEING
  const BUCKETS = [["current", "Not due", "b0"], ["d30", "1–30 days", "b1"], ["d60", "31–60", "b2"], ["d90", "61–90", "b3"], ["over", "Over 90", "b4"]];
  function ageBar(t) {
    const sum = BUCKETS.reduce((s, [k]) => s + (t[k] || 0), 0);
    return sum ? `<div class="agebar" role="img" aria-label="Ageing">${BUCKETS.map(([k, , c]) => t[k] ? `<i class="${c}" style="flex:${(t[k] / sum).toFixed(4)}"></i>` : "").join("")}</div>` : "";
  }
  const ageLegend = (t) => `<ul class="ages">${BUCKETS.map(([k, l, c]) => `<li><i class="${c}"></i><span>${l}</span><b>${money(t[k], "", { dp: 0 })}</b></li>`).join("")}</ul>`;
  async function viewDues() {
    page("sales", header("Dues & ageing", "What customers owe, by due date", "sales"), skel(5));
    let d; try { d = await call("dues.summary"); } catch (e) { return failCard(e); }
    const t = d.total;
    $("main").innerHTML = `<div class="kpis"><div class="kpi big"><div class="l">Total owed</div><div class="v">${money(t.due, d.currency, { dp: 0 })}</div><div class="s">${money(t.overdue, d.currency, { dp: 0 })} is overdue${t.advance ? ` · ${money(t.advance, "", { dp: 0 })} held in advance` : ""}</div></div></div>
      <div class="card" style="margin-top:12px"><h2>Ageing</h2>${ageBar(t)}${ageLegend(t)}</div>
      <div class="seg" id="flt"><button class="on" data-f="overdue">Overdue</button><button data-f="all">Everyone</button></div>
      <div class="search">${ICON.search}<input id="q" type="search" placeholder="Search customers"></div><div class="card" id="dl"></div>`;
    let f = "overdue", q = "";
    const draw = () => {
      const rows = d.customers.filter((c) => (f === "all" ? c.due > 0 || c.advance > 0 : c.overdue > 0) && (!q || c.customer_name.toLowerCase().includes(q)));
      $("#dl").innerHTML = rows.length ? `<ul class="list">${rows.slice(0, 150).map((c) => `<li><a class="row" href="#/dues/${enc(c.name)}"><div class="main"><div class="t">${esc(c.customer_name)}</div>${ageBar(c)}<div class="m">${c.overdue ? `${c.days} days late · ${money(c.overdue, "", { dp: 0 })} overdue` : c.due ? "Nothing overdue" : `${money(c.advance, "", { dp: 0 })} in advance`}</div></div><div class="r">${money(c.due, "", { dp: 0 })}<div class="m">owed</div></div></a></li>`).join("")}</ul>`
        : `<div class="empty"><b>${f === "overdue" && !q ? "Nobody is overdue" : "No customers here"}</b></div>`;
    };
    $$("#flt button").forEach((b) => b.onclick = () => { f = b.dataset.f; $$("#flt button").forEach((x) => x.classList.toggle("on", x === b)); draw(); });
    $("#q").oninput = (e) => { q = e.target.value.toLowerCase(); draw(); };
    draw();
  }
  async function viewDue(name) {
    page("sales", header(name, "Dues & ageing", "dues"), skel(5));
    let d; try { d = await call("dues.customer", { name }); } catch (e) { return failCard(e); }
    const t = d.total, open = d.lines.filter((l) => l.outstanding > 0), late = open.filter((l) => l.days > 0);
    const list = (late.length ? late : open).slice(0, 12).map((l) => `• ${l.name}: ${money(l.outstanding, d.currency)}${l.days > 0 ? `, ${l.days} day${l.days > 1 ? "s" : ""} overdue` : `, due ${fmtDate(l.due_date)}`}`).join("\n");
    const text = `Dear ${d.customer_name},\n\nThis is a friendly reminder from ${d.company}. ${late.length ? "The following is now overdue" : "The following is outstanding on your account"}:\n\n${list}\n\nTotal ${late.length ? "overdue" : "outstanding"}: ${money(late.length ? t.overdue : t.due, d.currency)}\n\nIf you have already paid, please send us the reference. Thank you.`;
    const over = d.credit_limit && t.net > d.credit_limit;
    $("main").innerHTML = `<div class="kpis"><div class="kpi big"><div class="l">Owes</div><div class="v">${money(t.due, d.currency, { dp: 0 })}</div><div class="s">${t.overdue ? money(t.overdue, d.currency, { dp: 0 }) + " overdue" : "Nothing overdue"}${t.advance ? ` · ${money(t.advance, "", { dp: 0 })} paid in advance` : ""}</div></div></div>
      ${over ? `<div class="card warnc"><b>Over the credit limit</b> of ${money(d.credit_limit, d.currency, { dp: 0 })}</div>` : ""}
      <div class="card" style="margin-top:12px"><h2>Ageing</h2>${ageBar(t)}${ageLegend(t)}</div>
      ${open.length ? `<div class="card"><h2>Remind the customer</h2><div class="btns two">${d.whatsapp ? `<a class="btn green sm" target="_blank" data-ch="WhatsApp" href="https://wa.me/${d.whatsapp}?text=${enc(text)}">${IC2.chat} WhatsApp</a>` : `<button class="btn green sm" data-share>${IC2.chat} Share message</button>`}${d.email ? `<a class="btn line sm" target="_blank" data-ch="Email" href="mailto:${esc(d.email)}?subject=${enc("Payment reminder from " + d.company)}&body=${enc(text)}">${IC2.mail} Email</a>` : d.phone ? `<a class="btn line sm" href="tel:${esc(d.phone)}">${IC2.phone} Call</a>` : ""}</div><p class="note">You can read and change the message before you send it.</p></div>` : ""}
      <a class="btn" style="margin-bottom:12px" href="#/sales/pay/${enc(d.name)}">${ICON.cash} Record a receipt</a>
      <div class="card"><h2>Open items</h2>${d.lines.length ? `<ul class="list">${d.lines.map((l) => { const inside = `<div class="main"><div class="t">${esc(l.name)}</div><div class="m">${esc(l.doctype === "Sales Invoice" ? "" : l.doctype + " · ")}${esc(fmtDate(l.date))}${l.outstanding > 0 && l.due_date ? " · due " + esc(fmtDate(l.due_date)) : ""}</div></div><div class="r">${money(l.outstanding)}<div class="m">${l.outstanding < 0 ? `<span class="chip green">Advance</span>` : l.days ? `<span class="chip ${l.days > 60 ? "red" : "amber"}">${l.days} days late</span>` : `<span class="chip blue">Not due</span>`}</div></div>`;
        return l.doctype === "Sales Invoice" ? `<li><a class="row" href="#/sales/doc/Sales%20Invoice/${enc(l.name)}">${inside}</a></li>` : `<li>${inside}</li>`; }).join("")}</ul>` : `<div class="empty">Nothing outstanding</div>`}</div>`;
    $$("[data-ch]").forEach((a) => a.addEventListener("click", () => call("dues.log_reminder", { name: d.name, channel: a.dataset.ch }, true).catch(() => {})));
    const sh = $("[data-share]"); if (sh) sh.onclick = async () => {
      try { if (navigator.share) await navigator.share({ text }); else { await navigator.clipboard.writeText(text); toast("Message copied", "ok"); } call("dues.log_reminder", { name: d.name, channel: "Share" }, true).catch(() => {}); } catch (e) { /* cancelled */ }
    };
  }

  // ==================================================================== SELL: quotation, order, invoice, delivery note
  async function sellOptions() { return S.cache.sell || (S.cache.sell = await call("selling.options")); }
  async function viewSell(kind, customer, opp) {
    const T = { Quotation: "New quotation", "Sales Order": "New sales order", invoice: "New invoice", delivery: "New delivery note" };
    if (!T[kind]) return (location.hash = "#/sales");
    page("sales", header(T[kind], opp ? "From the opportunity" : "Saved as a draft for approval", opp ? "crm/opp/" + enc(opp) : customer ? "sales/c/" + enc(customer) : "sales"), skel(4));
    let o, od = null; try { [o, od] = await Promise.all([sellOptions(), opp ? call("crm.opportunity", { name: opp }) : null]); } catch (e) { return failCard(e); }
    const cur = o.currency, lines = [], find = (c) => o.items.find((i) => i.name === c);
    if (od) od.items.forEach((i) => { const it = find(i.item_code); if (it) { addLine(lines, it, i.qty); lines[lines.length - 1].rate = i.rate || it.rate; } });
    let cust = opp ? { id: od.party, title: od.title } : customer ? { id: customer, title: (o.customers.find((c) => c.name === customer) || {}).customer_name || customer } : null;
    let mode = kind === "invoice" && o.can.delivery ? "invoice" : kind;
    const wh = o.warehouses.length ? `<div class="field" id="whf" hidden><label>Goods leave from</label><select id="wh">${o.warehouses.map((w) => `<option ${w === o.default_warehouse ? "selected" : ""}>${esc(w)}</option>`).join("")}</select></div>` : "";
    $("main").innerHTML = `${kind === "invoice" && o.can.delivery ? `<div class="seg" id="md"><button class="on" data-m="invoice">Invoice only</button><button data-m="invoice_delivery">Invoice + delivery</button></div>` : ""}
      <button type="button" class="pickbtn" id="cu" ${opp ? "disabled" : ""}><small>Customer</small><b>Choose a customer</b></button>
      <div class="card"><h2>Items <button type="button" class="linkbtn" id="add">+ Add item</button></h2><div id="cart"></div></div>
      <div class="card">${wh}${kind === "invoice" ? `<div class="row2"><div class="field"><label>Due date</label><input type="date" id="due" min="${today()}"></div><div class="field"><label>Customer's PO no.</label><input id="po"></div></div>` : ""}${kind === "Sales Order" ? `<div class="field"><label>Delivery date</label><input type="date" id="dd" value="${today()}"></div>` : ""}<div class="field" style="margin:0"><label>Notes</label><textarea id="nt" placeholder="Optional"></textarea></div></div>
      <div class="total"><span>Total before VAT</span><b id="tot"></b></div><button class="btn" id="save">Save ${esc(kind === "invoice" ? "invoice" : kind === "delivery" ? "delivery note" : kind.toLowerCase())}</button>
      ${kind === "invoice" ? `<p class="note" id="mn">Due date left blank follows the customer's payment terms.</p>` : ""}`;
    const showCust = () => { $("#cu b").textContent = cust ? cust.title : "Choose a customer"; $("#cu").classList.toggle("set", !!cust); };
    const showWh = () => { const w = $("#whf"); if (w) w.hidden = !(mode === "delivery" || mode === "invoice_delivery"); };
    showCust(); showWh();
    $("#cu").onclick = () => pickSheet("Customer", o.customers.map((c) => ({ id: c.name, title: c.customer_name })), (r) => { cust = r; showCust(); });
    $$("#md button").forEach((b) => b.onclick = () => { mode = b.dataset.m; $$("#md button").forEach((x) => x.classList.toggle("on", x === b)); showWh(); $("#mn").textContent = mode === "invoice" ? "Due date left blank follows the customer's payment terms." : "When a manager approves the invoice, the linked delivery note is made and the stock goes out."; });
    const draw = wireCart($("#cart"), lines, cur, true, () => { $("#tot").textContent = money(lines.reduce((s, l) => s + l.qty * l.rate, 0), cur); });
    $("#add").onclick = () => pickSheet("Add item", itemRows(o.items, cur), (r) => { addLine(lines, r.item); draw(); });
    $("#save").onclick = async (e) => {
      if (!cust) return toast("Choose a customer", "err");
      if (!lines.length) return toast("Add at least one item", "err");
      if (kind !== "delivery" && lines.some((l) => !l.rate)) return toast("Enter a price for every item", "err");
      const items = lines.map((l) => ({ item_code: l.item_code, qty: l.qty, rate: l.rate }));
      const v = (id) => ($(id) ? $(id).value : "");
      try {
        const r = await busy(e.currentTarget, () => opp ? call("crm.quote_opportunity", { name: opp, items: JSON.stringify(items) }, true)
          : kind === "Quotation" || kind === "Sales Order" ? call("create_sales_doc", { data: { doctype: kind, customer: cust.id, delivery_date: v("#dd"), notes: v("#nt"), items } }, true)
            : call("selling.create", { data: { kind: mode, customer: cust.id, warehouse: v("#wh"), due_date: v("#due"), po_no: v("#po"), notes: v("#nt"), items } }, true));
        S.cache.sales = null; S.approvals = null;
        toast(`${r.name} saved as a draft`, "ok");
        location.replace("#/sales/doc/" + enc(r.doctype || kind) + "/" + enc(r.name));
      } catch (err) { toast(err.message, "err"); }
    };
  }
  async function viewSalesDoc(doctype, name) {
    page("sales", header(name, doctype, "sales"), skel(4));
    let d; try { d = await call("selling.document", { doctype, name }); } catch (e) { return failCard(e); }
    const dateLbl = { Quotation: "Valid until", "Sales Order": "Deliver by", "Sales Invoice": "Due" }[doctype];
    $("main").innerHTML = `<div class="card">${chipFor(d.status)}<div class="amount-xl">${money(d.grand_total, d.currency)}</div><b>${esc(d.customer_name)}</b>
        <dl class="kv" style="margin-top:12px"><dt>Date</dt><dd>${esc(fmtDate(d.date))}</dd>${dateLbl && d.due_date ? `<dt>${dateLbl}</dt><dd>${esc(fmtDate(d.due_date))}</dd>` : ""}<dt>Before VAT</dt><dd>${money(d.net_total)}</dd><dt>VAT and taxes</dt><dd>${money(d.taxes)}</dd>${doctype === "Sales Invoice" && d.docstatus === 1 ? `<dt>Still owed</dt><dd>${money(d.outstanding, d.currency)}</dd>` : ""}<dt>Made by</dt><dd>${esc(d.owner)}</dd></dl>
        ${d.docstatus === 0 ? `<p class="note">Waiting for a manager to approve.${d.deliver ? " The delivery note will be made then." : ""}</p>` : ""}</div>
      ${d.can_approve ? `<button class="btn green" id="ap" style="margin-bottom:10px">Approve</button>` : ""}
      ${d.next.map(([t, l], i) => `<button class="btn ${i ? "line" : ""}" data-next="${esc(t)}" style="margin-bottom:10px">${esc(l)}</button>`).join("")}
      ${doctype === "Sales Invoice" && d.docstatus === 1 && d.outstanding > 0 ? `<a class="btn line" style="margin-bottom:10px" href="#/sales/pay/${enc(d.customer)}">${ICON.cash} Record a receipt</a>` : ""}
      <div class="card"><h2>Items</h2><ul class="list">${d.items.map((i) => `<li><div class="main"><div class="t">${esc(i.item)}</div><div class="m">${i.qty} ${esc(i.uom || "")} × ${money(i.rate)}</div></div><div class="r">${money(i.amount)}</div></li>`).join("")}</ul></div>
      ${d.payments.length ? `<div class="card"><h2>Paid by</h2><ul class="list">${d.payments.map((p) => `<li><div class="main"><div class="t">${esc(p.mode)}</div>${p.reference ? `<div class="m">${esc(p.reference)}</div>` : ""}</div><div class="r">${money(p.amount)}</div></li>`).join("")}</ul></div>` : ""}
      <div class="btns two"><a class="btn line sm" target="_blank" href="/api/method/frappe.utils.print_format.download_pdf?doctype=${enc(doctype)}&name=${enc(name)}">${ICON.doc} PDF</a>${d.is_lead ? "" : `<a class="btn line sm" href="#/sales/c/${enc(d.customer)}">Customer</a>`}</div>`;
    const ap = $("#ap");
    if (ap) ap.onclick = async () => {
      if (!await confirmSheet("Approve?", `${doctype} ${name}, ${money(d.grand_total, d.currency)} for ${d.customer_name}.${doctype === "Sales Invoice" ? " This posts it to the books." : doctype === "Delivery Note" ? " This takes the goods out of stock." : ""}`, "Approve", "green")) return;
      try { const r = await busy(ap, () => call("selling.approve", { doctype, name }, true)); S.approvals = null; approvedToast(r); viewSalesDoc(doctype, name); } catch (e) { toast(e.message, "err"); }
    };
    $$("[data-next]").forEach((b) => b.onclick = async () => {
      try { const r = await busy(b, () => call("selling.make_next", { doctype, name, target: b.dataset.next }, true)); S.approvals = null; toast(`${r.name} saved as a draft`, "ok"); location.hash = "#/sales/doc/" + enc(r.doctype) + "/" + enc(r.name); } catch (e) { toast(e.message, "err"); }
    });
  }
  function approvedToast(r) {
    if (r.delivery_error) sheet(`<h3>Invoice approved, goods not delivered</h3><p>${esc(r.name)} is posted. The delivery note couldn't be made:</p><p><b>${esc(r.delivery_error)}</b></p><p>When that's sorted, open the invoice and tap “Make delivery note”.</p><div class="btns"><button class="btn" data-ok>OK</button></div>`, (el, close) => { $("[data-ok]", el).onclick = close; });
    else toast(r.delivery_note ? `Approved. ${r.delivery_note} ${r.delivered ? "delivered" : "saved as a draft"}` : `${r.name} approved`, "ok");
  }

  // ==================================================================== CRM
  async function crmOptions() { return S.cache.crmOpt || (S.cache.crmOpt = await call("crm.form_options")); }
  const visitLine = (v, who) => `<li><div class="main"><div class="t">${esc(who ? v.user_name : v.party_name)}</div><div class="m">${esc(fmtTime(v.check_in))}${v.check_out ? "–" + esc(fmtTime(v.check_out)) + " · " + v.minutes + " min" : " · still there"}${v.outcome ? " · " + esc(v.outcome) : ""}</div>${v.notes ? `<div class="m">${esc(v.notes)}</div>` : ""}</div><div class="r"><a class="pinl" target="_blank" href="${mapUrl(v.latitude, v.longitude)}">${IC2.pin} Map</a>${v.distance != null ? `<div class="m ${v.distance > 500 ? "neg" : ""}">${metres(v.distance)} from pin</div>` : ""}</div></li>`;
  async function viewCRM() {
    page("crm", header("CRM", "From first meeting to invoice"), skel(5));
    let d; try { d = await call("crm.home"); } catch (e) { return failCard(e); }
    const max = Math.max(1, ...d.stages.map(([, , s]) => s.count));
    const v = d.open_visit;
    $("main").innerHTML = `${v ? `<div class="card visit-on"><small>You're at</small><b>${esc(v.party_name)}</b><span>Since ${esc(fmtTime(v.check_in))}</span><a class="btn" href="#/crm/out">Check out</a></div>` : `<div class="btns two" style="margin-bottom:12px"><a class="btn" href="#/crm/visit">${IC2.pin} Check in</a><a class="btn line" href="#/crm/new-lead">+ New lead</a></div>`}
      <div class="card"><h2>Pipeline</h2><div class="funnel">${d.stages.map(([k, l, s]) => `<a href="#/crm/stage/${k}"><span>${esc(l)}</span><i><u style="width:${Math.max(s.count ? 6 : 0, (s.count / max) * 100).toFixed(0)}%"></u></i><b>${s.count}</b><em>${s.amount ? money(s.amount, "", { compact: true, dp: 0 }) : ""}</em></a>`).join("")}</div></div>
      ${d.tasks.length ? `<div class="card"><h2>Follow-ups</h2><ul class="list">${d.tasks.map((t) => `<li><button class="tickb" data-task="${esc(t.name)}" aria-label="Done"></button><a class="main plain" href="${t.reference_type === "Opportunity" ? "#/crm/opp/" + enc(t.reference_name) : "#/crm/p/" + t.reference_type + "/" + enc(t.reference_name)}"><div class="t">${esc(t.description)}</div><div class="m ${t.late ? "neg" : ""}">${t.date ? esc(fmtDate(t.date)) : ""}${t.late ? " · late" : ""}</div></a></li>`).join("")}</ul></div>` : ""}
      <div class="card"><h2>My visits today ${d.is_manager ? `<a href="#/crm/team">Team</a>` : ""}</h2>${d.my_visits.length ? `<ul class="list">${d.my_visits.map((x) => visitLine(x)).join("")}</ul>` : `<div class="empty">No visits yet today</div>`}</div>`;
    $$("[data-task]").forEach((b) => b.onclick = async () => { try { await call("crm.close_task", { name: b.dataset.task }, true); b.closest("li").remove(); toast("Done", "ok"); } catch (e) { toast(e.message, "err"); } });
  }
  async function viewStage(stage) {
    const T = { leads: "Leads", opportunities: "Opportunities", quotations: "Quotations", orders: "Orders" };
    page("crm", header(T[stage] || "CRM", "Open", "crm"), skel(5));
    let d; try { d = await call("crm.pipeline", { stage }); } catch (e) { return failCard(e); }
    const href = (r) => r.doctype === "Lead" ? "#/crm/p/Lead/" + enc(r.name) : r.doctype === "Opportunity" ? "#/crm/opp/" + enc(r.name) : "#/sales/doc/" + enc(r.doctype) + "/" + enc(r.name);
    $("main").innerHTML = `${stage === "leads" ? `<a class="btn" style="margin-bottom:12px" href="#/crm/new-lead">+ New lead</a>` : ""}<div class="search">${ICON.search}<input id="q" type="search" placeholder="Search ${d.rows.length}"></div><div class="card" id="pl"></div>`;
    const draw = (q) => { const rows = d.rows.filter((r) => !q || (r.title + r.name).toLowerCase().includes(q)); $("#pl").innerHTML = rows.length ? `<ul class="list">${rows.slice(0, 150).map((r) => `<li><a class="row" href="${href(r)}"><div class="main"><div class="t">${esc(r.title)}</div><div class="m">${esc(r.sub || "")}${r.date ? " · " + esc(fmtDate(r.date)) : ""}</div></div><div class="r">${r.amount ? money(r.amount, r.currency, { dp: 0 }) : ""}<div class="m">${chipFor(r.status)}</div></div></a></li>`).join("")}</ul>` : `<div class="empty"><b>Nothing here yet</b></div>`; };
    draw(""); $("#q").oninput = (e) => draw(e.target.value.toLowerCase());
  }
  async function viewNewLead() {
    page("crm", header("New lead", "Someone who may buy", "crm"), skel(4));
    let o; try { o = await crmOptions(); } catch (e) { return failCard(e); }
    const sel = (n, l, a) => a.length ? `<div class="field"><label>${l}</label><select name="${n}"><option value=""></option>${a.map((x) => `<option>${esc(x)}</option>`).join("")}</select></div>` : "";
    $("main").innerHTML = `<form id="f" autocomplete="off"><div class="card"><div class="field"><label>Company</label><input name="company_name" placeholder="Business name"></div><div class="field"><label>Person</label><input name="lead_name" placeholder="Who you met"></div>
      <div class="field"><label>Mobile</label><input name="mobile_no" type="tel" inputmode="tel" placeholder="0712 345 678"></div><div class="field"><label>Email</label><input name="email_id" type="email" inputmode="email"></div><div class="row2"><div class="field"><label>Town</label><input name="city"></div>${sel("source", "Heard from", o.sources)}</div><div class="field" style="margin:0"><label>What do they need?</label><textarea name="notes"></textarea></div></div>
      <label class="toggle card"><span>I'm at their place now<small>Saves this location as their pin on the map</small></span><input type="checkbox" name="here"></label><button class="btn" type="submit">Save lead</button></form>`;
    $("#f").onsubmit = async (e) => {
      e.preventDefault(); const v = formData(e.target), btn = $("button[type=submit]", e.target);
      if (!v.lead_name && !v.company_name) return toast("Enter the company or the person", "err");
      try {
        if (v.here) { const p = await needPosition(btn); Object.assign(v, { latitude: p.latitude, longitude: p.longitude, accuracy: p.accuracy }); }
        const r = await busy(btn, () => call("crm.create_lead", { data: v }, true)); toast("Lead saved", "ok"); location.replace("#/crm/p/Lead/" + enc(r.name));
      } catch (err) { toast(err.message, "err"); }
    };
  }
  async function viewParty(type, name) {
    page("crm", header(name, type, type === "Lead" ? "crm/stage/leads" : "crm"), skel(5));
    let d; try { d = await call("crm.party", { party_type: type, name }); } catch (e) { return failCard(e); }
    $(".top h1").textContent = d.title;
    const act = [d.phone && `<a href="tel:${esc(d.phone)}">${IC2.phone}Call</a>`, d.whatsapp && `<a target="_blank" href="https://wa.me/${d.whatsapp}">${IC2.chat}WhatsApp</a>`, d.email && `<a target="_blank" href="mailto:${esc(d.email)}">${IC2.mail}Email</a>`, d.place && `<a target="_blank" href="https://www.google.com/maps/dir/?api=1&destination=${enc(d.place.latitude + "," + d.place.longitude)}">${IC2.pin}Directions</a>`].filter(Boolean);
    $("main").innerHTML = `<div class="card"><b class="big">${esc(d.title)}</b><div class="m2">${[d.contact, d.phone, d.city || d.territory].filter(Boolean).map(esc).join(" · ")}</div>${d.status ? chipFor(d.status) : ""}${act.length ? `<div class="acts">${act.join("")}</div>` : ""}</div>
      <div class="btns two" style="margin-bottom:12px"><a class="btn" href="#/crm/visit/${type}/${enc(name)}">${IC2.pin} Check in</a><a class="btn line" href="#/crm/new-opp/${type}/${enc(name)}">+ Opportunity</a></div>
      ${d.customer ? `<a class="card linkc" href="#/sales/c/${enc(d.customer)}">Now a customer: <b>${esc(d.customer)}</b> ›</a>` : d.can_convert ? `<button class="btn line" id="conv" style="margin-bottom:12px">Make this a customer</button>` : ""}
      ${d.notes.length ? `<div class="card"><h2>Notes</h2>${d.notes.map((n) => `<p class="noteline">${esc(n)}</p>`).join("")}</div>` : ""}
      <div class="card"><h2>Opportunities</h2>${d.opportunities.length ? `<ul class="list">${d.opportunities.map((o) => `<li><a class="row" href="#/crm/opp/${enc(o.name)}"><div class="main"><div class="t">${o.amount ? money(o.amount, o.currency, { dp: 0 }) : esc(o.name)}</div><div class="m">${esc(o.sales_stage || "")}${o.expected_closing ? " · closing " + esc(fmtDate(o.expected_closing)) : ""}</div></div><div class="r">${chipFor(o.status)}</div></a></li>`).join("")}</ul>` : `<div class="empty">None yet</div>`}</div>
      ${d.quotations.length ? `<div class="card"><h2>Quotations</h2><ul class="list">${d.quotations.map((q) => `<li><a class="row" href="#/sales/doc/Quotation/${enc(q.name)}"><div class="main"><div class="t">${esc(q.name)}</div><div class="m">${esc(fmtDate(q.transaction_date))}</div></div><div class="r">${money(q.amount, q.currency, { dp: 0 })}<div class="m">${chipFor(q.status)}</div></div></a></li>`).join("")}</ul></div>` : ""}
      <div class="card"><h2>Visits</h2>${d.visits.length ? `<ul class="list">${d.visits.map((v) => `<li class="vd">${esc(fmtDate(v.check_in))}</li>` + visitLine(v, true)).join("")}</ul>` : `<div class="empty">No visits yet</div>`}</div>
      <button class="btn line sm" id="pin">${IC2.pin} ${d.place ? "Move their pin to where I am" : "Pin their location here"}</button>`;
    const cv = $("#conv"); if (cv) cv.onclick = async () => { try { const r = await busy(cv, () => call("crm.lead_to_customer", { name }, true)); S.cache.sell = S.cache.sales = null; toast("Customer created", "ok"); location.hash = "#/sales/c/" + enc(r.name); } catch (e) { toast(e.message, "err"); } };
    $("#pin").onclick = async (e) => { const b = e.currentTarget; if (d.place && !await confirmSheet("Move the pin?", `${d.title}'s pin will move to where you are standing now.`, "Move it")) return; try { const p = await needPosition(b); await call("crm.set_place", { data: { party_type: type, party: name, latitude: p.latitude, longitude: p.longitude, accuracy: p.accuracy } }, true); toast("Location saved", "ok"); viewParty(type, name); } catch (err) { toast(err.message, "err"); } };
  }
  async function viewVisit(type, name) {
    page("crm", header("Check in", "Your location is recorded once, now", name ? `crm/p/${type}/${enc(name)}` : "crm"), skel(3));
    let who = null, leads = [], o;
    try {
      if (name) { const d = await call("crm.party", { party_type: type, name }); who = { type, id: name, title: d.title, pinned: !!d.place }; }
      [leads, o] = await Promise.all([call("crm.pipeline", { stage: "leads" }).then((r) => r.rows), sellOptions()]);
    } catch (e) { return failCard(e); }
    $("main").innerHTML = `<button type="button" class="pickbtn" id="cu"><small>Who are you visiting?</small><b></b></button><div class="card"><div class="field" style="margin:0"><label>Purpose</label><div class="chipset" id="pp">${["Sales call", "Demo", "Delivery", "Collect payment", "Support"].map((p) => `<button type="button">${p}</button>`).join("")}</div></div></div>
      <label class="toggle card" id="sv" ${who && who.pinned ? "hidden" : ""}><span>Save as their location<small>If they have no pin on the map yet</small></span><input type="checkbox" checked></label><button class="btn" id="go">${IC2.pin} Check in now</button><p class="note">Your location is read when you check in and when you check out, not in between.</p>`;
    let purpose = "";
    const show = () => { $("#cu b").textContent = who ? who.title : "Choose a lead or customer"; $("#cu").classList.toggle("set", !!who); }; show();
    $("#cu").onclick = () => pickSheet("Lead or customer", [...leads.map((l) => ({ id: l.name, title: l.title, sub: "Lead", type: "Lead" })), ...o.customers.map((c) => ({ id: c.name, title: c.customer_name, sub: "Customer", type: "Customer" }))], (r) => { who = r; $("#sv").hidden = false; show(); });
    $$("#pp button").forEach((b) => b.onclick = () => { purpose = b.textContent; $$("#pp button").forEach((x) => x.classList.toggle("on", x === b)); });
    $("#go").onclick = async (e) => {
      const b = e.currentTarget; if (!who) return toast("Choose who you're visiting", "err");
      try { const p = await needPosition(b); const r = await busy(b, () => call("crm.check_in", { data: { party_type: who.type, party: who.id, purpose, latitude: p.latitude, longitude: p.longitude, accuracy: p.accuracy, save_place: $("#sv").hidden || $("#sv input").checked ? 1 : 0 } }, true));
        toast(r.distance != null ? `Checked in, ${metres(r.distance)} from their pin` : "Checked in", "ok"); location.replace("#/crm"); } catch (err) { toast(err.message, "err"); }
    };
  }
  async function viewCheckOut() {
    page("crm", header("Check out", "How did it go?", "crm"), skel(3));
    let d, o; try { [d, o] = await Promise.all([call("crm.home"), crmOptions()]); } catch (e) { return failCard(e); }
    const v = d.open_visit; if (!v) return (location.hash = "#/crm");
    const holder = { file: null }; let outcome = "";
    $("main").innerHTML = `<div class="card"><small class="m2">Visit to</small><b class="big">${esc(v.party_name)}</b><div class="m2">Since ${esc(fmtTime(v.check_in))}${v.purpose ? " · " + esc(v.purpose) : ""}</div></div>
      <div class="card"><div class="field"><label>Outcome</label><div class="chipset" id="oc">${o.outcomes.map((x) => `<button type="button">${esc(x)}</button>`).join("")}</div></div><div class="field"><label>Notes</label><textarea id="nt" placeholder="What was agreed?"></textarea></div><div class="field" style="margin:0"><label>Follow up on</label><input type="date" id="fu" min="${today()}"></div></div>
      ${photoField("Add a photo")}<button class="btn" id="go">Check out</button>`;
    wirePhoto($("main"), holder);
    $$("#oc button").forEach((b) => b.onclick = () => { outcome = b.textContent; $$("#oc button").forEach((x) => x.classList.toggle("on", x === b)); });
    $("#go").onclick = async (e) => {
      const b = e.currentTarget; if (!outcome) return toast("Choose the outcome", "err");
      try {
        const r = await busy(b, async () => { const p = await getPosition(); return call("crm.check_out", { data: { name: v.name, outcome, notes: $("#nt").value, next_follow_up: $("#fu").value, latitude: p ? p.latitude : "", longitude: p ? p.longitude : "", accuracy: p ? p.accuracy : "", file_name: holder.file && holder.file.name, file_data: holder.file && holder.file.data } }, true); });
        toast(`Visit saved, ${r.minutes} min`, "ok"); location.replace("#/crm");
      } catch (err) { toast(err.message, "err"); }
    };
  }
  async function viewNewOpp(type, name) {
    page("crm", header("New opportunity", "A sale you're working on", `crm/p/${type}/${enc(name)}`), skel(3));
    let o, s; try { [o, s] = await Promise.all([crmOptions(), sellOptions()]); } catch (e) { return failCard(e); }
    const lines = [], cur = s.currency;
    $("main").innerHTML = `<div class="card"><h2>What are they buying? <button type="button" class="linkbtn" id="add">+ Add item</button></h2><div id="cart"></div></div><div class="card"><div class="field amount"><label>Expected value (${esc(cur)})</label><input id="am" inputmode="decimal" placeholder="0"></div><div class="row2"><div class="field"><label>Expected close</label><input type="date" id="ec" min="${today()}"></div><div class="field"><label>Stage</label><select id="st"><option value=""></option>${o.stages.map((x) => `<option>${esc(x)}</option>`).join("")}</select></div></div><div class="field" style="margin:0"><label>Notes</label><textarea id="nt"></textarea></div></div><button class="btn" id="go">Save opportunity</button>`;
    let typed = false; $("#am").oninput = () => { typed = true; };
    const draw = wireCart($("#cart"), lines, cur, true, () => { if (!typed) { const t = lines.reduce((a, l) => a + l.qty * l.rate, 0); $("#am").value = t ? r2(t) : ""; } });
    $("#add").onclick = () => pickSheet("Add item", itemRows(s.items, cur), (r) => { addLine(lines, r.item); draw(); });
    $("#go").onclick = async (e) => {
      const amount = num($("#am").value); if (!amount && !lines.length) return toast("Add items or an expected value", "err");
      try { const r = await busy(e.currentTarget, () => call("crm.create_opportunity", { data: { party_type: type, party: name, amount, expected_closing: $("#ec").value, sales_stage: $("#st").value, notes: $("#nt").value, items: lines.map((l) => ({ item_code: l.item_code, qty: l.qty, rate: l.rate })) } }, true)); toast("Opportunity saved", "ok"); location.replace("#/crm/opp/" + enc(r.name)); } catch (err) { toast(err.message, "err"); }
    };
  }
  async function viewOpp(name) {
    page("crm", header("Opportunity", name, "crm/stage/opportunities"), skel(4));
    let d, o; try { [d, o] = await Promise.all([call("crm.opportunity", { name }), crmOptions()]); } catch (e) { return failCard(e); }
    const open = ["Open", "Replied", "Quotation"].includes(d.status);
    $("main").innerHTML = `<div class="card">${chipFor(d.status)}<div class="amount-xl">${money(d.amount, d.currency, { dp: 0 })}</div><a class="plain" href="#/crm/p/${d.party_type}/${enc(d.party)}"><b>${esc(d.title)}</b> ›</a><dl class="kv" style="margin-top:12px">${d.expected_closing ? `<dt>Expected close</dt><dd>${esc(fmtDate(d.expected_closing))}</dd>` : ""}<dt>Owner</dt><dd>${esc(d.owner)}</dd></dl>${open ? `<div class="field" style="margin:10px 0 0"><label>Stage</label><select id="st"><option value=""></option>${o.stages.map((x) => `<option ${x === d.stage ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></div>` : ""}</div>
      ${d.quotations.length ? `<div class="card"><h2>Quotations</h2><ul class="list">${d.quotations.map((q) => `<li><a class="row" href="#/sales/doc/Quotation/${enc(q)}"><div class="main"><div class="t">${esc(q)}</div></div><div class="r">›</div></a></li>`).join("")}</ul></div>` : ""}
      ${open ? `<a class="btn" href="#/crm/quote/${enc(name)}" style="margin-bottom:10px">${d.quotations.length ? "Make another quotation" : "Make a quotation"}</a>` : ""}
      ${d.items.length ? `<div class="card"><h2>Items</h2><ul class="list">${d.items.map((i) => `<li><div class="main"><div class="t">${esc(i.item)}</div><div class="m">${i.qty} × ${money(i.rate)}</div></div><div class="r">${money(i.qty * i.rate)}</div></li>`).join("")}</ul></div>` : ""}
      ${d.notes.length ? `<div class="card"><h2>Notes</h2>${d.notes.map((n) => `<p class="noteline">${esc(n)}</p>`).join("")}</div>` : ""}
      ${open ? `<button class="btn line" id="lost">Mark as lost</button>` : ""}`;
    const st = $("#st"); if (st) st.onchange = async () => { try { await call("crm.update_opportunity", { name, sales_stage: st.value }, true); toast("Stage updated", "ok"); } catch (e) { toast(e.message, "err"); } };
    const lost = $("#lost"); if (lost) lost.onclick = () => sheet(`<h3>Why was it lost?</h3><div class="chipset" id="lr">${[...new Set([...o.lost_reasons, "Price too high", "Chose a competitor", "No budget", "No response"])].map((x) => `<button type="button">${esc(x)}</button>`).join("")}</div>`, (el, close) => $$("#lr button", el).forEach((b) => b.onclick = async () => { try { await call("crm.update_opportunity", { name, lost_reason: b.textContent }, true); close(); toast("Marked as lost"); viewOpp(name); } catch (e) { toast(e.message, "err"); } }));
  }
  async function viewTeam(date) {
    page("crm", header("Team visits", "Where everyone has been", "crm"), skel(4));
    let d; try { d = await call("crm.team_visits", { date: date || today() }); } catch (e) { return failCard(e); }
    const n = d.people.reduce((s, p) => s + p.visits.length, 0);
    $("main").innerHTML = `<div class="card"><div class="field" style="margin:0"><label>Day</label><input type="date" id="dt" value="${esc(d.date)}" max="${today()}"></div></div>${n ? `<p class="note">${n} visit${n > 1 ? "s" : ""} by ${d.people.length} ${d.people.length > 1 ? "people" : "person"}</p>` : `<div class="card empty"><b>No visits on this day</b></div>`}${d.people.map((p) => `<div class="card"><h2>${esc(p.user_name)} <small>${p.visits.length}</small></h2><ul class="list">${p.visits.map((v) => visitLine(v)).join("")}</ul></div>`).join("")}`;
    $("#dt").onchange = (e) => viewTeam(e.target.value);
  }

  // ==================================================================== POINT OF SALE
  // The basket survives a sign-out (it is kept on this phone, for this user, until the sale is done).
  const POSKEY = () => "aqiq_pos_" + (S.boot ? S.boot.user : "");
  const newId = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(36).slice(2, 12));
  function posCart() {
    if (!S.pos) { let c = null; try { c = JSON.parse(localStorage.getItem(POSKEY()) || "null"); } catch (e) { /* ignore */ } S.pos = c && Array.isArray(c.lines) ? c : { id: newId(), lines: [], customer: null, pays: [] }; }
    return S.pos;
  }
  function savePos() { try { localStorage.setItem(POSKEY(), JSON.stringify(S.pos)); } catch (e) { /* ignore */ } }
  function clearPos() { S.pos = null; try { localStorage.removeItem(POSKEY()); } catch (e) { /* ignore */ } }
  async function posSetup() { return S.cache.pos || (S.cache.pos = await call("pos.setup", { profile: S.posProfile || "" })); }
  async function viewPOS() {
    page("sales", header("Point of sale", "Till", "sales"), skel(4));
    let p; try { p = await posSetup(); } catch (e) { return failCard(e); }
    if (!p.profiles.length) { $("main").innerHTML = `<div class="card empty"><b>No till is set up for you</b>In ERPNext, an accounts manager creates a <b>POS Profile</b> with the warehouse, price list and payment methods, and adds you to it.</div>`; return; }
    const cart = posCart(), cur = p.currency; cart.profile = p.profile;
    $(".top .sub") && ($(".top .sub").textContent = p.profile);
    $("main").innerHTML = `<div class="posbar"><div class="search">${ICON.search}<input id="q" type="search" placeholder="Search or type a barcode" enterkeyhint="search"></div>${canScan ? `<button class="scanb" id="sc" aria-label="Scan barcode">${IC2.scan}</button>` : ""}<a class="scanb" href="#/pos/today" aria-label="Today's sales">${ICON.chart}</a></div>
      ${p.profiles.length > 1 ? `<div class="chipset" id="tl">${p.profiles.map((x) => `<button class="${x === p.profile ? "on" : ""}">${esc(x)}</button>`).join("")}</div>` : ""}<div class="pgrid" id="pg"></div>`;
    const inCart = (n) => { const l = cart.lines.find((x) => x.item_code === n); return l ? l.qty : 0; };
    const bar = () => { const n = cart.lines.reduce((s, l) => s + l.qty, 0), t = cart.lines.reduce((s, l) => s + l.qty * l.rate, 0); $$(".paybar").forEach((x) => x.remove()); if (n) document.body.insertAdjacentHTML("beforeend", `<a class="paybar" href="#/pos/pay"><span><b>${r2(n)}</b> item${n === 1 ? "" : "s"}</span><strong>${money(t, cur)}</strong><em>Checkout ›</em></a>`); document.body.classList.toggle("has-paybar", !!n); };
    const add = (it) => { if (!it.rate && !p.allow_rate_change) return toast(`${it.item_name} has no price on this price list`, "err"); addLine(cart.lines, it); savePos(); buzz(8); draw($("#q").value); };
    const draw = (q) => {
      const ql = (q || "").trim().toLowerCase();
      const rows = p.items.filter((i) => !ql || (i.item_name + " " + i.name + " " + i.item_group + " " + i.barcodes.join(" ")).toLowerCase().includes(ql)).slice(0, 80);
      $("#pg").innerHTML = rows.map((i) => { const n = inCart(i.name); return `<button class="pitem ${n ? "on" : ""}" data-n="${esc(i.name)}">${i.image ? `<img src="${esc(i.image)}" alt="" loading="lazy">` : ""}<b>${esc(i.item_name)}</b><span>${i.rate ? money(i.rate, cur) : "No price"}</span><small class="${i.stock != null && i.stock <= 0 ? "neg" : ""}">${i.stock == null ? "Service" : i.stock + " in stock"}</small>${n ? `<i>${n}</i>` : ""}</button>`; }).join("") || `<div class="card empty" style="grid-column:1/-1">Nothing matches</div>`;
      $$(".pitem").forEach((b) => b.onclick = () => add(p.items.find((i) => i.name === b.dataset.n)));
      bar();
    };
    const code = (c) => { const it = p.items.find((i) => i.barcodes.includes(c) || i.name === c); if (it) { add(it); toast(`${it.item_name} added`, "ok"); return true; } toast("No item has that barcode", "err"); return false; };
    $("#q").oninput = (e) => draw(e.target.value);
    $("#q").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); const v = e.target.value.trim(); if (p.items.some((i) => i.barcodes.includes(v)) && code(v)) { e.target.value = ""; draw(""); } } };
    const sc = $("#sc"); if (sc) sc.onclick = () => scanSheet(code);
    $$("#tl button").forEach((b) => b.onclick = () => { S.posProfile = b.textContent; S.cache.pos = null; clearPos(); viewPOS(); });
    draw("");
  }
  async function viewPay() {
    page("sales", header("Checkout", "", "pos"), skel(4));
    let p; try { p = await posSetup(); } catch (e) { return failCard(e); }
    const cart = posCart(), cur = p.currency; if (!cart.lines.length) return (location.hash = "#/pos");
    let total = 0, ready = false, seq = 0;
    const kindOf = (m) => (p.modes.find((x) => x.mode === m) || {}).kind;
    if (!cart.customer) cart.customer = p.customer ? { id: p.customer, title: (p.customers.find((c) => c.name === p.customer) || {}).customer_name || p.customer } : null;
    $("main").innerHTML = `<button type="button" class="pickbtn" id="cu"><small>Customer</small><b></b></button><div class="card"><h2>Basket <a href="#/pos">+ Add</a></h2><div id="cart"></div>${p.allow_discount ? `<div class="field" style="margin:10px 0 0"><label>Discount (${esc(cur)})</label><input id="ds" inputmode="decimal" value="${esc(cart.discount || "")}" placeholder="0"></div>` : ""}</div>
      <div class="card" id="sum"></div><div class="card"><h2>Payment</h2><div class="chipset" id="md">${p.modes.map((m) => `<button type="button" data-m="${esc(m.mode)}">${esc(m.mode)}</button>`).join("")}</div><div id="pays"></div><div id="left"></div></div><button class="btn green" id="done" disabled>Complete sale</button><button class="btn line" id="void" style="margin-top:10px">Empty the basket</button>`;
    const cust = () => { $("#cu b").textContent = cart.customer ? cart.customer.title : "Choose a customer"; $("#cu").classList.toggle("set", !!cart.customer); };
    const paid = () => r2(cart.pays.reduce((s, x) => s + num(x.amount), 0));
    const locked = () => cart.pays.some((x) => x.request);
    const state = () => {
      const left = r2(total - paid());
      $("#left").innerHTML = !ready ? "" : left > 0 ? `<div class="left">Still to pay <b>${money(left, cur)}</b></div>` : left < 0 ? `<div class="left ok">Change <b>${money(-left, cur)}</b></div>` : `<div class="left ok">Paid in full</div>`;
      $("#done").disabled = !(ready && cart.customer && left <= 0 && cart.pays.length && !cart.pays.some((x) => x.waiting)); savePos();
    };
    const quote = async () => {
      const my = ++seq; ready = false; state(); $("#sum").innerHTML = `<div class="skel" style="height:54px;margin:0"></div>`;
      try {
        const q = await call("pos.quote", { data: { profile: p.profile, customer: cart.customer && cart.customer.id, discount: num(cart.discount), items: cart.lines.map((l) => ({ item_code: l.item_code, qty: l.qty, ...(p.allow_rate_change ? { rate: l.rate } : {}) })) } }, true);
        if (my !== seq) return; total = q.total; ready = true;
        $("#sum").innerHTML = `<dl class="kv"><dt>Before VAT</dt><dd>${money(q.net_total)}</dd><dt>VAT and taxes</dt><dd>${money(q.taxes)}</dd>${q.discount ? `<dt>Discount</dt><dd>−${money(q.discount)}</dd>` : ""}</dl><div class="total in"><span>Total</span><b>${money(total, cur)}</b></div>`;
        if (cart.pays.length === 1 && !cart.pays[0].request && !cart.pays[0].typed) { cart.pays[0].amount = total; pays(); }
      } catch (e) { if (my === seq) $("#sum").innerHTML = `<div class="neg">${esc(e.message)}</div>`; }
      state();
    };
    const pays = () => {
      $("#pays").innerHTML = cart.pays.map((x, i) => { const k = kindOf(x.mode); return `<div class="payrow" data-i="${i}"><div class="cl-top"><b>${esc(x.mode)}</b>${x.request ? "" : `<button type="button" class="cl-x" data-del aria-label="Remove">×</button>`}</div>
        <input data-am inputmode="decimal" value="${esc(x.amount)}" aria-label="Amount" ${x.request ? "readonly" : ""}>
        ${x.request ? `<div class="stk ${x.waiting ? "" : "ok"}">${x.waiting ? `<span class="spin"></span> Waiting for the customer to enter their PIN` : `✓ Paid${x.receipt ? " · " + esc(x.receipt) : ""}`}</div>` : k === "mpesa" ? `${p.stk ? `<div class="stkrow"><input data-ph type="tel" inputmode="tel" placeholder="Customer's phone" value="${esc(x.phone || "")}"><button type="button" class="btn green sm" data-stk>Send prompt</button></div><p class="note">or type the code from their message</p>` : ""}<input data-ref placeholder="M-PESA code, e.g. TLM4XXXXXX" maxlength="10" autocapitalize="characters" value="${esc(x.reference || "")}">` : k === "bank" ? `<input data-ref placeholder="Approval or reference number" value="${esc(x.reference || "")}">` : `<div class="chipset">${[...new Set([total, Math.ceil(total / 100) * 100, Math.ceil(total / 500) * 500, Math.ceil(total / 1000) * 1000])].filter((v) => v > 0).slice(0, 4).map((v) => `<button type="button" data-q="${v}">${money(v)}</button>`).join("")}</div>`}</div>`; }).join("");
      $$(".payrow").forEach((row) => {
        const i = Number(row.dataset.i), x = cart.pays[i];
        const d = $("[data-del]", row); if (d) d.onclick = () => { cart.pays.splice(i, 1); pays(); };
        $("[data-am]", row).oninput = (e) => { x.amount = num(e.target.value); x.typed = true; state(); };
        const rf = $("[data-ref]", row); if (rf) rf.oninput = (e) => { x.reference = e.target.value.toUpperCase().trim(); savePos(); };
        $$("[data-q]", row).forEach((b) => b.onclick = () => { x.amount = Number(b.dataset.q); x.typed = true; pays(); });
        const ph = $("[data-ph]", row); if (ph) ph.oninput = (e) => { x.phone = e.target.value; };
        const sk = $("[data-stk]", row); if (sk) sk.onclick = async () => {
          try { const r = await busy(sk, () => call("mpesa.prompt", { phone: x.phone || "", amount: x.amount, profile: p.profile }, true)); x.request = r.request; x.waiting = true; pays(); poll(x); } catch (e) { toast(e.message, "err"); }
        };
      });
      state();
    };
    const poll = async (x) => {
      for (let n = 0; n < 40 && S.pos === cart && x.request; n++) {
        await new Promise((r) => setTimeout(r, 3000));
        let r; try { r = await call("mpesa.status", { request: x.request }); } catch (e) { if (S.signingOut) return; continue; }
        if (r.status === "Paid") { x.waiting = false; x.receipt = r.receipt; buzz([10, 40, 10]); toast("M-PESA payment received", "ok"); savePos(); if ($("#pays")) pays(); return; }
        if (r.status === "Failed") { x.request = null; x.waiting = false; savePos(); toast(r.result || "The customer didn't complete the payment", "err"); if ($("#pays")) pays(); return; }
      }
      if (x.waiting) { x.waiting = false; x.stale = true; x.lastRequest = x.request; x.request = null; savePos(); if ($("#pays")) { pays(); toast("No answer yet. Check the customer's phone, then type the code if they paid.", "err"); } }
    };
    const draw = wireCart($("#cart"), cart.lines, cur, !!p.allow_rate_change, () => { if (!cart.lines.length) { clearPos(); location.hash = "#/pos"; return; } savePos(); quote(); });
    cust(); pays(); cart.pays.filter((x) => x.waiting && x.request).forEach(poll); void draw;
    $("#cu").onclick = () => pickSheet("Customer", p.customers.map((c) => ({ id: c.name, title: c.customer_name, sub: c.mobile_no || "" })), (r) => { cart.customer = { id: r.id, title: r.title }; cust(); quote(); });
    const ds = $("#ds"); if (ds) ds.onchange = () => { cart.discount = num(ds.value); quote(); };
    $$("#md button").forEach((b) => b.onclick = () => { const m = b.dataset.m; if (cart.pays.some((x) => x.mode === m) && kindOf(m) === "cash") return; cart.pays.push({ mode: m, amount: Math.max(0, r2(total - paid())), reference: "" }); pays(); });
    $("#void").onclick = async () => { if (locked()) return toast("An M-PESA payment is linked to this basket. Finish the sale.", "err"); if (await confirmSheet("Empty the basket?", "The items will be removed. Nothing has been posted.", "Empty it", "red")) { clearPos(); location.hash = "#/pos"; } };
    $("#done").onclick = async (e) => {
      try {
        const r = await busy(e.currentTarget, () => call("pos.sell", { data: { client_id: cart.id, profile: p.profile, customer: cart.customer.id, discount: num(cart.discount), items: cart.lines.map((l) => ({ item_code: l.item_code, qty: l.qty, ...(p.allow_rate_change ? { rate: l.rate } : {}) })), payments: cart.pays.map((x) => ({ mode: x.mode, amount: num(x.amount), reference: x.reference, request: x.request || null })) } }, true));
        clearPos(); S.cache.pos = S.cache.sell = null; S.receipt = r; location.replace("#/pos/receipt/" + enc(r.name));
      } catch (err) { toast(err.message, "err"); state(); }
    };
  }
  async function viewReceipt(name) {
    page("sales", header("Sale complete", name, "pos"), skel(3));
    let r = S.receipt && S.receipt.name === name ? S.receipt : null;
    const fresh = !!r; S.receipt = null;
    if (!r) { try { r = await call("pos.receipt", { name }); } catch (e) { return failCard(e); } $(".top h1").textContent = "Receipt"; }
    const line = (a, b, c) => `<div class="${c || ""}"><span>${a}</span><span>${b}</span></div>`;
    $("main").innerHTML = `${fresh ? `<div class="soldt">${TICK}${r.change ? `<b>Give ${money(r.change, r.currency)} change</b>` : `<b>${money(r.total, r.currency)} paid</b>`}</div>` : ""}
      <div class="receipt"><h3>${esc(r.company)}</h3>${r.tax_id ? `<p>PIN ${esc(r.tax_id)}</p>` : ""}${r.phone ? `<p>${esc(r.phone)}</p>` : ""}<p>${esc(r.name)}<br>${esc(fmtDate(r.date))} ${esc(r.time)} · ${esc(r.cashier)}<br>${esc(r.customer)}</p><hr>
        ${r.items.map((i) => `<div><span>${esc(i.item)}<small>${i.qty} × ${money(i.rate)}</small></span><span>${money(i.amount)}</span></div>`).join("")}<hr>${line("Before VAT", money(r.net_total))}${r.taxes.map((t) => line(esc(t.label), money(t.amount))).join("")}${r.discount ? line("Discount", "−" + money(r.discount)) : ""}${line("TOTAL", money(r.total, r.currency), "tt")}<hr>
        ${r.payments.map((p) => line(esc(p.mode) + (p.reference ? `<small>${esc(p.reference)}</small>` : ""), money(p.amount))).join("")}${r.change ? line("Change", money(r.change)) : ""}<p>Thank you</p></div>
      <a class="btn" href="#/pos">New sale</a><div class="btns two" style="margin-top:10px"><button class="btn line sm" id="pr">${IC2.print} Print</button><button class="btn line sm" id="sh">${IC2.chat} Send</button></div>`;
    $("#pr").onclick = () => window.print();
    $("#sh").onclick = async () => {
      const text = `${r.company}\nReceipt ${r.name}, ${fmtDate(r.date)} ${r.time}\n\n${r.items.map((i) => `${i.item}: ${i.qty} × ${money(i.rate)} = ${money(i.amount)}`).join("\n")}\n\nTotal ${money(r.total, r.currency)}\nPaid by ${r.payments.map((p) => p.mode + (p.reference ? " " + p.reference : "")).join(", ")}\n\nThank you.`;
      try { if (navigator.share) await navigator.share({ text }); else { await navigator.clipboard.writeText(text); toast("Receipt copied", "ok"); } } catch (e) { /* cancelled */ }
    };
  }
  async function viewPosToday() {
    page("sales", header("My sales today", "", "pos"), skel(4));
    let p, d; try { p = await posSetup(); d = await call("pos.today", { profile: p.profile }); } catch (e) { return failCard(e); }
    $("main").innerHTML = `<div class="kpis"><div class="kpi big"><div class="l">Sold today</div><div class="v">${money(d.total, d.currency, { dp: 0 })}</div><div class="s">${d.count} sale${d.count === 1 ? "" : "s"} · ${esc(p.profile)}</div></div></div>
      <div class="card" style="margin-top:12px"><h2>Takings to hand over</h2>${d.takings.length ? `<ul class="list">${d.takings.map((t) => `<li><div class="main"><div class="t">${esc(t.mode)}</div></div><div class="r">${money(t.amount, d.currency)}</div></li>`).join("")}</ul>` : `<div class="empty">No sales yet</div>`}</div>
      ${d.sales.length ? `<div class="card"><h2>Sales</h2><ul class="list">${d.sales.map((s) => `<li><a class="row" href="#/pos/receipt/${enc(s.name)}"><div class="main"><div class="t">${esc(s.name)}</div><div class="m">${esc(s.time)} · ${esc(s.customer)}</div></div><div class="r">${money(s.total)}</div></a></li>`).join("")}</ul></div>` : ""}`;
  }

  // ------------------------------------------------------------------ router
  function route() {
    if (!S.boot) return;
    document.body.classList.remove("has-paybar"); $$(".paybar").forEach((x) => x.remove());
    $$(".scrim").forEach((s) => s.remove());
    let h = location.hash.replace(/^#\/?/, "");
    if (h.indexOf("?") > -1) { const q = h.split("?")[1]; h = h.split("?")[0]; if (/(^|&)ai=1/.test(q)) setTimeout(() => openAssistant(), 400); }
    const parts = (h || "home").split("/").map(decodeURIComponent);
    const [a, b, c] = parts;
    const depth = parts.filter(Boolean).length;
    const prev = S.lastRoute;
    if (!prev) S.navDir = "fade";
    else if (prev.a === a && prev.depth === depth && prev.key === parts.join("/")) S.navDir = "none";
    else if (depth > prev.depth) S.navDir = "fwd";
    else if (depth < prev.depth) S.navDir = "back";
    else S.navDir = "tab";
    S.lastRoute = { a, depth, key: parts.join("/") };
    const deny = () => { location.hash = "#/home"; };
    switch (a) {
      case "home": return viewHome();
      case "expenses": if (!can("expenses")) return deny(); return b === "new" ? viewNewExpense() : viewExpenses();
      case "approvals": if (!can("approve") && !can("expenses")) return deny(); return b != null && b !== "" ? viewApproval(b) : viewApprovals();
      case "hr": if (!can("hr")) return deny(); return b === "leave" ? viewLeave() : b === "advance" ? viewAdvance() : viewHR();
      case "sales":
        if (!can("sales")) return deny();
        if (b === "c" && c) return viewCustomer(c);
        if (b === "new" && c) return viewSell(c, parts[3]);
        if (b === "doc" && c && parts[3]) return viewSalesDoc(c, parts[3]);
        if (b === "pay") return viewPayment(c);
        return viewSales();
      case "sell":
        if (!can("sales") || (b === "invoice" && !can("invoice")) || (b === "delivery" && !can("delivery"))) return deny();
        return viewSell(b, c);
      case "dues": if (!can("sales")) return deny(); return b ? viewDue(b) : viewDues();
      case "crm":
        if (!can("crm")) return deny();
        if (b === "stage" && c) return viewStage(c);
        if (b === "new-lead") return viewNewLead();
        if (b === "p" && parts[3]) return viewParty(c, parts[3]);
        if (b === "opp" && c) return viewOpp(c);
        if (b === "new-opp" && parts[3]) return viewNewOpp(c, parts[3]);
        if (b === "quote" && c) return viewSell("Quotation", null, c);
        if (b === "visit") return viewVisit(c, parts[3]);
        if (b === "out") return viewCheckOut();
        if (b === "team") return can("team") ? viewTeam() : deny();
        return viewCRM();
      case "pos":
        if (!can("pos")) return deny();
        if (b === "pay") return viewPay();
        if (b === "receipt" && c) return viewReceipt(c);
        if (b === "today") return viewPosToday();
        return viewPOS();
      case "more": return viewMore();
      default: return deny();
    }
  }

  // ------------------------------------------------------------------ start
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); S.deferredInstall = e; if ((location.hash || "#/home").startsWith("#/home")) route(); });
  window.addEventListener("hashchange", route);
  // ------------------------------------------------------------------ banking-style session expiry
  // Signed out when: the app is closed · it stays in the background too long · no use for the
  // idle limit (with a 30-second warning) · the session reaches its maximum age. The server
  // enforces the same limits; this side just makes it prompt and friendly.
  function endSessionBeacon() {
    try {
      const fd = new FormData(); fd.append("csrf_token", CFG.csrf || "");
      if (!(navigator.sendBeacon && navigator.sendBeacon("/api/method/aqiq_mobile.session.end", fd))) {
        fetch("/api/method/aqiq_mobile.session.end", { method: "POST", body: fd, credentials: "same-origin", keepalive: true }).catch(() => {});
      }
    } catch (e) { /* ignore */ }
  }
  function signOutTo(reason, already) {
    if (S.signingOut) return; S.signingOut = true;
    if (!already) endSessionBeacon();
    setTimeout(() => location.replace("/m?signed_out=" + encodeURIComponent(reason || "")), already ? 0 : 150);
  }
  function sessLimits() {
    const x = (S.boot && S.boot.session) || {};
    return { idle: (x.idle_seconds || 300) * 1000, bg: (x.background_seconds != null ? x.background_seconds : 30) * 1000, grace: (x.grace_seconds != null ? x.grace_seconds : 180) * 1000, max: (x.max_seconds || 3600) * 1000 };
  }
  function markActive() {
    S.lastActive = Date.now();
    // keep the server's idle clock in step while the user is reading/typing without loading anything
    if (S.boot && !S.warnOpen && Date.now() - (S.lastServer || 0) > 120000 && !S.pinging) {
      S.pinging = true; call("session.ping", {}, true).then((i) => { if (i) S.boot.session = i; }).catch(() => {}).finally(() => { S.pinging = false; });
    }
  }
  ["pointerdown", "keydown", "touchstart", "scroll"].forEach((ev) => document.addEventListener(ev, markActive, { passive: true, capture: true }));

  // Taking a receipt photo, or reading a payslip or attachment, hides the app through no fault of
  // the user. The tap that starts it allows a longer absence, for that one absence only.
  document.addEventListener("click", (e) => {
    if (!S.boot || !e.target.closest) return;
    const desk = e.target.closest("[data-desk]"), outside = e.target.closest('input[type="file"], a[target="_blank"]');
    S.toDeskAt = desk ? Date.now() : 0;
    if (outside) {
      S.graceAt = Date.now();
      call("session.ping", {}, true).then((i) => { if (i) S.boot.session = i; }).catch(() => {});   // start the server's idle clock from now
    } else if (!e.target.closest("label")) S.graceAt = 0;
  }, true);
  function awayLimit() {
    const L = sessLimits();
    return S.graceAway ? Math.max(L.bg, L.grace) : L.bg;
  }

  function showExpiryWarning() {
    if (S.warnOpen) return; S.warnOpen = true;
    let left = 30, timer = null;
    const close = sheet(`<div class="expire"><div class="ring"><b id="exp-n">30</b><small>sec</small></div>
      <h3>Still there?</h3><p>For your security you'll be signed out soon because the app hasn't been used.</p>
      <div class="btns"><button class="btn" id="exp-stay">Stay signed in</button><button class="btn line" id="exp-out">Sign out</button></div></div>`, (el, done) => {
      const n = el.querySelector("#exp-n");
      timer = setInterval(() => { left -= 1; if (n) n.textContent = String(Math.max(0, left)); if (left <= 0) { clearInterval(timer); signOutTo("idle"); } }, 1000);
      el.querySelector("#exp-stay").onclick = async () => {
        clearInterval(timer); S.warnOpen = false; S.lastActive = Date.now(); done();
        try { const i = await call("session.ping", {}, true); if (i) S.boot.session = i; } catch (e) { /* call() handles expiry */ }
      };
      el.querySelector("#exp-out").onclick = () => { clearInterval(timer); signOutTo("manual"); };
    });
    S.closeWarn = () => { clearInterval(timer); S.warnOpen = false; close(); };
  }
  setInterval(() => {
    if (!S.boot || S.signingOut || document.hidden) return;
    const L = sessLimits(), idle = Date.now() - (S.lastActive || Date.now());
    if (idle > L.idle) return signOutTo("idle");
    if (idle > L.idle - 30000) showExpiryWarning();
    if (S.sessStart && Date.now() - S.sessStart > L.max) signOutTo("max");
  }, 1000);

  document.addEventListener("visibilitychange", () => {
    if (!S.boot || S.signingOut) return;
    if (document.hidden) {
      S.hiddenAt = Date.now();
      S.graceAway = !!S.graceAt && S.hiddenAt - S.graceAt < 60000; S.graceAt = 0;
      if (Date.now() - (S.toDeskAt || 0) < 5000) return;   // moving to full ERPNext, not leaving
      if (awayLimit() === 0) signOutTo("background");
      return;
    }
    const away = S.hiddenAt ? Date.now() - S.hiddenAt : 0;
    S.hiddenAt = 0;
    if (away > awayLimit()) return signOutTo("background");
    if (away > sessLimits().idle) return signOutTo("idle");
    S.lastActive = Date.now();
  });
  // app closed / swiped away / page unloaded → end the session immediately
  // (except when the user chose "Open full ERPNext", which carries on with the same sign-in)
  window.addEventListener("pagehide", () => {
    if (Date.now() - (S.toDeskAt || 0) < 5000) { S.toDesk = true; return; }
    if (S.boot && !S.signingOut) { endSessionBeacon(); S.ended = true; } });
  // a page restored from the browser's back/forward cache must not reuse the ended session
  window.addEventListener("pageshow", (e) => { if (e.persisted && S.toDesk) location.replace("/m"); else if (e.persisted && (S.ended || S.boot)) location.replace("/m?signed_out=expired"); });

  async function start() {
    try {
      S.boot = await call("boot");
    } catch (e) {
      app.innerHTML = `<div class="splash">${pulseMark("splash-mark")}<div class="card empty" style="max-width:320px"><b>Couldn't start</b>${esc(e.message)}<br><br><a class="btn" href="/m">Try again</a></div></div>`;
      return;
    }
    const enter = () => {
      route();
      mountFab();
      if (can("approve") || can("expenses")) loadApprovals().then(refreshBadges).catch(() => {});
    };
    S.lastActive = Date.now();
    S.sessStart = Date.now() - Math.max(0, ((S.boot.session && S.boot.session.max_seconds) || 3600) - ((S.boot.session && S.boot.session.expires_in) || 3600)) * 1000;
    if (bioNeeded()) showLock(enter); else enter();
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/api/method/aqiq_mobile.api.service_worker", { scope: "/m" }).catch(() => {});
  }
  start();
})();
