// Card recognition.
//  1. AI (Claude, vision + structured JSON output): near-exact transcription incl. Chinese,
//     needs the user's own Anthropic API key, which never leaves the phone except to api.anthropic.com.
//  2. On-device Tesseract fallback (free, offline after first use, less accurate).
import { blobToDataURL } from "./db.js";
import { forOcr } from "./image.js";

export const FIELD_KEYS = ["name", "nameEn", "title", "department", "company", "companyEn",
  "mobile", "phone", "fax", "email", "website", "line", "address", "taxId"];

const SDK_URL = "https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.9.0/+esm";
const TESS_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
export const AI_MODEL = "claude-opus-5-5";

const str = d => ({ type: "string", description: d });
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [...FIELD_KEYS, "lines"],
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
  },
};

const PROMPT = `這是一張名片的照片（若有兩張，分別是正面與背面）。請把名片上的資料逐字、精確地轉錄到各欄位。

規則：
- 一字不差照抄名片上印的文字，包括繁體／簡體、大小寫、標點與電話的分隔符號；不要翻譯、不要改寫、不要自行補字或猜測。
- 名片上沒有的欄位填空字串 ""。看不清楚的字寧可留空，也不要猜。
- 電話保留原格式與分機（例如 "02-2345-6789 #123"）。「手機」是行動電話（台灣通常 09 開頭或 +886 9），其餘電話放「電話」。
- 同一欄位有多個值時，以「 / 」分隔。
- 地址照名片上的寫法，含郵遞區號。
- lines 依閱讀順序列出名片上的每一行文字（正反面都要），用來讓使用者核對。`;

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
  return { fields, lines };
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

/** Free the space used by the on-device engine: cached engine files + Tesseract's model store. */
export async function clearLocalEngine() {
  if (workerP) { try { (await workerP).terminate(); } catch {} workerP = null; }
  if (window.caches) {
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      for (const req of await c.keys()) if (/tesseract|projectnaptha/.test(req.url)) await c.delete(req);
    }
  }
  // tesseract.js keeps downloaded models in IndexedDB via idb-keyval's default database
  await new Promise(r => { const q = indexedDB.deleteDatabase("keyval-store"); q.onsuccess = q.onerror = q.onblocked = () => r(); });
}

/** canvases: [front, back?]. */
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

export function parseCard(text) {
  const out = {}; const lines = text.split("\n"); const used = new Set();
  const email = text.match(RE_EMAIL); if (email) out.email = email[0];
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
      if (isFax) out.fax ||= n; else if (isMobile) out.mobile ||= n; else out.phone ||= n;
      used.add(i);
    }
    if (!out.address && (/地址|addr/i.test(l) || ADDR.test(l))) {
      out.address = l.replace(/^(地址|address|addr\.?)\s*[:：]?\s*/i, "").trim(); used.add(i);
    }
  });
  const rest = lines.map((l, i) => ({ l: l.replace(/^[^\w一-鿿]+|[^\w一-鿿.)]+$/g, ""), i })).filter(x => !used.has(x.i) && x.l);
  const co = rest.find(x => CO_WORDS.test(x.l));
  if (co) { out.company = co.l; used.add(co.i); }
  const ti = rest.find(x => !used.has(x.i) && TITLE_WORDS.test(x.l) && x.l.length <= 24);
  if (ti) {
    const m = ti.l.match(/^([一-鿿]{2,4})\s+(.+)$/);
    if (m && !TITLE_WORDS.test(m[1])) { out.name = m[1]; out.title = m[2]; } else out.title = ti.l;
    used.add(ti.i);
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
