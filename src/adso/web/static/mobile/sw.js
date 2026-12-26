// Keeps the companion working offline. Served with the version and asset list
// filled in (see adso/web/mobile.py). The page itself stores the library
// snapshot and the covers; this worker only reads the covers back.
const SHELL = "adso-shell-__VERSION__";
const ASSETS = [/*ASSETS*/];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL)
      .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("adso-shell-") && k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname === "/m/library.json") return; // the page handles this one
  if (event.request.mode === "navigate") {
    event.respondWith(caches.open(SHELL).then((c) => c.match("/m/")).then((hit) => hit || fetch(event.request)));
    return;
  }
  const store = url.pathname.startsWith("/m/covers/") ? "adso-covers" : SHELL;
  event.respondWith(caches.open(store).then((c) => c.match(event.request)).then((hit) => hit || fetch(event.request)));
});
