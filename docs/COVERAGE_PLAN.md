# Coverage plan: from 8 companies to the whole market

Written 2026-12-14. Today EarningsLens tracks 8 companies (`src/backend/watchlist.ts`), and every
feature runs for every one of them. That design stops working at about 30 companies. This plan grows
coverage in tiers, so that cheap exchange data covers everything and expensive AI analysis covers
only the companies you actually read.

## Where the limits are

| Limit | Today | What breaks first |
|---|---|---|
| Daily job time | ~2.5 min for 8 companies on GitHub Actions (measured), about 15–20 s per company, almost all of it one NSE call after another at 0.4 s spacing | At 500 companies the per-company loop takes 2–3 hours. The workflow timeout is 50 min |
| NSE | One request every 0.4 s; GitHub runners are answered, Render is blocked | Per-company calls grow linearly. Market-wide endpoints don't |
| Groq daily token cap | Shared by filing classification (1 call per filing), filing summaries, transcript analysis (red flags, promises, sentiment, management) and overviews | Filing classification: market-wide NSE posts thousands of announcements a day. Transcript analysis: roughly 3–5 company-quarters a day fit (estimate, measured in Phase 0) |
| Qdrant (free cluster, 1 GB) | ~150–250 chunks per transcript, 1,024-dim vectors | ~1 MB per company-quarter (estimate): about 1,000 company-quarters fit, e.g. 125 companies × 8 quarters |
| Telegram | Every alert goes out for every tracked company | Results, holdings, forensic and scan messages for 500 companies would be hundreds a day |
| Turso | Free tier, row reads per month | The Company and Scans pages compute on request; fine to ~500 companies, then cache |

## The design: four tiers

Each company gets one tier, stored in `companies.tier`. Alerts are separate from coverage:
`companies.watch = 1` marks the companies whose Telegram alerts you want. Everything else is visible
on the website and in bot commands, but sends nothing on its own.

| Tier | Who | What runs | AI cost |
|---|---|---|---|
| **listed** | Every NSE main-board equity (~2,000) | Prices, results XBRL, shareholding, pledges, insider trades, bulk/block deals, filings with rule-based tags, fundamentals, scans, forensic checks | None |
| **covered** | Nifty 500 + anything you add | The above, plus AI classification and summaries of important filings | Small: rules tag first, the model only sees filings the rules can't place |
| **deep** | Nifty 50 at first, then your picks; ~100 at most on the free tiers | The above, plus transcripts, Research search, red flags, promises, sentiment, management quality, overview and catalysts | Large: a queue, drained within the daily cap |
| **watch** (flag, any tier) | The companies you hold or follow | Telegram alerts and the Saturday digest | — |

A company moves up when you `/watch` or `/add` it, or when it enters a scan or gets a High forensic
flag (deep only if there's room in the queue). It moves down from deep after 4 quarters with no
watch flag, no search and no page view. Its stored transcripts stay; only new quarters stop.

## Phases

### Phase 0: measure (1 day)
- Log per step of the daily job: seconds, NSE calls, Groq tokens (`job_runs.summary`, already there).
- Record Groq tokens per transcript analysis and per overview, and Qdrant points per quarter.
- Check that the market-wide NSE endpoints answer GitHub runners: `corporate-announcements` by date
  without a symbol, `corporates-pit-gg` by date range, `bulk-block-short-deals` by date range,
  `corporate-board-meetings` by date range, the daily equity bhavcopy, and `integrated-filing-results`
  by date.
- **Done when:** the table above has measured numbers instead of estimates.

### Phase 1: tiers and alerts (2–3 days)
- `companies.tier` and `companies.watch` columns (`scripts/init-db.ts` migration); the current 8 become
  `deep` + `watch`.
- Every Telegram sender filters on `watch`: results, holdings, signals, forensic, scans, overviews,
  results-day briefs. The filings digest lists watched companies first and counts the rest.
- Bot: `/watch TICKER`, `/unwatch TICKER`, `/add TICKER [tier]`, `/coverage`.
- Company and Scans pages show the tier; Scans gets a "watched only" switch.
- **Done when:** adding 50 companies sends no more Telegram messages than today.

### Phase 2: market-wide feeds instead of per-company loops (1 week)
The daily job becomes one pass over the day's market data, not one pass per company:
- **Prices:** the daily NSE equity bhavcopy (one file, every stock) instead of per-symbol history.
  Backfill: about 500 daily files for 2 years.
- **Filings:** all announcements for the day in one call, then keep those of covered companies.
- **Insider, pledges, deals, board meetings:** one date-range call each.
- **Results XBRL:** fetched only for companies with a results filing that day (from the board
  meetings and announcements), not every company every day.
- **Shareholding:** fetched only in shareholding season (the 3 weeks after each quarter end) and only
  for companies with a new filing.
- **Done when:** the daily job takes under 10 minutes for 500 companies.

### Phase 3: Nifty 500 as `listed` (3–4 days, mostly backfill)
- Backfill results XBRL for 500 companies: ~15,000 files. Today's run did ~6,000 in ~45 min, so about
  2 hours, split into resumable chunks that skip what's stored (the code already skips known URLs).
- Shareholding, 8 quarters: ~4,000 files, about 30 min.
- First silent forensic and scan run (`backfill-checks`), then normal daily runs.
- Cache the Scans and forensic pages (computed by the daily job, not on each request).
- **Done when:** Scans and forensic cover 500 companies and the daily job is still green.

### Phase 4: Nifty 500 as `covered` (2–3 days)
- Rule tags first (`utils/filing-tags.ts`, extended with the common routine subjects: trading window,
  newspaper ads, loss of share certificates and so on) so most filings never reach the model.
- The model classifies only untagged filings; summaries only for importance 4–5 on covered companies,
  with a daily cap (`FILING_SUMMARIES_PER_DAY`).
- **Done when:** Groq tokens for filings stay under a set share of the daily cap (e.g. 30%) for a week.

### Phase 5: grow `deep` steadily (ongoing)
- A deep-coverage queue: each company gets its last 4 transcripts ingested and analysed, oldest
  first, within what's left of the Groq cap each day. At ~3–5 company-quarters a day, that's about
  one company a day.
- Order: Nifty 50 → your watchlist → companies entering scans or with High forensic flags → Nifty Next 50.
- Qdrant: turn on scalar quantization (about 4× smaller vectors) before passing ~300 company-quarters,
  and keep 8 quarters per company.
- **Done when:** about 100 deep companies, with search quality unchanged on the eval set
  (`npm run eval`).

### Phase 6: the rest of NSE as `listed` (1 week)
- ~2,000 main-board equities. SME stocks are excluded (no XBRL for most, thin trading).
- Scans and forensic run for all of them; anything new appears on the site, and alerts still go only
  to watched companies.

## When free tiers run out
Each phase states its own done-when check, so a limit shows up as a failed check, not a silent
outage. The first paid upgrade, if needed, is Groq (deep coverage is token-bound), then Qdrant
storage. Check current prices before upgrading. Exchange data stays free throughout.

## Status (2026-12-15)
Built in one pass: the code for phases 0–6 is in place.
- **Phase 0 measured:** every market-wide NSE endpoint answers without a symbol. One day of
  announcements: 453–764 rows across 300–500 companies, one call. Results filings, two weeks:
  2,800 filings for 1,521 companies in 28 calls (12 s). Shareholding filings, one month: 2,446 in
  one call. The pledge list (1,559 companies) carries names only; 358 of the Nifty 500 match by name.
  The daily price file has ~3,000 rows, every main-board stock. The rules place ~30% of a day's
  announcements without a model (15% as routine). Per-step seconds, NSE calls and Groq tokens now go
  into `job_runs` on every daily run, which fills in the rest of the table above.
- **Phase 1:** `companies.tier` and `companies.watch`; alerts filtered on watch; `/watch`, `/unwatch`,
  `/add`, `/coverage`.
- **Phase 2:** `market-feeds.service.ts`; each per-company loop now runs only as the fallback when the
  market-wide call fails, and then only for deep or watched companies.
- **Phases 3 and 6:** the `coverage` job seeds an index (or all of NSE) at a tier and loads history in
  resumable 40-minute runs; the daily job adds 10 minutes a day for anything new.
- **Phase 4:** rule classification first; listed-tier filings never reach the model; per-run caps.
- **Phase 5:** the deep queue (1 company a day); Saturday Qdrant upkeep (int8 quantization, 8 quarters).

## Order of work
Phases 0–2 come first, because nothing scales without them. Phase 3 delivers the visible jump (8 →
500 companies on Scans and forensic) about two weeks in. Phase 5 then adds deep coverage at roughly
one company a day for as long as you want.
