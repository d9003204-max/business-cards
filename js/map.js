// Map of the cards' addresses. Addresses are turned into coordinates by OpenStreetMap's Nominatim
// service (only the address is sent, and only after the user agreed); results are kept on the card
// as card.geo = { q, lat, lon } (or { q, none: true }) so each address is looked up once.
const LEAFLET = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/";
const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const GAP = 1100;               // Nominatim allows one request per second

let L = null, map = null, layer = null, run = 0;

async function loadLeaflet() {
  if (L) return L;
  if (!document.querySelector("link[data-leaflet]")) {
    const css = document.createElement("link");
    css.rel = "stylesheet"; css.href = LEAFLET + "leaflet.css"; css.dataset.leaflet = "1";
    document.head.append(css);
  }
  L = await import(LEAFLET + "leaflet-src.esm.js");
  return L;
}

const CITY = /^(台)(北|中|南|東)/;
/** Address → search strings, most precise first (house number, then road, then district). */
export function queries(addr) {
  let s = String(addr || "").normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!s) return [];
  if (!/[一-鿿]/.test(s)) {
    // English address: drop floor / room parts, keep the rest
    s = s.replace(/\b(\d+\s*F\b\.?|\d+(st|nd|rd|th)\s*Fl(oor)?\.?|Rm\.?\s*\d+|Room\s*\d+)[,\s]*/gi, "").replace(/^[,\s]+/, "");
    return [s];
  }
  s = s.replace(/^\(?\d{3,6}\)?\s*/, "").replace(/^(中華民國|台灣|臺灣)\s*/, "").replace(/\s/g, "");
  s = s.replace(CITY, "臺$2").replace(/台(北|中|南|東)(市|縣)/g, "臺$1$2");
  const out = [];
  const m = s.match(/^(.*?\d+(?:-\d+)?)(?:之\d+)?號/);   // up to the house number, without 之N / floor / room
  const space = t => t.replace(/(.+?[市縣])(?=.)/, "$1 ").replace(/(.+?[區鄉鎮市])(?=[^\s]{2})/, "$1 ").replace(/([路街道段])(?=[^段]*\d+號?$)/, "$1 ");
  if (m) out.push(space(m[1] + "號"));
  const road = s.match(/^(.*?(?:路|街|大道)(?:[一二三四五六七八九十\d]+段)?)/);
  if (road) out.push(space(road[1]));
  const dist = s.match(/^(.*?[縣市].*?[區鄉鎮市])/);
  if (dist) out.push(space(dist[1]));
  return [...new Set(out.map(t => t.trim()))].filter(Boolean);
}

const memo = new Map();          // same search string twice in one session (e.g. colleagues on different floors)
async function lookup(addr, signal) {
  for (const q of queries(addr)) {
    if (memo.has(q)) { if (memo.get(q)) return memo.get(q); continue; }
    const url = `${NOMINATIM}?format=jsonv2&limit=1&accept-language=zh-TW&q=${encodeURIComponent(q)}`;
    const r = await fetch(url, { signal, referrerPolicy: "strict-origin-when-cross-origin" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    await new Promise(ok => setTimeout(ok, GAP));
    memo.set(q, j[0] ? { lat: +j[0].lat, lon: +j[0].lon } : null);
    if (j[0]) return memo.get(q);
  }
  return null;
}

/**
 * Shows the map. deps: { el, status, cards, save(card), open(id), color(s), name(card) }.
 * Cards without coordinates are looked up in the background, one by one.
 */
export async function show(deps) {
  const my = ++run;
  const { el, status } = deps;
  status.textContent = "載入地圖…";
  try { await loadLeaflet(); } catch (e) { console.error(e); status.textContent = "地圖載入失敗，請確認網路連線。"; return; }
  if (my !== run) return;
  if (!map) {
    map = L.map(el, { zoomControl: false, attributionControl: true }).setView([23.7, 121], 7);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    }).addTo(map);
    L.control.zoom({ position: "bottomright" }).addTo(map);
    layer = L.layerGroup().addTo(map);
  }
  setTimeout(() => map.invalidateSize(), 50);

  const withAddr = deps.cards.filter(c => c.address && !c.pending);
  const fresh = c => c.geo && c.geo.q === c.address;
  let fitted = false;
  const draw = () => {
    layer.clearLayers();
    const groups = new Map();
    for (const c of withAddr) if (fresh(c) && !c.geo.none) {
      const k = c.geo.lat.toFixed(5) + "," + c.geo.lon.toFixed(5);
      (groups.get(k) || groups.set(k, []).get(k)).push(c);
    }
    const pts = [];
    for (const list of groups.values()) {
      const { lat, lon } = list[0].geo; pts.push([lat, lon]);
      const first = list[0], label = list.length > 1 ? String(list.length) : (deps.name(first)[0] || "?");
      const icon = L.divIcon({ className: "pin", iconSize: [34, 42], iconAnchor: [17, 40], popupAnchor: [0, -36],
        html: `<span style="background:${deps.color(first.company || deps.name(first))}"><i>${esc(label)}</i></span>` });
      const html = list.map(c => `<button class="pop-row" data-id="${esc(c.id)}"><b>${esc(deps.name(c))}</b><small>${esc([c.title, c.company].filter(Boolean).join("・"))}</small></button>`).join("")
        + `<div class="pop-addr">${esc(first.address)}</div>`;
      L.marker([lat, lon], { icon }).addTo(layer).bindPopup(html, { maxWidth: 260, minWidth: 180 });
    }
    if (pts.length && !fitted) { map.fitBounds(pts, { padding: [40, 40], maxZoom: 15 }); }
    return pts.length;
  };
  el.onclick = e => { const b = e.target.closest(".pop-row"); if (b) deps.open(b.dataset.id); };

  const todo = withAddr.filter(c => !fresh(c));
  const shown = draw(); fitted = shown > 0;
  const missing = () => withAddr.filter(c => fresh(c) && c.geo.none).length;
  const summary = () => {
    const n = draw(), miss = missing();
    if (!withAddr.length) return "還沒有填地址的名片。";
    return `${withAddr.length - miss} 張名片在地圖上` + (miss ? `，${miss} 張的地址找不到位置` : "");
  };
  if (!todo.length) { status.textContent = summary(); return; }
  if (!deps.allowed()) {
    status.innerHTML = `${todo.length} 個地址還沒有位置。<button class="linkbtn" id="mapAsk">查詢位置</button>`;
    status.querySelector("#mapAsk").onclick = async () => { if (await deps.ask()) show(deps); };
    return;
  }
  const ctl = new AbortController(); show.abort?.(); show.abort = () => ctl.abort();
  let i = 0, failed = false;
  for (const c of todo) {
    if (my !== run) return;
    status.innerHTML = `<span class="spin"></span>查詢位置 ${++i}/${todo.length}…`;
    const addr = c.address;
    try {
      const g = await lookup(addr, ctl.signal);
      if (my !== run) return;
      c.geo = g ? { q: addr, ...g } : { q: addr, none: true };
      await deps.save(c);
      if (g) { draw(); if (!fitted) fitted = true; }
    } catch (e) {
      if (e.name === "AbortError" || my !== run) return;
      console.error(e); failed = true; break;
    }
  }
  if (my !== run) return;
  if (!fitted) draw();
  status.textContent = failed ? "位置查詢暫時失敗（可能沒有網路），下次打開地圖會繼續。" : summary();
}

/** Stop background lookups when the map page is left. */
export function stop() { run++; show.abort?.(); }

export function locate(status) {
  if (!map || !navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(p => {
    const ll = [p.coords.latitude, p.coords.longitude];
    map.setView(ll, 14);
    L.circleMarker(ll, { radius: 8, color: "#fff", weight: 3, fillColor: "#2a7de1", fillOpacity: 1 }).addTo(layer);
  }, () => { status.textContent = "無法取得目前位置（可能沒有給定位權限）。"; }, { enableHighAccuracy: false, timeout: 10000 });
}

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
