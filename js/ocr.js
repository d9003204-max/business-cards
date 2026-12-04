// Card recognition.
//  1. AI (Claude, vision + structured JSON output): near-exact transcription incl. Chinese,
//     needs the user's own Anthropic API key, which never leaves the phone except to api.anthropic.com.
//  2. On-device Tesseract fallback (free, offline after first use, less accurate).
import { blobToDataURL } from "./db.js";
import { forOcr } from "./image.js?v=9";

export const FIELD_KEYS = ["name", "nameEn", "title", "department", "company", "companyEn",
  "mobile", "phone", "fax", "email", "website", "line", "address", "taxId"];

const SDK_URL = "https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.9.0/+esm";
const TESS_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
export const AI_MODEL = "claude-opus-5-5";

const str = d => ({ type: "string", description: d });
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [...FIELD_KEYS, "lines", "uncertain"],
  properties: {
    name: str("中文姓名（或名片上的主要姓名）"),
    nameEn: str("英文姓名"),
    title: str("職稱，多個職稱以「 / 」分隔"),
    department: str("部門"),
    company: str("公司全名（中文優先）"),
    companyEn: str("公司英文名"),
    mobile: str("手機，多支以「 / 」分隔"),
    phone: str("市話／公司電話，含分機，多支以「 / 」分隔"),
    fax: str("傳真"),
    email: str("Email，多個以「 / 」分隔"),
    website: str("網址"),
    line: str("LINE ID"),
    address: str("地址（含郵遞區號）"),
    taxId: str("統一編號"),
    lines: { type: "array", items: { type: "string" }, description: "名片上每一行文字，依閱讀順序，逐字照抄" },
    uncertain: { type: "array", items: { type: "string", enum: FIELD_KEYS }, description: "有任何一個字看不清楚、不確定的欄位名稱" },
  },
};

const PROMPT = `這是一張名片的照片（若有兩張，分別是正面與背面）。請把名片上的資料逐字、精確地轉錄到各欄位。

規則：
- 一字不差照抄名片上印的文字，包括繁體／簡體、大小寫、標點與電話的分隔符號；不要翻譯、不要改寫、不要自行補字或猜測。
- 名片上沒有的欄位填空字串 ""。看不清楚的字寧可留空，也不要猜。
- 電話保留原格式與分機（例如 "02-2345-6789 #123"）。「手機」是行動電話（台灣通常 09 開頭或 +886 9），其餘電話放「電話」。
- 同一欄位有多個值時，以「 / 」分隔。
- 地址照名片上的寫法，含郵遞區號。
- lines 依閱讀順序列出名片上的每一行文字（正反面都要），用來讓使用者核對。
- uncertain 列出有任何字模糊、被遮住或你不確定的欄位（例如 "name"、"phone"），都看得清楚就給空陣列。`;

let sdkP;
async function client(apiKey) {
  sdkP ||= import(SDK_URL).catch(e => { sdkP = null; throw e; });
  const { default: Anthropic } = await sdkP;
  // The key is typed in by the phone's owner and stored only on this phone.
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
}

/** blobs: [front, back?] image Blobs. Returns {fields, lines}. */
export async function aiExtract(blobs, apiKey, onStatus = () => {}) {
  onStatus("連線 AI 辨識中…");
  const anthropic = await client(apiKey);
  const content = [];
  for (const b of blobs) {
    const url = await blobToDataURL(b);
    const [, media, data] = url.match(/^data:([^;]+);base64,(.*)$/);
    content.push({ type: "image", source: { type: "base64", media_type: media, data } });
  }
  content.push({ type: "text", text: PROMPT });
  onStatus("AI 正在讀取名片…");
  const res = await anthropic.beta.messages.create({
    model: AI_MODEL,
    max_tokens: 8000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
    messages: [{ role: "user", content }],
  });
  if (res.stop_reason === "refusal") throw new Error("AI 拒絕處理這張圖片");
  if (res.stop_reason === "max_tokens") throw new Error("AI 回覆不完整，請重試");
  const text = res.content.filter(b => b.type === "text").map(b => b.text).join("");
  const out = JSON.parse(text);
  const fields = {};
  for (const k of FIELD_KEYS) fields[k] = typeof out[k] === "string" ? out[k].trim() : "";
  const lines = Array.isArray(out.lines) ? out.lines.filter(l => typeof l === "string" && l.trim()) : [];
  // the AI reports whole fields it could not read clearly (no per-character detail)
  const unsure = {};
  if (Array.isArray(out.uncertain)) for (const k of out.uncertain) if (FIELD_KEYS.includes(k) && fields[k]) unsure[k] = "all";
  return { fields, lines, unsure };
}

/** Key check without spending tokens: look up the model with this key. */
export async function testKey(apiKey) {
  const anthropic = await client(apiKey);
  await anthropic.models.retrieve(AI_MODEL);
}

export function explainAiError(e) {
  const s = e?.status;
  if (s === 401) return "API 金鑰無效，請到「設定」重新輸入";
  if (s === 403) return "這把 API 金鑰沒有權限使用此模型";
  if (s === 402 || /credit|billing/i.test(e?.message || "")) return "API 帳戶餘額不足，請到 Anthropic Console 儲值";
  if (s === 429) return "AI 使用量暫時達上限，請稍後再試";
  if (s >= 500) return "AI 服務暫時忙碌，請稍後再試";
  if (!navigator.onLine) return "目前沒有網路，已改用手機內建辨識";
  return e?.message ? "AI 辨識失敗：" + e.message : "AI 辨識失敗";
}

/* ---------------- on-device OCR ---------------- */
let workerP;
// Tesseract reports some failures (e.g. a model download that 404s) only through errorHandler,
// leaving its promise pending forever; route those errors here so the caller sees them.
let failNow = null;
const failed = () => new Promise((_, rej) => (failNow = rej));
const timeout = (ms, msg) => new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms));
function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
}
async function worker(onProgress) {
  workerP ||= (async () => {
    if (!window.Tesseract) await loadScript(TESS_URL);
    const w = await Promise.race([
      window.Tesseract.createWorker(["chi_tra", "eng"], 1, { logger: m => worker.cb?.(m), errorHandler: e => failNow?.(e instanceof Error ? e : new Error(String(e))) }),
      failed(), timeout(180000, "下載辨識模型逾時"),
    ]);
    // Treat the card as one block of sparse text; keep spaces between words.
    await w.setParameters({ tessedit_pageseg_mode: "11", preserve_interword_spaces: "1" });
    return w;
  })().catch(e => { workerP = null; throw e; });
  worker.cb = onProgress;
  return workerP;
}

/** Free the space used by the on-device engines: cached engine/model files + Tesseract's model store. */
export async function clearLocalEngine() {
  if (workerP) { try { (await workerP).terminate(); } catch {} workerP = null; }
  if (paddle) { paddle.terminate(); paddle = null; }
  if (window.caches) {
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      for (const req of await c.keys()) if (/tesseract|projectnaptha|onnxruntime|ppocr/.test(req.url)) await c.delete(req);
    }
  }
  // tesseract.js keeps downloaded models in IndexedDB via idb-keyval's default database
  await new Promise(r => { const q = indexedDB.deleteDatabase("keyval-store"); q.onsuccess = q.onerror = q.onblocked = () => r(); });
}

/* ---------------- PaddleOCR (primary free engine) ---------------- */
let paddle = null, seq = 0;
const pending = new Map();
function paddleWorker() {
  if (paddle) return paddle;
  paddle = new Worker(new URL("./paddle-worker.js?v=3", import.meta.url), { type: "module" });
  paddle.onmessage = e => { const p = pending.get(e.data.id); if (p) p(e.data); };
  paddle.onerror = e => { for (const p of pending.values()) p({ type: "error", message: e.message || "辨識引擎無法啟動" }); };
  return paddle;
}
function paddleRun(canvas, onMsg, orient = false) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const g = canvas.getContext("2d", { willReadFrequently: true });
    const img = g.getImageData(0, 0, canvas.width, canvas.height);
    pending.set(id, m => {
      if (m.type === "result") { pending.delete(id); resolve(m); }
      else if (m.type === "error") { pending.delete(id); reject(new Error(m.message)); }
      else onMsg(m);
    });
    paddleWorker().postMessage({ id, type: "recognize", orient, width: img.width, height: img.height, data: img.data }, [img.data.buffer]);
  });
}

/**
 * PaddleOCR PP-OCRv5 on the phone. canvases: [front, back?].
 * turns: for each photo, quarter turns clockwise needed to make its text upright (0 = already upright).
 */
export async function paddleExtract(canvases, onStatus = () => {}, onProgress = () => {}) {
  const lines = [], turns = [];
  for (const c of canvases) {
    const r = await Promise.race([paddleRun(c, m => {
      if (m.stage === "download") {
        onStatus(`下載中文辨識模型（只有第一次）${Math.round(m.loaded / m.total * 100)}%`); onProgress(m.loaded / m.total);
      } else if (m.stage === "init") onStatus("啟動辨識引擎…");
      else if (m.stage === "detect") onStatus("找出名片上的文字…");
      else if (m.stage === "orient") onStatus("判斷文字方向…");
      else if (m.stage === "rec") { onStatus(`辨識文字中 ${m.loaded + 1}/${m.total}`); onProgress((m.loaded + 1) / m.total); }
    }, true), timeout(300000, "辨識逾時")]);
    lines.push(...r.lines); turns.push(r.turn || 0);
  }
  // normalise character by character so each character keeps its probability
  const clean = lines.map(l => {
    let text = "", cc = [];
    [...l.text].forEach((ch, i) => { const n = ch.normalize("NFKC"); text += n; for (let k = 0; k < n.length; k++) cc.push(l.cc?.[i] ?? 1); });
    const a = text.length - text.trimStart().length, b = text.trimEnd().length;
    return { text: text.slice(a, b), cc: cc.slice(a, b), h: l.h };
  }).filter(l => l.text);
  const fields = parseCard(clean.map(l => l.text).join("\n"), clean.map(l => l.h));
  return { fields, lines: clean.map(l => l.text), lineConf: clean.map(l => l.cc), unsure: fieldConfidence(fields, clean), turns };
}

/* ---------------- confidence ---------------- */
// Measured on 64 test cards: below 0.8 catches ~80% of misread characters while flagging ~1% of correct ones.
export const LOW_CONF = 0.8;

// semi-global alignment of value v against line text t: for each character of v, the index in t (or -1)
function alignInto(v, t) {
  const a = [...v], b = [...t], n = a.length, m = b.length;
  const D = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = 1; i <= n; i++) D[i][0] = i;
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) D[i][j] = Math.min(D[i - 1][j] + 1, D[i][j - 1] + 1, D[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  let j = 0, best = Infinity; for (let k = 0; k <= m; k++) if (D[n][k] < best) { best = D[n][k]; j = k; }
  const map = new Array(n).fill(-1), same = new Array(n).fill(false); let i = n;
  while (i > 0 && j > 0) {
    if (D[i][j] === D[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) { map[i - 1] = j - 1; same[i - 1] = a[i - 1] === b[j - 1]; i--; j--; }
    else if (D[i][j] === D[i - 1][j] + 1) i--; else j--;
  }
  return { dist: best, map, same };
}

/**
 * For each filled field, which characters the recogniser was unsure about (probability < LOW_CONF) or our
 * clean-up changed (e.g. l→1 in an email). Returns { field: [character indexes] } for fields to check.
 */
export function fieldConfidence(fields, lines) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!v || typeof v !== "string") continue;
    const val = [...v];
    let best = null;
    for (const L of lines) {
      const r = alignInto(v, L.text);
      if (!best || r.dist < best.r.dist) best = { r, L };
    }
    if (!best || best.r.dist > val.length * 0.5) continue;        // value not found on the card (typed / derived)
    const low = [];
    val.forEach((ch, i) => {
      if (/\s/.test(ch)) return;
      const j = best.r.map[i];
      if (j < 0) return;
      const tch = [...best.L.text];
      // map code-point index j to the UTF-16 index used by the probability array
      const u16 = tch.slice(0, j).join("").length;
      if (!best.r.same[i] || (best.L.cc[u16] ?? 1) < LOW_CONF) low.push(i);
    });
    if (low.length) out[k] = low;
  }
  return out;
}

/** canvases: [front, back?]. Tesseract — used only if PaddleOCR cannot run on this phone. */
export async function localExtract(canvases, onStatus = () => {}, onProgress = () => {}) {
  const names = { "loading tesseract core": "載入辨識引擎", "loading language traineddata": "下載中文辨識模型（首次約 10 MB）", "initializing api": "初始化", "recognizing text": "辨識文字中" };
  const w = await worker(m => {
    if (names[m.status]) onStatus(names[m.status] + (m.progress ? ` ${Math.round(m.progress * 100)}%` : "…"));
    if (typeof m.progress === "number") onProgress(m.progress);
  });
  let text = "";
  for (const c of canvases) {
    const { data } = await Promise.race([w.recognize(forOcr(c)), failed(), timeout(120000, "辨識逾時")]);
    text += "\n" + data.text;
  }
  const clean = cleanText(text);
  return { fields: parseCard(clean), lines: clean.split("\n").filter(Boolean) };
}

// Tesseract puts spaces between CJK characters; remove them but keep spaces in Latin text.
export function cleanText(t) {
  return String(t || "").normalize("NFKC")
    .replace(/([㐀-鿿＀-￯])[ \t]+(?=[㐀-鿿＀-￯])/g, "$1")
    .split("\n").map(l => l.trim()).filter(l => l.length > 1 || /[一-鿿]/.test(l)).join("\n");
}

const RE_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const RE_URL = /\b((?:https?:\/\/)?(?:www\.)[^\s,;，]+|https?:\/\/[^\s,;，]+)/i;
const RE_PHONE = /(\+?\d[\d\s\-().#]{6,}\d)/g;
export const CO_WORDS = /(股份有限公司|有限公司|公司|企業|集團|事務所|工作室|協會|基金會|銀行|醫院|診所|學校|大學|商行|實業|科技|工業|國際|建設|Co\.|Ltd|Inc|Corp|Company|LLC|Group|Studio)/i;
const TITLE_WORDS = /(董事長|總經理|副總|執行長|營運長|技術長|財務長|總監|協理|經理|副理|襄理|主任|課長|組長|處長|部長|專員|助理|秘書|顧問|工程師|設計師|業務|代表|負責人|創辦人|合夥人|律師|會計師|醫師|教授|講師|老師|店長|主管|Manager|Director|President|CEO|CTO|CFO|COO|Founder|Engineer|Designer|Consultant|Sales|Officer|Head|Lead|Partner|Specialist|Assistant|Representative)/i;
const ADDR = /(\d{3,6}\s*)?(台|臺|新北|桃園|台中|臺中|台南|臺南|高雄|基隆|新竹|苗栗|彰化|南投|雲林|嘉義|屏東|宜蘭|花蓮|台東|臺東|澎湖|金門|連江)?.{0,6}(市|縣).{0,30}(路|街|大道|段|巷|弄|號)/;

const DEPT_WORDS = /(部|處|中心|室|課|組|事業群|事業部)$/;
const TITLE_ONLY = /^(董事長|總經理|副總經理|經理|協理|主任)$/;
const NOT_NAME = /(市|縣|區|鄉|鎮|路|街|段|巷|號|樓|電話|手機|傳真|地址|統一|編號|信箱|網址|有限|公司)/;
function isPersonName(t) {
  return /^[一-鿿]{2,4}$/.test(t) && !CO_WORDS.test(t) && !TITLE_WORDS.test(t) && !DEPT_WORDS.test(t) && !NOT_NAME.test(t);
}

// The model sometimes returns a variant form for a surname: 薑→姜 (薑 is never a surname), 於→于
// (于 is far more common as a surname in Taiwan).
const fixSurname = n => n.replace(/^范薑/, "范姜").replace(/^薑/, "姜").replace(/^於/, "于");

// l / 1 / I look alike in small print. In an email, a digit next to digits and a letter next to
// letters is overwhelmingly more likely; fix well-known domains too.
function fixEmail(e) {
  let [local, domain = ""] = e.split("@");
  // Decide each run of look-alikes together, by the character after the run:
  // "1in73"→"lin73", "changl0"→"chang10". A run at the end keeps digits if it has any ("lily11", "hsul1"→"hsu11").
  const local2 = local.replace(/[l1I|]+/g, (run, at) => {
    const next = local[at + run.length];
    if (next === undefined || !/[a-z0-9]/i.test(next)) return /1/.test(run) ? "1".repeat(run.length) : run.replace(/[I|]/g, "l");
    return (/\d/.test(next) ? "1" : "l").repeat(run.length);
  });
  domain = domain.toLowerCase().replace(/gmai[1I|]/, "gmail").replace(/hotmai[1I|]/, "hotmail").replace(/yah[0o]{2}/, "yahoo")
    .replace(/\.c[0o]m/, ".com").replace(/\.c[0o]\./, ".co.").replace(/\.tvv$/, ".tw");
  return local2 + "@" + domain;
}

/** text: recognised lines joined by "\n"; heights (optional): text height per line. */
export function parseCard(text, heights) {
  const out = {}; const lines = text.split("\n"); const used = new Set();
  const email = text.match(RE_EMAIL); if (email) out.email = fixEmail(email[0]);
  const url = text.replace(RE_EMAIL, "").match(RE_URL); if (url) out.website = url[1].replace(/[.)]+$/, "");
  lines.forEach((l, i) => {
    if (RE_EMAIL.test(l) || /www\.|https?:/i.test(l)) used.add(i);
    const tax = l.match(/(統一編號|統編)\s*[:：]?\s*(\d{8})/); if (tax) { out.taxId = tax[2]; used.add(i); }
    const ln = l.match(/line\s*(?:id)?\s*[:：]?\s*(@?[\w.\-]+)/i); if (ln && !out.line) { out.line = ln[1]; used.add(i); }
    const nums = tax ? null : l.match(RE_PHONE);
    if (nums) for (let n of nums) {
      n = n.trim(); const digits = n.replace(/\D/g, "");
      if (digits.length < 7 || digits.length > 15) continue;
      const before = l.slice(0, l.indexOf(n)).toLowerCase().slice(-8);
      const isFax = /fax|傳真|f[:：]/.test(before);
      const isMobile = /^(\+?886\s*-?\s*9|09)/.test(n.replace(/[()\s]/g, "")) || /mobile|cell|手機|行動|m[:：]/.test(before);
      n = n.replace(/\s*#\s*/, " #");   // "02-2345-6789#123" → "02-2345-6789 #123"
      if (isFax) out.fax ||= n; else if (isMobile) out.mobile ||= n; else out.phone ||= n;
      used.add(i);
    }
    if (!out.address && (/地址|addr/i.test(l) || ADDR.test(l))) {
      out.address = l.replace(/^(地址|address|addr\.?)\s*[:：]?\s*/i, "").trim(); used.add(i);
    }
  });
  const rest = lines.map((l, i) => ({ l: l.replace(/^[^\w一-鿿]+|[^\w一-鿿.)]+$/g, ""), i })).filter(x => !used.has(x.i) && x.l);
  const co = rest.find(x => CO_WORDS.test(x.l) && !TITLE_ONLY.test(x.l));
  if (co) { out.company = co.l; used.add(co.i); }
  // "業務部 資深經理" → department + title
  const setRole = s => {
    const toks = s.split(/\s+/).filter(Boolean);
    // "研發中心專案經理" printed (or read) without a space
    if (toks.length === 1) {
      const m = toks[0].match(/^([一-鿿]{1,6}?(?:部|處|中心|室|課|組))([一-鿿]{2,})$/);
      if (m && TITLE_WORDS.test(m[2])) toks.splice(0, 1, m[1], m[2]);
    }
    const di = toks.findIndex(t => DEPT_WORDS.test(t) && !/經理|主任|專員/.test(t));
    if (di >= 0 && toks.length > 1) { out.department = toks[di]; toks.splice(di, 1); }
    out.title = toks.join(" ");
  };
  // When text heights are known (on-device PaddleOCR), the name is the tallest short Chinese text.
  if (heights) {
    const order = rest.filter(x => !used.has(x.i)).sort((a, b) => (heights[b.i] || 0) - (heights[a.i] || 0));
    for (const x of order.slice(0, 3)) {
      const toks = x.l.split(/\s+/);
      const k = toks.findIndex(isPersonName);
      if (k < 0) continue;
      out.name = fixSurname(toks[k]);
      const other = toks.filter((_, j) => j !== k).join(" ");
      if (/^[A-Za-z][A-Za-z .'\-]+$/.test(other)) out.nameEn = other;
      else if (other && (TITLE_WORDS.test(other) || DEPT_WORDS.test(other))) setRole(other);
      used.add(x.i);
      break;
    }
  }
  const ti = rest.find(x => !used.has(x.i) && TITLE_WORDS.test(x.l) && x.l.length <= 24);
  if (ti && !out.title) {
    const m = ti.l.match(/^([一-鿿]{2,4})\s+(.+)$/);
    if (m && !out.name && isPersonName(m[1])) { out.name = m[1]; setRole(m[2]); } else setRole(ti.l);
    used.add(ti.i);
  }
  if (out.title && !out.department) {
    const dl = rest.find(x => !used.has(x.i) && /^[一-鿿]{2,8}$/.test(x.l) && DEPT_WORDS.test(x.l));
    if (dl) { out.department = dl.l; used.add(dl.i); }
  }
  if (!out.name) {
    // "王小明 Ming Wang" on one line
    const both = rest.find(x => !used.has(x.i) && /^[一-鿿]{2,4}\s+[A-Za-z][A-Za-z .'\-]+$/.test(x.l) && !CO_WORDS.test(x.l));
    if (both) { const m = both.l.match(/^([一-鿿]{2,4})\s+(.+)$/); out.name = m[1]; out.nameEn ||= m[2]; used.add(both.i); }
  }
  if (!out.name) {
    const cand = rest.filter(x => !used.has(x.i));
    const zh = cand.find(x => /^[一-鿿]{2,4}$/.test(x.l.replace(/\s/g, "")) && !CO_WORDS.test(x.l));
    const en = cand.find(x => /^[A-Z][a-zA-Z'\-]+(\s[A-Z][a-zA-Z'\-.]+){1,2}$/.test(x.l));
    if (zh) out.name = zh.l.replace(/\s/g, "");
    if (en) out.nameEn = en.l;
    if (!zh && en) out.name = en.l;
  }
  return out;
}
