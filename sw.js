// Network first, falling back to cache so the app opens offline.
// The OCR engine and the Anthropic SDK from the CDN are cached after first use.
const CACHE = "cards-v2";
const SHELL = ["./", "index.html", "css/app.css?v=2", "js/app.js?v=2", "js/db.js", "js/image.js", "js/ocr.js",
  "manifest.webmanifest", "icons/icon-180.png", "icons/icon-192.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("cards-") && k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  const same = url.origin === location.origin;
  const ocr = /jsdelivr\.net|projectnaptha\.com/.test(url.host);
  if (!same && !ocr) return;
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: same }))
  );
});
