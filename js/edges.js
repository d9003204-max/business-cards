// Find a business card's four edges in a photo.
//
// 1. On a ~512 px copy: blur, colour gradient (strongest of R/G/B, so a navy card on a blue mat
//    still has an edge), Canny-style thin edges.
// 2. Hough transform → straight-line candidates.
// 3. Every quadrilateral made of two roughly-opposite line pairs is scored by how much of its
//    four sides is covered by real edge pixels running in the same direction. A card's outline is
//    long and continuous; text lines, patterns and wood grain are not, so the card wins.
// 4. Each side is then snapped to the exact boundary on the full-resolution photo (robust line
//    fit through the strongest colour step across the side), and the corners are the
//    intersections of those lines — rounded corners don't pull them inward.
// Returns 4 points [tl, tr, br, bl] in source pixels, or null.

const S = 512;

function gauss(src, w, h) {            // separable [1 4 6 4 1]/16
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let k = -2; k <= 2; k++) s += src[y * w + Math.min(w - 1, Math.max(0, x + k))] * [1, 4, 6, 4, 1][k + 2];
    tmp[y * w + x] = s / 16;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let k = -2; k <= 2; k++) s += tmp[Math.min(h - 1, Math.max(0, y + k)) * w + x] * [1, 4, 6, 4, 1][k + 2];
    out[y * w + x] = s / 16;
  }
  return out;
}

/** Thin edge map: dir[i] = gradient direction 0..179 (degrees) for edge pixels, 255 otherwise. */
function edgeMap(rgba, w, h, sensitive = false) {
  const ch = [0, 1, 2].map(c => { const a = new Float32Array(w * h); for (let i = 0; i < w * h; i++) a[i] = rgba[i * 4 + c]; return gauss(a, w, h); });
  const mag = new Float32Array(w * h), gxA = new Float32Array(w * h), gyA = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x; let best = -1, bx = 0, by = 0;
    for (const a of ch) {
      const gx = (a[i - w + 1] + 2 * a[i + 1] + a[i + w + 1]) - (a[i - w - 1] + 2 * a[i - 1] + a[i + w - 1]);
      const gy = (a[i + w - 1] + 2 * a[i + w] + a[i + w + 1]) - (a[i - w - 1] + 2 * a[i - w] + a[i - w + 1]);
      const m = gx * gx + gy * gy;
      if (m > best) { best = m; bx = gx; by = gy; }
    }
    mag[i] = Math.sqrt(best); gxA[i] = bx; gyA[i] = by;
  }
  // non-maximum suppression along the gradient
  const nms = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, m = mag[i]; if (m < 2) continue;
    const ang = Math.atan2(gyA[i], gxA[i]);
    const dx = Math.round(Math.cos(ang)), dy = Math.round(Math.sin(ang));
    if (m >= mag[i + dy * w + dx] && m >= mag[i - dy * w - dx]) nms[i] = m;
  }
  // adaptive hysteresis thresholds (low enough for a white card on white paper)
  const vals = []; for (let i = 0; i < nms.length; i += 3) if (nms[i] > 0) vals.push(nms[i]);
  vals.sort((a, b) => a - b);
  // second pass for very low-contrast photos (black card on a black desk): accept much fainter edges
  const hi = sensitive ? Math.max(3, (vals[Math.floor(vals.length * 0.5)] || 3)) : Math.max(10, vals[Math.floor(vals.length * 0.8)] || 10);
  const lo = Math.max(sensitive ? 2 : 5, hi * 0.35);
  const dir = new Uint8Array(w * h).fill(255), stack = [];
  for (let i = 0; i < nms.length; i++) if (nms[i] >= hi && dir[i] === 255) {
    dir[i] = 0; stack.push(i);
    while (stack.length) {
      const j = stack.pop();
      let a = Math.atan2(gyA[j], gxA[j]) * 180 / Math.PI; if (a < 0) a += 180; dir[j] = Math.round(a) % 180;
      const x = j % w, y = (j / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const n = (y + dy) * w + (x + dx);
        if (n >= 0 && n < nms.length && dir[n] === 255 && nms[n] >= lo) { dir[n] = 0; stack.push(n); }
      }
    }
  }
  // weight per edge pixel: strong boundaries (card vs table) count more than faint texture
  const wt = new Float32Array(w * h);
  for (let i = 0; i < wt.length; i++) if (dir[i] !== 255) wt[i] = Math.min(1, 0.25 + nms[i] / (3 * hi));
  dir.wt = wt;
  return dir;
}

/** Hough lines (x·cosθ + y·sinθ = ρ). Each edge pixel votes only near its own gradient direction. */
function houghLines(dir, w, h, maxLines = 44, perBucket = 8) {
  const diag = Math.ceil(Math.hypot(w, h)), R = 2 * diag + 1, acc = new Float32Array(180 * R);
  const cos = new Float32Array(180), sin = new Float32Array(180);
  for (let t = 0; t < 180; t++) { cos[t] = Math.cos(t * Math.PI / 180); sin[t] = Math.sin(t * Math.PI / 180); }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = dir[y * w + x]; if (d === 255) continue;
    for (let o = -6; o <= 6; o++) {
      const t = (d + o + 180) % 180;
      const r = Math.round(x * cos[t] + y * sin[t]) + diag;
      acc[t * R + r] += dir.wt[y * w + x];
    }
  }
  const peaks = [];
  const minVotes = Math.min(w, h) * 0.08;
  for (let t = 0; t < 180; t++) for (let r = 1; r < R - 1; r++) {
    const v = acc[t * R + r]; if (v < minVotes) continue;
    let isMax = true;
    for (let dt = -2; dt <= 2 && isMax; dt++) for (let dr = -3; dr <= 3; dr++) {
      if (!dt && !dr) continue;
      const tt = (t + dt + 180) % 180, rr = dt + t < 0 || dt + t >= 180 ? R - 1 - (r + dr) : r + dr;
      if (rr < 0 || rr >= R) continue;
      if (acc[tt * R + rr] > v) { isMax = false; break; }
    }
    if (isMax) peaks.push({ t, rho: r - diag, v });
  }
  peaks.sort((a, b) => b.v - a.v);
  // drop near-duplicates
  const out = [];
  for (const p of peaks) {
    if (out.some(q => angDiff(p.t, q.t) < 4 && Math.abs(signedRho(p, q.t) - q.rho) < 6)) continue;
    // keep angular diversity: many parallel background lines must not crowd out the card's edges
    if (out.filter(q => angDiff(p.t, q.t) <= 3).length >= perBucket) continue;
    out.push(p); if (out.length >= maxLines) break;
  }
  return out.map(p => ({ th: p.t * Math.PI / 180, rho: p.rho, deg: p.t }));
}
const angDiff = (a, b) => { const d = Math.abs(a - b) % 180; return Math.min(d, 180 - d); };
// ρ of line p re-expressed at angle t (lines at θ and θ±180 are the same with ρ negated)
const signedRho = (p, t) => (Math.abs(p.t - t) > 90 ? -p.rho : p.rho);

function intersect(a, b) {
  const c1 = Math.cos(a.th), s1 = Math.sin(a.th), c2 = Math.cos(b.th), s2 = Math.sin(b.th);
  const det = c1 * s2 - s1 * c2; if (Math.abs(det) < 1e-6) return null;
  return [(a.rho * s2 - b.rho * s1) / det, (c1 * b.rho - c2 * a.rho) / det];
}

function orderPts(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const s = [...q].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let k = 0; s.forEach((p, i) => { if (p[0] + p[1] < s[k][0] + s[k][1]) k = i; });
  return [...s.slice(k), ...s.slice(0, k)];
}
function polyArea(q) { let a = 0; for (let i = 0; i < 4; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % 4]; a += x1 * y2 - x2 * y1; } return Math.abs(a) / 2; }
function convex(q) {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = q[i], [bx, by] = q[(i + 1) % 4], [cx, cy] = q[(i + 2) % 4];
    const c = (bx - ax) * (cy - by) - (by - ay) * (cx - bx);
    if (!s) s = Math.sign(c); else if (Math.sign(c) !== s) return false;
  }
  return true;
}

/** Fraction of segment a→b backed by edge pixels whose gradient is perpendicular to it. */
function support(dir, w, h, a, b) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 1) return 0;
  const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
  let nd = Math.atan2(ux, -uy) * 180 / Math.PI; nd = ((nd % 180) + 180) % 180;  // normal direction
  let hit = 0, n = 0;
  for (let s = 0; s <= len; s += 1) {
    const px = a[0] + ux * s, py = a[1] + uy * s; n++;
    let ok = false;
    for (let o = -2; o <= 2 && !ok; o++) {
      const x = Math.round(px - uy * o), y = Math.round(py + ux * o);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const d = dir[y * w + x];
      if (d !== 255 && angDiff(d, nd) <= 20) ok = true;
    }
    if (ok) hit++;
  }
  return hit / n;
}

/** Support of the line a→b continued past both ends (25% of its length each way). */
function extension(dir, w, h, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const clip = p => [Math.min(w - 1, Math.max(0, p[0])), Math.min(h - 1, Math.max(0, p[1]))];
  const a0 = [a[0] - dx * 0.04, a[1] - dy * 0.04], a1 = clip([a[0] - dx * 0.29, a[1] - dy * 0.29]);
  const b0 = [b[0] + dx * 0.04, b[1] + dy * 0.04], b1 = clip([b[0] + dx * 0.29, b[1] + dy * 0.29]);
  const la = Math.hypot(a1[0] - a0[0], a1[1] - a0[1]), lb = Math.hypot(b1[0] - b0[0], b1[1] - b0[1]);
  const fa = la > 6 ? support(dir, w, h, a0, a1) : 0, fb = lb > 6 ? support(dir, w, h, b0, b1) : 0;
  return Math.min(fa, fb);          // both ends must continue: a single crossing edge isn't a pattern
}

/** Share of points just inside side a→b whose colour is close to the median colour there. */
function insideConsistency(rgba, w, h, a, b, c) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 1) return 0;
  let nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
  const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
  if (nx * (c[0] - mx) + ny * (c[1] - my) < 0) { nx = -nx; ny = -ny; }
  const cols = [];
  for (let t = 0.1; t <= 0.9; t += 0.8 / 31) {
    const x = Math.round(a[0] + (b[0] - a[0]) * t + nx * 4), y = Math.round(a[1] + (b[1] - a[1]) * t + ny * 4);
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const i = (y * w + x) * 4; cols.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
  }
  if (cols.length < 8) return 0;
  const med = [0, 1, 2].map(k => cols.map(c => c[k]).sort((p, q) => p - q)[cols.length >> 1]);
  return cols.filter(c => Math.hypot(c[0] - med[0], c[1] - med[1], c[2] - med[2]) < 36).length / cols.length;
}

/** Share of points along side a→b where the colours 3 px either side of it clearly differ. */
function crossContrast(rgba, w, h, a, b, thr = 18) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 1) return 0;
  const nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
  let n = 0, hit = 0;
  const px = (x, y) => { const xi = Math.round(x), yi = Math.round(y); if (xi < 0 || yi < 0 || xi >= w || yi >= h) return null; const i = (yi * w + xi) * 4; return [rgba[i], rgba[i + 1], rgba[i + 2]]; };
  for (let t = 0.08; t <= 0.92; t += 0.84 / 39) {
    const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
    const p = px(x + nx * 3, y + ny * 3), q = px(x - nx * 3, y - ny * 3);
    if (!p || !q) continue;
    n++; if (Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > thr) hit++;
  }
  return n ? hit / n : 0;
}

function inside(q, x, y) {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = q[i], [bx, by] = q[(i + 1) % 4], c = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (!s) s = Math.sign(c); else if (Math.sign(c) !== s) return false;
  }
  return true;
}

function medianColor(rgba, w, h, pts) {
  const cols = [];
  for (const [x, y] of pts) {
    const xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= w || yi >= h) continue;
    const i = (yi * w + xi) * 4; cols.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
  }
  if (cols.length < 4) return null;
  return [0, 1, 2].map(k => cols.map(c => c[k]).sort((a, b) => a - b)[cols.length >> 1]);
}
/**
 * Is the strip between the current side and a parallel line further out part of the card?
 * Compare it with what lies just beyond that line: clearly different → card (a coloured band, a
 * white edge strip). Same colour, or only a darker shade of it (a shadow) → table: don't expand.
 */
function stripIsCard(rgba, w, h, strip, beyond) {
  const a = medianColor(rgba, w, h, strip), b = medianColor(rgba, w, h, beyond);
  if (!a || !b) return false;
  const diff = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const sa = a[0] + a[1] + a[2] + 1, sb = b[0] + b[1] + b[2] + 1;
  const chroma = Math.hypot(a[0] / sa - b[0] / sb, a[1] / sa - b[1] / sb);
  const shadow = sa < sb - 6 && chroma < 0.04;   // same hue, a little darker
  return diff > 14 && !shadow;
}

/** Try moving each side outward to a parallel line when the strip between them is part of the card. */
function expandOutward(best, lines, dir, rgba, w, h) {
  let L = best.lines.slice();       // [a1, b1, a2, b2] in order around the quad
  const build = ls => { const p = [intersect(ls[0], ls[1]), intersect(ls[1], ls[2]), intersect(ls[2], ls[3]), intersect(ls[3], ls[0])]; return p.some(x => !x) ? null : orderPts(p); };
  const margin = 0.04 * Math.max(w, h);
  for (let s = 0; s < 4; s++) {
    // step outward one parallel line at a time, always comparing against the side accepted so far
    for (let step = 0; step < 4; step++) {
      const quad = build(L); if (!quad) break;
      const cx = quad.reduce((t, p) => t + p[0], 0) / 4, cy = quad.reduce((t, p) => t + p[1], 0) / 4;
      const cur = L[s];
      // signed distance from the quad's centre in cur's orientation (θ and θ+180° are the same
      // direction with ρ negated), so only lines on the SAME side, further out, qualify
      const sd = l => { const v = cx * Math.cos(l.th) + cy * Math.sin(l.th) - l.rho; return Math.abs(l.deg - cur.deg) > 90 ? -v : v; };
      const s0 = sd(cur), span = Math.sqrt(polyArea(quad));
      const out = l => Math.sign(sd(l)) === Math.sign(s0) ? Math.abs(sd(l)) - Math.abs(s0) : -1;
      const cands = lines.filter(l => l !== cur && angDiff(l.deg, cur.deg) <= 4 && out(l) > 2 && out(l) < span * 0.3)
        .sort((a, b) => out(a) - out(b));
      let next = null;
      for (const cand of cands) {
        const nl = L.slice(); nl[s] = cand;
        const q2 = build(nl);
        if (!q2 || !convex(q2) || q2.some(p => p[0] < -margin || p[1] < -margin || p[0] > w + margin || p[1] > h + margin)) continue;
        const pa = intersect(nl[(s + 3) % 4], cand), pb = intersect(cand, nl[(s + 1) % 4]);
        if (!pa || !pb || support(dir, w, h, pa, pb) < 0.55) continue;          // must be a real edge
        const outDist = p => -Math.sign(s0) * (p[0] * Math.cos(cur.th) + p[1] * Math.sin(cur.th) - cur.rho);
        if (outDist(pa) < 1 || outDist(pb) < 1) continue;                         // wholly outside, no crossing
        next = { nl, pa, pb };
        break;                                                                     // nearest valid line only
      }
      if (!next) break;
      const oa = intersect(L[(s + 3) % 4], cur), ob = intersect(cur, L[(s + 1) % 4]);
      const ox = -Math.sign(s0) * Math.cos(cur.th), oy = -Math.sign(s0) * Math.sin(cur.th); // outward normal
      const strip = [], beyond = [];
      for (let t = 0.15; t <= 0.85; t += 0.05) {
        const x0 = oa[0] + (ob[0] - oa[0]) * t, y0 = oa[1] + (ob[1] - oa[1]) * t;
        const x1 = next.pa[0] + (next.pb[0] - next.pa[0]) * t, y1 = next.pa[1] + (next.pb[1] - next.pa[1]) * t;
        for (const u of [0.3, 0.5, 0.7]) strip.push([x0 + (x1 - x0) * u, y0 + (y1 - y0) * u]);
        beyond.push([x1 + ox * 4, y1 + oy * 4], [x1 + ox * 7, y1 + oy * 7]);
      }
      if (!stripIsCard(rgba, w, h, strip, beyond)) break;   // shadow / table: stop here
      L = next.nl;                                           // part of the card: expand
    }
  }
  return build(L) || best.quad;
}

function bestQuad(dir, lines, w, h, rgba) {
  const minSide = Math.min(w, h) * 0.12, margin = 0.04 * Math.max(w, h);
  // opposite-side pairs: similar direction, clearly separated
  const pairs = [];
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
    if (angDiff(lines[i].deg, lines[j].deg) > 28) continue;
    pairs.push([lines[i], lines[j]]);
  }
  let best = null;
  for (let p = 0; p < pairs.length; p++) for (let q = p + 1; q < pairs.length; q++) {
    const [a1, a2] = pairs[p], [b1, b2] = pairs[q];
    if (angDiff(a1.deg, b1.deg) < 50) continue;            // the two pairs must cross
    const pts = [intersect(a1, b1), intersect(b1, a2), intersect(a2, b2), intersect(b2, a1)];
    if (pts.some(x => !x || x[0] < -margin || x[1] < -margin || x[0] > w + margin || x[1] > h + margin)) continue;
    const quad = orderPts(pts);
    if (!convex(quad)) continue;
    const area = polyArea(quad); if (area < w * h * 0.12) continue;
    const sides = [0, 1, 2, 3].map(i => [quad[i], quad[(i + 1) % 4]]);
    const lens = sides.map(([u, v]) => Math.hypot(v[0] - u[0], v[1] - u[1]));
    if (Math.min(...lens) < minSide) continue;
    const asp = (lens[0] + lens[2]) / (lens[1] + lens[3]);
    if (asp > 2.6 || asp < 0.38) continue;          // business-card proportions (incl. vertical cards, some perspective)
    const f = sides.map(([u, v]) => support(dir, w, h, u, v));
    if (Math.min(...f) < 0.3) continue;
    // long, continuously supported outline wins
    let score = f.reduce((s, x, i) => s + lens[i] * x * x, 0);
    // a real card is backed on ALL four sides; one long table/grain line plus partial sides is not
    score *= Math.min(...f) ** 2;
    // A card edge stops at the card's corners; lines of a checkerboard, tiles or wood grain keep
    // going. Penalise sides whose line is still backed by edges beyond both corners.
    for (const [u, v] of sides) {
      const ex = extension(dir, w, h, u, v);
      score *= 1 - 0.7 * ex;
    }
    // the card is normally framed around the middle of the photo
    if (!inside(quad, w / 2, h / 2)) score *= 0.5;
    // just inside a card edge the colour stays the card's colour; inside a checkerboard/tile line it alternates
    const cq = quad.reduce((t, p) => [t[0] + p[0] / 4, t[1] + p[1] / 4], [0, 0]);
    for (const [u, v] of sides) score *= 0.25 + 0.75 * insideConsistency(rgba, w, h, u, v, cq);
    // a card edge separates two different colours all along; a grain/texture line has table on both sides
    for (const [u, v] of sides) score *= 0.2 + 0.8 * crossContrast(rgba, w, h, u, v);
    if (!best || score > best.score) best = { quad, score, f, lines: [a1, b1, a2, b2] };
  }
  return best;
}

/* ---------- full-resolution snapping ---------- */
function sampler(src) {
  const g = src.getContext("2d", { willReadFrequently: true });
  const W = src.width, H = src.height, d = g.getImageData(0, 0, W, H).data;
  return (x, y, out) => {
    if (x < 0 || y < 0 || x > W - 1.001 || y > H - 1.001) { out[0] = out[1] = out[2] = -1; return; }
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = (y0 * W + x0) * 4, j = i + W * 4;
    for (let c = 0; c < 3; c++) {
      const a = d[i + c] + (d[i + 4 + c] - d[i + c]) * fx, b = d[j + c] + (d[j + 4 + c] - d[j + c]) * fx;
      out[c] = a + (b - a) * fy;
    }
  };
}

/** Move one side onto the exact boundary: strongest colour step along the normal, robust line fit. */
function snapSide(get, a, b, radius, inward) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
  let nx = -uy, ny = ux;                       // normal, flipped to point into the card
  if (nx * inward[0] + ny * inward[1] < 0) { nx = -nx; ny = -ny; }
  const pts = [], c0 = [0, 0, 0], c1 = [0, 0, 0];
  const M = 48;
  for (let k = 0; k < M; k++) {
    const t = 0.12 + 0.76 * k / (M - 1);      // stay away from (possibly rounded) corners
    const px = a[0] + (b[0] - a[0]) * t, py = a[1] + (b[1] - a[1]) * t;
    let best = 0, bo = 0;
    for (let o = -radius; o <= radius; o += 0.5) {
      // colour difference between 1.5 px outside and 1.5 px inside this offset
      get(px + nx * (o - 1.5), py + ny * (o - 1.5), c0); get(px + nx * (o + 1.5), py + ny * (o + 1.5), c1);
      if (c0[0] < 0 || c1[0] < 0) continue;
      const dd = Math.hypot(c1[0] - c0[0], c1[1] - c0[1], c1[2] - c0[2]);
      if (dd > best) { best = dd; bo = o; }
    }
    if (best > 8) pts.push([px + nx * bo, py + ny * bo, best]);
  }
  if (pts.length < M * 0.3) return null;
  // robust total-least-squares line: fit, drop points far from it, refit
  let use = pts;
  for (let it = 0; it < 3; it++) {
    const L = fitLine(use); if (!L) return null;
    const res = pts.map(p => Math.abs((p[0] - L.x) * L.nx + (p[1] - L.y) * L.ny));
    const sorted = [...res].sort((x, y) => x - y), med = sorted[sorted.length >> 1];
    const keep = pts.filter((_, i) => res[i] <= Math.max(1.5, med * 2.5));
    if (keep.length < 6) break;
    use = keep;
  }
  const L = fitLine(use); if (!L) return null;
  // express as θ/ρ
  return { th: Math.atan2(L.ny, L.nx), rho: L.x * L.nx + L.y * L.ny, n: use.length };
}
function fitLine(pts) {
  let sw = 0, mx = 0, my = 0;
  for (const p of pts) { sw += p[2]; mx += p[0] * p[2]; my += p[1] * p[2]; }
  if (!sw) return null; mx /= sw; my /= sw;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of pts) { const dx = p[0] - mx, dy = p[1] - my; sxx += p[2] * dx * dx; syy += p[2] * dy * dy; sxy += p[2] * dx * dy; }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);   // direction of the line
  return { x: mx, y: my, nx: -Math.sin(ang), ny: Math.cos(ang) };
}

function analyze(src) {
  const k = S / Math.max(src.width, src.height);
  const w = Math.round(src.width * k), h = Math.round(src.height * k);
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingQuality = "high"; g.drawImage(src, 0, 0, w, h);
  const rgba = g.getImageData(0, 0, w, h).data;
  let dir = edgeMap(rgba, w, h);
  let lines = houghLines(dir, w, h);
  let best = bestQuad(dir, lines, w, h, rgba);
  if (!best) { dir = edgeMap(rgba, w, h, true); lines = houghLines(dir, w, h); best = bestQuad(dir, lines, w, h, rgba); }
  const quad = best && expandOutward(best, lines, dir, rgba, w, h);
  return { k, w, h, rgba, dir, lines, best, quad };
}

/**
 * opts.live (camera preview): only report a card that is clearly visible — a false hit there would take a
 * photo by itself. Accepts the normal case, or a close-up where at least two real card edges were seen.
 */
export function detectEdges(src, opts = {}) {
  const a = analyze(src);
  const { w, h, rgba, k } = a;
  const toSrc = q => q.map(([x, y]) => [x / k, y / k]);
  let normal = null;
  if (a.quad) {
    const sides = [0, 1, 2, 3].map(i => [a.quad[i], a.quad[(i + 1) % 4]]);
    const cc = sides.map(([u, v]) => crossContrast(rgba, w, h, u, v));
    const touch = sides.filter(([u, v]) => nearBorder(u, v, w, h)).length;
    // clear colour change across the sides, or (low-contrast photos) at least the area outside differs from
    // the card just inside its edges; a text block inside an already-cropped card has paper on both sides
    const good = (cc.reduce((s, x) => s + x, 0) / 4 >= 0.55 && Math.min(...cc) >= 0.3) || ringDiffers(rgba, w, h, a.quad);
    // the usual case: a card lying on a table, background visible all round
    // A low-contrast card (black card on a dark desk) in a camera photo (4:3) with plenty of table around it
    // is still accepted; a close-up where the card fills most of the frame goes to the border-aware path.
    const camera = Math.abs(Math.max(w, h) / Math.min(w, h) - 4 / 3) < 0.06 && polyArea(a.quad) <= w * h * 0.6;
    if ((good || (camera && !opts.live)) && touch === 0) return refine(src, toSrc(a.quad), 1 / k);
    normal = { quad: a.quad, good };
  }
  // The card fills (part of) the frame: an already-cropped photo being cropped again, or a close-up.
  // Use the photo's own border as the card edge, trimming only real strips of table.
  const asp = Math.max(w, h) / Math.min(w, h);
  if (asp >= 1.25 && asp <= 2.4 || normal) {
    const f = frameQuad(a);
    if (f && opts.live && f.fixed.filter(x => !x).length < 2) return null;
    if (f) return refineLines(src, f.lines.map(L => ({ th: L.th, rho: L.rho / k })), f.fixed, 1 / k);
  }
  if (opts.live) return null;
  return normal ? refine(src, toSrc(normal.quad), 1 / k) : null;
}

/** Median colour of the ring outside the quad vs. just inside its edges, compared side by side. */
function ringDiffers(rgba, w, h, q) {
  const c = q.reduce((t, p) => [t[0] + p[0] / 4, t[1] + p[1] / 4], [0, 0]);
  let differ = 0, n = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    if (nx * (c[0] - mx) + ny * (c[1] - my) < 0) { nx = -nx; ny = -ny; }   // inward
    const inn = [], out = [];
    for (let t = 0.15; t <= 0.85; t += 0.05) {
      const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
      inn.push([x + nx * 5, y + ny * 5]);
      out.push([x - nx * 8, y - ny * 8]);
    }
    const ci = medianColor(rgba, w, h, inn), co = medianColor(rgba, w, h, out);
    if (!ci || !co) continue;
    n++; if (Math.hypot(ci[0] - co[0], ci[1] - co[1], ci[2] - co[2]) > 7) differ++;
  }
  return n === 4 && differ === 4;
}

const nearBorder = (u, v, w, h, f = 0.025) => {
  const mx = w * f, my = h * f;
  return (u[1] < my && v[1] < my) || (u[1] > h - my && v[1] > h - my) || (u[0] < mx && v[0] < mx) || (u[0] > w - mx && v[0] > w - mx);
};

/**
 * Start from the photo's four borders; move a border inward only onto a real edge near it (≤25%) that has
 * a strip of table outside it. [top, right, bottom, left] lines in analysis pixels + which are borders.
 */
function frameQuad(a) {
  const { w, h, rgba, dir, lines } = a;
  const R = Math.PI / 180;
  const border = [{ th: 90 * R, rho: 0, deg: 90 }, { th: 0, rho: w, deg: 0 }, { th: 90 * R, rho: h, deg: 90 }, { th: 0, rho: 0, deg: 0 }];
  const dims = [h, w, h, w];
  const cands = [];
  for (let s = 0; s < 4; s++) {
    const horiz = s % 2 === 0, dim = dims[s], len = horiz ? w : h;
    const maxD = Math.floor(dim * 0.25), minD = Math.max(1, dim * 0.004);
    // 1. Every straight line in the zone next to this border (depth at each end, coarse 2 px grid) that is
    //    well backed by edges running along it and has a colour change across it.
    const P = (d, at) => horiz ? [at, s === 0 ? d : h - d] : [s === 3 ? d : w - d, at];
    const evalLine = (d1, d2) => {
      if (d1 < minD || d2 < minD || d1 > maxD || d2 > maxD || Math.abs(d1 - d2) > len * 0.07) return null;  // ≤ ~4° tilt
      const pa = P(d1, 0), pb = P(d2, len);
      const sup = support(dir, w, h, pa, pb);
      if (sup < 0.6 || crossContrast(rgba, w, h, pa, pb, 9) < 0.6) return null;
      return { sup, d1, d2, depth: Math.max(d1, d2), pa, pb };
    };
    const found = [];
    for (let d1 = Math.ceil(minD); d1 <= maxD; d1 += 2) for (let d2 = Math.ceil(minD); d2 <= maxD; d2 += 2) {
      const c = evalLine(d1, d2); if (c) found.push(c);
    }
    // keep distinct lines (strongest within ±4 px), then fine-tune each to 1 px
    found.sort((x, y) => y.sup - x.sup);
    const lines4 = [];
    for (const c of found) if (!lines4.some(o => Math.abs(o.d1 - c.d1) <= 4 && Math.abs(o.d2 - c.d2) <= 4)) lines4.push(c);
    const tuned = lines4.map(c0 => { let b = c0; for (let e1 = -2; e1 <= 2; e1++) for (let e2 = -2; e2 <= 2; e2++) { const c = evalLine(c0.d1 + e1, c0.d2 + e2); if (c && c.sup > b.sup) b = c; } return b; })
      .sort((x, y) => (x.d1 + x.d2) - (y.d1 + y.d2));
    // 2. Colour of everything between the border and a line, and how uniform it is (a narrow shadow of
    //    the same hue counts as table).
    const stripStats = c => {
      const pts = [];
      for (let t = 0.1; t <= 0.9; t += 0.05) for (const f of [0.15, 0.35, 0.5, 0.65, 0.85]) {
        const x = c.pa[0] + (c.pb[0] - c.pa[0]) * t, y = c.pa[1] + (c.pb[1] - c.pa[1]) * t, dd = (c.d1 + (c.d2 - c.d1) * t) * f;
        pts.push(s === 0 ? [x, y - (c.d1 + (c.d2 - c.d1) * t) + dd] : s === 2 ? [x, y + (c.d1 + (c.d2 - c.d1) * t) - dd] : s === 3 ? [x - (c.d1 + (c.d2 - c.d1) * t) + dd, y] : [x + (c.d1 + (c.d2 - c.d1) * t) - dd, y]);
      }
      const med = medianColor(rgba, w, h, pts); if (!med) return { med: null, uni: 0 };
      const sm = med[0] + med[1] + med[2] + 1;
      // the table's own variation (texture, noise, light falloff): median distance from the median colour
      const dev = [];
      for (const [x, y] of pts) { const xi = Math.round(x), yi = Math.round(y); if (xi < 0 || yi < 0 || xi >= w || yi >= h) continue; const i = (yi * w + xi) * 4; dev.push(Math.hypot(rgba[i] - med[0], rgba[i + 1] - med[1], rgba[i + 2] - med[2])); }
      dev.sort((p, q) => p - q);
      const tol = Math.min(45, Math.max(10, 3 * (dev[dev.length >> 1] || 0)));
      let ok = 0, n = 0;
      for (const [x, y] of pts) {
        const xi = Math.round(x), yi = Math.round(y); if (xi < 0 || yi < 0 || xi >= w || yi >= h) continue;
        const i = (yi * w + xi) * 4, r = rgba[i], g = rgba[i + 1], bl = rgba[i + 2], sp = r + g + bl + 1; n++;
        const close = Math.hypot(r - med[0], g - med[1], bl - med[2]) < 45;
        const shade = sp < sm && sp > 0.25 * sm && Math.hypot(r / sp - med[0] / sm, g / sp - med[1] / sm) < 0.03 + 0.12 * (1 - sp / sm);   // same table in shadow (darkens, even deeply, but doesn't blacken; hue gets noisier the darker it is)
        if (close || shade) ok++;
      }
      return { med, tol, uni: n ? ok / n : 0 };
    };
    // fraction of points just inside the line that are NOT table colour (i.e. the card starts here)
    const insideNotTable = (c, med, tol) => {
      const sm = med[0] + med[1] + med[2] + 1; let not = 0, n = 0;
      for (let t = 0.08; t <= 0.92; t += 0.04) {
        const d = c.d1 + (c.d2 - c.d1) * t + 3, [x, y] = P(d, len * t), xi = Math.round(x), yi = Math.round(y);
        if (xi < 0 || yi < 0 || xi >= w || yi >= h) continue;
        const i = (yi * w + xi) * 4, r = rgba[i], g = rgba[i + 1], bl = rgba[i + 2], sp = r + g + bl + 1; n++;
        const table = Math.hypot(r - med[0], g - med[1], bl - med[2]) < tol || (sp < sm - 6 && sp > 0.25 * sm && Math.hypot(r / sp - med[0] / sm, g / sp - med[1] / sm) < 0.03 + 0.12 * (1 - sp / sm));
        if (!table) not++;
      }
      return n ? not / n : 0;
    };
    // The card's edge: the best-supported line with only table (or its shadow) outside it, up to the
    // border, and card — not table — right inside it. A printed band's inner line has band in its strip;
    // the shadow-to-table line has shadow inside it; a tilted line crossing the edge has table inside it.
    let best = null;
    for (const c of tuned) {
      const st = stripStats(c);
      // a strip only a few pixels wide is partly the blurred edge itself: be less strict there
      if (!st.med || st.uni < (c.depth <= dim * 0.025 ? 0.75 : 0.9)) continue;
      if (insideNotTable(c, st.med, st.tol) < 0.8) continue;
      // about equally strong: the one nearer the border (keeps the card's own band)
      const distinct = best && Math.abs(c.depth - best.depth) > 6;   // a different line, not a variant of the same edge
      if (!best || (!distinct && c.sup > best.sup) || (distinct && (c.sup > best.sup + 0.05 || (Math.abs(c.sup - best.sup) <= 0.05 && c.depth < best.depth)))) best = { ...c, color: st.med };
    }
    if (best) {
      const [x1, y1] = best.pa, [x2, y2] = best.pb;
      const th = Math.atan2(x2 - x1, -(y2 - y1));                      // normal of the line through pa, pb
      best.L = { th, rho: x1 * Math.cos(th) + y1 * Math.sin(th), deg: ((th * 180 / Math.PI) % 180 + 180) % 180 };
      cands[s] = best;
    }
  }
  // Accept strips that share a colour with another side's strip (the same table), or a single very
  // thin one; a thicker lone strip is more likely a printed band on the card and is kept.
  const out = border.slice(), fixed = [true, true, true, true];
  const sim = (x, y) => {                     // same hue = same table (one strip may lie in the card's shadow)
    if (!x || !y) return false;
    const sx = x[0] + x[1] + x[2] + 1, sy = y[0] + y[1] + y[2] + 1;
    return Math.hypot(x[0] / sx - y[0] / sy, x[1] / sx - y[1] / sy) < 0.025 && Math.abs(sx - sy) < 240;
  };
  for (let s = 0; s < 4; s++) {
    const c = cands[s]; if (!c || !c.color) continue;
    const opp = cands[(s + 2) % 4], adj = [cands[(s + 1) % 4], cands[(s + 3) % 4]];
    const sharedOpp = opp && sim(opp.color, c.color), sharedAdj = adj.some(o => o && sim(o.color, c.color));
    // How deep a strip may be trimmed depends on the evidence that it is table, not a printed band:
    //  same table on the opposite side (a close-up: strips above and below the card) → up to 25%
    //  same table on a neighbouring side → up to 12%;  a lone strip → only a thin one (≤ 4%)
    const lim = sharedOpp ? 0.25 : sharedAdj ? 0.12 : 0.04;
    if (c.depth <= dims[s] * lim) { out[s] = c.L; fixed[s] = false; }
  }
  return { lines: out, fixed };
}

/** Snap a rough quad (source pixels) onto the exact card boundary. */
export function refine(src, quad, scale = 4) {
  const lineOf = (a, b) => { const l = Math.hypot(b[0] - a[0], b[1] - a[1]); const nx = -(b[1] - a[1]) / l, ny = (b[0] - a[0]) / l; return { th: Math.atan2(ny, nx), rho: a[0] * nx + a[1] * ny }; };
  const o = orderPts(quad);
  return refineLines(src, [0, 1, 2, 3].map(i => lineOf(o[i], o[(i + 1) % 4])), [false, false, false, false], scale);
}

/**
 * lines: 4 side lines in order around the card (source pixels). Sides marked fixed are the photo's
 * own border: kept exactly (not snapped, not shrunk), so cropping a saved photo again never eats into it.
 */
function refineLines(src, lines, fixed, scale = 4) {
  const get = sampler(src);
  const corners = ls => [0, 1, 2, 3].map(i => intersect(ls[(i + 3) % 4], ls[i]));
  const rough = corners(lines); if (rough.some(p => !p)) return null;
  const cx = rough.reduce((s, p) => s + p[0], 0) / 4, cy = rough.reduce((s, p) => s + p[1], 0) / 4;
  const radius = Math.max(8, Math.round(scale * 6)), tol = scale * 8;
  const distTo = (L, p) => Math.abs(p[0] * Math.cos(L.th) + p[1] * Math.sin(L.th) - L.rho);
  const out = lines.map((L, i) => {
    if (fixed[i]) return L;
    const a = rough[i], b = rough[(i + 1) % 4];
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    const S2 = snapSide(get, a, b, radius, [cx - mx, cy - my]);
    return S2 && distTo(S2, a) <= tol && distTo(S2, b) <= tol ? S2 : L;
  });
  // Pull non-border sides in very slightly (0.2% of the card size, at least 1.5 px) so the blurred
  // pixels where card and table blend are cut off: no thin rim of table colour around the card.
  const area = polyArea(rough), d = Math.max(1.5, Math.sqrt(area) * 0.002);
  const shrunk = out.map((L, i) => {
    if (fixed[i]) return L;
    const v = cx * Math.cos(L.th) + cy * Math.sin(L.th) - L.rho;   // centre side of the line
    return { th: L.th, rho: L.rho + Math.sign(v) * d };
  });
  const pts = corners(shrunk);
  if (pts.some(p => !p)) return orderPts(rough);
  return orderPts(pts);
}



