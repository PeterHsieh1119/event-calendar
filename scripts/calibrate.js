#!/usr/bin/env node
/*
 * 校準：每一類事件的實際反應，跟 CAT 的基準敏感度 B 差多少？
 *
 * 為什麼要有這支：`routines/weekly.md` 任務三那一整套流程（按類型分組、算平均 z、
 * 挑掉被汙染的樣本、按吸收日去重、重新檢查六筆門檻、印出對不上 cat 的筆數）
 * 原本每週都由執行者在臨時腳本裡重做一次。結果是：
 *   1. 每一週的數字都是重新推導的，口徑不保證跟上一週一樣，週與週之間不能比較；
 *   2. 那些規則是過去好幾趟踩坑換來的（11-08 的汙染樣本、11-22 的吸收日重複計數、
 *      earn* 被解釋變數不對），寫在指示文件裡只能靠下一個人記得照做；
 *   3. 使用者看不到計算過程，只看得到結論。
 * 把它變成程式碼之後，規則是可檢查、可測試的，而且 data/calibration.json 進了 repo，
 * 每一週的那一組數字都留得下來。
 *
 * 方法（與 routines/weekly.md 任務三逐條對應）：
 *   1. 用 index.html 自己的 CAT 與 session()，不另外實作一份。
 *   2. 複盤紀錄沒有 cat 欄位，用「標題相同、日期相差 ±10 天」配到日曆上的事件，
 *      取它的 cat——這跟更正層認定「同一件事」的規則是同一條。
 *   3. z = reactionMag(複盤) ÷ sigma。目標值是 B/50（B=70 對應約 1.4 個標準差）。
 *      用 index.html 自己的 reactionMag 而不是直接讀 ndx，理由有兩個：
 *      (a) 它才是網站對「實際變動」的定義 max(|spx|,|ndx|*0.75,|y10|/10)，
 *          直接讀 ndx 會漏掉只打到殖利率或標普的事件；
 *      (b) 美股三欄全空時它會退回 |twse|*0.75，而 routines/review.md 明寫台灣端事件
 *          （台積電月營收、央行理監事會）就是只填 twse 與台股的 sigma、而且「填對了就會進校準」。
 *      只讀 ndx 的話 twrev 與 cbc 兩類會整批靜默消失——不是樣本不足，是根本沒被算進去。
 *      同時保留一欄純 ndx 的 z，讓這一週的數字跟 11-08／11-22 兩趟（當時用 ndx）還能比較。
 *   4. memo 自己就寫著「當天的反應不是這筆造成的」的樣本，從乾淨樣本裡剔除。
 *   5. 同一個吸收日的同類事件併成一筆，否則一個交易日會被當成多筆獨立樣本。
 *   5b.同一個吸收日上有「基準敏感度更高的別的事件」時，這一筆也剔除。
 *      理由是 weekly.md 任務三寫的那一句：「同一天有別的事件在動的時候，
 *      量到的是那件事，不是這一筆。」claims 就是被這個機制毀掉的——
 *      它每週四都有一筆，剛好把 2026 年 10–11 月那一串 AI 資本支出賣壓的日子全部掃進樣本，
 *      機械套用公式會把 B 從 16 改到 48，逼近 FOMC 的 70，而初領失業金不可能比 FOMC 重要。
 *      memo 自述那一關只抓得到複盤的人寫下來的那些，寫漏的要靠這一關擋；
 *      兩關是互補的，不是重複的。
 *   6. 門檻：乾淨、去重之後 n >= 6，而且偏離基準 >= 30%。
 *   7. earn1/earn2/earn3 與 headline 永遠不給建議，理由寫在 SKIP 裡（見下）。
 *
 *   node scripts/calibrate.js          # 印表格並寫進 data/calibration.json
 *   node scripts/calibrate.js --dry    # 只印，不寫檔
 */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.dirname(__dirname);
const DRY = process.argv.includes("--dry");

const MIN_N = 6;        // 乾淨、去重後的最低樣本數
const MIN_DEV = 0.30;   // 偏離基準的最低幅度

/* 永遠不給 B 調整建議的類型，以及理由。
   這兩條不是「樣本不足」，是量出來的東西本身不能拿來校準這個參數，
   所以樣本再多也不會變成建議——把理由寫進輸出，下一個人才不會又算一次。 */
const SKIP = {
  earn1: "被解釋變數不對：reviews.json 的 ndx 是指數當天的變動，不是那一檔股票的變動。"
       + "個股財報對指數的影響多半很小，所以 earn* 量到的是「那天指數在幹什麼」。"
       + "要校準得用個股自己的報酬除以個股自己的波動，而 px.json 只有七個指數標的、算不出來。",
  earn3: "同 earn1：ndx 是指數不是個股，量錯了被解釋變數，挑樣本救不回來。",
  headline: "用結果選樣本：這一類事件是先看到價格動了、回頭去查原因才被寫進 curated.json 的"
          + "（_shared.md 一之四的歸因缺口流程），樣本的進入條件就是「那天動得夠大」，"
          + "所以平均 z 必然偏高。這是選樣偏誤，不是基準敏感度估錯。",
};
SKIP.earn2 = SKIP.earn1;

/* memo 裡出現這些句子，代表複盤的人自己就認為當天的反應不該算給這一筆。
   每一條都對應 reviews.json 裡真實出現過的寫法，不是猜的。 */
const CONTAM = [
  /不要把當天(的)?反應(算給|歸給)/,
  /真正的驅動/,
  /confound/i,
  /當天的巨幅反應不是這筆/,
  /不是這筆造成/,
  /跟這(家公司|筆)無關/,
  /與這筆無關/,
  /不該(算|歸)給這筆/,
  /主因是/,
  /驅動不是/,
];

/* ── 用跟 smoke_test.js／backtest.js 同一套 DOM stub 把 index.html 的 script 跑起來 ── */
function makeEl() {
  return {
    style: {}, dataset: {}, children: [], value: "",
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
    appendChild() {}, addEventListener() {}, removeEventListener() {},
    scrollIntoView() {}, focus() {}, click() {}, remove() {},
    getBoundingClientRect() { return { width: 0, height: 0, top: 0, left: 0 }; },
    get innerHTML() { return ""; }, set innerHTML(v) {},
    get textContent() { return ""; }, set textContent(v) {},
    get scrollLeft() { return 0; }, set scrollLeft(v) {},
    clientWidth: 0, scrollWidth: 0, firstElementChild: null, parentElement: null,
  };
}
const store = new Map();
const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  Math, JSON, Date, Object, Array, String, Number, Boolean, RegExp, Error, Promise,
  isFinite, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
  requestAnimationFrame() { return 0; },
  fetch() { return Promise.reject(new Error("calibrate 不連網")); },
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  },
  navigator: { clipboard: { writeText: () => Promise.resolve() } },
  location: { protocol: "file:" },
  addEventListener() {}, removeEventListener() {}, scrollTo() {},
  matchMedia() { return { matches: false, addEventListener() {} }; },
  innerWidth: 1280, innerHeight: 800,
  document: {
    getElementById: () => makeEl(), querySelector: () => makeEl(),
    querySelectorAll: () => [], createElement: () => makeEl(),
    addEventListener() {}, body: makeEl(), documentElement: makeEl(),
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;

const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) { console.error("找不到 index.html 裡的 <script> 區塊"); process.exit(1); }
const EXPORT = "\n;globalThis.__T={CAT:CAT,session:session,mergeRemote:mergeRemote,"
  + "applyRegime:applyRegime,applyPolicy:applyPolicy,reactionMag:reactionMag,"
  + "getEVENTS:function(){return EVENTS;}};\n";
vm.createContext(sandbox);
vm.runInContext(m[1] + EXPORT, sandbox, { filename: "index.html<script>", timeout: 20000 });
const T = sandbox.__T;

const readJSON = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, "data", f), "utf8"));

/* 事件疊法與網站相同，否則配不到同一批事件。 */
try { T.applyRegime(readJSON("regime.json")); } catch (e) {}
try { T.applyPolicy(readJSON("policy.json")); } catch (e) {}
try { T.mergeRemote(readJSON("events.json").events || []); } catch (e) {}
try {
  const c = readJSON("curated.json");
  T.mergeRemote(Array.isArray(c) ? c : c.items || []);
} catch (e) {}
const EVENTS = T.getEVENTS();

/* ── 標題 → cat 的只增不刪對照表（2026-12-20 起）──
   為什麼要有這一份：curated.json 的過期清理會把超過 60 天的事件移除，而 reviews.json
   依規定沒有 cat 欄位（那是使用者累積的紀錄，不准動）。事件一被清掉，那一筆複盤就再也
   配不上任何類型，直接、而且永久地掉出校準樣本。實測這個數字一路在長：
   11-22 的 15 筆 → 12-06 的 30 筆 → 12-13 的 34 筆 → 12-20 的 38 筆（149 筆複盤的 25.5%），
   每週約 +4 筆，而且掉出去就回不來。這跟 policy.json／regime.json 的 hist 是同一類風險：
   **斷掉就補不回來**，所以要趁事件還在日曆上的時候把對照存下來。
   title → cat 在實測上是一對一的（git 歷史裡 73 個標題沒有任何一個對到兩種 cat），
   所以用標題當 key 是安全的。 */
let CATMAP = { map: {} };
try { CATMAP = readJSON("catmap.json"); } catch (e) { CATMAP = { map: {} }; }
if (!CATMAP.map || typeof CATMAP.map !== "object") CATMAP.map = {};
/* 把當下日曆上的事件寫進去（只增不刪：既有的 key 一個都不移除）。 */
for (const e of EVENTS) {
  if (!e.title || !e.cat) continue;
  const cur = CATMAP.map[e.title] || { cat: e.cat, t: e.t || "", dates: [] };
  cur.cat = e.cat;
  if (e.t) cur.t = e.t;
  if (e.date && !cur.dates.includes(e.date)) cur.dates.push(e.date);
  cur.dates.sort();
  CATMAP.map[e.title] = cur;
}

const rv = readJSON("reviews.json");
const REVIEWS = Array.isArray(rv) ? rv : rv.items;
const px = readJSON("px.json");
const days = Object.keys(px.series.QQQ).sort();
const dayIdx = new Map(days.map((d, i) => [d, i]));

/* 事件被哪個美股交易日吸收。與 backtest.js 的 absorbDay 同一套邏輯：
   盤後財報打到隔一個交易日，事件日本身不是交易日就往後找最近的。 */
function absorbDay(date, ev) {
  let after = false;
  try { after = T.session(ev).us === "美股隔一交易日"; } catch (e) {}
  let i = dayIdx.has(date) ? dayIdx.get(date) : days.findIndex((d) => d > date);
  if (i < 0) return null;
  if (after && dayIdx.has(date)) i += 1;
  return days[i] || null;
}

/* 每一筆日曆事件各自的吸收日，供 5b 的同日比較用。 */
const absorbIndex = new Map();   // 吸收日 → [{title, cat, B}]
const num = (s) => {
  const v = parseFloat(String(s == null ? "" : s).replace(/[+%,]/g, ""));
  return isFinite(v) ? v : null;
};
const dayDiff = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000);
const isContam = (memo) => CONTAM.some((re) => re.test(memo || ""));

/* 先把所有日曆事件各自歸到它的吸收日。 */
for (const e of EVENTS) {
  const d = absorbDay(e.date, e);
  if (!d) continue;
  if (!absorbIndex.has(d)) absorbIndex.set(d, []);
  absorbIndex.get(d).push({ title: e.title, cat: e.cat, B: (T.CAT[e.cat] || {}).B || 0 });
}
/* catmap 裡有、但已經不在日曆上的事件，也要進同一個索引。
   不補這一段的話，5b 那一關（同一吸收日上有基準敏感度更高的別的事件就剔除）對被清理過的
   日子會是瞎的——而那一關正是擋住 claims 把 B 從 16 推到 48 的那一關。
   讓回填的樣本進來、卻讓擋它的關卡看不到同一天的其他事件，等於偷偷放寬了那一關。
   t 用最後一次看到的值（絕大多數事件的 t 不會變），所以 AMC 這種隔日吸收仍然算得對。 */
const liveKey = new Set(EVENTS.map((e) => e.title + "\u0000" + e.date));
for (const [title, info] of Object.entries(CATMAP.map)) {
  for (const date of info.dates || []) {
    if (liveKey.has(title + "\u0000" + date)) continue;
    const d = absorbDay(date, { t: info.t, date });
    if (!d) continue;
    if (!absorbIndex.has(d)) absorbIndex.set(d, []);
    absorbIndex.get(d).push({ title, cat: info.cat, B: (T.CAT[info.cat] || {}).B || 0 });
  }
}
/* 同一個吸收日上，有沒有別的事件的基準敏感度比這一筆高。 */
function biggerSameDay(day, title, B) {
  const list = absorbIndex.get(day) || [];
  let best = null;
  for (const o of list) {
    if (o.title === title) continue;
    if (o.B > B && (!best || o.B > best.B)) best = o;
  }
  return best;
}

/* ── 配對：複盤 → 日曆事件 → cat ── */
const byCat = {};
const unmatched = [];
const viaCatmap = [];
let noNumbers = 0;
for (const r of REVIEWS) {
  const cands = EVENTS.filter((e) => e.title === r.title && dayDiff(e.date, r.date) <= 10);
  let ev = null, fromMap = false;
  if (cands.length) {
    cands.sort((a, b) => dayDiff(a.date, r.date) - dayDiff(b.date, r.date));
    ev = cands[0];
  } else {
    /* 日曆上配不到：回頭查 catmap。事件可能已經被過期清理移除，但只要它當時在日曆上
       出現過，這一份就記得它屬於哪一類。日期一樣要在 ±10 天內（跟更正層認定「同一件事」
       同一條規則），不是只比標題——只比標題會把同名但隔了好幾個月的另一次公布也算進來。 */
    const info = CATMAP.map[r.title];
    if (info && info.cat && (info.dates || []).some((d) => dayDiff(d, r.date) <= 10)) {
      const near = info.dates.slice().sort((a, b) => dayDiff(a, r.date) - dayDiff(b, r.date))[0];
      ev = { title: r.title, cat: info.cat, date: near, t: info.t };
      fromMap = true;
    }
  }
  if (!ev) { unmatched.push({ date: r.date, title: r.title }); continue; }
  if (!ev.cat) { unmatched.push({ date: r.date, title: r.title }); continue; }
  if (fromMap) viaCatmap.push({ date: r.date, title: r.title, cat: ev.cat });
  const sigma = num(r.sigma);
  const mag = T.reactionMag(r);
  const ndx = num(r.ndx);
  if (sigma === null || sigma <= 0 || !isFinite(mag) || mag === 0) { noNumbers++; continue; }
  const ab = absorbDay(r.date, ev) || r.date;
  const myB = (T.CAT[ev.cat] || {}).B || 0;
  const bigger = biggerSameDay(ab, r.title, myB);
  (byCat[ev.cat] = byCat[ev.cat] || []).push({
    date: r.date, title: r.title,
    z: mag / sigma,
    zNdx: ndx === null ? null : Math.abs(ndx) / sigma,
    absorb: ab,
    contamMemo: isContam(r.memo),
    contamCoDay: !!bigger,
    coDayWith: bigger ? bigger.title + "（B=" + bigger.B + "）" : null,
    contam: isContam(r.memo) || !!bigger,
  });
}

/* 同一個吸收日的同類事件併成一筆（平均 z），否則一個交易日被重複加權。 */
function dedupe(arr) {
  const g = new Map();
  for (const x of arr) {
    if (!g.has(x.absorb)) g.set(x.absorb, []);
    g.get(x.absorb).push(x);
  }
  return [...g.entries()].map(([day, s]) => {
    const nd = s.filter((x) => x.zNdx !== null);
    return {
      day, merged: s.length,
      z: s.reduce((a, b) => a + b.z, 0) / s.length,
      zNdx: nd.length ? nd.reduce((a, b) => a + b.zNdx, 0) / nd.length : null,
    };
  });
}
const mean = (a) => (a.length ? a.reduce((s, x) => s + x.z, 0) / a.length : null);

const rows = [];
for (const cat of Object.keys(byCat).sort()) {
  const all = byCat[cat];
  const def = T.CAT[cat] || {};
  const B = def.B;
  const target = B / 50;
  const rawD = dedupe(all);
  const clean = all.filter((x) => !x.contam);
  const cleanD = dedupe(clean);
  const zRaw = mean(rawD), zClean = mean(cleanD);
  const ndxOnly = cleanD.filter((x) => x.zNdx !== null);
  const zCleanNdx = ndxOnly.length
    ? ndxOnly.reduce((a, b) => a + b.zNdx, 0) / ndxOnly.length : null;
  const row = {
    cat, label: def.label || null, B, target,
    nRaw: all.length, nRawDedup: rawD.length, zRaw,
    nClean: clean.length, nCleanDedup: cleanD.length, zClean,
    droppedContam: all.length - clean.length,
    dropMemo: all.filter((x) => x.contamMemo).length,
    dropCoDay: all.filter((x) => x.contamCoDay && !x.contamMemo).length,
    zCleanNdx, nCleanNdx: ndxOnly.length,
    devRaw: zRaw === null ? null : zRaw / target - 1,
    devClean: zClean === null ? null : zClean / target - 1,
    eligible: false, reason: null, suggestB: null,
  };
  if (SKIP[cat]) {
    row.reason = SKIP[cat];
  } else if (row.nCleanDedup < MIN_N) {
    row.reason = "樣本不足：乾淨去重後只有 " + row.nCleanDedup + " 筆，門檻是 " + MIN_N
      + " 筆（原始 " + row.nRaw + " 筆，剔除 " + row.dropMemo + " 筆 memo 自述汙染、"
      + row.dropCoDay + " 筆同日有基準更高的別的事件，吸收日去重再併掉 "
      + (row.nClean - row.nCleanDedup) + " 筆）。";
  } else if (Math.abs(row.devClean) < MIN_DEV) {
    row.reason = "偏離不足：乾淨樣本偏離基準 " + (row.devClean * 100).toFixed(0)
      + "%，未達 " + (MIN_DEV * 100) + "% 的門檻。";
  } else {
    row.eligible = true;
    row.suggestB = Math.round(50 * zClean);
    row.reason = "兩個門檻都過了（乾淨去重 n=" + row.nCleanDedup + "、偏離 "
      + (row.devClean * 100).toFixed(0) + "%）。建議值僅供使用者參考，不要直接改 CAT。";
  }
  rows.push(row);
}

const out = {
  generated: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  method: "z = reactionMag ÷ sigma（reactionMag 美股三欄全空時退回 twse，台灣端事件因此算得進來），目標值 B/50；memo 自述當天反應不該算給這一筆、或同一吸收日上有基準敏感度更高的別的事件的樣本，一律剔除；"
        + "同一吸收日的同類事件併成一筆；門檻為乾淨去重後 n>=" + MIN_N
        + " 且偏離 >=" + (MIN_DEV * 100) + "%。",
  minN: MIN_N, minDev: MIN_DEV,
  reviewsTotal: REVIEWS.length,
  matched: REVIEWS.length - unmatched.length - noNumbers,
  unmatchedCat: unmatched.length,
  unparsable: noNumbers,
  viaCatmapCount: viaCatmap.length,
  viaCatmap,
  skipAlways: Object.keys(SKIP).sort(),
  rows,
  unmatched,
};

/* ── 印出來 ── */
console.log("複盤總筆數 " + out.reviewsTotal
  + "｜配到 cat 且數字可解析 " + out.matched
  + "｜對不上任何 cat " + out.unmatchedCat
  + "｜數字解析不出來 " + out.unparsable
  + "｜其中靠 catmap 回填 " + out.viaCatmapCount);
console.log("");
console.log("對不上 cat 的那一批是 curated.json 過期清理造成的：複盤紀錄沒有 cat 欄位，");
console.log("事件被清掉之後就再也配不上任何類型，直接掉出校準樣本。這個數字每週都要看。");
console.log("data/catmap.json（只增不刪）記下事件還在日曆上時的 title→cat，清理之後仍配得到；");
console.log("它只救得回「它開始記錄之後」被清掉的那些，更早掉出去的補不回來。");
console.log("");
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
console.log(pad("cat", 10) + lpad("B", 4) + lpad("目標z", 8)
  + lpad("原始n", 7) + lpad("去重", 5) + lpad("原始z", 8) + lpad("偏離", 8)
  + lpad("乾淨n", 7) + lpad("去重", 5) + lpad("乾淨z", 8) + lpad("偏離", 8));
for (const r of rows) {
  const pct = (v) => (v === null ? "  n/a" : (v >= 0 ? "+" : "") + (v * 100).toFixed(0) + "%");
  const f2 = (v) => (v === null ? " n/a" : v.toFixed(2));
  console.log(pad(r.cat, 10) + lpad(r.B, 4) + lpad(r.target.toFixed(2), 8)
    + lpad(r.nRaw, 7) + lpad(r.nRawDedup, 5) + lpad(f2(r.zRaw), 8) + lpad(pct(r.devRaw), 8)
    + lpad(r.nClean, 7) + lpad(r.nCleanDedup, 5) + lpad(f2(r.zClean), 8) + lpad(pct(r.devClean), 8));
}
console.log("");
const elig = rows.filter((r) => r.eligible);
if (!elig.length) {
  console.log("本週沒有任何類型可以提出 B 調整建議。逐類理由：");
  for (const r of rows) console.log("  " + r.cat + "：" + r.reason);
} else {
  console.log("達到門檻、可以提建議的類型（使用者看過才改，不要直接動 CAT）：");
  for (const r of elig) {
    console.log("  " + r.cat + "：乾淨去重 n=" + r.nCleanDedup
      + "、平均 z=" + r.zClean.toFixed(2) + "、目標 " + r.target.toFixed(2)
      + "（B=" + r.B + "）、偏離 " + (r.devClean * 100).toFixed(0) + "%"
      + " → 建議 B=" + r.suggestB);
  }
  console.log("");
  console.log("其餘類型的理由：");
  for (const r of rows) if (!r.eligible) console.log("  " + r.cat + "：" + r.reason);
}

if (!DRY) {
  fs.writeFileSync(path.join(ROOT, "data/calibration.json"),
    JSON.stringify(out, null, 1) + "\n");
  CATMAP.generated = out.generated;
  CATMAP.note = "標題 → cat 的只增不刪對照表，由 scripts/calibrate.js 每週寫入。"
    + "curated.json 的過期清理會移除超過 60 天的事件，而 reviews.json 沒有 cat 欄位，"
    + "事件一被清掉那筆複盤就永久掉出校準樣本（11-22 的 15 筆 → 12-20 的 38 筆，每週約 +4）。"
    + "跟 policy.json／regime.json 的 hist 同一類：斷掉就補不回來。"
    + "dates 是這個標題出現過的日期（供同吸收日 confound 比對），t 是最後一次看到的時間欄位。"
    + "key 一個都不准刪。";
  CATMAP.map = Object.fromEntries(Object.entries(CATMAP.map).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  fs.writeFileSync(path.join(ROOT, "data/catmap.json"),
    JSON.stringify(CATMAP, null, 1) + "\n");
  console.log("");
  console.log("已寫入 data/calibration.json 與 data/catmap.json（"
    + Object.keys(CATMAP.map).length + " 個標題）");
}
