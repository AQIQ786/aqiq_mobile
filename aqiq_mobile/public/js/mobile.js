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
  const today = () => new Date().toISOString().slice(0, 10);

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
    if (/approved|paid|submitted|completed|to deliver|claimed|^in$/.test(s)) c = "green";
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
  function brandMark(big) {
    const src = CFG.logo || "/assets/aqiq_mobile/icons/icon-192.png";
    return `<span class="brand ${big ? "big" : ""}"><img src="${esc(src)}" alt="${esc(CFG.company || "Aqiq")}" onerror="this.onerror=null;this.src='/assets/aqiq_mobile/icons/icon-192.png';this.parentNode.classList.add('fallback')"></span>`;
  }

  // ------------------------------------------------------------------ shell
  function can(k) { return !!(S.boot && S.boot.can && S.boot.can[k]); }
  function tabs(active) {
    const t = [["home", "Home", ICON.home, true]];
    if (can("expenses")) t.push(["expenses", "Expenses", ICON.receipt, true]);
    if (can("approve") || can("expenses")) t.push(["approvals", "Approvals", ICON.check, true]);
    if (can("hr")) t.push(["hr", "Me", ICON.user, true]);
    if (can("sales")) t.push(["sales", "Sales", ICON.cart, true]);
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
    sheet(`<div style="text-align:center;margin:4px 0 14px">${brandMark(true)}</div><h3>${esc(b.full_name)}</h3><p>${esc(b.user)}${b.employee ? " · " + esc(b.employee.designation || b.employee.name) : ""}<br>${esc(b.company)}</p>
      ${bioHtml}
      <div class="btns" style="margin-top:14px"><a class="btn line" href="/app">Open full ERPNext</a><button class="btn red" data-logout>Log out</button></div>
      <p class="note">Aqiq Pulse v${esc(CFG.version || "")}</p>`, (el, close) => {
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
    if (can("expenses")) q.push(["#/expenses/new", "New expense", ICON.camera, "c-blue"]);
    if (can("approve")) q.push(["#/approvals", "Approvals", ICON.check, "c-teal", "approvals"]);
    if (can("hr")) q.push(["#/hr", "Check in / out", ICON.clock, "c-gold"]);
    if (can("hr")) q.push(["#/hr/leave", "Apply leave", ICON.plane, "c-violet"]);
    if (can("sales")) q.push(["#/sales", "Customers", ICON.cart, "c-sky"]);
    if (can("sales")) q.push(["#/sales/pay", "Record receipt", ICON.cash, "c-green"]);
    if (can("hr")) q.push(["#/hr/advance", "Salary advance", ICON.hand, "c-coral"]);
    if (can("expenses") && !can("approve")) q.push(["#/approvals", "My approvals", ICON.check, "c-teal", "approvals"]);
    const n = S.approvals ? S.approvals.length : 0;
    const quick = `<div class="quick">${q.slice(0, 6).map(([h, l, ic, c, badge]) => `<a href="${h}"><span class="ic ${c}">${ic}</span>${esc(l)}${badge && n ? `<span class="badge">${n}</span>` : ""}</a>`).join("")}</div>`;

    const install = S.deferredInstall ? `<div class="card install"><div class="main"><b>Install Aqiq on this phone</b>Opens full screen from your home screen.</div><button class="btn" data-install>Install</button></div>` : "";

    swap(`<header class="top home-top"><div style="flex:1;min-width:0;display:flex;align-items:center;gap:10px">${brandMark()}<h1 class="brand-name">${esc(b.company || CFG.company || "Aqiq")}</h1></div><button class="avatar" data-profile>${b.user_image ? `<img src="${esc(b.user_image)}" alt="">` : esc(initials(b.full_name))}</button></header>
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
          <div class="kpi k-sky"><div class="l">Owed by customers</div><div class="v" data-count="${d.receivable}" data-compact="1">0</div><div class="s">Unpaid invoices</div></div>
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
        toast(`${r.name}: ${res.state}`, "ok");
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
    $("main").innerHTML = `<div class="btns two" style="margin-bottom:12px"><a class="btn sm" href="#/sales/new/Sales%20Order">+ Sales order</a><a class="btn sm ghost" href="#/sales/pay">+ Receipt</a></div>
      ${owed ? `<div class="kpis" style="margin-bottom:12px"><div class="kpi big"><div class="l">Owed by customers</div><div class="v">${money(owed, S.boot.currency, { dp: 0 })}</div><div class="s">${d.customers.filter((c) => c.outstanding > 0).length} customers with unpaid invoices</div></div></div>` : ""}
      <div class="search">${ICON.search}<input id="q" type="search" placeholder="Search ${d.customers.length} customers"></div>
      <div class="card" id="cl"></div>
      ${d.recent.length ? `<div class="sec">Recent quotations &amp; orders</div><div class="card"><ul class="list">${d.recent.map((r) => `<li><a class="row" href="${docUrl(r.doctype, r.name)}"><div class="main"><div class="t">${esc(r.party)}</div><div class="m">${esc(r.doctype)} · ${esc(r.name)} · ${esc(fmtDate(r.transaction_date))}</div></div><div class="r">${money(r.grand_total, r.currency, { dp: 0 })}<div class="m">${chipFor(r.docstatus == 0 ? "Draft" : r.status)}</div></div></a></li>`).join("")}</ul></div>` : ""}`;
    render("");
    $("#q").oninput = (e) => render(e.target.value);
  }
  async function viewCustomer(name) {
    page("sales", header(name, "Customer", "sales"), skel(4));
    let c;
    try { c = await call("customer_detail", { customer: name }); } catch (e) { $("main").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; return; }
    const enc = encodeURIComponent(c.name);
    $("main").innerHTML = `<div class="kpis" style="margin-bottom:12px"><div class="kpi big"><div class="l">Owed by ${esc(c.customer_name)}</div><div class="v">${money(c.outstanding, c.currency, { dp: 0 })}</div><div class="s">${c.unallocated ? money(c.unallocated, c.currency, { dp: 0 }) + " received in advance (not yet matched)" : c.tax_id ? "KRA PIN " + esc(c.tax_id) : "No KRA PIN on file"}</div></div></div>
      <div class="btns three" style="margin-bottom:12px"><a class="btn sm" href="#/sales/new/Quotation/${enc}">Quote</a><a class="btn sm" href="#/sales/new/Sales%20Order/${enc}">Order</a><a class="btn sm green" href="#/sales/pay/${enc}">Receipt</a></div>
      <div class="card"><h2>Invoices</h2>${c.invoices.length ? `<ul class="list">${c.invoices.map((i) => `<li><a class="row" href="${docUrl("Sales Invoice", i.name)}"><div class="main"><div class="t">${esc(i.name)}</div><div class="m">${esc(fmtDate(i.posting_date))} · due ${esc(fmtDate(i.due_date))}</div></div><div class="r">${money(i.grand_total, i.currency, { dp: 0 })}<div class="m">${i.outstanding_amount > 0 ? `<span class="chip ${i.due_date < today() ? "red" : "amber"}">${money(i.outstanding_amount, "", { dp: 0 })} due</span>` : chipFor("Paid")}</div></div></a></li>`).join("")}</ul>` : `<div class="empty">No invoices yet</div>`}</div>
      ${c.orders.length ? `<div class="card"><h2>Sales orders</h2><ul class="list">${c.orders.map((o) => `<li><a class="row" href="${docUrl("Sales Order", o.name)}"><div class="main"><div class="t">${esc(o.name)}</div><div class="m">${esc(fmtDate(o.transaction_date))} · ${Math.round(o.per_billed || 0)}% invoiced</div></div><div class="r">${money(o.grand_total, o.currency, { dp: 0 })}<div class="m">${chipFor(o.status)}</div></div></a></li>`).join("")}</ul></div>` : ""}
      <div class="card"><h2>Payments received</h2>${c.payments.length ? `<ul class="list">${c.payments.map((p) => `<li><a class="row" href="${docUrl("Payment Entry", p.name)}"><div class="main"><div class="t">${esc(p.name)}</div><div class="m">${esc(fmtDate(p.posting_date))}${p.reference_no ? " · " + esc(p.reference_no) : ""}</div></div><div class="r">${money(p.paid_amount, p.currency, { dp: 0 })}<div class="m">${chipFor(p.docstatus == 0 ? "Draft" : p.docstatus == 2 ? "Cancelled" : "Submitted")}</div></div></a></li>`).join("")}</ul>` : `<div class="empty">No payments yet</div>`}</div>`;
  }
  async function salesOptions() { return S.cache.salesOpt || (S.cache.salesOpt = await call("sales_options")); }
  async function customersList() { return (S.cache.sales || (S.cache.sales = await call("sales_home"))).customers; }

  async function viewNewSalesDoc(doctype, customer) {
    page("sales", header("New " + doctype.toLowerCase(), "Saved as a draft", customer ? "sales/c/" + encodeURIComponent(customer) : "sales"), skel(4));
    let opt, customers;
    try { [opt, customers] = await Promise.all([salesOptions(), customersList()]); } catch (e) { $("main").innerHTML = `<div class="card empty"><b>Couldn't load</b>${esc(e.message)}</div>`; return; }
    const itemOpts = `<option value="">Choose item…</option>${opt.items.map((i) => `<option value="${esc(i.name)}" data-rate="${i.rate}">${esc(i.item_name || i.name)}</option>`).join("")}`;
    const lineHtml = () => `<div class="line-item"><div class="field"><select data-k="item_code" required>${itemOpts}</select></div><div class="row2"><div class="field"><input data-k="qty" inputmode="decimal" value="1" placeholder="Qty"></div><div class="field"><input data-k="rate" inputmode="decimal" placeholder="Rate"></div></div><button type="button" class="rm">Remove</button></div>`;
    $("main").innerHTML = `<form id="f" autocomplete="off">
      <div class="card"><div class="field"><label>Customer</label><input name="customer" list="cust" value="${esc(customer || "")}" placeholder="Start typing…" required><datalist id="cust">${customers.map((c) => `<option value="${esc(c.name)}">`).join("")}</datalist></div>
      ${doctype === "Sales Order" ? `<div class="field"><label>Delivery date</label><input type="date" name="delivery_date" value="${today()}"></div>` : ""}</div>
      <div class="card"><h2>Items <small>VAT added per item tax rules</small></h2><div id="lines">${lineHtml()}</div><button type="button" class="btn ghost sm" id="add">+ Add item</button></div>
      <div class="card"><div class="field" style="margin:0"><label>Notes / terms</label><textarea name="notes" placeholder="e.g. 50% down payment, balance on go-live"></textarea></div></div>
      <div class="total"><span>Total before VAT</span><b id="tot">${esc(opt.currency)} 0</b></div>
      <button class="btn" type="submit">Save ${esc(doctype.toLowerCase())}</button></form>`;
    const lines = $("#lines");
    const recalc = () => {
      let t = 0;
      $$(".line-item", lines).forEach((li) => { t += (Number($("[data-k=qty]", li).value) || 0) * (Number(String($("[data-k=rate]", li).value).replace(/,/g, "")) || 0); });
      $("#tot").textContent = money(t, opt.currency);
    };
    const wire = (li) => {
      $("[data-k=item_code]", li).onchange = (e) => { const r = e.target.selectedOptions[0].dataset.rate; if (r && Number(r) > 0) $("[data-k=rate]", li).value = r; recalc(); };
      $$("input", li).forEach((i) => (i.oninput = recalc));
      $(".rm", li).onclick = () => { if ($$(".line-item", lines).length > 1) { li.remove(); recalc(); } };
    };
    $$(".line-item", lines).forEach(wire);
    $("#add").onclick = () => { lines.insertAdjacentHTML("beforeend", lineHtml()); wire(lines.lastElementChild); };
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const v = formData(e.target);
      if (!customers.some((c) => c.name === v.customer)) { toast("Pick a customer from the list", "err"); return; }
      const items = $$(".line-item", lines).map((li) => ({ item_code: $("[data-k=item_code]", li).value, qty: $("[data-k=qty]", li).value, rate: String($("[data-k=rate]", li).value).replace(/,/g, "") })).filter((r) => r.item_code);
      if (!items.length) { toast("Add at least one item", "err"); return; }
      try {
        const r = await busy($("button[type=submit]", e.target), () => call("create_sales_doc", { data: { doctype, customer: v.customer, delivery_date: v.delivery_date, notes: v.notes, items } }, true));
        S.cache.sales = null;
        sheet(`${TICK}<h3 class="center">${esc(doctype)} saved</h3><p><b>${esc(r.name)}</b> · ${money(r.grand_total, r.currency)} incl. taxes<br>It's a draft. Open it in ERPNext to print, email or submit.</p>
          <div class="btns"><a class="btn" href="${docUrl(doctype, r.name)}">Open in ERPNext</a><a class="btn line" href="#/sales/c/${encodeURIComponent(v.customer)}" data-close>Back to customer</a></div>`,
          (el, close) => $$("[data-close]", el).forEach((a) => a.addEventListener("click", close)));
      } catch (err) { toast(err.message, "err"); }
    };
  }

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
      <div class="lock-in"><img class="lock-mark" src="/assets/aqiq_mobile/icons/aqiq-pulse-app-icon.svg" alt="Aqiq Pulse">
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

  // ------------------------------------------------------------------ router
  function route() {
    if (!S.boot) return;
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
        if (b === "new" && c) return viewNewSalesDoc(c, parts[3]);
        if (b === "pay") return viewPayment(c);
        return viewSales();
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
    return { idle: (x.idle_seconds || 300) * 1000, bg: (x.background_seconds != null ? x.background_seconds : 30) * 1000, max: (x.max_seconds || 3600) * 1000 };
  }
  function markActive() {
    S.lastActive = Date.now();
    // keep the server's idle clock in step while the user is reading/typing without loading anything
    if (S.boot && !S.warnOpen && Date.now() - (S.lastServer || 0) > 120000 && !S.pinging) {
      S.pinging = true; call("session.ping", {}, true).then((i) => { if (i) S.boot.session = i; }).catch(() => {}).finally(() => { S.pinging = false; });
    }
  }
  ["pointerdown", "keydown", "touchstart", "scroll"].forEach((ev) => document.addEventListener(ev, markActive, { passive: true, capture: true }));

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
      if (sessLimits().bg === 0) signOutTo("background");
      return;
    }
    const away = S.hiddenAt ? Date.now() - S.hiddenAt : 0;
    S.hiddenAt = 0;
    if (away > sessLimits().bg) return signOutTo("background");
    if (away > sessLimits().idle) return signOutTo("idle");
    S.lastActive = Date.now();
  });
  // app closed / swiped away / page unloaded → end the session immediately
  window.addEventListener("pagehide", () => { if (S.boot && !S.signingOut) { endSessionBeacon(); S.ended = true; } });
  // a page restored from the browser's back/forward cache must not reuse the ended session
  window.addEventListener("pageshow", (e) => { if (e.persisted && (S.ended || S.boot)) location.replace("/m?signed_out=expired"); });

  async function start() {
    try {
      S.boot = await call("boot");
    } catch (e) {
      app.innerHTML = `<div class="splash"><img src="${esc(CFG.logo || "")}" alt=""><div class="card empty" style="max-width:320px"><b>Couldn't start</b>${esc(e.message)}<br><br><a class="btn" href="/m">Try again</a></div></div>`;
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
