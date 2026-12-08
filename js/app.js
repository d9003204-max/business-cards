import * as DB from "./db.js";
import * as IMG from "./image.js?v=9";
import * as Camera from "./camera.js?v=2";
import { qrcode } from "./vendor/qrcode.mjs?v=1";
import { FIELD_KEYS, aiExtract, paddleExtract, localExtract, testKey, explainAiError, AI_MODEL, clearLocalEngine, LOW_CONF } from "./ocr.js?v=10";

/* ============================== helpers ============================== */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = id => `<svg class="i"><use href="#i-${id}"/></svg>`;
const ls = {
  get(k, d = "") { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const addDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const fmtDate = s => { if (!s) return ""; const [y, m, d] = s.split("-").map(Number); const now = new Date().getFullYear(); return y === now ? `${m}/${d}` : `${y}/${m}/${d}`; };
const fmtTime = t => new Date(t).toLocaleDateString("zh-TW", { year: "numeric", month: "numeric", day: "numeric" });
const kb = n => n < 1024 * 1024 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB";
const uid = () => crypto.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2);
const split = v => String(v || "").split(/\s*\/\s*|\s*[;；]\s*/).map(s => s.trim()).filter(Boolean);
const tagsOf = c => String(c.tags || "").split(/[,，、\s]+/).map(t => t.trim()).filter(Boolean);
const displayName = c => c.name || c.nameEn || c.company || (c.pending ? "（辨識中）" : "（未命名）");
const telHref = n => "tel:" + String(n).replace(/[^\d+#*,]/g, "").replace("#", ",");

const ALL_FIELDS = [...FIELD_KEYS, "metDate", "followUp", "metAt", "tags", "notes"];
const LABEL = { name: "姓名", nameEn: "英文姓名", title: "職稱", department: "部門", company: "公司", companyEn: "公司英文名",
  mobile: "手機", phone: "電話", fax: "傳真", email: "Email", website: "網站", line: "LINE ID", address: "地址", taxId: "統一編號",
  metDate: "認識日期", followUp: "下次聯絡", metAt: "在哪認識", tags: "標籤", notes: "備註" };

function toast(msg, action, ms = 2600) {
  const t = $("#toast");
  t.innerHTML = esc(msg) + (action ? `<button>${esc(action.label)}</button>` : "");
  t.hidden = false;
  if (action) t.querySelector("button").onclick = () => { t.hidden = true; action.fn(); };
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), action ? 5000 : ms);
}

// Stable pleasant colour per company/name for initials avatars.
const PALETTE = ["#1f6f8b", "#b0573a", "#4f7a3a", "#7a4f9a", "#a0731a", "#2f6d5f", "#9a3f5f", "#3f5f9a"];
const colorFor = s => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.codePointAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; };

/* ============================== search ============================== */
// NFKC (full-width → half-width), lower case, 臺→台, strip separators so "0912-345-678" matches "345678".
const norm = s => String(s || "").normalize("NFKC").toLowerCase().replace(/臺/g, "台").replace(/[\s\-().+_,，]/g, "");
const hay = c => (c._h ||= norm(ALL_FIELDS.map(f => c[f]).join("|") + "|" + (c.log || []).map(l => l.text).join("|")));
const termsOf = q => q.trim().split(/\s+/).map(norm).filter(Boolean);
function hl(text, q) {
  const s = esc(text); const words = q.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return s;
  const re = new RegExp("(" + words.map(w => esc(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")", "gi");
  return s.replace(re, "<mark>$1</mark>");
}

/* ============================== company grouping ============================== */
// Normalise a company name so "大同科技股份有限公司", "大同科技(股)公司台北分公司" and "大同科技" group together.
function coKey(name) {
  // "(股)" is the usual short form of 股份有限; drop it before norm() strips the brackets.
  let s = norm(String(name || "").replace(/[(（]\s*股\s*[)）]/g, "")).replace(/[「」『』\[\]【】·・.。'’&＆]/g, "");
  if (!s) return "";
  // Branch suffix with an optional place name of up to 4 characters: 台中分公司, 台北營運處, 新竹總公司…
  s = s.replace(/^(.{2,}?)(.{0,4}?)(分公司|分行|營業所|營業處|營運處|辦事處|事業部|門市部|門市|分店|總公司|總部|工廠)$/, "$1");
  for (let i = 0; i < 3; i++) s = s.replace(/(股份有限公司|有限責任公司|有限公司|股份公司|股份有限|有限|公司|集團|企業社|商行|colimited|coltd|companylimited|company|corporation|incorporated|corp|inc|ltd|limited|llc|gmbh|plc|group)$/, "");
  return s || norm(name);
}

function buildCompanies() {
  const parent = new Map();
  const find = k => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const union = (a, b) => { parent.has(a) || parent.set(a, a); parent.has(b) || parent.set(b, b); const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  for (const c of cards) {
    const keys = [coKey(c.company), coKey(c.companyEn)].filter(Boolean);
    keys.forEach(k => parent.has(k) || parent.set(k, k));
    if (keys.length === 2) union(keys[0], keys[1]);
  }
  const groups = new Map();
  for (const c of cards) {
    const k0 = coKey(c.company) || coKey(c.companyEn);
    const k = k0 ? find(k0) : "";
    c._co = k;
    if (!groups.has(k)) groups.set(k, { key: k, members: [], names: {}, namesEn: {}, latest: 0 });
    const g = groups.get(k);
    g.members.push(c);
    if (c.company) g.names[c.company] = (g.names[c.company] || 0) + 1;
    if (c.companyEn) g.namesEn[c.companyEn] = (g.namesEn[c.companyEn] || 0) + 1;
    g.latest = Math.max(g.latest, c.updatedAt || c.createdAt || 0);
  }
  // Title for a group: most used spelling; on a tie prefer the head office's formal name
  // (no 分公司/分行…, has 股份有限公司/有限公司), then the shorter one.
  const score = n => (/分公司|分行|營業所|辦事處|門市|分店/.test(n) ? -2 : 0) + (/有限公司|co\.?,?\s*ltd|inc\.?|corp/i.test(n) ? 1 : 0);
  const pick = o => Object.entries(o).sort((a, b) => b[1] - a[1] || score(b[0]) - score(a[0]) || a[0].length - b[0].length)[0]?.[0] || "";
  for (const g of groups.values()) {
    // Prefer the shortest common form for the title (e.g. 大同科技股份有限公司 over …台北分公司)
    const zh = pick(g.names);
    g.name = zh || pick(g.namesEn) || "（未填公司）";
    g.nameEn = zh ? pick(g.namesEn) : "";
  }
  companies = groups;
}

/* ============================== state ============================== */
let cards = [];
let mapMod = null;   // js/map.js, loaded the first time the map opens
let companies = new Map();
let tab = "cards";
let activeTag = "";
const stack = [];           // sub pages: {id, render, scroll}
const photoURL = new Map(); // "<id>:<side>:<updatedAt>" → object URL

const TAB_PAGE = { cards: "pCards", companies: "pCompanies", follow: "pFollow", settings: "pSettings" };

function refreshAll() {
  buildCompanies();
  renderBadge();
  const top = stack[stack.length - 1];
  if (top) top.render(); else renderTab();
}

/* ============================== navigation ============================== */
function showPage(id) {
  if (id !== "pMap") mapMod?.stop();
  $$(".page").forEach(p => (p.hidden = p.id !== id));
  const sub = stack.length > 0;
  $("#tabbar").hidden = sub;
  $("#fab").hidden = sub || !(tab === "cards" || tab === "companies");
}
function goTab(t) {
  if (stack.length) { history.go(-stack.length); stack.length = 0; }
  tab = t;
  $$("#tabbar button").forEach(b => b.dataset.go === t ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"));
  renderTab();
  showPage(TAB_PAGE[t]);
  window.scrollTo(0, 0);
}
function push(id, render) {
  const prev = stack[stack.length - 1];
  if (prev) prev.scroll = window.scrollY; else push.tabScroll = window.scrollY;
  render();
  stack.push({ id, render, scroll: 0 });
  history.pushState({ depth: stack.length }, "");
  showPage(id);
  window.scrollTo(0, 0);
}
/** Replace the current sub page (used after saving a new card: editor → detail). */
function replaceTop(id, render) {
  render();
  stack[stack.length - 1] = { id, render, scroll: 0 };
  showPage(id); window.scrollTo(0, 0);
}
const back = () => history.back();
window.addEventListener("popstate", () => {
  if (closeOverlays()) { history.pushState({ depth: stack.length }, ""); return; }
  if (!stack.length) return;
  stack.pop();
  const top = stack[stack.length - 1];
  if (top) { top.render(); showPage(top.id); window.scrollTo(0, top.scroll || 0); }
  else { renderTab(); showPage(TAB_PAGE[tab]); window.scrollTo(0, push.tabScroll || 0); }
});
$$("[data-back]").forEach(b => (b.onclick = back));
$("#tabbar").onclick = e => { const b = e.target.closest("[data-go]"); if (b) goTab(b.dataset.go); };

function closeOverlays() {
  let closed = false;
  if (!$("#crop").hidden) { $("#cropCancel").click(); closed = true; }
  if (!$("#sheet").hidden) { closeSheet(); closed = true; }
  if (!$("#zoom").hidden) { viewer.close(); closed = true; }
  if (!$("#myqr").hidden) { $("#myqrClose").click(); closed = true; }
  return closed;
}

/* ============================== sheet ============================== */
function openSheet(html, bind) {
  const s = $("#sheet");
  s.innerHTML = `<div class="grab"></div>` + html;
  s.hidden = false; $("#scrim").hidden = false;
  bind?.(s);
}
function closeSheet() { $("#sheet").hidden = true; $("#scrim").hidden = true; }
$("#scrim").onclick = closeSheet;

/* ============================== tabs ============================== */
function renderTab() {
  if (tab === "cards") renderCards();
  else if (tab === "companies") renderCompanies();
  else if (tab === "follow") renderFollow();
  else renderSettings();
}

function thumbHTML(c) {
  if (c.thumb) return `<span class="thumb"><img src="${c.thumb}" alt="" loading="lazy"></span>`;
  const s = displayName(c).trim().charAt(0);
  return `<span class="thumb" style="background:${colorFor(c.company || c.name)};color:#fff;border-color:transparent">${esc(s)}</span>`;
}
function dueTag(c) {
  if (!c.followUp) return "";
  const t = today();
  if (c.followUp < t) return `<span class="tag due">逾期 ${fmtDate(c.followUp)}</span>`;
  if (c.followUp === t) return `<span class="tag due">今天聯絡</span>`;
  return `<span class="tag warn">${fmtDate(c.followUp)} 聯絡</span>`;
}
function rowHTML(c, q = "", opts = {}) {
  const role = [c.title, opts.hideCompany ? c.department : c.company].filter(Boolean).join(" · ");
  const sub = role || c.mobile || c.phone || c.email || "";
  let extra = "";
  const terms = termsOf(q);
  if (terms.length) {
    const shown = norm([c.name, c.nameEn, c.title, c.company].join("|"));
    if (!terms.every(t => shown.includes(t))) {
      const f = ["mobile", "phone", "email", "companyEn", "department", "address", "line", "website", "metAt", "notes", "fax", "taxId"].find(f => terms.some(t => norm(c[f]).includes(t)));
      if (f) extra = `<span class="sub">${LABEL[f]}：${hl(c[f], q)}</span>`;
    }
  }
  const state = c.pending ? '<span class="tag warn">辨識中…</span>' : c.review ? '<span class="tag due">待核對</span>' : "";
  const tags = [state, dueTag(c), ...tagsOf(c).slice(0, 3).map(t => `<span class="tag">${esc(t)}</span>`)].join("");
  const en = c.name && c.nameEn ? `<span class="en">${hl(c.nameEn, q)}</span>` : "";
  return `<li><button class="row" data-id="${esc(c.id)}">${thumbHTML(c)}<span class="txt">
    <span class="nm">${hl(displayName(c), q)}${en}${c.fav ? '<span class="star">★</span>' : ""}</span>
    <span class="sub">${hl(sub, q)}</span>${extra}${tags ? `<span class="tags">${tags}</span>` : ""}</span>
    <svg class="i chev"><use href="#i-chev"/></svg></button></li>`;
}

/* ---------- 名片 ---------- */
function renderCards() {
  const q = $("#q").value;
  $("#qx").hidden = !q;
  const terms = termsOf(q);
  const coll = new Intl.Collator("zh-Hant-TW-u-co-stroke");
  const tagOk = c => activeTag === "" || (activeTag === "★" ? c.fav : activeTag === "⚑" ? (c.review || c.pending) : tagsOf(c).includes(activeTag));
  let rows = cards.filter(c => tagOk(c) && terms.every(t => hay(c).includes(t)));
  const sort = $("#sort").value;
  if (sort === "name") rows.sort((a, b) => coll.compare(displayName(a), displayName(b)));
  else if (sort === "company") rows.sort((a, b) => coll.compare(a.company || a.companyEn || "\uffff", b.company || b.companyEn || "\uffff") || coll.compare(displayName(a), displayName(b)));
  else rows.sort((a, b) => b.createdAt - a.createdAt);

  const counts = {};
  cards.forEach(c => tagsOf(c).forEach(t => (counts[t] = (counts[t] || 0) + 1)));
  const tags = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  const favs = cards.filter(c => c.fav).length;
  if (activeTag && activeTag !== "★" && activeTag !== "⚑" && !counts[activeTag]) activeTag = "";
  const toReview = cards.filter(c => c.review || c.pending).length;
  if (activeTag === "⚑" && !toReview) activeTag = "";
  const chips = [["", "全部"], ...(toReview ? [["⚑", `待核對 ${toReview}`]] : []), ...(favs ? [["★", `★ 星號 ${favs}`]] : []), ...tags.map(t => [t, `${t} ${counts[t]}`])];
  $("#chips").hidden = chips.length < 2;
  $("#chips").innerHTML = chips.map(([v, l]) => `<button class="chip" data-tag="${esc(v)}" aria-pressed="${v === activeTag}">${esc(l)}</button>`).join("");

  $("#cardsMeta").textContent = cards.length ? `${cards.length} 張 · ${[...companies.keys()].filter(Boolean).length} 家公司` : "";
  $("#count").textContent = terms.length || activeTag ? `找到 ${rows.length} 張` : cards.length ? "全部名片" : "";
  $("#pCards .bar").hidden = !cards.length;

  // When sorted by company, show company headers so the list reads like a grouped address book.
  let html = "";
  if (sort === "company" && !terms.length) {
    let last = null; const parts = [];
    for (const c of rows) {
      const g = companies.get(c._co);
      if (g !== last) { if (last !== null) parts.push("</ul>"); parts.push(`<h2>${esc(g?.name || "（未填公司）")}</h2><ul class="list">`); last = g; }
      parts.push(rowHTML(c, q));
    }
    if (rows.length) parts.push("</ul>");
    $("#list").outerHTML = `<div id="list" class="col" style="gap:10px">${parts.join("")}</div>`;
  } else {
    html = rows.map(c => rowHTML(c, q)).join("");
    if ($("#list").tagName !== "UL") $("#list").outerHTML = `<ul class="list" id="list"></ul>`;
    $("#list").innerHTML = html;
  }

  const empty = $("#empty");
  if (!cards.length) {
    empty.innerHTML = `${icon("card")}<b>還沒有名片</b><span>按右下角「拍名片」，App 會自動裁切、辨識文字，並依公司歸類。</span>`;
    empty.hidden = false;
  } else if (!rows.length) {
    empty.innerHTML = `${icon("search")}<b>找不到符合的名片</b><span>試試其他關鍵字，或只輸入電話的後幾碼。</span>`;
    empty.hidden = false;
  } else empty.hidden = true;

  // Backup reminder
  const last = +ls.get("cards-last-backup", "0");
  const stale = cards.length >= 5 && Date.now() - last > 30 * 864e5;
  let banner = $("#backupBanner");
  if (stale && !terms.length) {
    if (!banner) { banner = document.createElement("button"); banner.id = "backupBanner"; banner.className = "btn wide"; $("#chips").before(banner); banner.onclick = () => goTab("settings"); }
    banner.textContent = last ? `已超過 30 天沒有備份 · 前往備份` : `${cards.length} 張名片還沒備份過 · 前往備份`;
  } else banner?.remove();
}
$("#q").addEventListener("input", renderCards);
$("#qx").onclick = () => { $("#q").value = ""; renderCards(); $("#q").focus(); };
$("#sort").onchange = () => { ls.set("cards-sort", $("#sort").value); renderCards(); };
$("#chips").onclick = e => { const b = e.target.closest(".chip"); if (b) { activeTag = b.dataset.tag; renderCards(); } };
document.addEventListener("click", e => {
  const r = e.target.closest(".row[data-id]");
  if (r) openDetail(r.dataset.id);
  const g = e.target.closest(".row[data-co]");
  if (g) openCompany(g.dataset.co);
});

/* ---------- 公司 ---------- */
function renderCompanies() {
  const q = $("#cq").value; $("#cqx").hidden = !q;
  const terms = termsOf(q);
  const coll = new Intl.Collator("zh-Hant-TW-u-co-stroke");
  let gs = [...companies.values()].filter(g => g.key);
  const none = companies.get("");
  gs = gs.filter(g => terms.every(t => norm(g.name + "|" + g.nameEn + "|" + Object.keys(g.names).join("|") + "|" + g.members.map(m => m.name + m.nameEn).join("|")).includes(t)));
  const sort = $("#coSort").value;
  if (sort === "name") gs.sort((a, b) => coll.compare(a.name, b.name));
  else if (sort === "recent") gs.sort((a, b) => b.latest - a.latest);
  else gs.sort((a, b) => b.members.length - a.members.length || coll.compare(a.name, b.name));
  if (none && !terms.length) gs.push(none);
  $("#coMeta").textContent = cards.length ? `${[...companies.keys()].filter(Boolean).length} 家` : "";
  $("#coCount").textContent = terms.length ? `找到 ${gs.length} 家` : "名片依公司自動歸類";
  $("#coList").innerHTML = gs.map(g => {
    const people = g.members.slice(0, 3).map(displayName).join("、") + (g.members.length > 3 ? "…" : "");
    const ch = g.key ? g.name.replace(/^(台灣|臺灣|中華|財團法人|社團法人)/, "").charAt(0) : "？";
    return `<li><button class="row" data-co="${esc(g.key)}"><span class="ini" style="background:${g.key ? colorFor(g.key) : "#8a979e"}">${esc(ch)}</span>
      <span class="txt"><span class="nm">${hl(g.name, q)}</span><span class="sub">${esc(people)}</span></span>
      <span class="count-badge">${g.members.length}</span><svg class="i chev"><use href="#i-chev"/></svg></button></li>`;
  }).join("");
  const empty = $("#coEmpty");
  empty.hidden = gs.length > 0;
  empty.innerHTML = cards.length ? `${icon("search")}<b>找不到這家公司</b>` : `${icon("building")}<b>還沒有公司</b><span>新增名片後，會依公司名稱自動歸類在這裡，「股份有限公司」「分公司」等寫法不同也會歸在一起。</span>`;
}
$("#cq").addEventListener("input", renderCompanies);
$("#cqx").onclick = () => { $("#cq").value = ""; renderCompanies(); };
$("#coSort").onchange = () => { ls.set("cards-cosort", $("#coSort").value); renderCompanies(); };

function openCompany(key) {
  push("pCompany", () => renderCompany(key));
}
function renderCompany(key) {
  const g = companies.get(key);
  if (!g) { $("#cName").textContent = "（已刪除）"; $("#cPeople").innerHTML = ""; $("#cInfo").innerHTML = ""; return; }
  $("#cName").innerHTML = esc(g.name);
  $("#cSub").textContent = [g.nameEn, `${g.members.length} 位聯絡人`].filter(Boolean).join(" · ");
  const common = f => { const m = {}; g.members.forEach(c => split(c[f]).forEach(v => (m[v] = (m[v] || 0) + 1))); return Object.entries(m).sort((a, b) => b[1] - a[1]).map(e => e[0]); };
  const rows = [];
  const phone = common("phone")[0]; if (phone) rows.push(kvRow("電話", `<a href="${telHref(phone)}">${esc(phone)}</a>`, phone));
  const web = common("website")[0]; if (web) rows.push(kvRow("網站", `<a href="${esc(/^https?:/i.test(web) ? web : "https://" + web)}" target="_blank" rel="noopener">${esc(web)}</a>`, web));
  const addr = common("address"); addr.slice(0, 2).forEach(a => rows.push(kvRow("地址", `<a href="https://maps.apple.com/?q=${encodeURIComponent(a)}" target="_blank" rel="noopener">${esc(a)}</a>`, a)));
  const tax = common("taxId")[0]; if (tax) rows.push(kvRow("統一編號", esc(tax), tax));
  const names = Object.keys(g.names).filter(n => n !== g.name);
  if (names.length) rows.push(kvRow("其他寫法", esc(names.join("、"))));
  $("#cInfo").innerHTML = rows.join(""); $("#cInfo").hidden = !rows.length;
  const coll = new Intl.Collator("zh-Hant-TW-u-co-stroke");
  const rank = t => { const order = ["董事長", "總經理", "執行長", "副總", "總監", "協理", "經理", "副理", "主任", "課長", "組長"]; const i = order.findIndex(o => String(t || "").includes(o)); return i < 0 ? 99 : i; };
  const people = [...g.members].sort((a, b) => rank(a.title) - rank(b.title) || coll.compare(displayName(a), displayName(b)));
  $("#cPeopleH").textContent = `聯絡人（${people.length}）`;
  $("#cPeople").innerHTML = people.map(c => rowHTML(c, "", { hideCompany: true })).join("");
}

/* ---------- 待聯絡 ---------- */
function renderFollow() {
  const t = today(), wk = addDays(7);
  const due = cards.filter(c => c.followUp).sort((a, b) => a.followUp.localeCompare(b.followUp));
  const sec = [["逾期", due.filter(c => c.followUp < t)], ["今天", due.filter(c => c.followUp === t)], ["7 天內", due.filter(c => c.followUp > t && c.followUp <= wk)], ["之後", due.filter(c => c.followUp > wk)]];
  $("#fuMeta").textContent = due.length ? `${due.length} 位` : "";
  const html = sec.filter(s => s[1].length).map(([h, list]) => `<h2>${h}（${list.length}）</h2><ul class="list">${list.map(c => `
    <li style="display:flex;align-items:center;border-bottom:1px solid var(--line)">${rowHTML(c).replace(/^<li>|<\/li>$/g, "").replace('class="row"', 'class="row" style="border:0;flex:1"')}
    <button class="ibtn" data-done="${esc(c.id)}" aria-label="標記已聯絡" style="margin-right:6px;color:var(--ok)">${icon("check")}</button></li>`).join("")}</ul>`).join("");
  $("#fuBody").innerHTML = html || `<div class="empty">${icon("bell")}<b>沒有待聯絡的人</b><span>在名片的「下次聯絡」設定日期，到期時會出現在這裡，也可以一鍵加入 iPhone 行事曆提醒。</span></div>`;
}
$("#fuBody").addEventListener("click", async e => {
  const b = e.target.closest("[data-done]"); if (!b) return;
  e.stopPropagation();
  const c = cards.find(x => x.id === b.dataset.done); if (!c) return;
  const prev = c.followUp;
  c.followUp = ""; (c.log ||= []).push({ t: Date.now(), text: "已聯絡（完成提醒）" });
  await saveCard(c);
  refreshAll();
  toast(`已完成：${displayName(c)}`, { label: "復原", fn: async () => { c.followUp = prev; c.log.pop(); await saveCard(c); refreshAll(); } });
});
function renderBadge() {
  const t = today(); const n = cards.filter(c => c.followUp && c.followUp <= t).length;
  $("#fuDot").hidden = !n; $("#fuDot").textContent = n;
}

/* ============================== detail ============================== */
function kvRow(k, vHTML, copy) {
  return `<div class="kv"><span class="grow"><span class="k">${esc(k)}</span><span class="v">${vHTML}</span></span>${copy ? `<button class="ibtn" data-copy="${esc(copy)}" aria-label="複製${esc(k)}">${icon("copy")}</button>` : ""}</div>`;
}
document.addEventListener("click", async e => {
  const b = e.target.closest("[data-copy]"); if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); toast("已複製"); } catch { toast("無法複製"); }
});

async function photoSrc(c, side) {
  const key = `${c.id}:${side}:${c.updatedAt}`;
  if (photoURL.has(key)) return photoURL.get(key);
  const blob = await DB.getPhoto(`${c.id}:${side}`);
  if (!blob) return "";
  const url = URL.createObjectURL(blob);
  photoURL.set(key, url);
  return url;
}

let current = null;
function openDetail(id) { push("pDetail", () => renderDetail(id)); }
/** Banner on cards from exhibition mode: still recognising / please check (doubtful fields, possible duplicate). */
function renderReview(c) {
  const el = $("#dReview");
  if (c.pending) { el.hidden = false; el.innerHTML = `<p><span class="spin"></span>正在背景辨識這張名片…</p>`; return; }
  if (!c.review) { el.hidden = true; return; }
  const doubtful = Object.keys(c.unsure || {}).map(k => LABEL[k]).filter(Boolean);
  const dup = c.dupOf && cards.find(x => x.id === c.dupOf);
  el.hidden = false;
  el.innerHTML = `<p><b>請核對這張名片</b>　${c.ocrFailed ? "辨識失敗，請手動輸入。" : "連拍或批次匯入的名片，請對照照片確認資料。"}</p>
    ${doubtful.length ? `<p>不確定的字在：${esc(doubtful.join("、"))}</p>` : ""}
    ${dup ? `<p>可能和「<a href="#" data-dup="${esc(dup.id)}">${esc(displayName(dup))}</a>」是同一個人</p>` : ""}
    <div class="row2"><button class="btn solid" id="rvEdit">核對並修改</button><button class="btn" id="rvOk">資料正確</button></div>`;
  el.querySelector("#rvEdit").onclick = () => openEdit(current);
  el.querySelector("#rvOk").onclick = async () => { c.review = false; c.unsure = {}; delete c.dupOf; await saveCard(c); refreshAll(); toast("已核對"); };
  const a = el.querySelector("[data-dup]"); if (a) a.onclick = e => { e.preventDefault(); openDetail(a.dataset.dup); };
}

function renderDetail(id) {
  const c = current = cards.find(x => x.id === id);
  if (!c) { back(); return; }
  renderReview(c);
  $("#dMe").textContent = ls.get("cards-me") === c.id ? "這是我的電子名片・顯示 QR code" : "設為我的電子名片";
  $("#dName").innerHTML = esc(displayName(c)) + (c.name && c.nameEn ? ` <small>${esc(c.nameEn)}</small>` : "");
  $("#dRole").textContent = [c.title, c.department].filter(Boolean).join(" · ");
  const g = companies.get(c._co);
  $("#dCo").hidden = !c._co;
  $("#dCo").innerHTML = esc(c.company || c.companyEn) + (g && g.members.length > 1 ? `　<span style="color:var(--muted);font-weight:400">同公司 ${g.members.length - 1} 人</span>` : "") + icon("chev");
  $("#dFav").style.color = c.fav ? "#e0a100" : "";
  $("#dFav").querySelector("svg").style.fill = c.fav ? "currentColor" : "none";

  // photos
  const sides = [c.hasFront && "front", c.hasBack && "back"].filter(Boolean);
  const ph = $("#dPhotos");
  ph.className = "photos" + (sides.length === 2 ? " two" : "");
  ph.innerHTML = sides.map(s => `<button data-side="${s}"><img alt="名片${s === "front" ? "正面" : "背面"}"><span>${s === "front" ? "正面" : "背面"}</span></button>`).join("");
  sides.forEach(async s => { const url = await photoSrc(c, s); const img = ph.querySelector(`[data-side="${s}"] img`); if (img && url) img.src = url; });

  const mobile = split(c.mobile)[0], phone = split(c.phone)[0], email = split(c.email)[0];
  setAct("#aCall", (mobile || phone) && telHref(mobile || phone));
  setAct("#aSms", mobile && "sms:" + mobile.replace(/[^\d+]/g, ""));
  setAct("#aMail", email && "mailto:" + email);
  setAct("#aMap", c.address && "https://maps.apple.com/?q=" + encodeURIComponent(c.address));

  const rows = [];
  split(c.mobile).forEach(v => rows.push(kvRow("手機", `<a href="${telHref(v)}">${esc(v)}</a>`, v)));
  split(c.phone).forEach(v => rows.push(kvRow("電話", `<a href="${telHref(v)}">${esc(v)}</a>`, v)));
  if (c.fax) rows.push(kvRow("傳真", esc(c.fax), c.fax));
  split(c.email).forEach(v => rows.push(kvRow("Email", `<a href="mailto:${esc(v)}">${esc(v)}</a>`, v)));
  if (c.website) rows.push(kvRow("網站", `<a href="${esc(/^https?:/i.test(c.website) ? c.website : "https://" + c.website)}" target="_blank" rel="noopener">${esc(c.website)}</a>`, c.website));
  if (c.line) rows.push(kvRow("LINE ID", `<a href="https://line.me/ti/p/~${encodeURIComponent(c.line)}" target="_blank" rel="noopener">${esc(c.line)}</a>`, c.line));
  if (c.address) rows.push(kvRow("地址", `<a href="https://maps.apple.com/?q=${encodeURIComponent(c.address)}" target="_blank" rel="noopener">${esc(c.address)}</a>`, c.address));
  if (c.companyEn && c.company) rows.push(kvRow("公司英文名", esc(c.companyEn), c.companyEn));
  if (c.taxId) rows.push(kvRow("統一編號", esc(c.taxId), c.taxId));
  $("#dFields").innerHTML = rows.join(""); $("#dFields").hidden = !rows.length;

  const meet = [];
  const fu = c.followUp
    ? `<span class="v">${esc(fmtDate(c.followUp))}${c.followUp < today() ? '　<b style="color:var(--accent)">已逾期</b>' : c.followUp === today() ? '　<b style="color:var(--accent)">今天</b>' : ""}</span>`
    : `<span class="v" style="color:var(--muted)">未設定</span>`;
  meet.push(`<div class="kv"><span class="grow"><span class="k">下次聯絡</span>${fu}</span><button class="btn" id="fuSet">${c.followUp ? "更改" : "設定提醒"}</button>${c.followUp ? `<button class="btn" id="fuDone">完成</button>` : ""}</div>`);
  if (c.metDate || c.metAt) meet.push(kvRow("認識", esc([fmtDate(c.metDate), c.metAt].filter(Boolean).join("　"))));
  if (tagsOf(c).length) meet.push(kvRow("標籤", tagsOf(c).map(t => `<span class="tag">${esc(t)}</span>`).join(" ")));
  if (c.notes) meet.push(kvRow("備註", esc(c.notes)));
  $("#dMeet").innerHTML = meet.join("");
  $("#fuSet").onclick = () => pickFollowUp(c);
  if ($("#fuDone")) $("#fuDone").onclick = async () => { c.followUp = ""; (c.log ||= []).push({ t: Date.now(), text: "已聯絡（完成提醒）" }); await saveCard(c); refreshAll(); toast("已標記完成"); };

  const log = [...(c.log || [])].map((l, i) => ({ ...l, i })).reverse();
  $("#dLog").innerHTML = log.map(l => `<div class="item"><span class="when">${fmtTime(l.t)}</span><span class="what">${esc(l.text)}</span><button class="del" data-log="${l.i}" aria-label="刪除紀錄">×</button></div>`).join("")
    + `<form id="logForm"><input id="logIn" placeholder="新增紀錄，例如：電話討論報價" enterkeyhint="done"><button class="btn solid">新增</button></form>`;
  $("#logForm").onsubmit = async e => {
    e.preventDefault(); const v = $("#logIn").value.trim(); if (!v) return;
    (c.log ||= []).push({ t: Date.now(), text: v }); await saveCard(c); renderDetail(c.id);
  };
  $("#dLog").querySelectorAll("[data-log]").forEach(b => b.onclick = async () => {
    if (!confirm("刪除這筆紀錄？")) return; c.log.splice(+b.dataset.log, 1); await saveCard(c); renderDetail(c.id);
  });
  const d = new Date(c.createdAt);
  $("#dFoot").textContent = `建立於 ${fmtTime(c.createdAt)}` + (c.updatedAt - c.createdAt > 60000 ? `・更新於 ${fmtTime(c.updatedAt)}` : "") + (c.engine ? `・${c.engine === "ai" ? "AI" : "手機"}辨識` : "");
  void d;
}
function setAct(sel, href) {
  const a = $(sel);
  if (href) { a.href = href; a.removeAttribute("aria-disabled"); } else { a.removeAttribute("href"); a.setAttribute("aria-disabled", "true"); }
}
$("#dPhotos").onclick = async e => {
  const b = e.target.closest("[data-side]"); if (!b) return;
  viewer.open(await photoSrc(current, b.dataset.side));
};

/* ---------- photo viewer: pinch / drag / double-tap, always closable ---------- */
// The page itself must never zoom (iOS home-screen apps can't zoom back out), so the viewer handles
// its own gestures on a transformed image instead.
const viewer = (() => {
  const ov = $("#zoom"), img = $("#zoomImg"), resetBtn = $("#zoomReset"), hint = $("#zoomHint");
  let s = 1, tx = 0, ty = 0, pinch = null, start = null, moved = false, lastTap = 0, tapTimer = 0;
  const pts = new Map();
  const box = () => ({ bx: img.offsetLeft, by: img.offsetTop, bw: img.offsetWidth, bh: img.offsetHeight, W: ov.clientWidth, H: ov.clientHeight });
  function clamp() {
    s = Math.min(6, Math.max(1, s));
    const { bx, by, bw, bh, W, H } = box();
    if (bw * s <= W) tx = (W - bw * s) / 2 - bx; else tx = Math.min(-bx, Math.max(W - bx - bw * s, tx));
    if (bh * s <= H) ty = (H - bh * s) / 2 - by; else ty = Math.min(-by, Math.max(H - by - bh * s, ty));
  }
  function apply(anim) {
    img.style.transition = anim ? "transform .2s ease" : "none";
    img.style.transform = `translate(${tx}px,${ty}px) scale(${s})`;
    resetBtn.hidden = s <= 1.01; hint.hidden = s > 1.01;
  }
  function zoomAt(ns, px, py) {            // keep the point under (px, py) where it is
    const { bx, by } = box(), u = (px - bx - tx) / s, v = (py - by - ty) / s;
    s = Math.min(6, Math.max(1, ns)); tx = px - bx - u * s; ty = py - by - v * s; clamp();
  }
  function reset(anim = true) { s = 1; tx = 0; ty = 0; ov.style.background = ""; apply(anim); }
  function close() { clearTimeout(tapTimer); ov.hidden = true; pts.clear(); reset(false); }
  function open(src) { img.src = src; ov.hidden = false; reset(false); }
  const local = e => { const r = ov.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  ov.addEventListener("pointerdown", e => {
    if (e.target.closest("button")) return;
    try { ov.setPointerCapture(e.pointerId); } catch {}
    pts.set(e.pointerId, local(e));
    if (pts.size === 1) { const [x, y] = local(e); start = { x, y, tx, ty }; moved = false; }
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, s, mx: (a[0] + b[0]) / 2, my: (a[1] + b[1]) / 2, tx, ty };
      moved = true;
    }
  });
  ov.addEventListener("pointermove", e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, local(e));
    if (pts.size >= 2 && pinch) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]), mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      // scale around the pinch midpoint, and follow the midpoint as it moves
      s = pinch.s; tx = pinch.tx + (mx - pinch.mx); ty = pinch.ty + (my - pinch.my);
      zoomAt(pinch.s * d / pinch.d, mx, my);
      apply(false);
      return;
    }
    if (!start) return;
    const [x, y] = local(e), dx = x - start.x, dy = y - start.y;
    if (Math.hypot(dx, dy) > 8) moved = true;
    if (s > 1.01) { tx = start.tx + dx; ty = start.ty + dy; clamp(); apply(false); }
    else if (dy > 0) {                      // swipe down to close
      ty = start.ty + dy; img.style.transition = "none"; img.style.transform = `translate(${tx}px,${ty}px)`;
      ov.style.background = `rgba(0,0,0,${Math.max(0.3, 1 - dy / 400)})`;
    }
  });
  const up = e => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (pts.size === 1) { const [x, y] = [...pts.values()][0]; start = { x, y, tx, ty }; pinch = null; return; }
    if (pts.size) return;
    pinch = null;
    const [x, y] = local(e), dy = start ? y - start.y : 0;
    if (s <= 1.01 && moved && dy > 110) { close(); return; }
    if (s <= 1.01 && moved) { reset(true); return; }
    if (!moved) {
      const now = Date.now();
      if (now - lastTap < 320) {           // double tap: zoom in here / back to normal
        clearTimeout(tapTimer); lastTap = 0;
        if (s > 1.01) reset(true); else { zoomAt(2.5, x, y); apply(true); }
      } else {
        lastTap = now;
        if (s <= 1.01) tapTimer = setTimeout(close, 330);   // single tap at normal size closes
      }
    }
    start = null;
  };
  ov.addEventListener("pointerup", up);
  ov.addEventListener("pointercancel", up);
  ov.addEventListener("wheel", e => { e.preventDefault(); const [x, y] = local(e); zoomAt(s * (e.deltaY < 0 ? 1.15 : 1 / 1.15), x, y); apply(false); }, { passive: false });
  $("#zoomClose").onclick = close;
  resetBtn.onclick = () => reset(true);
  window.addEventListener("resize", () => { if (!ov.hidden) { clamp(); apply(false); } });
  return { open, close };
})();
$("#dCo").onclick = () => current?._co && openCompany(current._co);
$("#dEdit").onclick = () => openEdit(current);
$("#dFav").onclick = async () => { current.fav = !current.fav; await saveCard(current); refreshAll(); toast(current.fav ? "已加入星號" : "已移除星號"); };

/* ---------- my e-card: vCard QR code ---------- */
qrcode.stringToBytes = s => Array.from(new TextEncoder().encode(s));   // UTF-8, so Chinese scans correctly
$("#dMe").onclick = () => {
  if (ls.get("cards-me") !== current.id) { ls.set("cards-me", current.id); renderDetail(current.id); toast("已設為我的電子名片，名片頁右上角可以快速打開"); }
  showMyQR();
};
$("#myQrBtn").onclick = () => showMyQR();

/* ============================== map ============================== */
const mapDeps = () => ({
  el: $("#map"), status: $("#mapStatus"), cards, color: colorFor, name: displayName, open: openDetail,
  save: c => DB.putCard(strip(c)),
  allowed: () => ls.get("cards-geo") === "1",
  ask: () => new Promise(ok => {
    let answered = false;
    openSheet(`<h4>查詢地址的位置</h4><p>要把名片放上地圖，需要把名片上的<b>地址</b>送到 OpenStreetMap 的查詢服務換成座標，地圖底圖也從 OpenStreetMap 下載。</p>
      <p>只會送出地址，不會送出姓名、電話、Email 或照片。查過的位置存在這支手機裡，之後不用再查。</p>
      <div class="opts"><button class="btn solid wide" id="geoOk">同意並查詢</button><button class="btn wide" id="geoNo">不要</button></div>`, s => {
      s.querySelector("#geoOk").onclick = () => { answered = true; ls.set("cards-geo", "1"); closeSheet(); ok(true); };
      s.querySelector("#geoNo").onclick = () => { answered = true; closeSheet(); ok(false); };
    });
    const t = setInterval(() => { if ($("#sheet").hidden) { clearInterval(t); if (!answered) ok(false); } }, 300);
  }),
});
$("#mapBtn").onclick = async () => {
  let first = true;
  push("pMap", () => { if (!first) mapMod?.show(mapDeps()); });   // coming back from a card: refresh
  first = false;
  try { mapMod ||= await import("./map.js?v=1"); } catch (e) { console.error(e); $("#mapStatus").textContent = "地圖載入失敗"; return; }
  const deps = mapDeps();
  if (!deps.allowed() && cards.some(c => c.address && !c.geo)) { if (!(await deps.ask())) { $("#mapStatus").textContent = ""; } }
  mapMod.show(deps);
};
$("#mapLocate").onclick = () => mapMod?.locate($("#mapStatus"));
async function showMyQR() {
  const me = cards.find(c => c.id === ls.get("cards-me"));
  if (!me) {
    openSheet(`<h4>還沒有設定我的電子名片</h4><p>先把自己的名片拍進名片夾，打開它，按「設為我的電子名片」。之後在這裡就能顯示 QR code，讓對方一掃就存進通訊錄。</p>
      <div class="opts"><button class="btn solid wide" id="meScan">拍我自己的名片</button><button class="btn wide" id="meLater">稍後</button></div>`, s => {
      s.querySelector("#meLater").onclick = closeSheet;
      s.querySelector("#meScan").onclick = () => { closeSheet(); takePhoto("front", true); };
    });
    return;
  }
  const text = await vcard([me], false);
  const qr = qrcode(0, "M"); qr.addData(text, "Byte"); qr.make();
  const n = qr.getModuleCount(), cell = Math.max(4, Math.floor(1000 / (n + 8))), size = (n + 8) * cell;
  const cv = $("#qrCv"); cv.width = cv.height = size;
  const g = cv.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, size, size); g.fillStyle = "#000";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + 4) * cell, (r + 4) * cell, cell, cell);
  $("#qrName").textContent = displayName(me);
  $("#qrSub").textContent = [me.title, me.company].filter(Boolean).join("・");
  // the card itself: photo (tap to see the back) or, without a photo, the main details as text
  const front = me.hasFront ? await photoSrc(me, "front") : "", backS = me.hasBack ? await photoSrc(me, "back") : "";
  const img = $("#qrPhoto"), btn = $("#qrPhotoBtn");
  btn.hidden = !front; $("#qrFlip").hidden = !backS; img.src = front; img.dataset.side = "front";
  btn.onclick = () => {
    if (!backS) return;
    const toBack = img.dataset.side === "front";
    img.src = toBack ? backS : front; img.dataset.side = toBack ? "back" : "front";
    $("#qrFlip").textContent = toBack ? "點一下看正面" : "點一下看背面";
  };
  // the photo already shows the name and title
  $("#qrName").hidden = $("#qrSub").hidden = !!front;
  const t = $("#qrText"); t.hidden = !!front;
  t.innerHTML = front ? "" : [me.mobile && `<div><small>手機</small>${esc(me.mobile)}</div>`, me.phone && `<div><small>電話</small>${esc(me.phone)}</div>`,
    me.email && `<div><small>Email</small>${esc(me.email)}</div>`, me.address && `<div><small>地址</small>${esc(me.address)}</div>`].filter(Boolean).join("");
  showMyQR.me = me;
  $("#myqr").hidden = false; $("#myqr").scrollTop = 0; document.body.classList.add("cropping");   // messages at the top, off the code
}
$("#sMe").onclick = () => showMyQR();
$("#sMePick").onclick = () => {
  const list = [...cards].filter(c => !c.pending).sort((a, b) => displayName(a).localeCompare(displayName(b), "zh-Hant"));
  if (!list.length) { showMyQR(); return; }
  const meId = ls.get("cards-me");
  openSheet(`<h4>哪一張是我的名片？</h4><div class="pick-list">${list.map(c => `<button class="kv" data-id="${esc(c.id)}"><span class="grow">${esc(displayName(c))}<span class="k">${esc([c.title, c.company].filter(Boolean).join("・"))}</span></span>${c.id === meId ? '<span class="val">目前</span>' : ""}</button>`).join("")}</div>`, s => {
    s.querySelector(".pick-list").onclick = e => {
      const b = e.target.closest("[data-id]"); if (!b) return;
      ls.set("cards-me", b.dataset.id); closeSheet(); renderSettings(); showMyQR();
    };
  });
};
/** One picture with the card photo, name and QR code, to send by LINE / AirDrop or keep in Photos. */
async function myCardImage(me) {
  const W = 1080, pad = 60, F = '-apple-system, "PingFang TC", "Noto Sans CJK TC", sans-serif';
  let photo = null;
  if (me.hasFront) { const b = await DB.getPhoto(me.id + ":front"); if (b) photo = await IMG.loadToCanvas(b); }
  const pw = W - 2 * pad, ph = photo ? Math.round(photo.height * pw / photo.width) : 0, qs = 560;
  const H = pad + (photo ? ph + 50 : 0) + 70 + 50 + 30 + qs + 40 + 50 + pad;
  const c = IMG.canvas(W, H), g = c.getContext("2d");
  g.fillStyle = "#ffffff"; g.fillRect(0, 0, W, H);
  let y = pad;
  if (photo) {
    g.save(); g.beginPath(); g.roundRect?.(pad, y, pw, ph, 24) ?? g.rect(pad, y, pw, ph); g.clip();
    g.drawImage(photo, pad, y, pw, ph); g.restore();
    g.strokeStyle = "#e1ddd4"; g.lineWidth = 2; g.beginPath(); g.roundRect?.(pad, y, pw, ph, 24) ?? g.rect(pad, y, pw, ph); g.stroke();
    y += ph + 50;
  }
  g.textAlign = "center"; g.fillStyle = "#16232a"; g.font = `700 60px ${F}`; g.fillText(displayName(me), W / 2, y + 56); y += 70;
  g.fillStyle = "#56656e"; g.font = `36px ${F}`; g.fillText([me.title, me.company].filter(Boolean).join("・"), W / 2, y + 40, W - 2 * pad); y += 80;
  g.imageSmoothingEnabled = false; g.drawImage($("#qrCv"), (W - qs) / 2, y, qs, qs); y += qs + 40;
  g.fillStyle = "#8a979e"; g.font = `32px ${F}`; g.fillText("用手機相機掃描 QR code，加入通訊錄", W / 2, y + 34);
  return new Promise(r => c.toBlob(r, "image/png"));
}
$("#qrShareAll").onclick = async () => {
  const me = showMyQR.me; if (!me) return;
  await shareFile(await myCardImage(me), `${displayName(me)}-名片.png`, "image/png");
};
$("#myqrClose").onclick = () => { $("#myqr").hidden = true; document.body.classList.remove("cropping"); };
$("#qrShare").onclick = async () => {
  const blob = await new Promise(r => $("#qrCv").toBlob(r, "image/png"));
  await shareFile(blob, `${$("#qrName").textContent}-電子名片.png`, "image/png");
};
$("#dDel").onclick = async () => {
  const c = current;
  if (!confirm(`刪除「${displayName(c)}」？`)) return;
  const front = c.hasFront ? await DB.getPhoto(c.id + ":front") : null;
  const backP = c.hasBack ? await DB.getPhoto(c.id + ":back") : null;
  await DB.deleteCard(c.id);
  cards = cards.filter(x => x.id !== c.id);
  back();
  setTimeout(refreshAll, 50);
  toast(`已刪除「${displayName(c)}」`, { label: "復原", fn: async () => {
    await DB.putCard(strip(c)); if (front) await DB.putPhoto(c.id + ":front", front); if (backP) await DB.putPhoto(c.id + ":back", backP);
    cards.push(c); refreshAll(); toast("已復原");
  } });
};
$("#aVcf").onclick = async () => shareFile(await vcard([current], true), `${displayName(current)}.vcf`, "text/vcard");
$("#aShare").onclick = async () => {
  const c = current;
  const text = [displayName(c) + (c.nameEn && c.name ? ` ${c.nameEn}` : ""), [c.title, c.company].filter(Boolean).join("　"),
    c.mobile && "手機 " + c.mobile, c.phone && "電話 " + c.phone, c.email && "Email " + c.email, c.address && "地址 " + c.address, c.website].filter(Boolean).join("\n");
  const file = new File([await vcard([c], true)], `${displayName(c)}.vcf`, { type: "text/vcard" });
  try {
    if (navigator.canShare?.({ files: [file] })) await navigator.share({ text, files: [file] });
    else if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); toast("已複製名片資料"); }
  } catch (e) { if (e.name !== "AbortError") toast("無法分享"); }
};
$("#aIcs").onclick = () => {
  if (!current.followUp) { pickFollowUp(current, true); return; }
  shareFile(ics(current), `聯絡-${displayName(current)}.ics`, "text/calendar");
};

function pickFollowUp(c, thenIcs = false) {
  const opts = [["明天", addDays(1)], ["3 天後", addDays(3)], ["下週", addDays(7)], ["2 週後", addDays(14)], ["1 個月後", addDays(30)], ["3 個月後", addDays(90)]];
  openSheet(`<h4>下次聯絡 ${esc(displayName(c))}</h4><p>到期時會出現在「待聯絡」，也可以加到 iPhone 行事曆。</p>
    <div class="grid">${opts.map(([l, d]) => `<button class="btn" data-d="${d}">${l}</button>`).join("")}</div>
    <div class="opts" style="margin-top:10px"><label class="btn wide" style="gap:10px">自選日期<input type="date" id="fuDate" style="border:0;background:none;font-size:16px"></label>
    ${c.followUp ? '<button class="btn wide danger" data-d="">清除提醒</button>' : ""}</div>`, s => {
    const set = async d => {
      c.followUp = d; await saveCard(c); closeSheet(); refreshAll();
      if (d) toast(`已設定 ${fmtDate(d)} 提醒`, { label: "加入行事曆", fn: () => shareFile(ics(c), `聯絡-${displayName(c)}.ics`, "text/calendar") });
      if (d && thenIcs) shareFile(ics(c), `聯絡-${displayName(c)}.ics`, "text/calendar");
    };
    s.querySelectorAll("[data-d]").forEach(b => (b.onclick = () => set(b.dataset.d)));
    s.querySelector("#fuDate").onchange = e => e.target.value && set(e.target.value);
  });
}

/* ============================== files: vCard / ICS / CSV ============================== */
function vEsc(s) { return String(s).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/[,;]/g, m => "\\" + m); }
async function vcard(list, withPhoto) {
  const out = [];
  for (const c of list) {
    const L = ["BEGIN:VCARD", "VERSION:3.0", `FN:${vEsc(displayName(c))}`];
    const n = (c.name || "").trim();
    if (/^[\u4e00-\u9fff]{2,4}$/.test(n)) {
      // 兩字以上複姓（歐陽、司馬…）
      const fam = /^(歐陽|司馬|諸葛|上官|司徒|東方|皇甫|夏侯|公孫|慕容|長孫|宇文|張簡|范姜|周黃|徐辜)/.exec(n)?.[0] || n[0];
      L.push(`N:${vEsc(fam)};${vEsc(n.slice(fam.length))};;;`);
    } else if (n.includes(" ")) { const p = n.split(/\s+/); L.push(`N:${vEsc(p.pop())};${vEsc(p.join(" "))};;;`); }
    else L.push(`N:${vEsc(n)};;;;`);
    if (c.nameEn && c.name) L.push(`NICKNAME:${vEsc(c.nameEn)}`);
    if (c.company || c.companyEn) L.push(`ORG:${vEsc(c.company || c.companyEn)}${c.department ? ";" + vEsc(c.department) : ""}`);
    if (c.title) L.push(`TITLE:${vEsc(c.title)}`);
    split(c.mobile).forEach(v => L.push(`TEL;TYPE=CELL:${v}`));
    split(c.phone).forEach(v => L.push(`TEL;TYPE=WORK,VOICE:${v}`));
    if (c.fax) L.push(`TEL;TYPE=WORK,FAX:${c.fax}`);
    split(c.email).forEach(v => L.push(`EMAIL;TYPE=INTERNET,WORK:${v}`));
    if (c.website) L.push(`URL:${c.website}`);
    if (c.address) L.push(`ADR;TYPE=WORK:;;${vEsc(c.address)};;;;`);
    const note = [c.line && "LINE: " + c.line, c.taxId && "統編: " + c.taxId, c.metAt && "認識: " + c.metAt, c.notes].filter(Boolean).join("\n");
    if (note) L.push(`NOTE:${vEsc(note)}`);
    if (withPhoto && c.hasFront) {
      const blob = await DB.getPhoto(c.id + ":front");
      if (blob) {
        // vCard readers expect JPEG; re-encode a 640px copy.
        const cv = await IMG.loadToCanvas(blob); const k = Math.min(1, 640 / Math.max(cv.width, cv.height));
        const t = IMG.canvas(cv.width * k, cv.height * k); t.getContext("2d").drawImage(cv, 0, 0, t.width, t.height);
        L.push(`PHOTO;ENCODING=b;TYPE=JPEG:${t.toDataURL("image/jpeg", 0.8).split(",")[1]}`);
      }
    }
    L.push("END:VCARD");
    out.push(L.join("\r\n"));
  }
  return out.join("\r\n");
}
function ics(c) {
  const d = c.followUp.replace(/-/g, "");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const desc = [c.title && c.company ? `${c.title}・${c.company}` : c.company, c.mobile && "手機 " + c.mobile, c.phone && "電話 " + c.phone, c.email].filter(Boolean).join("\\n");
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//cards//zh-TW", "BEGIN:VEVENT", `UID:${c.id}-${d}@cards`, `DTSTAMP:${stamp}`,
    `DTSTART:${d}T090000`, `DTEND:${d}T093000`, `SUMMARY:${vEsc("聯絡 " + displayName(c) + (c.company ? "（" + c.company + "）" : ""))}`,
    `DESCRIPTION:${desc}`, "BEGIN:VALARM", "TRIGGER:-PT0M", "ACTION:DISPLAY", "DESCRIPTION:聯絡提醒", "END:VALARM", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
}
function csv() {
  const cols = [["name", "姓名"], ["nameEn", "英文姓名"], ["company", "公司"], ["companyEn", "公司英文名"], ["department", "部門"], ["title", "職稱"],
    ["mobile", "手機"], ["phone", "電話"], ["fax", "傳真"], ["email", "Email"], ["website", "網站"], ["line", "LINE ID"], ["address", "地址"], ["taxId", "統一編號"],
    ["tags", "標籤"], ["metDate", "認識日期"], ["metAt", "在哪認識"], ["followUp", "下次聯絡"], ["notes", "備註"]];
  const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const coll = new Intl.Collator("zh-Hant-TW-u-co-stroke");
  const rows = [...cards].sort((a, b) => coll.compare(a.company || "\uffff", b.company || "\uffff") || coll.compare(displayName(a), displayName(b)));
  return "\ufeff" + [cols.map(c => q(c[1])).join(",") + "," + q("建立日期"),
    ...rows.map(c => cols.map(([k]) => q(c[k])).join(",") + "," + q(fmtTime(c.createdAt)))].join("\r\n");
}
async function shareFile(text, name, type) {
  const file = text instanceof Blob ? new File([text], name, { type }) : new File([text], name, { type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return true; } catch (e) { if (e.name === "AbortError") return false; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  return true;
}

/* ============================== persistence ============================== */
const strip = c => { const { _h, _co, ...rest } = c; return rest; };
async function saveCard(c) {
  c.updatedAt = Date.now(); delete c._h;
  await DB.putCard(strip(c));
  const i = cards.findIndex(x => x.id === c.id);
  if (i >= 0) cards[i] = c; else cards.push(c);
}

/* ============================== edit ============================== */
let draft = null;   // card copy being edited
let slots = null;   // {front:{blob,url,canvas,src,quad,changed,removed}, back:{…}}
let autoFilled = new Set(), userEdited = new Set(), recogRun = 0;

function openEdit(card, autoCam = false) {
  draft = card ? structuredClone(strip(card)) : { id: uid(), createdAt: Date.now(), metDate: today(), log: [] };
  slots = { front: {}, back: {} };
  autoFilled = new Set(); userEdited = new Set();
  const f = $("#form");
  push("pEdit", () => {});
  $("#eTitle").textContent = card ? "編輯名片" : "新增名片";
  ALL_FIELDS.forEach(k => { if (f.elements[k]) f.elements[k].value = draft[k] || ""; });
  $$("#form .f").forEach(x => x.classList.remove("changed"));
  showUnsure(card?.unsure || {});      // doubtful characters from recognition stay marked until checked
  $("#coNames").innerHTML = [...companies.values()].filter(g => g.key).map(g => `<option value="${esc(g.name)}">`).join("");
  setStatus(card ? "可以重拍或補拍背面；按「重新辨識」會重新讀取照片" : "拍下名片正面（有背面也可以拍），會自動裁切並辨識文字");
  $("#ocrRun").hidden = !(card && (card.hasFront || card.hasBack));
  $("#ocrEngine").textContent = "";
  $("#linesBox").hidden = true;
  if (card) {
    for (const side of ["front", "back"]) if (card[side === "front" ? "hasFront" : "hasBack"]) {
      DB.getPhoto(`${card.id}:${side}`).then(b => { if (b && slots && !slots[side].blob) { slots[side] = { blob: b, url: URL.createObjectURL(b) }; renderShots(); } });
    }
  }
  renderShots();
  if (autoCam) { pendingSide = "front"; $("#fCam").click(); }
}

/* ---------- taking photos: live camera (or the system camera when it can't be used) ---------- */
// From the 拍名片 button (fromFab) or a photo slot in the editor. Batch mode only from the button.
async function takePhoto(side, fromFab) {
  pendingSide = side;
  if (!Camera.supported()) { if (fromFab) openEdit(null); $("#fCam").click(); return; }
  if (fromFab) openEdit(null);
  const r = await Camera.open({ onShot: fromFab ? batchShot : null, inputs: { lib: $("#fLib"), multi: $("#fMulti"), sys: $("#fCam") } });
  if (r.canvas) { await applyCrop(side, r.canvas, r.quad); recognize(); return; }
  if (r.count) { if (fromFab) back(); setTimeout(() => finishBatch(r.count), 350); return; }
  // cancelled from the button with nothing taken: leave the empty editor again
  if (fromFab && !r.library && !r.fallback && !slots?.front.blob) back();
}

/* ---------- exhibition mode: cards are saved at once and recognised one by one in the background ---------- */
const batchQ = [];
let batchBusy = false, batchSession = [];
async function batchShot(src, quad) {
  const out = IMG.warp(src, orderQuad(quad));
  const blob = await IMG.encode(out);
  const c = { id: uid(), createdAt: Date.now(), metDate: today(), log: [], hasFront: true, thumb: IMG.thumb(out), pending: true, review: true };
  await DB.putPhoto(c.id + ":front", blob);
  await saveCard(c);
  batchSession.push(c.id); batchQ.push(c.id);
  refreshAll(); runBatch();
}
async function runBatch() {
  if (batchBusy) return;
  batchBusy = true; batchPill();
  try {
    while (batchQ.length) {
      const id = batchQ.shift(), c = cards.find(x => x.id === id);
      if (!c || !c.pending) continue;
      try {
        const blob = await DB.getPhoto(id + ":front");
        let cv = null;
        const { result, engine } = await runEngines([blob], async () => [cv = await IMG.loadToCanvas(blob)]);
        if (result.turns?.[0] && cv) {      // shot sideways or upside down: store it the right way up
          for (let i = 0; i < result.turns[0]; i++) cv = IMG.rotate90(cv);
          await DB.putPhoto(id + ":front", await IMG.encode(cv)); c.thumb = IMG.thumb(cv);
        }
        for (const k of FIELD_KEYS) if (result.fields[k] && !c[k]) c[k] = result.fields[k];
        c.unsure = result.unsure || {}; c.engine = engine;
        const dup = findDuplicate(c); if (dup) c.dupOf = dup.id;
      } catch (e) { console.error(e); c.ocrFailed = true; }
      c.pending = false;
      await saveCard(c); refreshAll(); batchPill();
    }
  } finally { batchBusy = false; batchPill(); }
}
function batchPill() {
  const n = batchQ.length + (batchBusy ? 1 : 0), el = $("#batchPill");
  el.hidden = !batchBusy;
  el.innerHTML = `<span class="spin"></span>背景辨識中，還有 ${n} 張`;
}
// Album: several photos at once → straight into the batch
$("#fMulti").onchange = async e => {
  const files = [...e.target.files]; e.target.value = "";
  if (!files.length) return;
  if (stack.length && stack[stack.length - 1].id === "pEdit" && !slots?.front.blob) back();
  toast(`匯入 ${files.length} 張照片…`);
  for (const f of files) {
    try {
      const src = await IMG.loadToCanvas(f);
      await batchShot(src, IMG.detectQuad(src) || IMG.insetQuad(src.width, src.height, 0));
    } catch (err) { console.error(err); }
  }
  finishBatch(files.length);
};
// after a batch: set where these cards were collected, in one go
function finishBatch(n) {
  const ids = batchSession.slice(); batchSession = [];
  if (!ids.length) return;
  openSheet(`<h4>已加入 ${ids.length} 張名片</h4><p>正在背景辨識，完成後會標示「待核對」。這批名片是在哪裡拿到的？（可略過）</p>
    <div class="opts"><input id="bMet" class="sheet-input" placeholder="例如：2026 台北國際電子展" enterkeyhint="done">
    <button class="btn solid wide" id="bOk">套用到這 ${ids.length} 張</button><button class="btn wide" id="bSkip">略過</button></div>`, s => {
    s.querySelector("#bSkip").onclick = closeSheet;
    s.querySelector("#bOk").onclick = async () => {
      const v = s.querySelector("#bMet").value.trim(); closeSheet();
      if (!v) return;
      for (const id of ids) { const c = cards.find(x => x.id === id); if (c && !c.metAt) { c.metAt = v; await saveCard(c); } }
      refreshAll(); toast("已套用");
    };
  });
  void n;
}

function renderShots() {
  $("#shots").innerHTML = ["front", "back"].map(side => {
    const s = slots[side], lbl = side === "front" ? "正面" : "背面（選填）";
    if (s.url) return `<div class="shot has"><img src="${s.url}" alt="${lbl}"><span class="lbl">${side === "front" ? "正面" : "背面"}${s.blob ? "・" + kb(s.blob.size) : ""}</span>
      <div class="ops"><button class="btn" data-op="crop" data-side="${side}">裁切</button><button class="btn" data-op="cam" data-side="${side}">重拍</button><button class="btn" data-op="rm" data-side="${side}">移除</button></div></div>`;
    return `<div class="shot"><span class="lbl">${lbl}</span><div class="ops"><button class="btn solid" data-op="cam" data-side="${side}">${icon("camera")}拍照</button><button class="btn" data-op="lib" data-side="${side}">相簿</button></div></div>`;
  }).join("");
}
let pendingSide = "front";
$("#shots").onclick = async e => {
  const b = e.target.closest("[data-op]"); if (!b) return;
  const side = b.dataset.side, op = b.dataset.op;
  if (op === "cam") takePhoto(side, false);
  else if (op === "lib") { pendingSide = side; $("#fLib").click(); }
  else if (op === "rm") { slots[side] = { removed: true }; renderShots(); }
  else if (op === "crop") {
    const s = slots[side];
    const src = s.src || await IMG.loadToCanvas(s.blob);
    const res = await openCrop(src, s.quad || IMG.insetQuad(src.width, src.height, 0), side);
    if (res) { await applyCrop(side, res.src, res.quad); recognize(); }
  }
};
["#fCam", "#fLib"].forEach(sel => ($(sel).onchange = async e => {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  const side = pendingSide;
  try {
    setStatus("讀取照片中…", "busy");
    const src = await IMG.loadToCanvas(file);
    const quad = IMG.detectQuad(src) || IMG.insetQuad(src.width, src.height);
    setStatus("");
    const res = await openCrop(src, quad, side);
    if (!res) { setStatus("已取消"); return; }
    await applyCrop(side, res.src, res.quad);
    recognize();
  } catch (err) { console.error(err); setStatus("無法讀取這張照片", "err"); }
}));

/** Turn a photo slot k quarter turns clockwise (photo, original and crop corners together). */
async function turnSlot(side, k) {
  const s = slots[side]; if (!s?.blob || !(k %= 4)) return;
  let out = s.canvas || await IMG.loadToCanvas(s.blob);
  for (let i = 0; i < k; i++) out = IMG.rotate90(out);
  let src = s.src, quad = s.quad;
  if (src && quad) for (let i = 0; i < k; i++) { const H = src.height; quad = quad.map(([x, y]) => [H - y, x]); src = IMG.rotate90(src); }
  const blob = await IMG.encode(out);
  if (s.url) URL.revokeObjectURL(s.url);
  slots[side] = { ...s, blob, url: URL.createObjectURL(blob), canvas: out, src, quad, changed: true };
  renderShots();
}

async function applyCrop(side, src, quad) {
  setStatus("拉正與壓縮照片中…", "busy");
  await new Promise(r => setTimeout(r, 30));
  const out = IMG.warp(src, orderQuad(quad));
  const blob = await IMG.encode(out);
  const old = slots[side];
  if (old.url) URL.revokeObjectURL(old.url);
  slots[side] = { blob, url: URL.createObjectURL(blob), canvas: out, src, quad, changed: true };
  renderShots();
}

function orderQuad(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const sorted = [...q].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  // sorted by angle starting from -π (left); rotate so the point with smallest x+y comes first (top-left)
  let i0 = 0; sorted.forEach((p, i) => { if (p[0] + p[1] < sorted[i0][0] + sorted[i0][1]) i0 = i; });
  return [...sorted.slice(i0), ...sorted.slice(0, i0)];
}

function setStatus(msg, kind = "") {
  const m = $("#ocrMsg");
  m.className = "msg" + (kind === "ok" ? " ok" : kind === "err" ? " err" : "");
  m.innerHTML = (kind === "busy" ? '<span class="spin"></span>' : kind === "ok" ? icon("check") : "") + `<span>${esc(msg)}</span>`;
  if (kind !== "busy") $("#ocrProg").hidden = true;
}

/**
 * Recognise card photos with the best engine available: Claude (if a key is set) → PaddleOCR on the
 * phone → Tesseract. Used by the editor and by the background batch queue.
 */
async function runEngines(blobs, getCanvases, onStatus = () => {}, onProgress = () => {}) {
  const key = ls.get("cards-ai-key");
  if (key) {
    try { return { result: await aiExtract(blobs, key, onStatus), engine: "ai" }; }
    catch (e) { console.error(e); onStatus(explainAiError(e) + "，改用手機內建辨識…"); await new Promise(r => setTimeout(r, 1200)); }
  }
  const canv = await getCanvases();
  try { return { result: await paddleExtract(canv, onStatus, onProgress), engine: "paddle" }; }
  catch (e) {
    // the phone can't run PaddleOCR (very old iOS, out of memory…): fall back to Tesseract
    console.error(e);
    if (!navigator.onLine) throw e;
    onStatus("改用備用辨識引擎…");
    return { result: await localExtract(canv, onStatus, onProgress), engine: "local" };
  }
}

async function recognize() {
  const front = slots.front.blob ? slots.front : null, backS = slots.back.blob ? slots.back : null;
  const used = [front, backS].filter(Boolean);
  if (!used.length) return;
  const run = ++recogRun;
  $("#ocrRun").hidden = true; $("#linesBox").hidden = true;
  let result, engine;
  try {
    const pg = $("#ocrProg");
    ({ result, engine } = await runEngines(used.map(s => s.blob), () => Promise.all(used.map(s => s.canvas || IMG.loadToCanvas(s.blob))),
      m => setStatus(m, "busy"), p => { pg.hidden = false; pg.value = p; }));
  } catch (e) {
    console.error(e);
    if (run === recogRun) { setStatus(navigator.onLine ? "辨識失敗，請重試或手動輸入" : "第一次使用手機辨識需要網路下載模型", "err"); $("#ocrRun").hidden = false; }
    return;
  }
  if (run !== recogRun || !slots) return;
  // photos taken sideways or upside down: turn the saved photo so the text reads normally
  for (let i = 0; i < used.length; i++) if (result.turns?.[i]) await turnSlot(used[i] === front ? "front" : "back", result.turns[i]);
  draft.engine = engine;
  const f = $("#form"); let n = 0;
  for (const k of FIELD_KEYS) {
    const v = (result.fields[k] || "").trim();
    const el = f.elements[k]; if (!el) continue;
    if (v && !userEdited.has(k) && el.value !== v) { el.value = v; el.closest(".f").classList.add("changed"); autoFilled.add(k); n++; }
  }
  // characters the recogniser was unsure about: shown under the field so they can be checked quickly
  const unsure = {};
  for (const [k, low] of Object.entries(result.unsure || {})) if (!userEdited.has(k) && f.elements[k]?.value) unsure[k] = low;
  draft.unsure = unsure;                 // { field: [character indexes] | "all" }, kept with the card
  showUnsure(unsure);
  renderLines(result.lines, result.lineConf);
  $("#ocrRun").hidden = false;
  $("#ocrEngine").textContent = engine === "ai" ? `AI 辨識（${AI_MODEL}）` : engine === "paddle" ? "手機內建辨識（PaddleOCR，免費、離線）" : "備用辨識引擎（Tesseract）";
  const nu = Object.keys(unsure).length;
  setStatus(n ? `已自動填入 ${n} 個欄位` + (nu ? `，其中 ${nu} 個有不確定的字（橘色標示）` : "") : "沒有新的資料可以填入，請檢查照片或手動輸入", n ? "ok" : "");
}
$("#ocrRun").onclick = () => { userEdited.clear(); recognize(); };
$("#form").addEventListener("input", e => {
  if (!e.target.name) return;
  userEdited.add(e.target.name);
  const box = e.target.closest(".f");
  if (box) { box.classList.remove("changed", "unsure"); const hint = box.querySelector(".unsure-hint"); if (hint) hint.hidden = true; }
  if (draft?.unsure) delete draft.unsure[e.target.name];
});

/** Under each field with doubtful characters: the value with those characters highlighted. */
function showUnsure(unsure) {
  for (const h of document.querySelectorAll("#form .unsure-hint")) h.hidden = true;
  for (const b of document.querySelectorAll("#form .f.unsure")) b.classList.remove("unsure");
  for (const [k, low] of Object.entries(unsure)) {
    const el = $("#form").elements[k]; if (!el) continue;
    const box = el.closest(".f"); box.classList.add("unsure");
    let hint = box.querySelector(".unsure-hint");
    if (!hint) { hint = document.createElement("span"); hint.className = "unsure-hint"; box.appendChild(hint); }
    hint.hidden = false;
    if (low === "all") hint.textContent = "AI 看不太清楚這個欄位，請對照照片確認";
    else {
      const set = new Set(low);
      hint.innerHTML = "請確認：" + [...el.value].map((ch, i) => set.has(i) ? `<b>${esc(ch)}</b>` : esc(ch)).join("");
    }
  }
}

function renderLines(lines, conf) {
  const box = $("#lines");
  // characters below the confidence threshold are shown in orange
  const mark = (l, cc) => {
    if (!cc) return esc(l);
    let out = "", u = 0;
    for (const ch of l) { const low = (cc[u] ?? 1) < LOW_CONF && /[\p{L}\p{N}]/u.test(ch); out += low ? `<b>${esc(ch)}</b>` : esc(ch); u += ch.length; }
    return out;
  };
  box.innerHTML = (lines || []).map((l, i) => `<button type="button" data-i="${i}">${mark(l, conf?.[i])}</button>`).join("");
  $("#linesBox").hidden = !(lines && lines.length);
  box.onclick = e => {
    const b = e.target.closest("button"); if (!b) return;
    const text = lines[+b.dataset.i];
    const fields = ["name", "nameEn", "title", "department", "company", "companyEn", "mobile", "phone", "fax", "email", "website", "line", "address", "taxId", "notes"];
    openSheet(`<h4>「${esc(text)}」</h4><p>要放到哪個欄位？</p><div class="grid">${fields.map(k => `<button class="btn" data-k="${k}">${LABEL[k]}</button>`).join("")}</div>`, s => {
      s.querySelectorAll("[data-k]").forEach(btn => (btn.onclick = () => {
        const k = btn.dataset.k, el = $("#form").elements[k];
        const clean = text.replace(/^(電話|手機|行動|傳真|地址|tel|fax|mobile|m|t|f|e-?mail|email|line\s*id|統一編號|統編)\s*[:：.]?\s*/i, "");
        el.value = k === "notes" ? [el.value, text].filter(Boolean).join("\n") : clean;
        userEdited.add(k); el.closest(".f").classList.remove("changed");
        closeSheet(); toast(`已填入${LABEL[k]}`);
      }));
    });
  };
}

$("#eSave").onclick = async () => {
  const f = $("#form");
  ALL_FIELDS.forEach(k => { if (f.elements[k]) draft[k] = f.elements[k].value.trim(); });
  const hasPhoto = slots.front.blob || slots.back.blob;
  if (!FIELD_KEYS.some(k => draft[k]) && !hasPhoto) { toast("請至少填一個欄位或拍一張照片"); return; }
  const isNew = !cards.some(c => c.id === draft.id);
  if (isNew) {
    const dup = findDuplicate(draft);
    if (dup) { askDuplicate(dup); return; }
  }
  await commitDraft(isNew);
};

function findDuplicate(d) {
  const last9 = v => String(v).replace(/\D/g, "").slice(-9);
  const mobiles = split(d.mobile).map(last9).filter(x => x.length >= 8);
  const emails = split(d.email).map(e => e.toLowerCase());
  const nk = norm(d.name), ck = coKey(d.company || d.companyEn);
  return cards.find(c => c.id !== d.id && (
    split(c.mobile).some(m => mobiles.includes(last9(m))) ||
    split(c.email).some(e => emails.includes(e.toLowerCase())) ||
    (nk && nk === norm(c.name) && ck && ck === coKey(c.company || c.companyEn))));
}
function askDuplicate(dup) {
  openSheet(`<h4>可能已經有這張名片</h4><p>「${esc(displayName(dup))}」${esc([dup.title, dup.company].filter(Boolean).join("・"))}，建立於 ${fmtTime(dup.createdAt)}</p>
    <div class="opts"><button class="btn solid wide" id="dupMerge">更新現有名片（保留紀錄，變動會記下來）</button>
    <button class="btn wide" id="dupNew">仍然新增一張</button><button class="btn wide" id="dupCancel">取消</button></div>`, s => {
    s.querySelector("#dupCancel").onclick = closeSheet;
    s.querySelector("#dupNew").onclick = async () => { closeSheet(); await commitDraft(true); };
    s.querySelector("#dupMerge").onclick = async () => { closeSheet(); await mergeInto(dup); };
  });
}
async function mergeInto(dup) {
  const changes = [];
  for (const k of FIELD_KEYS) {
    const nv = draft[k], ov = dup[k] || "";
    // Same company written differently (大同科技 vs 大同科技股份有限公司): keep the existing spelling.
    if ((k === "company" || k === "companyEn") && ov && coKey(nv) === coKey(ov)) continue;
    if (/mobile|phone|fax/.test(k) && ov && nv.replace(/\D/g, "") === ov.replace(/\D/g, "")) continue;
    if (nv && nv !== ov) { if (ov) changes.push(`${LABEL[k]}：${ov} → ${nv}`); dup[k] = nv; }
  }
  dup.tags = [...new Set([...tagsOf(dup), ...tagsOf(draft)])].join(" ");
  if (draft.notes && !String(dup.notes || "").includes(draft.notes)) dup.notes = [dup.notes, draft.notes].filter(Boolean).join("\n");
  if (draft.followUp) dup.followUp = draft.followUp;
  if (draft.metAt && !dup.metAt) dup.metAt = draft.metAt;
  (dup.log ||= []).push({ t: Date.now(), text: changes.length ? "名片更新\n" + changes.join("\n") : "再次收到名片" + (draft.metAt ? `（${draft.metAt}）` : "") });
  draft = { ...dup, id: dup.id };
  // move the new photos onto the existing card
  await commitDraft(false, true);
}
async function commitDraft(isNew, merged = false) {
  const id = draft.id;
  for (const side of ["front", "back"]) {
    const s = slots[side], flag = side === "front" ? "hasFront" : "hasBack";
    if (s.changed && s.blob) { await DB.putPhoto(`${id}:${side}`, s.blob); draft[flag] = true; }
    else if (s.removed && !merged) { await DB.delPhoto(`${id}:${side}`); draft[flag] = false; }
  }
  if (slots.front.changed && slots.front.canvas) draft.thumb = IMG.thumb(slots.front.canvas);
  else if (!draft.hasFront) draft.thumb = slots.back.canvas ? IMG.thumb(slots.back.canvas) : (draft.hasBack ? draft.thumb : "");
  delete draft.needThumb;
  // saved from the editor = checked by a person
  draft.review = false; delete draft.dupOf; delete draft.ocrFailed; draft.unsure = {};
  const card = { ...draft };
  await saveCard(card);
  ["front", "back"].forEach(s => slots[s].url && slots[s].changed && URL.revokeObjectURL(slots[s].url));
  slots = null;
  buildCompanies(); renderBadge();
  toast(merged ? "已更新現有名片" : "已儲存");
  if (isNew || merged) replaceTop("pDetail", () => renderDetail(card.id));
  else back();
}

/* ============================== crop overlay ============================== */
function openCrop(src0, quad0, side) {
  return new Promise(resolve => {
    let src = src0, quad = quad0.map(p => [...p]);
    const ov = $("#crop"), stage = $("#stage"), cv = $("#cropCv"), poly = $("#cropPoly");
    const handles = $$("#crop .h"), loupe = $("#loupe"), lcv = $("#loupeCv");
    $("#cropTitle").textContent = side === "back" ? "背面・調整裁切" : "正面・調整裁切";
    ov.hidden = false; document.body.classList.add("cropping");
    let scale = 1, ox = 0, oy = 0;
    const layout = () => {
      const W = stage.clientWidth, H = stage.clientHeight, pad = 24;
      scale = Math.min((W - pad * 2) / src.width, (H - pad * 2) / src.height);
      const dw = src.width * scale, dh = src.height * scale;
      ox = (W - dw) / 2; oy = (H - dh) / 2;
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.round(dw * dpr); cv.height = Math.round(dh * dpr);
      cv.style.width = dw + "px"; cv.style.height = dh + "px"; cv.style.left = ox + "px"; cv.style.top = oy + "px";
      cv.getContext("2d").drawImage(src, 0, 0, cv.width, cv.height);
      draw();
    };
    // corner handles (data-i) and edge handles at the middle of each side (data-e: 0 top, 1 right, 2 bottom, 3 left)
    const mid = e => { const a = quad[e], b = quad[(e + 1) % 4]; return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; };
    const draw = () => {
      poly.setAttribute("points", quad.map(([x, y]) => `${ox + x * scale},${oy + y * scale}`).join(" "));
      handles.forEach(h => {
        const [x, y] = h.dataset.e !== undefined ? mid(+h.dataset.e) : quad[+h.dataset.i];
        h.style.left = ox + x * scale + "px"; h.style.top = oy + y * scale + "px";
      });
    };
    const showLoupe = ([x, y]) => {
      const g = lcv.getContext("2d"), sw = 110 / (scale * 3);       // 3x the on-screen size
      g.fillStyle = "#000"; g.fillRect(0, 0, 110, 110);
      g.drawImage(src, x - sw / 2, y - sw / 2, sw, sw, 0, 0, 110, 110);
      g.strokeStyle = "#ff9b6b"; g.lineWidth = 1.5; g.beginPath(); g.moveTo(55, 40); g.lineTo(55, 70); g.moveTo(40, 55); g.lineTo(70, 55); g.stroke();
      const px = ox + x * scale, py = oy + y * scale;
      loupe.style.left = Math.min(Math.max(px - 55, 4), stage.clientWidth - 114) + "px";
      loupe.style.top = (py - 150 < 4 ? py + 40 : py - 150) + "px";
      loupe.hidden = false;
    };
    const clampPt = ([x, y]) => [Math.min(Math.max(x, 0), src.width), Math.min(Math.max(y, 0), src.height)];
    let drag = null, start = null;
    const onDown = e => {
      const h = e.currentTarget;
      drag = h.dataset.e !== undefined ? { edge: +h.dataset.e } : { corner: +h.dataset.i };
      try { h.setPointerCapture(e.pointerId); } catch {}
      start = { x: e.clientX, y: e.clientY, q: quad.map(p => [...p]) };
      showLoupe(drag.edge !== undefined ? mid(drag.edge) : quad[drag.corner]); e.preventDefault();
    };
    const onMove = e => {
      if (!drag) return;
      const dx = (e.clientX - start.x) / scale, dy = (e.clientY - start.y) / scale;
      if (drag.corner !== undefined) {
        const p = start.q[drag.corner];
        quad[drag.corner] = clampPt([p[0] + dx, p[1] + dy]);
        draw(); showLoupe(quad[drag.corner]);
      } else {
        // move the whole side straight in or out (perpendicular to it), both of its corners together
        const i = drag.edge, j = (i + 1) % 4, a = start.q[i], b = start.q[j];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
        const d = dx * nx + dy * ny;
        quad[i] = clampPt([a[0] + nx * d, a[1] + ny * d]); quad[j] = clampPt([b[0] + nx * d, b[1] + ny * d]);
        draw(); showLoupe(mid(i));
      }
    };
    const onUp = () => { drag = null; loupe.hidden = true; };
    handles.forEach(h => { h.onpointerdown = onDown; h.onpointermove = onMove; h.onpointerup = h.onpointercancel = onUp; });
    const finish = r => { ov.hidden = true; document.body.classList.remove("cropping"); window.removeEventListener("resize", layout); resolve(r); };
    $("#cropCancel").onclick = () => finish(null);
    $("#cropDone").onclick = () => finish({ src, quad });
    $("#cropRot").onclick = () => { src = IMG.rotate90(src); quad = IMG.detectQuad(src) || IMG.insetQuad(src.width, src.height); layout(); };
    $("#cropAuto").onclick = () => {
      const q = IMG.detectQuad(src);
      if (!q) { toast("偵測不到名片邊緣，請手動拖曳四個角"); return; }
      const full = IMG.insetQuad(src.width, src.height, 0);
      const same = q.every((p, i) => Math.hypot(p[0] - full[i][0], p[1] - full[i][1]) < Math.max(src.width, src.height) * 0.004);
      quad = q; draw();
      toast(same ? "這張已經對齊名片邊緣了" : "已自動對齊名片邊緣");
    };
    $("#cropFull").onclick = () => { quad = IMG.insetQuad(src.width, src.height, 0); draw(); };
    window.addEventListener("resize", layout);
    requestAnimationFrame(layout);
  });
}

/* ============================== settings ============================== */
function renderSettings() {
  const key = ls.get("cards-ai-key");
  $("#apiKey").value = "";
  $("#apiKey").placeholder = key ? `已設定（…${key.slice(-4)}），可貼上新金鑰取代` : "貼上 Anthropic API 金鑰（sk-ant-…）";
  $("#keyState").textContent = key ? "已設定・拍照時使用 AI 辨識" : "未設定・使用手機內建辨識";
  $("#clearKey").hidden = !key;
  { const me = cards.find(c => c.id === ls.get("cards-me")); $("#sMeVal").textContent = me ? displayName(me) : "未設定"; }
  $("#stCount").textContent = `${cards.length} 張・${[...companies.keys()].filter(Boolean).length} 家公司`;
  showStorage(key);
  const last = +ls.get("cards-last-backup", "0");
  $("#backupNote").textContent = last ? `上次備份：${fmtTime(last)}` : "還沒有備份過。建議每月匯出一次完整備份到 iCloud Drive。";
  $("#lockSw").checked = !!ls.get("cards-lock");
  $("#themeVal").textContent = THEMES.find(t => t[0] === (document.documentElement.dataset.theme || ""))[1];
}
// Card data is measured exactly (photo Blobs + records); everything else the browser reports
// for this site is the on-device OCR engine and the offline app cache.
async function showStorage(key) {
  try {
    const photos = await DB.photoBytes();
    const text = new Blob([JSON.stringify(cards.map(strip))]).size;
    const mine = photos.bytes + text;
    $("#stCards").textContent = kb(mine);
    $("#stAvg").textContent = photos.count ? `照片平均每張 ${kb(photos.bytes / photos.count)}` : "";
    const est = await navigator.storage?.estimate?.();
    const engine = Math.max(0, (est?.usage || 0) - mine);
    $("#stEngine").textContent = engine > 512 * 1024 ? "約 " + kb(engine) : "未下載";
    $("#clearEngine").hidden = engine < 512 * 1024;
    $("#clearEngineHint").textContent = key ? "已使用 AI 辨識，可以放心清除" : "需要時會自動重新下載";
  } catch (e) { console.error(e); }
}
$("#clearEngine").onclick = async () => {
  if (!confirm("清除手機內建辨識引擎？名片資料不受影響。下次沒有 AI 金鑰時拍照，會重新下載（約 30 MB）。")) return;
  await clearLocalEngine();
  toast("已清除辨識引擎");
  renderSettings();
};
$("#saveKey").onclick = async () => {
  const v = $("#apiKey").value.trim();
  if (!v) { toast("請先貼上金鑰"); return; }
  if (!/^sk-ant-/.test(v)) { toast("金鑰格式不對，應以 sk-ant- 開頭"); return; }
  $("#keyState").textContent = "檢查中…";
  try { await testKey(v); ls.set("cards-ai-key", v); toast("金鑰可以使用，之後拍照會用 AI 辨識"); }
  catch (e) { toast(explainAiError(e)); if (e?.status !== 401 && e?.status !== 403) { ls.set("cards-ai-key", v); toast("已儲存（目前無法驗證：" + explainAiError(e) + "）"); } }
  renderSettings();
};
$("#clearKey").onclick = () => { if (confirm("移除 AI 金鑰？之後會改用手機內建辨識。")) { ls.set("cards-ai-key", null); renderSettings(); } };

$("#exJson").onclick = async () => {
  toast("準備備份中…");
  const list = [];
  for (const c of cards) {
    const o = strip(c);
    if (c.hasFront) { const b = await DB.getPhoto(c.id + ":front"); if (b) o.photoFront = await DB.blobToDataURL(b); }
    if (c.hasBack) { const b = await DB.getPhoto(c.id + ":back"); if (b) o.photoBack = await DB.blobToDataURL(b); }
    list.push(o);
  }
  const blob = new Blob([JSON.stringify({ app: "cards", version: 2, exportedAt: new Date().toISOString(), cards: list })], { type: "application/json" });
  if (await shareFile(blob, `名片夾備份-${today()}.json`, "application/json")) { ls.set("cards-last-backup", String(Date.now())); renderSettings(); }
};
$("#imJson").onchange = async e => {
  const file = e.target.files[0]; e.target.value = ""; if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data) ? data : data.cards;
    if (!Array.isArray(list)) throw 0;
    let added = 0, updated = 0;
    for (const c of list) {
      if (!c || typeof c !== "object" || !c.id) continue;
      const o = { id: String(c.id), createdAt: +c.createdAt || Date.now(), updatedAt: +c.updatedAt || Date.now(), log: [] };
      ALL_FIELDS.forEach(k => (o[k] = typeof c[k] === "string" ? c[k] : ""));
      if (Array.isArray(c.log)) o.log = c.log.filter(l => l && typeof l.text === "string").map(l => ({ t: +l.t || Date.now(), text: l.text }));
      o.fav = !!c.fav; if (c.engine === "ai" || c.engine === "local") o.engine = c.engine;
      if (typeof c.thumb === "string" && c.thumb.startsWith("data:image/")) o.thumb = c.thumb;
      const front = [c.photoFront, c.photo].find(p => typeof p === "string" && p.startsWith("data:image/"));
      const backP = typeof c.photoBack === "string" && c.photoBack.startsWith("data:image/") ? c.photoBack : "";
      const ex = cards.find(x => x.id === o.id);
      if (ex && (ex.updatedAt || 0) > o.updatedAt) continue;
      if (front) { await DB.putPhoto(o.id + ":front", DB.dataURLtoBlob(front)); o.hasFront = true; if (!o.thumb) o.needThumb = true; }
      if (backP) { await DB.putPhoto(o.id + ":back", DB.dataURLtoBlob(backP)); o.hasBack = true; }
      await DB.putCard(o);
      if (ex) { Object.keys(ex).forEach(k => delete ex[k]); Object.assign(ex, o); updated++; } else { cards.push(o); added++; }
    }
    await fixThumbs();
    refreshAll();
    toast(`還原完成：新增 ${added} 張，更新 ${updated} 張`, null, 3500);
  } catch (err) { console.error(err); toast("這不是有效的名片夾備份檔"); }
};
$("#exCsv").onclick = () => cards.length ? shareFile(csv(), `名片夾-${today()}.csv`, "text/csv") : toast("還沒有名片");
$("#exVcf").onclick = async () => cards.length ? shareFile(await vcard(cards, false), `名片夾聯絡人-${today()}.vcf`, "text/vcard") : toast("還沒有名片");
$("#wipe").onclick = async () => {
  if (!cards.length) return toast("還沒有名片");
  if (!confirm(`刪除全部 ${cards.length} 張名片與照片？建議先匯出備份。`)) return;
  if (!confirm("真的要全部刪除嗎？此動作無法復原。")) return;
  await DB.clearAll(); cards = []; refreshAll(); toast("已全部刪除");
};

const THEMES = [["", "跟隨系統"], ["light", "淺色"], ["dark", "深色"]];
function applyTheme(t) { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }
$("#themeBtn").onclick = () => {
  const cur = document.documentElement.dataset.theme || "";
  const next = THEMES[(THEMES.findIndex(x => x[0] === cur) + 1) % 3][0];
  applyTheme(next); ls.set("cards-theme", next); renderSettings();
};

/* ---------- Face ID lock (WebAuthn platform authenticator) ---------- */
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
async function verifyUser() {
  const id = ls.get("cards-lock"); if (!id) return true;
  await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), allowCredentials: [{ type: "public-key", id: unb64u(id) }], userVerification: "required", timeout: 60000 } });
  return true;
}
$("#lockSw").onchange = async e => {
  const on = e.target.checked;
  try {
    if (on) {
      if (!window.PublicKeyCredential || !(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable?.())) throw new Error("此裝置不支援 Face ID 鎖定");
      const cred = await navigator.credentials.create({ publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { name: "名片夾", id: location.hostname },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "名片夾", displayName: "名片夾" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" }, timeout: 60000 } });
      ls.set("cards-lock", b64u(cred.rawId)); toast("已開啟 Face ID 鎖定");
    } else { await verifyUser(); ls.set("cards-lock", null); toast("已關閉鎖定"); }
  } catch (err) { e.target.checked = !on; toast(err?.name === "NotAllowedError" ? "已取消" : (err?.message || "無法設定")); }
};
function lockNow() { if (ls.get("cards-lock")) $("#lock").hidden = false; }
$("#unlockBtn").onclick = async () => { try { await verifyUser(); $("#lock").hidden = true; } catch { toast("解鎖失敗，請再試一次"); } };
let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt > 60000) lockNow();
});

/* ============================== boot ============================== */
async function fixThumbs() {
  for (const c of cards.filter(c => c.needThumb && c.hasFront)) {
    try { const b = await DB.getPhoto(c.id + ":front"); if (!b) continue; c.thumb = IMG.thumb(await IMG.loadToCanvas(b)); delete c.needThumb; await DB.putCard(strip(c)); } catch {}
  }
}
$("#fab").onclick = () => takePhoto("front", true);

(async () => {
  applyTheme(ls.get("cards-theme"));
  const s = ls.get("cards-sort"); if (s) $("#sort").value = s;
  const cs = ls.get("cards-cosort"); if (cs) $("#coSort").value = cs;
  history.replaceState({ depth: 0 }, "");
  lockNow();
  try { cards = await DB.allCards(); } catch (e) { console.error(e); toast("無法開啟資料庫（請關閉私密瀏覽模式）", null, 5000); }
  cards.forEach(c => { c.log ||= []; });
  buildCompanies(); renderBadge(); renderTab(); showPage("pCards");
  if (cards.some(c => c.needThumb)) fixThumbs().then(refreshAll);
  // exhibition-mode cards not recognised yet (the app was closed): carry on in the background
  for (const c of cards) if (c.pending) batchQ.push(c.id);
  if (batchQ.length) runBatch();
  navigator.storage?.persist?.().catch(() => {});
})();
if ("serviceWorker" in navigator) window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));

// test hook
window.__cards = { get cards() { return cards; }, coKey, buildCompanies, get companies() { return companies; } };
