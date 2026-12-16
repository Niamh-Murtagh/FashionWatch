// AW27 Trend Buying Tool: Cloudflare Worker
// Code computes, the AI explains. Every decision and number below comes from code.
// No secrets live in this file. The AI key is a Worker secret (AI_API_KEY).
//
// Settings (Cloudflare dashboard > Worker > Settings > Variables):
//   SHEET_CSV_URL   Google Sheet "Publish to web" CSV link (plain variable)
//   SUMMARY_URL     https://<user>.github.io/<repo>/hm_summary.json (plain variable)
//   ALLOWED_ORIGIN  https://<user>.github.io (plain variable)
//   AI_PROVIDER     anthropic | openai | gemini (plain variable)
//   AI_MODEL        model id for that provider (plain variable)
//   AI_API_KEY      the key (SECRET, never in a file)
//   GUARDIAN_API_KEY  Guardian Open Platform key (SECRET). If set, news heat comes from The Guardian, with GDELT as backup.

export const POLICY = {
  pool_eur: 250000,
  back_share: 0.75,
  test_share: 0.25,
  hot_above: 1.2,
  cool_below: 0.9,
  fx_drop: 0.05,
  season_fit_min: 0.9,
  // Confirmed by Niamh 13 Dec 2026: if every row in a tier hits its cap, leftover money does NOT move to the other tier
  // it stays as an unspent reserve (follows the 75/25 split literally).
  spill_to_other_tier: false,
  grid: {
    High: { hot: "BACK", steady: "BACK", cool: "TEST" },
    Mid: { hot: "BACK", steady: "TEST", cool: "PASS" },
    Low: { hot: "TEST", steady: "PASS", cool: "PASS" },
  },
  approver: "The founder, who commits the first AW27 range on 12 February 2027 (fictional date)",
  out_of_scope: ["menswear", "kidswear", "footwear", "accessories", "markdowns and pricing",
    "store allocation", "supplier negotiation", "placing orders"],
};

export const POLICY_TEXT = `Decision Policy (applied by code, in this order):
Heat = average of two ratios, each a recent mean divided by the trend's own long-run baseline (Wikipedia views: last 7 days vs 365-day median; news: Guardian articles per day over the last 28 days vs the 365-day daily average, or GDELT news volume, last 7 days vs its 12-month median, as backup). If a news term has fewer than 52 Guardian articles a year it is too rare to read, and heat is the Wikipedia ratio alone (no cap). Hot above 1.2, steady 0.9 to 1.2, cool below 0.9.
Grid: High baseline: hot BACK, steady BACK, cool TEST. Mid: hot BACK, steady TEST, cool PASS. Low: hot TEST, steady PASS, cool PASS.
1 Rehearsal values replace the live inputs for that row. 2 Grid gives the level. 3 If EUR/USD is 5% or more below its 90-day average, any BACK that is not hot becomes TEST. 4 If either live source fails for a row, show "no reading" and cap at TEST. 5 If aw_index is below 0.9, cap at TEST. 6 NOSUPPLY: means it cannot be BACK (capped at TEST, flagged to the founder); HOLD: forces PASS; PRIORITY: moves the row to the front of its ranking but never lifts a PASS. 7 Budget: EUR 250,000; BACK rows share 75%, TEST rows 25% (an empty tier's share goes to the other). Within a tier rank by baseline percentile times heat; top of n rows gets weight n, last gets 1; split by weight; no row exceeds its budget cap (excess passes to the next-ranked row). Tie-break: higher percentile, then lower unit cost. Units = spend divided by (unit cost in USD divided by EUR/USD rate).
Out of scope (the founder decides these outside this tool): menswear, kidswear, footwear, accessories, markdowns and pricing, store allocation, supplier negotiation, placing orders.`;

const LEVEL_RANK = { PASS: 0, TEST: 1, BACK: 2 };
const MAX_QUESTION = 500;
const CACHE_SECONDS = 15 * 60;
const UA = "AW27TrendBuyingTool/1.0 (NCI MSc student case study; github.io page)";

// ---------- small helpers ----------
export function parseCSV(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  const head = rows.shift().map((h) => h.trim().toLowerCase());
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? "").trim()])));
}

const num = (v) => (v === "" || v == null || isNaN(Number(v)) ? null : Number(v));
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
export function median(a) {
  const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");
const isoDay = (d) => d.toISOString().slice(0, 10);
const daysAgo = (n, from = new Date()) => new Date(from.getTime() - n * 86400000);

// ---------- baseline lookup ----------
export function findBaseline(summary, colour, pattern) {
  const c = (colour || "any").trim(), p = (pattern || "any").trim();
  const level = p.toLowerCase() === "any" ? "colour" : c.toLowerCase() === "any" ? "pattern" : "pair";
  const seg = summary.segments.find((s) => s.level === level &&
    (level === "pattern" || s.colour.toLowerCase() === c.toLowerCase()) &&
    (level === "colour" || s.pattern.toLowerCase() === p.toLowerCase()));
  return seg ? { ...seg } : null;
}

// ---------- heat ----------
// ratio = mean of the last 7 complete days / median of the whole window.
// If the median is 0 (a quiet news term), fall back to the window mean; if that is 0 too, no reading.
export function seriesRatio(values) {
  if (!values || values.length < 14) return { ratio: null, why: "too little history" };
  const last7 = values.slice(-7);
  let base = median(values), baseKind = "median";
  if (!(base > 0)) { base = mean(values); baseKind = "mean (median was 0)"; }
  if (!(base > 0)) return { ratio: null, why: "no activity in window" };
  return { ratio: mean(last7) / base, last7_mean: mean(last7), base, base_kind: baseKind, days: values.length };
}

export function heatBand(h) {
  if (h == null) return null;
  return h > POLICY.hot_above ? "hot" : h < POLICY.cool_below ? "cool" : "steady";
}

// ---------- the Decision Policy ----------
// rows: Sheet rows; summary: hm_summary.json; live: { [trend_id]: {wiki, gdelt} }; fx: {latest, avg90,...} or null
// overrides: optional what-if from the page { trend_id: {heat, budget} }, treated exactly like rehearsal values.
export function runPolicy(rows, summary, live, fx, overrides = {}) {
  const fxDrop = fx && fx.latest && fx.avg90 ? (fx.avg90 - fx.latest) / fx.avg90 : null;
  const fxWeak = fxDrop != null && fxDrop >= POLICY.fx_drop;

  const out = rows.map((r) => {
    const flags = [], working = [];
    const id = r.trend_id;
    const ov = overrides[id] || {};
    const base = findBaseline(summary, r.colour_group, r.pattern_group);

    // 1. rehearsal values (Sheet columns, or a what-if from the page)
    const rehHeat = num(ov.heat) ?? num(r.rehearsal_heat);
    const rehBudget = num(ov.budget) ?? num(r.rehearsal_budget);
    if (rehHeat != null || rehBudget != null) flags.push(ov.heat != null || ov.budget != null ? "REHEARSAL (what-if)" : "REHEARSAL");

    const l = live[id] || {};
    const wiki = l.wiki || { ratio: null }, gdelt = l.gdelt || { ratio: null };
    let heat, heatSource, noReading = false;
    if (rehHeat != null) {
      heat = rehHeat; heatSource = "rehearsal value";
      working.push(`Heat ${rehHeat} comes from a rehearsal value, so live readings are not used for this row.`);
    } else {
      const ratios = [wiki.ratio, gdelt.ratio].filter((x) => x != null);
      // a news term too rare to read is not a failure: heat comes from Wikipedia alone, with no cap
      noReading = gdelt.too_few ? wiki.ratio == null : ratios.length < 2;
      if (gdelt.too_few) flags.push("news too rare: Wikipedia only");
      heat = ratios.length ? mean(ratios) : null;
      const newsName = gdelt.provider || "GDELT";
      heatSource = ratios.length === 2 ? `live (Wikipedia and ${newsName})` : ratios.length === 1 ? "live (one source only)" : "none";
      working.push(gdelt.too_few
        ? `Heat = Wikipedia ratio ${fmt(wiki.ratio)} alone, because the news term is too rare to read (${gdelt.articles_365d} ${newsName} articles in a year, under ${GUARDIAN_MIN_YEAR}).`
        : `Heat = average of Wikipedia ratio ${fmt(wiki.ratio)} and ${newsName} ratio ${fmt(gdelt.ratio)} = ${fmt(heat)}.`);
    }
    // grid needs a band; with no heat at all we treat it as steady (and the row is capped at TEST below)
    const band = heatBand(heat) || "steady";

    // baseline: none found means treat as Mid and cap at TEST
    const tier = base ? base.tier : "Mid";
    if (!base) { flags.push("no baseline"); working.push("No matching segment in the H&M summary, treated as Mid and capped at TEST."); }

    // 2. grid
    let level = POLICY.grid[tier][band];
    working.push(`Grid: ${tier} baseline and ${band} heat gives ${level}.`);
    const cap = (to, why) => {
      if (LEVEL_RANK[level] > LEVEL_RANK[to]) { working.push(`${why}: ${level} capped to ${to}.`); level = to; flags.push(`capped: ${why}`); }
      else working.push(`${why}: no change (already ${level}).`);
    };
    // 3. exchange rate
    if (fxWeak && level === "BACK" && band !== "hot") cap("TEST", `EUR/USD ${(fxDrop * 100).toFixed(1)}% below 90-day average`);
    // 4. missing data
    if (noReading) { flags.push("no reading"); cap("TEST", "a live source gave no reading"); }
    if (!base) cap("TEST", "no baseline");
    // 5. season fit
    if (base && base.aw_index < POLICY.season_fit_min) cap("TEST", `season fit (AW index ${base.aw_index.toFixed(2)} below 0.9)`);
    // 6. notes
    const notes = (r.notes || "").trim();
    const hold = /^HOLD:/i.test(notes), priority = /^PRIORITY:/i.test(notes);
    // NOSUPPLY: no supplier slot or fabric for AW27, so it cannot be BACK (gets the TEST measures), flagged to the founder
    if (/^NOSUPPLY:/i.test(notes)) { cap("TEST", "NOSUPPLY (no AW27 supplier slot or fabric; flag to the founder)"); flags.push("NOSUPPLY"); }
    if (hold) { level = "PASS"; flags.push("HOLD"); working.push("Notes start with HOLD:, so the row is forced to PASS."); }
    if (priority) { flags.push("PRIORITY"); working.push(level === "PASS" ? "PRIORITY noted but it never lifts a PASS." : "PRIORITY: moved to the front of its tier's ranking."); }

    const capEur = rehBudget ?? num(r.budget_cap_eur) ?? 0;
    return {
      trend_id: id, trend_name: r.trend_name, colour_group: r.colour_group, pattern_group: r.pattern_group,
      level, heat, heat_band: heatOrNull(heat), heat_source: heatSource,
      wiki, gdelt, baseline: base, tier: base ? base.tier : null,
      unit_cost_usd: num(r.unit_cost_usd), budget_cap_eur: capEur,
      budget_cap_source: rehBudget != null ? "rehearsal value" : "Sheet budget_cap_eur",
      priority, hold, notes, flags, working, spend_eur: 0, units: null,
    };
  });

  allocateBudget(out, fx);
  return { rows: out, fx: fx ? { ...fx, drop_vs_avg90: fxDrop, weak: fxWeak } : null };
}
const heatOrNull = (h) => heatBand(h);
const fmt = (x) => (x == null ? "no reading" : Number(x).toFixed(2));

export function rankScore(r) {
  const pct = r.baseline ? r.baseline.percentile : 0.5;
  return pct * (r.heat ?? 1);
}

export function allocateBudget(rows, fx) {
  const back = rows.filter((r) => r.level === "BACK"), test = rows.filter((r) => r.level === "TEST");
  let backPool = POLICY.pool_eur * POLICY.back_share, testPool = POLICY.pool_eur * POLICY.test_share;
  if (!back.length) { testPool += backPool; backPool = 0; }
  if (!test.length) { backPool += testPool; testPool = 0; }
  let unspent;
  if (POLICY.spill_to_other_tier) {
    const leftBack = splitTier(back, backPool);
    unspent = splitTier(test, testPool + leftBack, leftBack);
  } else unspent = splitTier(back, backPool) + splitTier(test, testPool);
  const rate = fx && fx.latest ? fx.latest : null;
  for (const r of rows) {
    r.spend_eur = Math.round(r.spend_eur);
    r.units = rate && r.unit_cost_usd ? Math.floor(r.spend_eur / (r.unit_cost_usd / rate)) : null;
  }
  rows.unspent_eur = Math.round(unspent);
  return rows;
}

function splitTier(tier, pool, spilled = 0) {
  if (!tier.length || pool <= 0) return pool;
  const ranked = [...tier].sort((a, b) =>
    (b.priority - a.priority) || (rankScore(b) - rankScore(a)) ||
    ((b.baseline?.percentile ?? 0) - (a.baseline?.percentile ?? 0)) ||
    ((a.unit_cost_usd ?? 0) - (b.unit_cost_usd ?? 0)));
  const n = ranked.length, totalW = (n * (n + 1)) / 2;
  let carry = 0;
  ranked.forEach((r, i) => {
    const w = n - i;
    const share = (pool * w) / totalW;
    let want = share + carry;
    r.rank_in_tier = i + 1; r.weight = w; r.score = rankScore(r);
    if (want > r.budget_cap_eur) { carry = want - r.budget_cap_eur; want = r.budget_cap_eur; r.flags.push("budget cap reached"); }
    else carry = 0;
    r.spend_eur = want;
    r.working.push(`Budget: ${r.level} tier rank ${i + 1} of ${n} (score ${r.score.toFixed(3)} = percentile x heat), weight ${w} of ${totalW}, share EUR ${Math.round(share).toLocaleString("en-IE")}, spend EUR ${Math.round(want).toLocaleString("en-IE")} (cap EUR ${r.budget_cap_eur.toLocaleString("en-IE")}).`);
  });
  if (spilled > 0) ranked.forEach((r) => r.flags.push(`includes spill-over from full BACK tier`));
  return carry; // money no row in this tier could take
}

// ---------- live sources ----------
// Cloudflare's free plan allows 50 outbound requests per question, and Cache API calls count towards that.
// So single readings are cached in memory (free), and the whole set of live readings is stored in the
// Cache API as ONE entry (2 requests) once every source has answered.
const mem = new Map();
async function cached(key, ttl, fn) {
  const hit = mem.get(key);
  if (hit && hit.until > Date.now()) return hit.val;
  const val = await fn();
  if (val && !val.error) mem.set(key, { val, until: Date.now() + ttl * 1000 });
  return val;
}
const bundleReq = (key) => new Request("https://cache.aw27.internal/live/" + encodeURIComponent(key));
async function bundleGet(key) {
  if (typeof caches === "undefined") return null;
  const hit = await caches.default.match(bundleReq(key));
  return hit ? hit.json() : null;
}
async function bundlePut(key, val) {
  if (typeof caches === "undefined") return;
  await caches.default.put(bundleReq(key), new Response(JSON.stringify(val), { headers: { "Cache-Control": `max-age=${CACHE_SECONDS}` } }));
}

async function fetchWiki(article) {
  const now = new Date(), end = daysAgo(1, now), start = daysAgo(365, now);
  const url = `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/${encodeURIComponent(article.replace(/ /g, "_"))}/daily/${ymd(start)}/${ymd(end)}`;
  return cached("wiki:" + article, CACHE_SECONDS, async () => {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, "Api-User-Agent": UA }, signal: AbortSignal.timeout(10000) });
      if (!res.ok) return { ratio: null, error: `HTTP ${res.status}`, source: url };
      const items = (await res.json()).items || [];
      const r = seriesRatio(items.map((i) => i.views));
      return { ...r, source: "Wikipedia pageviews (Wikimedia REST API), article " + article, url,
        window: items.length ? `${items[0].timestamp.slice(0, 8)} to ${items.at(-1).timestamp.slice(0, 8)}` : null,
        read_at: new Date().toISOString() };
    } catch (e) { return { ratio: null, error: String(e), source: url }; }
  });
}

// GDELT asks for about one request every 5 seconds, so calls are queued.
let lastGdelt = 0;
async function gdeltSlot() {
  const wait = lastGdelt + 5500 - Date.now();
  lastGdelt = Math.max(Date.now(), lastGdelt + 5500);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}
// If GDELT refuses (it often does from shared cloud addresses), remember the "no reading" for 5 minutes
// so follow-up questions are not slowed down retrying it. Successful readings are kept for 15 minutes.
const GDELT_FAIL_SECONDS = 5 * 60;
async function fetchGdelt(query) {
  const url = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}&mode=timelinevol&format=json&timespan=12m`;
  const failKey = "gdelt-fail:" + query, failed = mem.get(failKey);
  if (failed && failed.until > Date.now()) return failed.val;
  const val = await cached("gdelt:" + query, CACHE_SECONDS, async () => {
    await gdeltSlot();
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12000) });
      if (res.status === 429) return { ratio: null, error: "GDELT rate limit (HTTP 429)", source: url, read_at: new Date().toISOString() };
      if (!res.ok) return { ratio: null, error: `HTTP ${res.status}`, source: url, read_at: new Date().toISOString() };
      const data = await res.json();
      const pts = data.timeline?.[0]?.data || [];
      const today = isoDay(new Date()).replace(/-/g, "");
      const full = pts.filter((p) => !p.date.startsWith(today)); // drop today's partial day
      const r = seriesRatio(full.map((p) => p.value));
      return { ...r, source: "GDELT DOC 2.0 news volume, query: " + query, url,
        window: full.length ? `${full[0].date.slice(0, 8)} to ${full.at(-1).date.slice(0, 8)}` : null,
        read_at: new Date().toISOString() };
    } catch (e) { return { ratio: null, error: String(e), source: url, read_at: new Date().toISOString() }; }
  });
  if (val.error) mem.set(failKey, { val, until: Date.now() + GDELT_FAIL_SECONDS * 1000 });
  return val;
}

// The Guardian Open Platform: article counts for the news_query. Two calls per trend:
// articles in the last 28 complete days, and in the last 365 days. Ratio = last-28-day daily average
// divided by the 365-day daily average (article counts are mostly 0 on a given day, so a daily median
// would be 0; the average is the fair long-run baseline here). 28 days, not 7, because most terms only
// get a few Guardian articles a month. A term with fewer than 52 articles a year (about one a week) is too
// rare to read: it is marked too_few and the row's heat comes from Wikipedia alone (decided 14 Dec 2026).
async function guardianCount(key, q, from, to) {
  const url = `https://content.guardianapis.com/search?q=${encodeURIComponent(q)}&from-date=${from}&to-date=${to}&page-size=1&api-key=${encodeURIComponent(key)}`;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.response?.status !== "ok") throw new Error(j.response?.message || "unexpected reply");
  return j.response.total;
}
const GUARDIAN_DAYS = 28, GUARDIAN_MIN_YEAR = 52;
async function fetchGuardian(key, query) {
  return cached("guardian:" + query, CACHE_SECONDS, async () => {
    const end = daysAgo(1), startN = daysAgo(GUARDIAN_DAYS), start365 = daysAgo(365);
    try {
      const [nN, n365] = await Promise.all([guardianCount(key, query, isoDay(startN), isoDay(end)), guardianCount(key, query, isoDay(start365), isoDay(end))]);
      const recent = nN / GUARDIAN_DAYS, base = n365 / 365;
      const source = `The Guardian Open Platform, query: ${query} (${nN} articles in ${GUARDIAN_DAYS} days, ${n365} in 365 days)`;
      if (n365 < GUARDIAN_MIN_YEAR) return { ratio: null, too_few: true, provider: "Guardian", articles_28d: nN, articles_365d: n365, source,
        error: `too few Guardian articles to read (${n365} in a year, under ${GUARDIAN_MIN_YEAR})`, read_at: new Date().toISOString() };
      return { ratio: recent / base, last28_mean: recent, base, base_kind: "365-day daily average", days: 365, provider: "Guardian",
        articles_28d: nN, articles_365d: n365, source,
        window: `${isoDay(start365)} to ${isoDay(end)}`, read_at: new Date().toISOString() };
    } catch (e) { return { ratio: null, error: "Guardian: " + String(e.message || e), provider: "Guardian" }; }
  });
}

async function fetchFx() {
  return cached("fx", CACHE_SECONDS, async () => {
    try {
      const end = new Date(), start = daysAgo(90, end);
      const [l, s] = await Promise.all([
        fetch("https://api.frankfurter.dev/v1/latest?base=EUR&symbols=USD", { signal: AbortSignal.timeout(10000) }).then((r) => r.json()),
        fetch(`https://api.frankfurter.dev/v1/${isoDay(start)}..${isoDay(end)}?base=EUR&symbols=USD`, { signal: AbortSignal.timeout(10000) }).then((r) => r.json()),
      ]);
      const vals = Object.values(s.rates || {}).map((x) => x.USD).filter(Number.isFinite);
      return { latest: l.rates.USD, latest_date: l.date, avg90: mean(vals), avg90_days: vals.length,
        avg90_window: `${s.start_date} to ${s.end_date}`, source: "Frankfurter (European Central Bank reference rates)",
        read_at: new Date().toISOString() };
    } catch (e) { return { error: String(e) }; }
  });
}

// ---------- questions ----------
const OOS_WORDS = [/\bmens?wear\b/i, /\bmen'?s\b/i, /\bkids?(wear)?\b/i, /\bchild/i, /\bfootwear\b/i, /\bshoes?\b/i, /\bboots?\b/i,
  /\baccessor/i, /\bbags?\b/i, /\bmarkdowns?\b/i, /\bpric(e|ing)\b/i, /\bretail price\b/i, /\bstore allocation\b/i, /\ballocat\w* .*stores?\b/i,
  /\bsuppliers?\b/i, /\bnegotiat/i, /\bplace (an |the )?orders?\b/i, /\bplacing orders?\b/i, /\bpurchase orders?\b/i];
export function isOutOfScope(q) { return OOS_WORDS.some((re) => re.test(q)); }

export function bigDataExtracts(summary) {
  const col = summary.segments.filter((s) => s.level === "colour");
  const pat = summary.segments.filter((s) => s.level === "pattern");
  const pick = (s) => ({ colour: s.colour, pattern: s.pattern, aw_index: +s.aw_index.toFixed(2), aw_share: +s.aw_share.toFixed(4), u25_vs_all: +s.u25_vs_all.toFixed(2), tier: s.tier });
  const by = (arr, k, dir) => [...arr].sort((a, b) => dir * (b[k] - a[k])).slice(0, 5).map(pick);
  return {
    source: summary.meta.source, generated_on: summary.meta.generated_on, aw_window: summary.meta.aw_window, scope: summary.meta.scope,
    colours_most_autumn_winter: by(col, "aw_index", 1), colours_least_autumn_winter: by(col, "aw_index", -1),
    colours_leaning_under25: by(col, "u25_vs_all", 1), colours_leaning_over25: by(col, "u25_vs_all", -1),
    patterns_most_autumn_winter: by(pat, "aw_index", 1), patterns_leaning_under25: by(pat, "u25_vs_all", 1),
    totals: summary.meta.totals,
  };
}

// ---------- AI (explains only) ----------
const AI_RULES = `You explain the output of a buying decision tool for a fictional founder who won EUR 250,000 in the lotto and is starting their own womenswear label (first range: AW27). Speak to the founder as "you".
Rules: Use ONLY the numbers in the data given. Never change, recompute or invent a number, level or budget. If the data does not answer the question, say "I can't answer that from this data." If the question is about menswear, kidswear, footwear, accessories, markdowns and pricing, store allocation, supplier negotiation or placing orders, say it is out of scope and that it is the founder's own call, outside this tool. Write in plain, warm British/Irish English, no em dashes, short paragraphs or bullets, top recommendation first. Mention the source and date of figures you quote.
Answer the question that was asked, first and directly, using only the information relevant to it. Do not list trends the question is not about (for example, a question about the exchange rate gets an answer about the exchange rate, not the trend table). Only when the question is broad (what should I back, what is today's plan, a general summary) use this order: 1) the trends to BACK, with their budgets; 2) the rest, TEST trends then PASS trends, briefly; 3) the exchange rate (EUR/USD, its date and whether the weak-euro rule is on); 4) any extra information. Do not open with caveats. If a row uses a rehearsal value, say so only in a few words beside that row (for example "(rehearsal value)"), never as a lead-in or a separate section. End with: "AI can make mistakes; a person makes the final decision."`;

async function callAI(env, question, payload) {
  if (!env.AI_API_KEY || !env.AI_PROVIDER || !env.AI_MODEL) return { text: null, note: "AI explanation not set up yet. The table above is computed by code and is complete without it." };
  const user = `Question: ${question}\n\nPolicy:\n${POLICY_TEXT}\n\nComputed results and extracts (JSON):\n${JSON.stringify(payload)}`;
  const p = env.AI_PROVIDER.toLowerCase();
  let res, text;
  if (p === "anthropic") {
    // Opus 5.5 always thinks (adaptive); effort "low" keeps it quick, since the job is only to explain given numbers.
    // max_tokens leaves room for thinking plus the answer. "fallbacks" retries on another model if a safety filter declines.
    res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", signal: AbortSignal.timeout(90000),
      headers: { "x-api-key": env.AI_API_KEY, "anthropic-version": "2023-06-01", "anthropic-beta": "server-side-fallback-2026-07-01", "content-type": "application/json" },
      body: JSON.stringify({ model: env.AI_MODEL, max_tokens: 8000, output_config: { effort: "low" }, fallbacks: "default",
        system: AI_RULES, messages: [{ role: "user", content: user }] }) });
    const j = await res.json();
    text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("").trim();
    if (!text) text = j.stop_reason === "refusal" ? "The AI declined to explain this one. The table is still correct." :
      j.error?.message || `No explanation returned (stop reason: ${j.stop_reason}).`;
  } else if (p === "openai") {
    res = await fetch("https://api.openai.com/v1/chat/completions", { method: "POST",
      headers: { authorization: `Bearer ${env.AI_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: env.AI_MODEL, messages: [{ role: "system", content: AI_RULES }, { role: "user", content: user }] }) });
    const j = await res.json(); text = j.choices?.[0]?.message?.content || j.error?.message;
  } else if (p === "gemini") {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${env.AI_MODEL}:generateContent`, { method: "POST",
      headers: { "x-goog-api-key": env.AI_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: AI_RULES }] }, contents: [{ role: "user", parts: [{ text: user }] }] }) });
    const j = await res.json(); text = j.candidates?.[0]?.content?.parts?.map((x) => x.text).join("") || j.error?.message;
  } else return { text: null, note: `Unknown AI_PROVIDER "${env.AI_PROVIDER}".` };
  return res.ok ? { text, provider: p, model: env.AI_MODEL } : { text: null, note: `AI call failed (HTTP ${res.status}): ${text || ""}`.slice(0, 300) };
}

// trim the payload the AI sees: the whole table, minus raw URLs
function aiTable(result) {
  return {
    fx: result.fx, unspent_eur: result.rows.unspent_eur,
    rows: result.rows.map((r) => ({ trend: r.trend_name, id: r.trend_id, level: r.level, flags: r.flags, heat: r.heat && +r.heat.toFixed(2),
      heat_band: r.heat_band, heat_source: r.heat_source, wiki_ratio: r.wiki.ratio && +r.wiki.ratio.toFixed(2), gdelt_ratio: r.gdelt.ratio && +r.gdelt.ratio.toFixed(2),
      tier: r.tier, aw_share: r.baseline?.aw_share, aw_index: r.baseline && +r.baseline.aw_index.toFixed(2), u25_vs_all: r.baseline && +r.baseline.u25_vs_all.toFixed(2),
      percentile: r.baseline?.percentile, spend_eur: r.spend_eur, units: r.units, budget_cap_eur: r.budget_cap_eur, working: r.working })),
  };
}

// ---------- HTTP ----------
function cors(env, req) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return { "Access-Control-Allow-Origin": ok ? origin : allowed[0] || "*", "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "content-type", Vary: "Origin" };
}
const json = (obj, status, headers) => new Response(JSON.stringify(obj, null, 1), { status, headers: { "content-type": "application/json", ...headers } });

async function readSheet(env) {
  if (!env.SHEET_CSV_URL) throw new Error("SHEET_CSV_URL is not set on the Worker.");
  const sheetRes = await fetch(env.SHEET_CSV_URL + (env.SHEET_CSV_URL.includes("?") ? "&" : "?") + "t=" + Date.now(), { cf: { cacheTtl: 0 } });
  if (!sheetRes.ok) throw new Error(`Could not read the Google Sheet (HTTP ${sheetRes.status}).`);
  return parseCSV(await sheetRes.text()).filter((r) => r.trend_id);
}

// GDELT readings fetched by the visitor's browser (GDELT blocks Cloudflare's shared addresses).
// The browser sends the raw daily points; the ratio is still computed here, by code.
export function gdeltFromBrowser(entry, query) {
  if (!entry || !Array.isArray(entry.points) || entry.points.length < 14 || entry.points.length > 450) return null;
  const pts = entry.points.filter((p) => Array.isArray(p) && typeof p[0] === "string" && Number.isFinite(p[1]) && p[1] >= 0);
  if (pts.length !== entry.points.length) return null;
  const today = isoDay(new Date()).replace(/-/g, "");
  const full = pts.filter((p) => !p[0].startsWith(today));
  const r = seriesRatio(full.map((p) => p[1]));
  const readAt = typeof entry.read_at === "string" && !isNaN(Date.parse(entry.read_at)) ? new Date(entry.read_at).toISOString() : null;
  return { ...r, source: "GDELT DOC 2.0 news volume (read by the visitor's browser), query: " + query,
    window: full.length ? `${full[0][0].slice(0, 8)} to ${full.at(-1)[0].slice(0, 8)}` : null, read_at: readAt };
}

export async function buildResult(env, overrides = {}, browserGdelt = {}, browserTried = false) {
  const sheetReadAt = new Date().toISOString();
  const rows = await readSheet(env);
  const summary = await cached("summary", 3600, async () => (await fetch(env.SUMMARY_URL)).json());

  // which live readings this question needs (rows on a rehearsal heat need no GDELT reading)
  const needs = rows.map((r) => ({ id: r.trend_id, wiki: r.wiki_article,
    news: num(overrides[r.trend_id]?.heat) == null && num(r.rehearsal_heat) == null ? r.news_query : null }));
  const bundleKey = JSON.stringify(rows.map((r) => r.wiki_article));
  let bundle = await bundleGet(bundleKey);
  if (!bundle) {
    const fxNow = await fetchFx();
    const wikis = await Promise.all(needs.map((n) => (n.wiki ? fetchWiki(n.wiki) : { ratio: null, error: "no wiki_article" })));
    bundle = { fx: fxNow, wiki: wikis };
    if (!fxNow.error && wikis.every((w) => !w.error)) await bundlePut(bundleKey, bundle);
  }
  const fx = bundle.fx;
  const live = {};
  for (let i = 0; i < needs.length; i++) {
    const n = needs[i];
    let gdelt;
    if (!n.news) gdelt = { ratio: null, error: rows[i].news_query ? "not needed (rehearsal)" : "no news_query" };
    else {
      // The Guardian first (if a key is set), then GDELT read by the browser, then GDELT from here.
      const guardian = env.GUARDIAN_API_KEY ? await fetchGuardian(env.GUARDIAN_API_KEY, n.news) : null;
      gdelt = (guardian && (guardian.ratio != null || guardian.too_few) && guardian) || gdeltFromBrowser(browserGdelt[n.news], n.news) ||
        (browserTried || guardian ? { ratio: null, error: guardian ? guardian.error + "; GDELT backup gave no reading" : "GDELT gave the browser no reading (usually its rate limit)" } : await fetchGdelt(n.news));
      if (guardian && guardian.ratio == null && gdelt.ratio != null) gdelt = { ...gdelt, note: "GDELT used as backup because " + guardian.error };
    }
    live[n.id] = { wiki: bundle.wiki[i], gdelt };
  }
  const result = runPolicy(rows, summary, live, fx && !fx.error ? fx : null, overrides);
  return { result, meta: { sheet_read_at: sheetReadAt, sheet_source: "Google Sheet (published CSV), fictional values",
    summary_meta: { generated_on: summary.meta.generated_on, source: summary.meta.source, aw_window: summary.meta.aw_window, scope: summary.meta.scope },
    fx_error: fx?.error || null, policy: POLICY }, summary };
}

// Backup route for the Irish retail card: the page reads the CSO directly first, and uses this only if that fails.
// Fixed address (no user input), kept in Cloudflare's cache for 6 hours. CSO data is CC BY 4.0.
const CSO_RSM08 = "https://ws.cso.ie/public/api.restful/PxStat.Data.Cube_API.ReadDataset/RSM08/JSON-stat/2.0/en";
async function retail(h) {
  const key = new Request("https://cache.local/cso-rsm08");
  const backupKey = new Request("https://cache.local/cso-rsm08-backup"); // last good copy, kept up to 30 days in case the CSO is down
  let res = await caches.default.match(key);
  if (!res) {
    let r = null;
    try { r = await fetch(CSO_RSM08, { signal: AbortSignal.timeout(20000) }); } catch {}
    if (!r || !r.ok) {
      const old = await caches.default.match(backupKey);
      if (old) return new Response(old.body, { status: 200, headers: { ...h, "content-type": "application/json", "x-cso-copy": "backup" } });
      return json({ error: `CSO answered ${r ? "HTTP " + r.status : "nothing (timed out)"}` }, 502, h);
    }
    const body = await r.text();
    res = new Response(body, { headers: { "content-type": "application/json", "Cache-Control": "max-age=21600" } });
    await caches.default.put(key, res.clone());
    await caches.default.put(backupKey, new Response(body, { headers: { "content-type": "application/json", "Cache-Control": "max-age=2592000" } }));
  }
  return new Response(res.body, { status: 200, headers: { ...h, "content-type": "application/json" } });
}

export default {
  async fetch(req, env) {
    const h = cors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") return json({ ok: true, time: new Date().toISOString() }, 200, h);
    if (req.method === "GET" && url.pathname === "/queries") {
      try { const rows = await readSheet(env); return json({ queries: [...new Set(rows.map((r) => r.news_query).filter(Boolean))], news_source: env.GUARDIAN_API_KEY ? "guardian" : "gdelt" }, 200, h); }
      catch (e) { return json({ error: String(e.message || e) }, 502, h); }
    }
    if (req.method === "GET" && url.pathname === "/retail") return retail(h);
    if (req.method !== "POST" || url.pathname !== "/ask") return json({ error: "Use POST /ask" }, 404, h);

    let body;
    try { body = await req.json(); } catch { return json({ error: "Send JSON: {\"question\": \"...\"}" }, 400, h); }
    const question = String(body.question || "").trim().slice(0, MAX_QUESTION);
    if (!question) return json({ error: "Please type a question." }, 400, h);

    // what-if values from the page (max 8 rows, numbers only)
    const overrides = {};
    for (const [k, v] of Object.entries(body.what_if || {}).slice(0, 8)) {
      const o = {}; if (num(v?.heat) != null) o.heat = num(v.heat); if (num(v?.budget) != null) o.budget = num(v.budget);
      if (Object.keys(o).length) overrides[String(k).slice(0, 20)] = o;
    }

    if (isOutOfScope(question)) {
      return json({ question, out_of_scope: true, table: null,
        explanation: { text: "I can't answer that from this data. This tool only covers womenswear AW27 trend levels and how your EUR 250,000 lotto budget is split. Menswear, kidswear, footwear, accessories, markdowns and pricing, store allocation, supplier negotiation and placing orders are out of scope, so that one is your call as founder, outside this tool. AI can make mistakes; a person makes the final decision.", by: "code (scope check)" } }, 200, h);
    }

    try {
      const browserGdelt = {};
      for (const [k, v] of Object.entries(body.gdelt || {}).slice(0, 12)) browserGdelt[String(k).slice(0, 200)] = v;
      const { result, meta, summary } = await buildResult(env, overrides, browserGdelt, body.gdelt_tried === true);
      const explanation = await callAI(env, question, { table: aiTable(result), big_data_summary: bigDataExtracts(summary), what_if: overrides });
      return json({ question, out_of_scope: false, generated_at: new Date().toISOString(), meta, fx: result.fx,
        unspent_eur: result.rows.unspent_eur, table: result.rows, big_data: bigDataExtracts(summary), explanation }, 200, h);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502, h);
    }
  },
};
