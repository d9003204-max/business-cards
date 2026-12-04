// Live camera: shows the viewfinder, outlines the card in real time and takes the photo by itself once the
// card has been held steady. Batch mode keeps the camera open and hands every shot to onShot.
import * as IMG from "./image.js?v=9";

const $ = s => document.querySelector(s);
const STEADY_FRAMES = 4;        // consecutive detections in (almost) the same place
const STEADY_MOVE = 0.012;      // corner movement allowed between them, as a share of the frame diagonal
const MIN_AREA = 0.12;          // the card must fill at least this share of the frame…
const MIN_CARD_PX = 1100;       // …and its long side at least this many camera pixels, so small print stays sharp
const PREVIEW = 960;            // detection runs on a copy this size (long side)
const BURST = 5, BURST_GAP = 70; // when shooting, keep the sharpest of a few frames (hand shake, focus)
const FULL_MAX = 2600;          // longest side kept from a camera frame

export const supported = () => !!navigator.mediaDevices?.getUserMedia;

/**
 * Resolves when the camera closes: { canvas, quad } for a single shot, { library: true } when the user
 * chose the photo album, { fallback: true } when the camera can't be used, or {} when cancelled.
 * Batch mode: every shot goes to opts.onShot(canvas, quad) and the camera stays open; resolves { count }.
 */
export function open(opts = {}) {
  return new Promise(async resolve => {
    const ov = $("#cam"), video = $("#camVideo"), poly = $("#camPoly"), msg = $("#camMsg");
    const batchSw = $("#camBatch"), count = $("#camN"), done = $("#camDone"), flash = $("#camFlash");
    let batch = !!opts.batch, shots = 0, running = true, stream = null;
    let prev = null, steady = 0, armed = true, lost = 0, busy = false, lastQuad = null;
    batchSw.checked = batch; batchSw.parentElement.hidden = !opts.onShot;
    count.textContent = "0"; done.hidden = true; poly.setAttribute("points", ""); ov.classList.remove("ready");
    ov.hidden = false; document.body.classList.add("cropping");
    const say = (t, kind = "") => { msg.textContent = t; msg.className = "camMsg " + kind; };

    const finish = r => {
      running = false; ov.hidden = true; document.body.classList.remove("cropping");
      stream?.getTracks().forEach(t => t.stop()); video.srcObject = null;
      resolve(r);
    };
    $("#camClose").onclick = () => finish(batch ? { count: shots } : {});
    done.onclick = () => finish({ count: shots });
    // iPhone only opens a file picker from inside the tap itself, so click the inputs right here
    $("#camLib").onclick = () => { (batch ? opts.inputs?.multi : opts.inputs?.lib)?.click(); finish({ library: true, batch }); };
    $("#camSys").onclick = () => { opts.inputs?.sys?.click(); finish({ fallback: true }); };
    batchSw.onchange = () => { batch = batchSw.checked; done.hidden = !batch || !shots; say(batch ? "連拍：一張拍完換下一張，最後按「完成」" : "把名片放進畫面"); };

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: "environment" }, width: { ideal: 4032 }, height: { ideal: 3024 } },
      });
      await bestTrackSettings(stream.getVideoTracks()[0]);
    } catch (e) {
      console.error(e);
      say("無法開啟相機（可能沒有給權限）。可以改用系統相機拍照。", "err");
      $("#camSys").hidden = false;
      return;
    }
    $("#camSys").hidden = true;
    video.srcObject = stream;
    try { await video.play(); } catch {}
    say(batch ? "連拍：一張拍完換下一張，最後按「完成」" : "把名片放進畫面，對準後會自動拍下");

    // map a point in video pixels to screen pixels (the video is shown with object-fit: cover)
    const toScreen = ([x, y]) => {
      const W = ov.clientWidth, H = ov.clientHeight, vw = video.videoWidth, vh = video.videoHeight;
      const s = Math.max(W / vw, H / vh);
      return [(x * vw) * s + (W - vw * s) / 2, (y * vh) * s + (H - vh * s) / 2];
    };
    const small = document.createElement("canvas");

    async function shoot(quadN) {
      if (busy) return; busy = true;
      try {
        // full-resolution frames (≤ 2600 px): keep the sharpest, then refine the corners on it
        say("拍攝中，請保持不動…", "ok");
        const full = await sharpestFrame(video, quadN);
        flash.hidden = false; setTimeout(() => (flash.hidden = true), 180);
        let quad = null;
        if (quadN) {
          quad = quadN.map(([x, y]) => [x * full.width, y * full.height]);
          try { quad = IMG.refine(full, quad, full.width / small.width) || quad; } catch {}
        }
        quad ||= IMG.detectQuad(full) || IMG.insetQuad(full.width, full.height, 0.04);
        if (!batch) { finish({ canvas: full, quad }); return; }
        shots++; count.textContent = shots; done.hidden = false;
        say(`已拍 ${shots} 張，換下一張名片`, "ok");
        await opts.onShot?.(full, quad);
      } finally { busy = false; }
    }
    $("#camShot").onclick = () => shoot(lastQuad && Date.now() - lastQuad.t < 800 ? lastQuad.q : null);

    // detection loop: never overlapping, as fast as the phone allows
    const loop = () => {
      if (!running) return;
      if (video.readyState >= 2 && video.videoWidth && !busy) {
        const vw = video.videoWidth, vh = video.videoHeight, k = PREVIEW / Math.max(vw, vh);
        small.width = Math.round(vw * k); small.height = Math.round(vh * k);
        small.getContext("2d").drawImage(video, 0, 0, small.width, small.height);
        const q = IMG.detectLive(small);
        if (q) {
          const qn = q.map(([x, y]) => [x / small.width, y / small.height]);
          lastQuad = { q: qn, t: Date.now() };
          poly.setAttribute("points", qn.map(p => toScreen(p).join(",")).join(" "));
          ov.classList.add("ready");
          const area = polyArea(q) / (small.width * small.height);
          // long side of the card in camera pixels: too few and the small print comes out soft
          const longPx = Math.max(...q.map((p, i) => Math.hypot(p[0] - q[(i + 1) % 4][0], p[1] - q[(i + 1) % 4][1]))) * video.videoWidth / small.width;
          const needPx = Math.min(MIN_CARD_PX, 0.5 * Math.max(video.videoWidth, video.videoHeight));
          const moved = prev ? Math.max(...qn.map((p, i) => Math.hypot(p[0] - prev[i][0], p[1] - prev[i][1]))) / Math.SQRT2 : 1;
          steady = moved < STEADY_MOVE ? steady + 1 : 1;
          // after a shot in batch mode, wait for the next card (the old one taken away or clearly moved)
          if (!armed && moved > 0.15) armed = true;
          prev = qn; lost = 0;
          if (area < MIN_AREA || longPx < needPx) { say("名片再靠近一點，字才會清楚"); steady = 0; }
          else if (!armed) say(`已拍 ${shots} 張，換下一張名片`, "ok");
          else if (steady >= STEADY_FRAMES) { armed = false; steady = 0; shoot(qn); }
          else say("對準了，請保持不動…", "ok");
        } else {
          if (++lost >= 2) { poly.setAttribute("points", ""); ov.classList.remove("ready"); prev = null; steady = 0; armed = true; }
          if (lost >= 2 && !busy) say(batch && shots ? `已拍 ${shots} 張，放下一張名片` : "把名片放進畫面，背景和名片顏色不同效果最好");
        }
      }
      setTimeout(loop, 60);
    };
    loop();
  });
}

/** Ask the camera for its full resolution and continuous focus where the browser lets us. */
async function bestTrackSettings(track) {
  try {
    const cap = track?.getCapabilities?.(); if (!cap) return;
    const want = {};
    if (cap.width?.max && cap.height?.max) {
      // largest size with the sensor's 4:3 shape when offered, else the largest available
      const w = cap.width.max, h = cap.height.max;
      Object.assign(want, w * 3 === h * 4 || h * 3 === w * 4 ? { width: w, height: h } : { width: { ideal: w }, height: { ideal: h } });
    }
    const adv = [];
    if (cap.focusMode?.includes("continuous")) adv.push({ focusMode: "continuous" });
    if (cap.exposureMode?.includes("continuous")) adv.push({ exposureMode: "continuous" });
    if (adv.length) want.advanced = adv;
    if (Object.keys(want).length) await track.applyConstraints(want);
  } catch (e) { console.warn("camera settings", e); }
}

/**
 * Grab a few frames over ~0.3 s and keep the sharpest (most fine detail inside the card), so a frame
 * taken while the hand moved or the lens was still focusing is not the one saved.
 */
async function sharpestFrame(video, quadN) {
  const vw = video.videoWidth, vh = video.videoHeight, k = Math.min(1, FULL_MAX / Math.max(vw, vh));
  const W = Math.round(vw * k), H = Math.round(vh * k);
  let best = null, bestScore = -1, cur = IMG.canvas(W, H);
  for (let i = 0; i < BURST; i++) {
    if (i) await nextFrame(video);
    const g = cur.getContext("2d", { willReadFrequently: true });
    g.drawImage(video, 0, 0, W, H);
    const sc = sharpness(g, W, H, quadN);
    if (sc > bestScore) { const t = best; best = cur; bestScore = sc; cur = t || IMG.canvas(W, H); }
  }
  return best;
}
const nextFrame = video => new Promise(ok => {
  const t = setTimeout(ok, BURST_GAP + 40);
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => { clearTimeout(t); setTimeout(ok, BURST_GAP - 30); });
});
/** Mean squared Laplacian of a patch in the middle of the card (higher = sharper). */
function sharpness(g, W, H, quadN) {
  let cx = 0.5, cy = 0.5, sw = 0.3, sh = 0.3;
  if (quadN) {
    const xs = quadN.map(p => p[0]), ys = quadN.map(p => p[1]);
    cx = (Math.min(...xs) + Math.max(...xs)) / 2; cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    sw = (Math.max(...xs) - Math.min(...xs)) * 0.6; sh = (Math.max(...ys) - Math.min(...ys)) * 0.6;
  }
  const pw = Math.max(16, Math.min(640, Math.round(sw * W))), ph = Math.max(16, Math.min(640, Math.round(sh * H)));
  const x0 = Math.max(0, Math.min(W - pw, Math.round(cx * W - pw / 2))), y0 = Math.max(0, Math.min(H - ph, Math.round(cy * H - ph / 2)));
  const d = g.getImageData(x0, y0, pw, ph).data, Y = new Float32Array(pw * ph);
  for (let i = 0; i < Y.length; i++) Y[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
  let s = 0, n = 0;
  for (let y = 1; y < ph - 1; y++) for (let x = 1; x < pw - 1; x++) {
    const i = y * pw + x, l = 4 * Y[i] - Y[i - 1] - Y[i + 1] - Y[i - pw] - Y[i + pw];
    s += l * l; n++;
  }
  return n ? s / n : 0;
}

function polyArea(q) { let a = 0; for (let i = 0; i < 4; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % 4]; a += x1 * y2 - x2 * y1; } return Math.abs(a) / 2; }
