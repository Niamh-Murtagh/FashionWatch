// Run with: node tests/policy.test.mjs   (from the site folder; needs Node 18+)
// Checks the Decision Policy against the brief's fixtures using made-up live readings.
import { readFileSync } from "node:fs";
import { parseCSV, findBaseline, runPolicy, isOutOfScope, seriesRatio } from "../worker/worker.js";

const here = new URL("..", import.meta.url);
const summary = JSON.parse(readFileSync(new URL("hm_summary.json", here)));
const sheet = parseCSV(readFileSync(new URL("tests/aw27_trends_sheet_sample.csv", here), "utf8"));
let fails = 0;
const ok = (cond, msg) => { console.log((cond ? "PASS " : "FAIL ") + msg); if (!cond) fails++; };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// 1. Baselines match the brief's fixtures
const fx = [["Dark Blue", "any", 0.0577, 1.00, "High"], ["Dark Red", "any", 0.0388, 3.04, "High"],
  ["Greenish Khaki", "any", 0.0186, 0.69, "High"], ["Off White", "any", 0.0222, 0.66, "High"],
  ["Yellowish Brown", "any", 0.0162, 1.38, "Mid"], ["any", "Check", 0.0281, 2.33, "High"], ["any", "Jacquard", 0.0093, 2.81, "Mid"]];
for (const [c, p, share, idx, tier] of fx) {
  const b = findBaseline(summary, c, p);
  ok(b && near(b.aw_share, share, 0.00006) && near(b.aw_index, idx, 0.006) && b.tier === tier, `baseline ${c}/${p}: ${b && b.aw_share} ${b && b.aw_index.toFixed(2)} ${b && b.tier}`);
}
ok(sheet.every((r) => findBaseline(summary, r.colour_group, r.pattern_group)), "all 8 Sheet rows find a baseline");

// 2. Heat ratio maths
const s = seriesRatio([...Array(358).fill(100), ...Array(7).fill(150)]);
ok(near(s.ratio, 1.5, 1e-9), "heat ratio = last-7 mean / median");

// Helper: same live heat for every row
const liveAll = (w, g) => Object.fromEntries(sheet.map((r) => [r.trend_id, { wiki: { ratio: w }, gdelt: { ratio: g } }]));
const fxFlat = { latest: 1.08, avg90: 1.08 };
const byId = (res) => Object.fromEntries(res.rows.map((r) => [r.trend_id, r]));

// 3. Steady heat: grid + season-fit cap
let res = byId(runPolicy(sheet, summary, liveAll(1.0, 1.0), fxFlat));
ok(res.t01.level === "BACK", "Dark Blue High+steady = BACK");
ok(res.t03.level === "TEST" && res.t03.flags.some((f) => f.includes("season fit")), "Greenish Khaki capped to TEST by season fit");
ok(res.t04.level === "TEST", "Off White capped to TEST by season fit");
ok(res.t05.level === "TEST", "Yellowish Brown Mid+steady = TEST");
ok(res.t07.level === "TEST", "All over pattern (aw_index 0.64) capped to TEST");
ok(res.t08.level === "TEST", "Jacquard Mid+steady = TEST");

// 4. Hot and cool
res = byId(runPolicy(sheet, summary, liveAll(1.5, 1.3), fxFlat));
ok(res.t05.level === "BACK" && res.t08.level === "BACK", "Mid + hot = BACK");
res = byId(runPolicy(sheet, summary, liveAll(0.5, 0.6), fxFlat));
ok(res.t01.level === "TEST" && res.t05.level === "PASS", "cool: High = TEST, Mid = PASS");

// 5. Exchange rate rule (5% weaker euro): non-hot BACK becomes TEST, hot BACK stays
res = byId(runPolicy(sheet, summary, liveAll(1.0, 1.0), { latest: 1.02, avg90: 1.08 }));
ok(res.t01.level === "TEST", "weak euro: steady BACK becomes TEST");
res = byId(runPolicy(sheet, summary, liveAll(1.0, 1.0), { latest: 1.04, avg90: 1.08 }));
ok(res.t01.level === "BACK", "euro 3.7% below average is under the 5% line: BACK stays");
res = byId(runPolicy(sheet, summary, liveAll(1.5, 1.5), { latest: 1.02, avg90: 1.08 }));
ok(res.t01.level === "BACK", "weak euro: hot BACK stays BACK");

// 6. Missing data caps at TEST
const live = liveAll(1.0, 1.0); live.t01.gdelt = { ratio: null, error: "HTTP 429" };
res = byId(runPolicy(sheet, summary, live, fxFlat));
ok(res.t01.level === "TEST" && res.t01.flags.includes("no reading"), "one live source missing: no reading, capped at TEST");

// 6b. A news term too rare to read: heat from Wikipedia alone, no cap
const live2 = liveAll(1.5, 1.5); live2.t01.gdelt = { ratio: null, too_few: true, provider: "Guardian", articles_365d: 7 };
res = byId(runPolicy(sheet, summary, live2, fxFlat));
ok(res.t01.heat === 1.5 && !res.t01.flags.includes("no reading") && res.t01.flags.includes("news too rare: Wikipedia only"), "rare news term: heat = Wikipedia alone, not capped");

// 7. Notes and rehearsal
const sheet2 = sheet.map((r) => ({ ...r }));
sheet2[1].notes = "HOLD: supplier issue"; sheet2[5].notes = "PRIORITY: board ask"; sheet2[4].rehearsal_heat = "1.5"; sheet2[0].rehearsal_budget = "10000";
res = runPolicy(sheet2, summary, liveAll(1.0, 1.0), fxFlat); const r2 = byId(res);
ok(r2.t02.level === "PASS" && r2.t02.flags.includes("HOLD"), "HOLD forces PASS");
ok(r2.t06.rank_in_tier === 1, "PRIORITY moves Checks to the front of its tier");
ok(r2.t05.level === "BACK" && r2.t05.flags.includes("REHEARSAL"), "rehearsal heat 1.5 lifts Yellowish Brown to BACK, labelled REHEARSAL");
ok(r2.t01.spend_eur <= 10000 && r2.t01.flags.includes("REHEARSAL"), "rehearsal budget caps Dark Blue at EUR 10,000");

// 7b. NOSUPPLY caps a BACK at TEST
const sheet3 = sheet.map((r) => ({ ...r })); sheet3[0].notes = "NOSUPPLY: no fabric slot";
res = byId(runPolicy(sheet3, summary, liveAll(1.5, 1.5), fxFlat));
ok(res.t01.level === "TEST" && res.t01.flags.includes("NOSUPPLY"), "NOSUPPLY: a hot trend that would be BACK is capped at TEST and flagged");

// 8. Budget: totals, caps, tiers
res = runPolicy(sheet, summary, liveAll(1.0, 1.0), fxFlat);
const total = res.rows.reduce((a, r) => a + r.spend_eur, 0) + res.rows.unspent_eur;
ok(Math.abs(total - 250000) <= 8, `budget adds to EUR 250,000 (got ${total})`);
ok(res.rows.every((r) => r.spend_eur <= r.budget_cap_eur), "no row exceeds its cap");
ok(res.rows.filter((r) => r.level === "PASS").every((r) => r.spend_eur === 0), "PASS rows get nothing");
console.log("\nSteady-heat example:");
for (const r of res.rows) console.log(`  ${r.trend_name.padEnd(20)} ${r.level.padEnd(5)} EUR ${String(r.spend_eur).padStart(6)}  units ${r.units}  ${r.flags.join(", ")}`);
console.log(`  unspent EUR ${res.rows.unspent_eur}`);

// 9. Scope check
ok(isOutOfScope("What should we spend on menswear?") && isOutOfScope("Which supplier should we use?") && !isOutOfScope("What should we do today?"), "out-of-scope check");

console.log(fails ? `\n${fails} check(s) failed` : "\nAll checks passed");
process.exit(fails ? 1 : 0);
