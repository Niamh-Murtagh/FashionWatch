# AW27 Trend Buying Tool

NCI MSc, module 9BDAIB, Final Project: DataStory Case Study.

A live decision tool for a fictional founder who has won EUR 250,000 in the lotto and is starting their own womenswear label. For each of 8 AW26 luxury trends it recommends BACK, TEST or PASS for their first, affordable AW27 range and splits the EUR 250,000. Code computes every level and number; the AI only explains them. AI can make mistakes; a person makes the final decision.

## What is in this folder

| File | What it does |
|---|---|
| `index.html` | The public page (GitHub Pages). Question box, five example questions, what-if controls, decision table with "working" for each row, sources footer. No key in it. |
| `hm_summary.json` | Stored H&M summary (womenswear, AW18 and AW19). Built once from the Kaggle data in the notebook; the page never rebuilds it. |
| `worker/worker.js` | Cloudflare Worker. `POST /ask` reads the Google Sheet and the summary, fetches Wikipedia, GDELT and Frankfurter, runs the Decision Policy, then asks the AI to explain the computed table. No secrets in the file. |
| `worker/wrangler.toml` | Worker settings (plain values only). |
| `tests/policy.test.mjs` | Checks the Policy against the brief's fixtures. Run `node tests/policy.test.mjs`. |
| `tests/aw27_trends_sheet_sample.csv` | Copy of the starter Sheet, used only by the tests. |

## Setup

1. **Google Sheet.** Import `aw27_trends_sheet.csv` into a Google Sheet and set Share > General access to "Anyone with the link, Viewer". The Worker reads `https://docs.google.com/spreadsheets/d/<sheet id>/export?format=csv`, which reflects edits straight away (the "Publish to web" CSV can lag by about 5 minutes).
2. **GitHub Pages.** Push this folder to a public repo, then Settings > Pages > Deploy from branch `main`, folder `/`. The summary is then at `https://<user>.github.io/<repo>/hm_summary.json`.
3. **Worker.** In Cloudflare: Workers > Create > paste `worker/worker.js` (or `cd worker && npx wrangler deploy`). Add variables `SHEET_CSV_URL`, `SUMMARY_URL`, `ALLOWED_ORIGIN`, `AI_PROVIDER` (anthropic, openai or gemini), `AI_MODEL`.
4. **Where the key goes.** Only as a Worker secret named `AI_API_KEY` (dashboard: Settings > Variables > Add > Encrypt, or `npx wrangler secret put AI_API_KEY`). Never in a file.
5. **Point the page at the Worker.** Set `WORKER_URL` near the top of the script in `index.html`.
6. Test `https://<worker>/health`, then ask "What should we do today?" on the page.

## Rehearsal and what-if

Type a number in the Sheet's `rehearsal_heat` or `rehearsal_budget` column for a row, ask again, and that row is recomputed and labelled REHEARSAL. Clear the cells to go back to live. The page's what-if controls do the same thing for one question without touching the Sheet.

## Live sources

- Wikipedia daily pageviews, Wikimedia REST API, last 365 days (sent with a descriptive User-Agent).
- The Guardian Open Platform (news volume, used when the Worker has a `GUARDIAN_API_KEY` secret): for each news query, the number of Guardian articles per day over the last 28 complete days divided by the daily average over the last 365 days. A term with fewer than 52 articles a year is too rare to read, so that row uses Wikipedia alone (decided 14 Dec 2026). Get a free developer key at open-platform.theguardian.com, then in Cloudflare open the Worker, Settings, Variables and Secrets, and add `GUARDIAN_API_KEY` as type Secret. Never put the key in a file. When the secret is set, the page skips GDELT.
- GDELT DOC 2.0 (backup news source when no Guardian key is set or the Guardian fails) `timelinevol`, `timespan=12m` (tested 13 Dec 2026: daily values back to 19 Dec 2025, so about 12 months). GDELT refuses Cloudflare's shared addresses, so the page reads it in the visitor's browser (one request every 5.5 seconds, kept 15 minutes in the browser) and sends the raw daily points to the Worker, which computes the ratio. The Worker only tries GDELT itself for a query the browser could not read. The page gets the query list from `GET /queries`.
- Frankfurter (ECB reference rates): latest EUR/USD and the 90-day average.
- Irish retail card: CSO Retail Sales Index, table RSM08 (JSON-stat 2.0 from ws.cso.ie). The page reads it directly and falls back to the Worker's `GET /retail` (a cached copy, 6 hours). It is context only and does not change any level. These are shop sales, not searches.

## Safety check before submitting

Search the repo for a key: `git grep -n -i -E "sk-|api[_-]?key|AIza"`. Only the variable names `AI_API_KEY` and `GUARDIAN_API_KEY` should appear.

## Licences

H&M Personalized Fashion Recommendations (Kaggle): non-commercial and academic use. Wikipedia pageviews: Wikimedia Foundation. Guardian: Powered by the Guardian Open Platform (developer key, non-commercial). GDELT: free and open. CSO: CC BY 4.0. Frankfurter: ECB reference rates. All Sheet values are fictional.
