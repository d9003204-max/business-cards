// Image pipeline: load → find the card's four corners → perspective-correct crop →
// gentle auto-levels → compress (WebP when the browser can encode it, else JPEG).

import { detectEdges, refine } from "./edges.js?v=5";
export { refine };

const WORK_MAX = 2600;   // longest edge kept in memory while cropping
// Longest edge of the stored card photo. A 9 cm card at 1400 px is ≈395 dpi: 6pt print stays crisp.
export const OUT_MAX = 1400;

export function canvas(w, h) {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
}

/** Load a File/Blob into a canvas no larger than WORK_MAX, honouring EXIF orientation. */
export async function loadToCanvas(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url;
    });
    const k = Math.min(1, WORK_MAX / Math.max(img.naturalWidth, img.naturalHeight));
    const c = canvas(img.naturalWidth * k, img.naturalHeight * k);
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally { URL.revokeObjectURL(url); }
}

export function rotate90(src) {
  const c = canvas(src.height, src.width);
  const g = c.getContext("2d");
  g.translate(c.width, 0); g.rotate(Math.PI / 2); g.drawImage(src, 0, 0);
  return c;
}

/** Default crop: a rectangle slightly inside the frame. */
export function insetQuad(w, h, f = 0.06) {
  return [[w * f, h * f], [w * (1 - f), h * f], [w * (1 - f), h * (1 - f)], [w * f, h * (1 - f)]];
}

/**
 * Find the card in the photo: edge/line based detector first (js/edges.js), then the older
 * colour-region method as a fallback, snapped to the exact boundary. Returns null if neither works.
 */
/** Camera preview: strict detection only (see detectEdges opts.live), no fallbacks. */
export function detectLive(src) {
  try { return detectEdges(src, { live: true }); } catch (e) { console.error(e); return null; }
}

export function detectQuad(src) {
  try {
    const q = detectEdges(src);
    if (q) return q;
  } catch (e) { console.error(e); }
  const r = regionQuad(src);
  if (!r) return null;
  try { return refine(src, r, Math.max(src.width, src.height) / 360); } catch { return r; }
}

/**
 * Fallback: Otsu-threshold a small grey copy, take the class that dominates the centre,
 * flood-fill from the centre, then use the extreme points of that region as corners.
 */
function regionQuad(src) {
  const S = 360, k = S / Math.max(src.width, src.height);
  const w = Math.round(src.width * k), h = Math.round(src.height * k);
  const c = canvas(w, h), g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  // 5x5 box blur so printed text does not punch holes in the card region
  const blur = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let dy = -2; dy <= 2; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -2; dx <= 2; dx++) { const xx = x + dx; if (xx < 0 || xx >= w) continue; s += gray[yy * w + xx]; n++; } }
    blur[y * w + x] = s / n;
  }
  const hist = new Array(256).fill(0); blur.forEach(v => hist[v]++);
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue; const wF = blur.length - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF, v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; thr = t; }
  }
  const cls = v => (v > thr ? 1 : 0);
  let ones = 0, tot = 0;
  for (let y = Math.floor(h * 0.4); y < h * 0.6; y++) for (let x = Math.floor(w * 0.4); x < w * 0.6; x++) { ones += cls(blur[y * w + x]); tot++; }
  const want = ones * 2 >= tot ? 1 : 0;
  const seen = new Uint8Array(w * h), stack = [];
  for (let y = Math.floor(h * 0.4); y < h * 0.6; y++) for (let x = Math.floor(w * 0.4); x < w * 0.6; x++) {
    const i = y * w + x; if (cls(blur[i]) === want && !seen[i]) { seen[i] = 1; stack.push(i); }
  }
  let area = 0, touch = 0;
  let tl = [0, 0, Infinity], br = [0, 0, -Infinity], tr = [0, 0, -Infinity], bl = [0, 0, Infinity];
  while (stack.length) {
    const i = stack.pop(), x = i % w, y = (i / w) | 0; area++;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touch++;
    const s = x + y, df = x - y;
    if (s < tl[2]) tl = [x, y, s]; if (s > br[2]) br = [x, y, s];
    if (df > tr[2]) tr = [x, y, df]; if (df < bl[2]) bl = [x, y, df];
    if (x > 0 && !seen[i - 1] && cls(blur[i - 1]) === want) { seen[i - 1] = 1; stack.push(i - 1); }
    if (x < w - 1 && !seen[i + 1] && cls(blur[i + 1]) === want) { seen[i + 1] = 1; stack.push(i + 1); }
    if (y > 0 && !seen[i - w] && cls(blur[i - w]) === want) { seen[i - w] = 1; stack.push(i - w); }
    if (y < h - 1 && !seen[i + w] && cls(blur[i + w]) === want) { seen[i + w] = 1; stack.push(i + w); }
  }
  const frac = area / (w * h);
  if (frac < 0.12 || frac > 0.97 || touch > (w + h) * 0.5) return null;
  const quad = [tl, tr, br, bl].map(([x, y]) => [x / k, y / k]);
  // Reject degenerate shapes (e.g. a triangle-ish blob)
  const L = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const sides = [L(quad[0], quad[1]), L(quad[1], quad[2]), L(quad[2], quad[3]), L(quad[3], quad[0])];
  if (Math.min(...sides) < Math.max(src.width, src.height) * 0.12) return null;
  return quad;
}

// Solve the 8-unknown homography that maps the destination rectangle onto the source quad.
function homography(dst, src) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = dst[i], [x, y] = src[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
  }
  for (let c = 0; c < 8; c++) {
    let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    for (let r = 0; r < 8; r++) if (r !== c) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  return b.map((v, i) => v / A[i][i]);
}

/** Perspective-correct the quad into a flat rectangle no larger than OUT_MAX. */
export function warp(src, quad, maxLong = OUT_MAX) {
  const L = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let W = Math.max(L(quad[0], quad[1]), L(quad[3], quad[2]));
  let H = Math.max(L(quad[0], quad[3]), L(quad[1], quad[2]));
  const s = Math.min(1, maxLong / Math.max(W, H));
  W = Math.round(W * s); H = Math.round(H * s);
  const hm = homography([[0, 0], [W, 0], [W, H], [0, H]], quad);
  const sg = src.getContext("2d", { willReadFrequently: true });
  const sd = sg.getImageData(0, 0, src.width, src.height).data, sw = src.width, sh = src.height;
  const out = canvas(W, H), og = out.getContext("2d");
  const od = og.createImageData(W, H), o = od.data;
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    const z = hm[6] * u + hm[7] * v + 1;
    let x = (hm[0] * u + hm[1] * v + hm[2]) / z, y = (hm[3] * u + hm[4] * v + hm[5]) / z;
    x = Math.min(Math.max(x, 0), sw - 1.001); y = Math.min(Math.max(y, 0), sh - 1.001);
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
    const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
    const j = (v * W + u) * 4;
    for (let ch = 0; ch < 3; ch++) {
      const a = sd[i00 + ch] + (sd[i10 + ch] - sd[i00 + ch]) * fx;
      const bb = sd[i01 + ch] + (sd[i11 + ch] - sd[i01 + ch]) * fx;
      o[j + ch] = a + (bb - a) * fy;
    }
    o[j + 3] = 255;
  }
  cleanCorners(od);
  autoLevels(od);
  og.putImageData(od, 0, 0);
  return out;
}

/**
 * Rounded card corners leave small triangles of table colour in a rectangular crop. In each corner, if
 * the corner pixel is clearly not the card's edge colour, flood-fill that patch (only within a small
 * square) with the card's edge colour, so no background shows around the saved card.
 */
export function cleanCorners(img) {
  const { width: W, height: H, data: d } = img;
  const R = Math.max(4, Math.round(Math.min(W, H) * 0.07));
  const at = (x, y) => (y * W + x) * 4;
  const dist = (i, c) => Math.hypot(d[i] - c[0], d[i + 1] - c[1], d[i + 2] - c[2]);
  const median = list => [0, 1, 2].map(k => list.map(c => c[k]).sort((a, b) => a - b)[list.length >> 1]);
  for (const [cx, cy, sx, sy] of [[0, 0, 1, 1], [W - 1, 0, -1, 1], [W - 1, H - 1, -1, -1], [0, H - 1, 1, -1]]) {
    // card colour just inside each of the two edges next to this corner (R..1.5R away from it),
    // kept separate: one edge may run through a coloured band, the other through white paper
    const ea = [], eb = [];
    for (let t = R; t <= Math.round(R * 1.5); t++) {
      let i = at(cx + sx * t, cy + sy * 3); ea.push([d[i], d[i + 1], d[i + 2]]);
      i = at(cx + sx * 3, cy + sy * t); eb.push([d[i], d[i + 1], d[i + 2]]);
    }
    const cards = [median(ea), median(eb)];
    const cornerPix = [];
    for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) { const i = at(cx + sx * x, cy + sy * y); cornerPix.push([d[i], d[i + 1], d[i + 2]]); }
    const bg = median(cornerPix);
    const cd = c => Math.hypot(bg[0] - c[0], bg[1] - c[1], bg[2] - c[2]);
    if (Math.min(cd(cards[0]), cd(cards[1])) < 30) continue;   // corner already looks like the card
    const distCard = i => Math.min(dist(i, cards[0]), dist(i, cards[1]));
    // flood fill from the corner over pixels closer to the table colour than to the card colour
    // seed from any of the pixels nearest the corner (the very corner can be blurred toward the card)
    const seen = new Uint8Array(R * R), stack = [], fill = [];
    for (let v = 0; v < 4; v++) for (let u = 0; u < 4; u++) { seen[v * R + u] = 1; stack.push([u, v]); }
    while (stack.length) {
      const [u, v] = stack.pop(), i = at(cx + sx * u, cy + sy * v);
      if (dist(i, bg) > distCard(i)) continue;
      fill.push([u, v]);
      for (const [du, dv] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
        const nu = u + du, nv = v + dv;
        // a rounded corner's gap lies right at the tip: stay inside the corner triangle
        if (nu < 0 || nv < 0 || nu + nv > R || seen[nv * R + nu]) continue;
        seen[nv * R + nu] = 1; stack.push([nu, nv]);
      }
    }
    if (fill.length > R * R * 0.5) continue;         // not a small corner patch: leave it alone
    // paint the patch plus a 1-px fringe (blended edge pixels) with the card colour
    const mask = new Uint8Array(R * R);
    for (const [u, v] of fill) for (let dv = -1; dv <= 1; dv++) for (let du = -1; du <= 1; du++) {
      const nu = u + du, nv = v + dv; if (nu >= 0 && nv >= 0 && nu < R && nv < R) mask[nv * R + nu] = 1;
    }
    // Fill by copying the card pixel diagonally inward (process from the inner end outward), so a
    // coloured band or a white border simply continues into the corner.
    const order = [];
    for (let v = 0; v < R; v++) for (let u = 0; u < R; u++) if (mask[v * R + u]) order.push([u, v]);
    order.sort((p, q) => (q[0] + q[1]) - (p[0] + p[1]));
    for (const [u, v] of order) {
      let k = 1;
      while (u + k < R && v + k < R && mask[(v + k) * R + u + k]) k++;
      const s = at(cx + sx * Math.min(W - 1, u + k), cy + sy * Math.min(H - 1, v + k)), i = at(cx + sx * u, cy + sy * v);
      d[i] = d[s]; d[i + 1] = d[s + 1]; d[i + 2] = d[s + 2];
    }
  }
}

/** Stretch brightness so the 0.5% darkest → black and 0.5% brightest → white (same factor on R,G,B: no colour cast). */
export function autoLevels(img) {
  const d = img.data, hist = new Uint32Array(256), n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) hist[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++;
  let lo = 0, hi = 255, acc = 0;
  while (lo < 255 && (acc += hist[lo]) < n * 0.005) lo++;
  acc = 0; while (hi > 0 && (acc += hist[hi]) < n * 0.005) hi--;
  if (hi - lo < 40 || (lo < 8 && hi > 247)) return;
  const k = 255 / (hi - lo);
  for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] = (d[i + c] - lo) * k;
}

function toBlob(c, type, q) { return new Promise(res => c.toBlob(res, type, q)); }

/**
 * Smallest file that still looks sharp: WebP where the browser can encode it, else JPEG
 * (iPhone Safari cannot encode WebP from a canvas, so phones get JPEG).
 * A business card is mostly flat paper and text, so moderate quality loses nothing visible.
 */
export async function encode(c) {
  const webp = await toBlob(c, "image/webp", 0.74);
  if (webp && webp.type === "image/webp") return webp;
  return toBlob(c, "image/jpeg", 0.76);
}

/** Small landscape thumbnail for the list (≈4–8 KB). */
export function thumb(c, max = 240) {
  const k = Math.min(1, max / Math.max(c.width, c.height));
  const t = canvas(c.width * k, c.height * k), g = t.getContext("2d");
  g.imageSmoothingQuality = "high"; g.drawImage(c, 0, 0, t.width, t.height);
  return t.toDataURL("image/jpeg", 0.72);
}

/** Grey, contrast-stretched, upscaled copy for the on-device OCR engine. */
export function forOcr(c) {
  const k = Math.max(1, 2000 / Math.max(c.width, c.height));
  const t = canvas(c.width * k, c.height * k), g = t.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingQuality = "high"; g.drawImage(c, 0, 0, t.width, t.height);
  const img = g.getImageData(0, 0, t.width, t.height), d = img.data;
  for (let i = 0; i < d.length; i += 4) { const y = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8; d[i] = d[i + 1] = d[i + 2] = y; }
  autoLevels(img); g.putImageData(img, 0, 0);
  return t;
}

export async function blobToCanvas(blob) { return loadToCanvas(blob); }
