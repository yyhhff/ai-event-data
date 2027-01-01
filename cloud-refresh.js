/* 赛寻 AI 赛事决策台 · 云端每日数据刷新（无 AI 客户端依赖）
 * 输入：仓库内 data.json（上一版精修数据） + hack123 结构化源 + 四源在线体检
 * 输出：data.json（含 DATA/DETAIL/SCORE/日期文案），严格校验后写盘
 */
const fs = require("fs");
const path = require("path");
const ROOT = __dirname;
const DATA_FILE = path.join(ROOT, "data.json");
const HISTORY_FILE = path.join(ROOT, "push_history.json");

const SOURCES = {
  h123: "https://hack123.henryht.sh/mcp-data.json",
  aibetas: "https://www.aibetas.com/",
  devpost: "https://devpost.com/api/hackathons",   // 网页版有 Cloudflare 验证，公开 API 稳定
  kaggle: "https://www.kaggle.com/competitions",
  waytoagi: "https://events.waytoagi.com/"
};
const FX = { USD: 7, USDT: 7, CNY: 1, RMB: 1, HKD: 0.9, SGD: 5, INR: 0.084, EUR: 7.8, GBP: 9.1, VND: 0.00028, JPY: 0.047 };
const ORG_OK = ["gov", "corp", "platform", "media", "intl", "other"];
const WHITE = [
  [/kaggle|higgsfield|datawhale|atomgit|sglang|waytoagi/i, "platform"],
  [/imagine cup|chroma|\byai\b|microsoft for startups/i, "intl"],
  [/tiktok|hackthefashion|周深aimv/i, "media"],
  [/奇想ai×字节|火山引擎|阿里云|腾讯云|华为|字节跳动|百度智能云/i, "corp"],
  [/genhacks|hackbridge|openui/i, "other"]
];
const MAX_ADD_PER_DAY = 8;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, timeout = 25000, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { "User-Agent": "Mozilla/5.0 ai-event-dashboard/1.0" } });
      if (!r.ok) throw new Error(url + " -> " + r.status);
      return r;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep([500, 1500][attempt] || 1500);
    }
  }
  throw lastErr;
}
const todayStr = () => {
  if (process.env.TODAY_OVERRIDE && /^\d{4}-\d{2}-\d{2}$/.test(process.env.TODAY_OVERRIDE)) return process.env.TODAY_OVERRIDE;
  const d = new Date(Date.now() + 8 * 3600000);
  return d.toISOString().slice(0, 10);
};
const dayDiff = (ddl, today) => Math.round((new Date(ddl + "T00:00:00") - new Date(today + "T00:00:00")) / 86400000);
const cleanName = t => String(t || "").replace(/（[^）]*）|\([^)]*\)/g, "").trim() || String(t || "").trim();

function orgTypeOf(text) {
  const s = String(text || "");
  for (const [re, v] of WHITE) if (re.test(s)) return v;
  // 多主体冲突按 gov > intl > corp > platform > media > other 取首个
  if (/政府|工信部|科技部|发改委|管委会|ministry|municipal|government/i.test(s)) return "gov";
  if (/联合国|unesco|世界银行|international|国际/i.test(s)) return "intl";
  if (/google|microsoft|openai|anthropic|meta|nvidia|amazon|apple|ibm|intel|qualcomm|samsung|aws|azure|adobe|字节|腾讯|阿里|华为|百度/i.test(s)) return "corp";
  if (/devpost|kaggle|hugging face|github|luma|unstop/i.test(s)) return "platform";
  if (/媒体|传媒|news|tv|festival/i.test(s)) return "media";
  return "other";
}
function studentOnlyOf(h) {
  const t = (h.summary_zh || "") + " " + (h.title || "") + " " + (h.topics || []).join(" ");
  if (/开发者[、,/与和]+学生|学生[、,/与和]+开发者|professionals|working professionals/.test(t)) return false;
  return /仅限在校学生|仅面向学生|仅限学生|学生专属|students only|student-only|仅学生/.test(t);
}
function pvOf(prize) {
  if (!prize || !prize.amount || !FX[prize.currency]) return 0;
  return Math.round(prize.amount * FX[prize.currency] / 100) / 100;
}
function catOf(topics = []) {
  const t = topics.join(" ");
  if (/视频|影像|aigc|创作|视频生成/i.test(t)) return "视频";
  if (/数据|科学|machine learning|data/i.test(t)) return "数据";
  if (/开发|agent|编程/i.test(t)) return "开发";
  return "黑客松";
}
function regionOf(r) { return /china|cn|国内|中国/i.test(String(r || "")) ? "国内" : "国际"; }
function formOf(f) { return /hybrid/i.test(String(f || "")) ? "线上+线下" : /offline|in-person/i.test(String(f || "")) ? "线下" : "线上"; }

function makeDetail(h, prizeText, ddl) {
  const parts = String(h.summary_zh || "").split(/(?=一句话简介：|看点：|奖金：)/).filter(Boolean);
  const intro = (parts.find(p => p.startsWith("一句话简介：")) || "").replace(/^一句话简介：/, "").trim().replace(/[。；]+$/, "");
  const view = (parts.find(p => p.startsWith("看点：")) || "").replace(/^看点：/, "").trim().replace(/[。；]+$/, "");
  const bonus = (parts.find(p => p.startsWith("奖金：")) || "").replace(/^奖金：/, "").trim();
  return {
    cost: "报名费用以主办方页面为准；线下赛差旅通常自理；自动核验条目，报名前请复核（" + ddl + " 截止）",
    res: (prizeText || bonus || "以主办方公布为准").slice(0, 280),
    req: (intro + (view ? "。" + view : "")).slice(0, 360) || "详见主办方报名页面；" + ddl + " 截止",
    free: 1
  };
}
function makeScore(name, pv, ddl, form, region, studentOnly) {
  const c = 5, y = Math.min(5, Math.max(2, Math.round(2 + Math.log10(1 + pv)))), cp = 3, d = 3, cr = 0;
  return {
    c, y, cp, d, cr,
    tip: (name.slice(0, 22) + "（自动核验）" + (pv > 0 ? "奖池约¥" + pv + "万" : "奖品以官方为准") + "；" + ddl + "截止，" + form + region + (studentOnly ? "，仅学生" : "") + "，费用与细则见主办方页").slice(0, 95)
  };
}
function orgOf(h) {
  const intro = (h.summary_zh || "").match(/一句话简介：([^。]+)/);
  const s = intro ? intro[1] : "";
  const m = s.match(/^([^，、]{2,30}?)(?:联合|主办|举办|推出|发起)/);
  if (m && !/报名|活动页|官方活动|平台/.test(m[1])) return m[1].trim();
  const t = cleanName(h.title);
  return t.slice(0, 26);
}
function validate(p) {
  const errs = [];
  const { DATA, DETAIL, SCORE, verifyDate } = p;
  if (!Array.isArray(DATA) || !DATA.length) errs.push("empty DATA");
  if (DATA.length !== Object.keys(DETAIL).length || DATA.length !== Object.keys(SCORE).length) errs.push("size mismatch");
  const names = new Set();
  for (const x of DATA) {
    if (!x.name || names.has(x.name)) errs.push("duplicate/empty name: " + x.name);
    names.add(x.name);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(x.ddl || "")) errs.push("bad ddl: " + x.name);
    if (x.ddl < verifyDate) errs.push("expired: " + x.name);
    if (!ORG_OK.includes(x.orgType)) errs.push("bad orgType: " + x.name);
    if (typeof x.studentOnly !== "boolean") errs.push("bad studentOnly: " + x.name);
    if (!DETAIL[x.name] || !SCORE[x.name]) errs.push("missing detail/score: " + x.name);
    const s = SCORE[x.name];
    if (!s || ![s.c, s.y, s.cp, s.d].every(v => Number.isInteger(v) && v >= 1 && v <= 5)) errs.push("bad score dims: " + x.name);
  }
  if (errs.length) throw new Error("validation failed:\n" + errs.slice(0, 20).join("\n"));
}

async function main() {
  const today = todayStr();
  const prev = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  const status = {};
  for (const [k, u] of Object.entries(SOURCES)) {
    try { await get(u, 18000); status[k] = "ok"; }
    catch (e) { status[k] = "fail:" + e.message.slice(0, 60); }
  }
  const h123 = await get(SOURCES.h123).then(r => r.json());
  if (!Array.isArray(h123.hackathons)) throw new Error("hack123 schema changed");

  const DATA = prev.DATA.filter(x => x.ddl >= today);
  const DETAIL = {}, SCORE = {};
  for (const x of DATA) { DETAIL[x.name] = prev.DETAIL[x.name]; SCORE[x.name] = prev.SCORE[x.name]; }
  const removed = prev.DATA.length - DATA.length;

  const hByUrl = new Map(h123.hackathons.map(h => [h.url, h]));
  let corrected = 0;
  for (const x of DATA) {
    const h = hByUrl.get(x.link);
    if (!h) continue;
    const ddl = h.closes || h.starts;
    if (/^\d{4}-\d{2}-\d{2}$/.test(ddl || "") && ddl >= today && ddl !== x.ddl) { x.ddl = ddl; corrected++; }
  }

  const existingLinks = new Set(DATA.map(x => x.link));
  const existingNames = new Set(DATA.map(x => x.name));
  const since = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const candidates = h123.hackathons
    .filter(h => {
      const ddl = h.closes || h.starts || "";
      return ddl >= today && !existingLinks.has(h.url) && (h.added || "") >= since
        && /ai|agent|aigc|llm|生成|智能|视频|大模型|黑客松|hackathon/i.test((h.title || "") + " " + (h.topics || []).join(" "))
        && ((h.prize && h.prize.amount > 0) || (h.prize_text || "").length > 4);
    })
    .sort((a, b) => (b.added || "").localeCompare(a.added || "") || (b.prize?.amount || 0) - (a.prize?.amount || 0))
    .slice(0, MAX_ADD_PER_DAY);

  const added = [];
  for (const h of candidates) {
    const name = cleanName(h.title);
    if (!name || existingNames.has(name)) continue;
    const pv = pvOf(h.prize), ddl = (h.closes || h.starts).slice(0, 10);
    const form = formOf(h.format), region = regionOf(h.region), studentOnly = studentOnlyOf(h);
    const prizeText = (h.prize_text || "").slice(0, 240) || (h.prize ? (h.prize.amount + " " + h.prize.currency) : "以主办方公布为准");
    const org = orgOf(h);
    const item = {
      name, org, prize: prizeText, pv, ddl, cat: catOf(h.topics), region, form,
      tags: [form, region, ...(studentOnly ? ["仅学生"] : []), ...(h.topics || []).slice(0, 3), "自动核验"],
      link: h.url, orgType: orgTypeOf(name + " " + org + " " + (h.summary_zh || "").slice(0, 120)), studentOnly
    };
    DATA.push(item);
    DETAIL[name] = makeDetail(h, prizeText, ddl);
    const s = makeScore(name, pv, ddl, form, region, studentOnly);
    SCORE[name] = s;
    existingNames.add(name);
    added.push(name);
  }

  const cut = today.slice(5);
  const near = DATA.filter(x => { const d = dayDiff(x.ddl, today); return d >= 0 && d <= 7; })
    .sort((a, b) => a.ddl.localeCompare(b.ddl));
  const byDate = {};
  const shortName = n => {
    const s = n.replace(/[（(].*$/, "").trim();
    return s.length <= 26 ? s : s.slice(0, 25) + "…";
  };
  near.forEach(x => { (byDate[x.ddl] = byDate[x.ddl] || []).push(shortName(x.name)); });
  const nearText = Object.keys(byDate).sort((a, b) => a.localeCompare(b)).map(d => byDate[d].slice(0, 5).join("/") + "(" + d.slice(5) + ")").join("、")
    + "等陆续截止，欲报名请尽快。";
  const activeH123 = h123.hackathons.filter(h => (h.closes || "") >= today);
  const weekH123 = activeH123.filter(h => { const d = dayDiff(h.closes, today); return d >= 0 && d <= 7; });
  let h123Stat = activeH123.length + " 场报名中、本周截止 " + weekH123.length + " 场";
  try {
    const home = await get("https://hack123.henryht.sh/", 18000).then(r => r.text());
    const m = home.match(/(\d+)\s*场黑客松正在报名[，,]\s*本周截止\s*(\d+)\s*场/);
    if (m) h123Stat = m[1] + " 场报名中、本周截止 " + m[2] + " 场";
  } catch (e) { /* 回退到结构化统计 */ }

  const out = { version: today, verifyDate: today, cutDate: cut, h123Stat, nearText, sourceStatus: status, DATA, DETAIL, SCORE };
  validate(out);
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), "utf8");
  fs.renameSync(tmp, DATA_FILE);
  // 与页面「为你精选」同口径：只看送免费积分 + 不看学生限定 + 未截止，按推荐指数取 TOP3
  const scoreOf = x => {
    const s = SCORE[x.name];
    return s ? Math.round((s.c * 0.30 + s.y * 0.25 + s.cp * 0.25 + s.d * 0.20) * 20) : 60;
  };
  const addedSet = new Set(added);
  const NOISE = /奖池|积分|实物|现金|门槛|不含|含留存|社媒传播|双奖池|新手|线上|线下|仅学生|免费|官方|截止|美元|人民币|USDT|额度|平台|推广/i;
  const topicOf = x => {
    const tags = (x.tags || []).filter(t => !NOISE.test(t)).slice(0, 4);
    const req = String(DETAIL[x.name]?.req || "");
    const m = req.match(/(?:须用|基于|用|提交|围绕|面向)[^。；]{4,70}/);
    return [x.cat, ...tags].filter(Boolean).join(" · ") + (m ? "；" + m[0].replace(/[，,]$/, "").slice(0, 60) : "");
  };
  // 7 天去重轮换：临期高分解除去重豁免，不足 3 条时按最久未推送 + 分数下限 75 回填
  const eligible = DATA.filter(x => (SCORE[x.name]?.cr || 0) >= 1 && !x.studentOnly && dayDiff(x.ddl, today) >= 0);
  const byScore = arr => arr.sort((a, b) => scoreOf(b) - scoreOf(a) || a.ddl.localeCompare(b.ddl));
  const pruneHistory = h => {
    for (const d of Object.keys(h)) if (dayDiff(today, d) > 6 || dayDiff(today, d) < 0) delete h[d];
    return h;
  };
  let history = {};
  try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8")) || {}; } catch (e) { history = {}; }
  if (typeof history !== "object" || Array.isArray(history)) history = {};
  history = pruneHistory(history);
  const byName = new Map(DATA.map(x => [x.name, x]));
  const validPushed = names => (Array.isArray(names) ? names : [])
    .map(n => byName.get(n))
    .filter(x => x && (SCORE[x.name]?.cr || 0) >= 1 && !x.studentOnly && dayDiff(x.ddl, today) >= 0);
  const recent7 = new Set();
  const lastPushed = new Map();
  for (const d of Object.keys(history).sort((a, b) => a.localeCompare(b))) {
    const names = history[d];
    if (Array.isArray(names)) for (const n of names) { recent7.add(n); lastPushed.set(n, d); }
  }
  const computeFreshPicks = () => {
    const urgent = new Set(eligible.filter(x => scoreOf(x) >= 85 && dayDiff(x.ddl, today) <= 3).map(x => x.name));
    const fresh = byScore(eligible.filter(x => !recent7.has(x.name) || urgent.has(x.name)));
    const chosen = fresh.slice(0, 3);
    if (chosen.length < 3) {
      const used = new Set(chosen.map(x => x.name));
      const backfill = eligible.filter(x => !used.has(x.name) && scoreOf(x) >= 75)
        .sort((a, b) => (lastPushed.get(a.name) || "").localeCompare(lastPushed.get(b.name) || "")
          || scoreOf(b) - scoreOf(a) || a.ddl.localeCompare(b.ddl));
      chosen.push(...backfill.slice(0, 3 - chosen.length));
    }
    return chosen;
  };
  const hadPriorHistory = Object.keys(history).some(d => d !== today);
  const naive = byScore([...eligible]).slice(0, 3);
  let alreadyPushed = false;
  let picks;
  if (Array.isArray(history[today])) {
    alreadyPushed = true;
    picks = validPushed(history[today]);
    if (!picks.length) picks = computeFreshPicks();
  } else {
    picks = computeFreshPicks();
    history[today] = picks.map(x => x.name);
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(pruneHistory(history), null, 2) + "\n", "utf8");
  }
  const rotated = hadPriorHistory && recent7.size > 0 && picks.map(x => x.name).join("\0") !== naive.map(x => x.name).join("\0");
  const lines = ["## 为你精选 · " + today, "> 口径：不看学生限定 · 送免费积分 · 未截止" + (rotated ? "｜今日轮换推荐" : ""), ""];
  if (picks.length) {
    picks.forEach((x, i) => {
      const badge = addedSet.has(x.name) ? " · 新上" : "";
      lines.push("**" + (i + 1) + ". [" + x.name + "](" + x.link + ")**（" + scoreOf(x) + "分" + badge + "）");
      lines.push("> 方向：" + topicOf(x));
      lines.push("> " + String(x.prize || "").slice(0, 120) + " ｜ " + x.ddl.slice(5) + " 截止 ｜ 送免费积分");
      if (SCORE[x.name]?.tip) lines.push("> " + SCORE[x.name].tip.slice(0, 110));
    });
  } else {
    lines.push("当前筛选下暂无推荐赛事。");
  }
  lines.push("", "[打开决策台](https://ai-event-dashboard.app.workbuddy.host/?sharecode=YPPVFMUOJ2)");
  const bad = Object.keys(status).filter(k => status[k] !== "ok");
  if (bad.length) lines.push("> 来源异常：" + bad.join("、") + "（已容错跳过）");
  const summary = lines.join("\n") + "\n";
  fs.writeFileSync(path.join(ROOT, "summary.md"), summary, "utf8");
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, "already_pushed=" + (alreadyPushed ? 1 : 0) + "\n");
  console.log(JSON.stringify({ date: today, total: DATA.length, added: added.length, removed, corrected, near: near.length, h123Stat, status, addedNames: added, alreadyPushed, picks: picks.map(x => x.name) }));
}
main().catch(e => { console.error(e); process.exit(1); });
