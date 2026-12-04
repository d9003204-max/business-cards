// On-device PaddleOCR (PP-OCRv5 mobile: text detection + recognition) running in a Web Worker
// with onnxruntime-web (WebAssembly). Free, no API key, works offline once the files are cached.
// PP-OCRv5's dictionary has 18 383 characters incl. Traditional Chinese, so Taiwan cards
// (臺/號/樓/經理/股份…, rare name characters) are recognised directly.
//
// Protocol: main thread posts {id, type:"recognize", width, height, data(Uint8ClampedArray RGBA)}
// and receives {id, type:"progress", stage, loaded, total} … then {id, type:"result", lines:[…], turn}.
// With orient:true the text direction is checked first; turn = quarter turns clockwise that were applied.

import { S, T } from "./s2t.js?v=1";

// The model reads both scripts and occasionally returns the Simplified form of a character on a
// Traditional card (愛→爱, 統→统). Taiwan cards never use characters outside Big5, so map those back.
const S2T = new Map([...S].map((c, i) => [c, [...T][i]]));
const toTrad = s => [...s].map(c => S2T.get(c) || c).join("");
// Frequent look-alike misreads in card labels
const LABEL_FIX = [[/[傅博]真/g, "傳真"], [/電詰/g, "電話"], [/手杌/g, "手機"], [/统一/g, "統一"], [/地趾/g, "地址"]];
const fixText = s => LABEL_FIX.reduce((t, [re, to]) => t.replace(re, to), toTrad(s));

const ORT_VER = "1.31.1";
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VER}/dist/`;
// Models are served from this site (see models/README.md). The recognition model is an int8
// (MatMul/Gemm weights) version: 9.2 MB instead of 16.6 MB, identical results on the test cards.
const MODEL_BASE = new URL("../models/", import.meta.url).href;
const DET_URL = MODEL_BASE + "ppocrv5-mobile-det.ort";
const REC_URL = MODEL_BASE + "ppocrv5-mobile-rec-int8.onnx";
const DICT_URL = MODEL_BASE + "ppocrv5-dict.txt";

// Detection / recognition parameters (PaddleOCR defaults, det side limit tuned for cards).
const DET_MAX_SIDE = 1280, DET_THRESH = 0.3, BOX_THRESH = 0.5, UNCLIP = 1.6;
const REC_H = 48, REC_MIN_W = 320, REC_MAX_W = 1600;

let ort, det, rec, chars, ready;

function post(msg) { self.postMessage(msg); }

// Combined download progress over all model files.
const dl = { loaded: {}, total: {} };
function dlProgress(id) {
  const loaded = Object.values(dl.loaded).reduce((a, b) => a + b, 0);
  const total = Object.values(dl.total).reduce((a, b) => a + b, 0);
  if (total) post({ id, type: "progress", stage: "download", loaded, total });
}
async function fetchBytes(url, id) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下載失敗（${res.status}）`);
  const total = +res.headers.get("content-length") || 0;
  if (!res.body || !total) return new Uint8Array(await res.arrayBuffer());
  dl.total[url] = total;
  const reader = res.body.getReader(), parts = [];
  let loaded = 0, last = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); loaded += value.length; dl.loaded[url] = loaded;
    if (loaded - last > 256 * 1024) { last = loaded; dlProgress(id); }
  }
  const out = new Uint8Array(loaded); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function init(id) {
  ready ||= (async () => {
    ort = await import(ORT_BASE + "ort.wasm.min.mjs");
    ort.env.wasm.wasmPaths = ORT_BASE;
    ort.env.wasm.numThreads = 1;          // GitHub Pages is not cross-origin isolated: no threads
    const opts = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
    const [d, r, dict] = await Promise.all([
      fetchBytes(DET_URL, id), fetchBytes(REC_URL, id),
      fetch(DICT_URL).then(x => { if (!x.ok) throw new Error("字典下載失敗"); return x.text(); }),
    ]);
    post({ id, type: "progress", stage: "init" });
    det = await ort.InferenceSession.create(d, opts);
    rec = await ort.InferenceSession.create(r, opts);
    // Index 0 is the CTC blank. The published dictionary has a stray empty line near the top
    // that would shift every character by one, so drop empty lines; it already ends with " ".
    chars = ["", ...dict.replace(/\r/g, "").split("\n").filter(l => l !== "")];
  })().catch(e => { ready = null; throw e; });
  return ready;
}

/* ---------------- detection ---------------- */
async function detect(img) {
  const { width: W, height: H, data } = img;
  const k = Math.min(1, DET_MAX_SIDE / Math.max(W, H));
  const w = Math.max(32, Math.round(W * k / 32) * 32), h = Math.max(32, Math.round(H * k / 32) * 32);
  const sx = W / w, sy = H / h;
  // BGR, ImageNet mean/std, CHW (as PaddleOCR's DetResizeForTest + NormalizeImage on a cv2 image)
  const mean = [0.406, 0.456, 0.485], std = [0.225, 0.224, 0.229];
  const t = new Float32Array(3 * w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(H - 1, (y + 0.5) * sy - 0.5);
    for (let x = 0; x < w; x++) {
      const fx = Math.min(W - 1, (x + 0.5) * sx - 0.5);
      const p = sample(data, W, H, fx, fy);
      const i = y * w + x;
      t[i] = (p[2] / 255 - mean[0]) / std[0];
      t[w * h + i] = (p[1] / 255 - mean[1]) / std[1];
      t[2 * w * h + i] = (p[0] / 255 - mean[2]) / std[2];
    }
  }
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor("float32", t, [1, 3, h, w]) });
  const prob = out[det.outputNames[0]].data;
  return boxesFromMap(prob, w, h, sx, sy, W, H);
}

// Connected components of the thresholded probability map → rotated rectangles (unclipped).
function boxesFromMap(prob, w, h, sx, sy, W, H) {
  const bin = new Uint8Array(w * h);
  for (let i = 0; i < bin.length; i++) bin[i] = prob[i] > DET_THRESH ? 1 : 0;
  const seen = new Uint8Array(w * h), boxes = [], stack = [];
  for (let s = 0; s < bin.length; s++) {
    if (!bin[s] || seen[s]) continue;
    const pts = []; let sum = 0;
    seen[s] = 1; stack.push(s);
    while (stack.length) {
      const i = stack.pop(), x = i % w, y = (i / w) | 0;
      pts.push([x, y]); sum += prob[i];
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (bin[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    if (pts.length < 6) continue;
    if (sum / pts.length < BOX_THRESH) continue;
    const r = minAreaRect(pts);
    if (Math.min(r.w, r.h) < 3) continue;
    // unclip: grow by d = area * ratio / perimeter on every side (DB post-processing)
    const d = (r.w * r.h * UNCLIP) / (2 * (r.w + r.h));
    const ew = r.w + 2 * d, eh = r.h + 2 * d;
    boxes.push({ cx: r.cx * sx, cy: r.cy * sy, w: ew * sx, h: eh * sy, angle: r.angle });
  }
  return boxes;
}

// Minimum-area rectangle of a point set (convex hull + rotating calipers).
function minAreaRect(pts) {
  const p = pts.map(([x, y]) => [x + 0.5, y + 0.5]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], hi = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], q) <= 0) hi.pop(); hi.push(q); }
  const hull = lo.slice(0, -1).concat(hi.slice(0, -1));
  // pixel centres → add half a pixel around the hull so a 1-px line has width 1
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]), c = Math.cos(ang), s = Math.sin(ang);
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const q of hull) { const u = q[0] * c + q[1] * s, v = -q[0] * s + q[1] * c; if (u < minU) minU = u; if (u > maxU) maxU = u; if (v < minV) minV = v; if (v > maxV) maxV = v; }
    const area = (maxU - minU + 1) * (maxV - minV + 1);
    if (!best || area < best.area) best = { area, ang, c, s, minU, maxU, minV, maxV };
  }
  if (!best) { const [x, y] = p[0]; return { cx: x, cy: y, w: 1, h: 1, angle: 0 }; }
  const { ang, c, s, minU, maxU, minV, maxV } = best;
  const u = (minU + maxU) / 2, v = (minV + maxV) / 2;
  let w = maxU - minU + 1, h = maxV - minV + 1, angle = ang;
  // normalise so the long side is "width" and |angle| ≤ 45°
  while (angle > Math.PI / 4) { angle -= Math.PI / 2; [w, h] = [h, w]; }
  while (angle < -Math.PI / 4) { angle += Math.PI / 2; [w, h] = [h, w]; }
  return { cx: u * c - v * s, cy: u * s + v * c, w, h, angle };
}

/* ---------------- recognition ---------------- */
function sample(d, W, H, x, y) {
  x = Math.min(Math.max(x, 0), W - 1.001); y = Math.min(Math.max(y, 0), H - 1.001);
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
  const i00 = (y0 * W + x0) * 4, i10 = i00 + 4, i01 = i00 + W * 4, i11 = i01 + 4;
  const o = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const a = d[i00 + c] + (d[i10 + c] - d[i00 + c]) * fx;
    const b = d[i01 + c] + (d[i11 + c] - d[i01 + c]) * fx;
    o[c] = a + (b - a) * fy;
  }
  return o;
}

async function recognize(img, box, horizontal = false) {
  const { width: W, height: H, data } = img;
  let { cx, cy, w, h, angle } = box;
  let vertical = false;
  if (h >= w * 1.5 && !horizontal) { vertical = true; [w, h] = [h, w]; angle += Math.PI / 2; } // vertical text: read it rotated
  const rw = Math.min(REC_MAX_W, Math.max(1, Math.ceil(REC_H * w / h)));
  const TW = Math.max(REC_MIN_W, rw);
  const t = new Float32Array(3 * REC_H * TW); // zeros = padding (grey after normalisation)
  const c = Math.cos(angle), s = Math.sin(angle);
  const stepU = w / rw, stepV = h / REC_H;
  // box-filter when shrinking a lot so thin strokes don't alias away
  const taps = Math.max(1, Math.min(4, Math.round(stepV)));
  for (let y = 0; y < REC_H; y++) for (let x = 0; x < rw; x++) {
    let r = 0, g = 0, b = 0;
    for (let ty = 0; ty < taps; ty++) for (let tx = 0; tx < taps; tx++) {
      const u = (x + (tx + 0.5) / taps) * stepU - w / 2, v = (y + (ty + 0.5) / taps) * stepV - h / 2;
      const p = sample(data, W, H, cx + u * c - v * s, cy + u * s + v * c);
      r += p[0]; g += p[1]; b += p[2];
    }
    const n = taps * taps, i = y * TW + x;
    t[i] = (b / n / 255 - 0.5) / 0.5;                 // BGR
    t[REC_H * TW + i] = (g / n / 255 - 0.5) / 0.5;
    t[2 * REC_H * TW + i] = (r / n / 255 - 0.5) / 0.5;
  }
  const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor("float32", t, [1, 3, REC_H, TW]) });
  const o = out[rec.outputNames[0]], [, T, C] = o.dims, p = o.data;
  // CTC greedy decode, keeping each character's probability (the best frame of its run) so the app
  // can point out characters the model was unsure about
  let text = "", prev = -1, conf = 0, n = 0;
  const cc = [];
  for (let i = 0; i < T; i++) {
    let best = 0, bv = -Infinity;
    for (let j = 0; j < C; j++) { const v = p[i * C + j]; if (v > bv) { bv = v; best = j; } }
    if (best !== 0 && best !== prev) { const ch = chars[best] ?? ""; text += ch; for (let k = 0; k < ch.length; k++) cc.push(bv); conf += bv; n++; }
    else if (best !== 0 && best === prev && cc.length) cc[cc.length - 1] = Math.max(cc[cc.length - 1], bv);
    prev = best;
  }
  // trim spaces together with their probabilities; fixText maps 1 character to 1 character
  let a = 0, b = text.length;
  while (a < b && text[a] === " ") a++;
  while (b > a && text[b - 1] === " ") b--;
  return { text: fixText(text.slice(a, b)), cc: cc.slice(a, b), conf: n ? conf / n : 0, vertical };
}

/* ---------------- orientation ---------------- */
// A card shot with the phone held the "wrong" way comes out sideways or upside down. Read the biggest
// pieces of text in each of the four directions and keep the one the model reads most confidently.
function rotateImg(img, k) {            // k quarter turns clockwise
  if (!k) return img;
  const { width: W, height: H, data: d } = img;
  const w = k % 2 ? H : W, h = k % 2 ? W : H, o = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [nx, ny] = k === 1 ? [H - 1 - y, x] : k === 2 ? [W - 1 - x, H - 1 - y] : [y, W - 1 - x];
    const i = (y * W + x) * 4, j = (ny * w + nx) * 4;
    o[j] = d[i]; o[j + 1] = d[i + 1]; o[j + 2] = d[i + 2]; o[j + 3] = 255;
  }
  return { width: w, height: h, data: o };
}
function rotateBox(b, k, W, H) {
  if (!k) return b;
  const [cx, cy] = k === 1 ? [H - b.cy, b.cx] : k === 2 ? [W - b.cx, H - b.cy] : [b.cy, W - b.cx];
  return k % 2 ? { cx, cy, w: b.h, h: b.w, angle: b.angle } : { cx, cy, w: b.w, h: b.h, angle: b.angle };
}
const ORIENT_BOXES = 6;
async function orientation(img, boxes) {
  const pick = boxes.filter(b => Math.max(b.w, b.h) > 2 * Math.min(b.w, b.h))
    .sort((a, b) => b.w * b.h - a.w * a.h).slice(0, ORIENT_BOXES);
  if (pick.length < 2) return 0;
  const score = [];
  for (let k = 0; k < 4; k++) {
    const r = rotateImg(img, k);
    let sc = 0;
    for (const b0 of pick) {
      // each piece of text votes only for the directions in which it lies horizontally (wide pieces:
      // upright or upside down; tall pieces: turned left or right), read as a horizontal line
      const b = rotateBox(b0, k, img.width, img.height);
      if (b.h > b.w) continue;
      const t = await recognize(r, b, true);
      for (const v of t.cc) if (v > 0.6) sc += v;   // sum of confidently read characters
    }
    score.push(sc);
  }
  const best = score.indexOf(Math.max(...score));
  // only turn the photo when clearly better than leaving it
  return best && score[best] > 1.25 * score[0] + 1 ? best : 0;
}

/* ---------------- lines ---------------- */
// Group recognised boxes into reading lines (top→bottom, left→right).
function toLines(items) {
  items.sort((a, b) => a.cy - b.cy);
  const lines = [];
  for (const it of items) {
    const top = it.cy - it.h / 2, bot = it.cy + it.h / 2;
    const line = lines.find(L => { const ov = Math.min(bot, L.bot) - Math.max(top, L.top); return ov > 0.5 * Math.min(bot - top, L.bot - L.top); });
    if (line) { line.items.push(it); line.top = Math.min(line.top, top); line.bot = Math.max(line.bot, bot); }
    else lines.push({ top, bot, items: [it] });
  }
  // Split a row where there is a wide horizontal gap: a big name on the left and a phone number in a
  // right-hand column are separate pieces of text, not one line.
  const out = [];
  for (const L of lines.sort((a, b) => a.top - b.top)) {
    L.items.sort((a, b) => a.cx - b.cx);
    let cur = [L.items[0]];
    for (let k = 1; k < L.items.length; k++) {
      const a = L.items[k - 1], b = L.items[k];
      const gap = (b.cx - b.w / 2) - (a.cx + a.w / 2);
      if (gap > 2.5 * Math.max(a.h, b.h)) { out.push(cur); cur = []; }
      cur.push(b);
    }
    out.push(cur);
  }
  // h = text height of the tallest piece: the person's name is normally the largest text on a card
  return out.map(items => ({
    text: items.map(i => i.text).join(" "),
    cc: items.flatMap((i, k) => (k ? [1] : []).concat(i.cc.map(v => +v.toFixed(3)))),   // per-character probability
    h: Math.round(Math.max(...items.map(i => i.h))),
  }));
}

self.onmessage = async e => {
  const { id, type } = e.data;
  try {
    if (type === "init") { await init(id); post({ id, type: "ready" }); return; }
    if (type !== "recognize") return;
    await init(id);
    let img = { width: e.data.width, height: e.data.height, data: e.data.data };
    post({ id, type: "progress", stage: "detect" });
    let boxes = await detect(img), turn = 0;
    if (e.data.orient) {
      post({ id, type: "progress", stage: "orient" });
      turn = await orientation(img, boxes);
      if (turn) { img = rotateImg(img, turn); boxes = await detect(img); }
    }
    const items = [];
    for (let i = 0; i < boxes.length; i++) {
      post({ id, type: "progress", stage: "rec", loaded: i, total: boxes.length });
      const b = boxes[i];
      const r = await recognize(img, b);
      // h: height of the text without the unclip margin, used for line grouping and name detection
      if (r.text && r.conf > 0.5) items.push({ ...b, ...r, h: (r.vertical ? b.w : Math.min(b.h, b.w)) / (1 + UNCLIP) });
    }
    post({ id, type: "result", turn, lines: toLines(items), items: items.map(i => ({ text: i.text, conf: +i.conf.toFixed(3) })) });
  } catch (err) {
    post({ id, type: "error", message: String(err?.message || err) });
  }
};
