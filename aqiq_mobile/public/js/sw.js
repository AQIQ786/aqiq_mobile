/* Aqiq Pulse service worker: caches the app's static files so it opens fast,
   and shows a friendly page when the phone is offline. Data is always live. */
const CACHE = "aqiq-pulse-v4.6.0";
const SHELL = [
  "/assets/aqiq_mobile/css/mobile.css",
  "/assets/aqiq_mobile/js/mobile.js",
  "/assets/aqiq_mobile/icons/icon-192.png",
  "/assets/aqiq_mobile/icons/aqiq-pulse-mark-animated.svg",
  "/assets/aqiq_mobile/icons/aqiq-pulse-mark.svg",
  "/assets/aqiq_mobile/icons/baraza-mark.svg",
  "/assets/aqiq_mobile/icons/baraza-small.svg",
  "/assets/aqiq_mobile/manifest.json",
];
const OFFLINE = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title>
<style>body{font-family:-apple-system,Roboto,Arial,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f3f6fa;color:#15202b;text-align:center;padding:24px}
.c{background:#fff;border-radius:16px;padding:28px 22px;box-shadow:0 4px 14px rgba(16,38,64,.08);max-width:320px}
b{display:block;font-size:18px;margin-bottom:6px}a{display:inline-block;margin-top:16px;background:#0070ba;color:#fff;padding:12px 20px;border-radius:12px;text-decoration:none;font-weight:700}</style></head>
<body><div class="c"><b>You're offline</b>Aqiq needs an internet connection to show live figures. Check your data or Wi-Fi.<br><a href="/m">Try again</a></div></body></html>`;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.mode === "navigate") {
    e.respondWith(fetch(req).catch(() => new Response(OFFLINE, { headers: { "Content-Type": "text/html" } })));
    return;
  }
  if (url.pathname.startsWith("/assets/aqiq_mobile/")) {
    // network first so updates arrive immediately; cache as fallback
    e.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(url.pathname, copy)).catch(() => {});
        return res;
      }).catch(() => caches.match(url.pathname))
    );
  }
});

// Alerts: shown even when the app is closed. Tapping one opens that document (after signing in).
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data.json(); } catch (x) { /* show a general alert */ }
  const talk = /^chat-/.test(d.tag || "");   // team chat carries its own mark
  const jobs = [self.registration.showNotification(d.title || "Aqiq Pulse", {
    body: d.body || "You have a new alert.", tag: d.tag || "aqiq", renotify: true, data: { url: d.url || "/m#/alerts" },
    icon: `/assets/aqiq_mobile/icons/${talk ? "baraza-192" : "icon-192"}.png?v=4.6.0`, badge: `/assets/aqiq_mobile/icons/${talk ? "baraza-badge-96" : "badge-96"}.png?v=4.6.0`,
  })];
  // a chat message while the app is open in front: the app shows it, so don't leave a phone alert behind
  if (/^chat-/.test(d.tag || "")) jobs[0] = jobs[0].then(() => self.clients.matchAll({ type: "window", includeUncontrolled: true })).then((all) => {
    all.forEach((c) => c.postMessage({ chat: 1 }));
    if (all.some((c) => c.visibilityState === "visible")) return self.registration.getNotifications({ tag: d.tag }).then((n) => n.forEach((y) => y.close()));
  });
  if (self.navigator.setAppBadge && d.count) jobs.push(self.navigator.setAppBadge(d.count).catch(() => {}));
  e.waitUntil(Promise.all(jobs));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  let url = (e.notification.data || {}).url || "/m#/alerts";
  if (url.indexOf("/m#/") !== 0) url = "/m#/alerts";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((all) => {
    const c = all.find((x) => new URL(x.url).pathname === "/m");
    if (c) { c.postMessage({ go: url }); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
