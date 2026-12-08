// App files: network first, falling back to cache so the app opens offline.
// Engine files (the on-device OCR models in models/ and version-pinned CDN files such as
// onnxruntime-web and the Anthropic SDK) never change at a given URL: cache first, in a separate
// cache that survives app updates, so the ~30 MB recognition engine is downloaded only once.
const CACHE = "cards-v11";
const ENGINE = "engine-v1";
const SHELL = ["./", "index.html", "css/app.css?v=8", "js/app.js?v=11", "js/db.js", "js/image.js?v=9", "js/edges.js?v=5", "js/ocr.js?v=10",
  "js/camera.js?v=2", "js/map.js?v=1", "js/vendor/qrcode.mjs?v=1", "js/paddle-worker.js?v=3", "js/s2t.js?v=1", "manifest.webmanifest", "icons/icon-180.png?v=2", "icons/icon-192.png?v=2"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => (k.startsWith("cards-") && k !== CACHE) || (k.startsWith("engine-") && k !== ENGINE)).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  const same = url.origin === location.origin;
  const cdn = /(^|\.)jsdelivr\.net$/.test(url.host);
  // Tesseract (fallback engine) stores its own models; don't keep a second copy.
  if ((!same && !cdn) || /traineddata/.test(url.pathname)) return;
  const engine = cdn || (same && url.pathname.includes("/models/"));
  if (engine) {
    e.respondWith(caches.open(ENGINE).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: same }))
  );
});
