# EarningsLens

**Live:** https://earnings-lens.vercel.app/

> AI-powered qualitative earnings call analysis for Indian NSE equities. The layer between raw transcripts and expert conclusions — a category that doesn't exist at any price point in India.

"Robust demand" → "cautious optimism" → earnings miss. EarningsLens catches the language shift 1–2 quarters early.

---

## What It Does

EarningsLens ingests NSE-listed companies' earnings call transcripts, embeds them via Voyage AI or HuggingFace, and surfaces qualitative intelligence that financials alone cannot show:

| Feature | What it answers |
|---------|----------------|
| **Research** | "What did the CFO say about NIM in Q3FY25?" — RAG with citations |
| **Sector Pulse** | "What are the top 5 themes across all BFSI companies this quarter?" |
| **Red Flag Scanner** | "Which companies used evasive language, exceptional charges, or adversarial Q&A?" |
| **Quarter Diff** | "What did management *stop* talking about between Q3 and Q4?" |
| **Guidance Promises** | "Did management deliver on what they promised last quarter?" |
| **Management Quality** | "Is this CFO getting more vague over time?" |
| **Sentiment** | "Is management tone turning negative before the numbers confirm it?" |
| **Keywords** | "When did 'credit costs' start appearing across NBFC transcripts?" |
| **Call audio** | "What did management say on today's call?" — analysed from the recording the same day, replaced by the written transcript when it's filed |
| **Signal check** | "Do red flags, tone drops or missed promises actually move the stock, or is it noise?" |
| **Company & Peers** | "How does this company's growth, margins, ROCE, management score and promises kept rank in its sector?" |
| **Forensic checks** | "Is cash flow lagging profit? Are related-party deals or contingent liabilities large next to net worth?" |
| **Credit ratings & presentations** | "Was it downgraded or put on negative watch? What guidance and KPIs were in the latest deck?" |
| **Email alerts** | "Tell me when something changes at my companies" — opt-in daily or weekly digest |
| **Public company pages** | "Show me what the filings and calls say about this company" — one indexable page per company at `/c/<ticker>`, no sign-in |
| **Premium** | "Track more than 2 companies" — one-time Razorpay payment for 30 days (demo, test mode) |

---

## Architecture

```
Browser (Next.js 14 App Router)
  ├── /              → Overview      (public)
  ├── /c/<ticker>    → Public company page (public; needs NEXT_PUBLIC_PUBLIC_PAGES=1, on in production)
  ├── /research      → Research      (auth required)
  ├── /sentiment     → Sentiment     (auth required)
  ├── /keywords      → Keywords      (auth required)
  ├── /pipeline      → Coverage + Plan (Razorpay) + email alerts (auth required, 2-company free limit)
  ├── /company       → Company page: overview, forensic checks, ratings, presentation, peers (auth required)
  ├── /scorecard     → Scorecard: results, signals, price reactions, signal check (auth required)
  ├── /scans         → Scans and forensic flags (auth required)
  ├── /results       → Results Tracker (auth required)
  ├── /market        → Market (auth required)
  ├── /relative      → Relative Performance (auth required)
  ├── /management    → Management    (auth required)
  ├── /promises      → Promises      (auth required)
  ├── /diff          → Quarter Diff  (auth required)
  ├── /redflags      → Red Flags     (auth required)
  ├── /sector        → Sector Pulse  (auth required)
  └── /daily-feed    → Daily Filings (auth required)
        │
        ▼ fetch
Express Backend (port 3001)
  ├── /api/companies      — company registry + transcript discovery (NSE, Screener, BSE)
  ├── /api/ingest         — PDF ingestion pipeline
  ├── /api/query          — RAG query endpoint
  ├── /api/sentiment      — sentiment history
  ├── /api/insights       — AI insight generation
  ├── /api/management     — management quality scoring
  ├── /api/promises       — guidance promise extraction + resolution
  ├── /api/redflags       — red flag scanning + site-wide feed
  ├── /api/diff           — quarter-over-quarter transcript diff
  ├── /api/sector         — sector narrative map
  ├── /api/daily-filings  — daily NSE filing scrape + digest
  ├── /api/quarters       — quarter index
  ├── /api/market         — results, signals, valuation, shareholding, price reactions, signal check
  ├── /api/company        — company profile, peers, scans, forensic flags, overview refresh
  ├── /api/views          — Market, Relative, Results Tracker, Most Scan Matched (built daily)
  ├── /api/alerts         — per-user alert settings, watchlist, unsubscribe
  ├── /api/billing        — Premium: plan status, Razorpay order, payment verification
  ├── /api/telegram       — Telegram bot webhook
  └── /api/public         — public company pages (unauthenticated; needs PUBLIC_PAGES=1, on in production)
        │
        ├── Turso (LibSQL)   — structured/relational data
        └── Qdrant           — vector embeddings + semantic search
```

---

## Auto-pipeline on Ingestion

Every time a transcript is ingested, these run automatically (fire-and-forget):

```
POST /api/ingest
  1. Parse speaker turns (CEO / CFO / Analyst / Other)
  2. Chunk (512 tokens, 64 overlap) + embed via Voyage AI or HuggingFace API
  3. Upsert to Qdrant with payload metadata
  4. Groq sentiment classification per chunk → Turso
  5. Extract guidance promises (CEO + CFO) → Turso
  6. Resolve pending promises from prior quarters against new transcript
  7. Scan for red flags (9-category taxonomy) → Turso
  8. Telegram + email notification
```

---

## Features

### Sector Pulse `/sector` ✦ NEW
- Select any sector (Banking, Technology, NBFC, Conglomerate)
- AI extracts top 5 dominant themes across all companies in the sector for the selected quarter
- Each theme shows which companies are **optimistic** vs **cautious** vs neutral
- Emerging topics: themes that appeared this quarter but were absent 2 quarters ago
- Narrative evolution panel: how sector themes shifted across the last 4 quarters
- Results cached in `sector_narratives` — instant on reload, ~20s first run

### Red Flag Scanner `/redflags` ✦ NEW
- 9-category qualitative risk taxonomy, AI-scanned from every transcript:
  - Exceptional charges / one-time items appearing for first time
  - Management deflecting analyst questions
  - Regulatory / legal language spike
  - Accounting terminology changes (revenue recognition shifts)
  - CEO / CFO leadership change mentioned
  - Compensating language (excessive positivity after bad numbers)
  - Analyst adversarial pressure (same question asked multiple times)
  - Guidance range widening dramatically
  - Capex guidance cut without explanation
- Severity: Low / Medium / High per flag, with verbatim evidence quote
- **Site-wide feed**: all flags detected across all companies in last 7 days
- Auto-runs on every ingestion

### Quarter Diff `/diff` ✦ NEW
- Side-by-side AI comparison of any two quarters for any company
- **Dropped topics**: what management discussed in Q-1 but not in Q (avoidance signal)
- **New topics**: themes that emerged this quarter (new focus or concern)
- **Phrase shifts**: "NIM expansion" → "NIM stabilisation" (framing change)
- **Keyword frequency delta table**: every word ranked by absolute count change (+/− with % change)
- Tone score delta (management confidence composite across quarters)
- AI-generated diff summary (2–3 sentences on what changed and what it signals)

### Guidance Promise Tracker `/promises` ✦ NEW
- AI extracts every forward-looking commitment from CEO/CFO speech
- Per promise: verbatim quote, speaker, category, timeframe, confidence score (1–5), direct language flag
- Auto-resolution: when next quarter is ingested, AI checks each pending promise → `delivered` / `partial` / `missed`
- Delivery heatmap per quarter (color-coded stacked bar)
- Filter by status, category, or quarter
- Categories: Revenue, Margin, Volume, Capex, Hiring, Product, Regulatory, Dividend, Guidance, Other

### Management Quality `/management`
- AI scoring per company per quarter across 3 dimensions (0–100 each):
  - **Confidence** — "we will" vs "we hope to explore"
  - **Transparency** — specific numbers + timeframes vs platitudes
  - **Follow-through** — did current quarter address prior commitments with data?
- Extracts hedging phrases verbatim
- Prior quarter promise list vs current delivery assessment
- Composite score color-coded (green ≥70 / amber ≥50 / red <50)

### Research `/research`
- Natural-language RAG query over all ingested transcripts
- Filter by ticker, quarters, speaker role (CEO / CFO / Analyst)
- Optional Cohere reranking for improved retrieval quality (if `COHERE_API_KEY` set)
- Citations panel: source chunk, speaker, quarter, sentiment score
- No-lookahead mode (`beforeDate`) for historical backtesting
- Every query logged to Turso + Qdrant; email copy of each question

### Sentiment `/sentiment`
- Signed Groq-classified sentiment drift chart per company — positive scores above zero, negative below
- Area chart with green/red gradient split at zero — actual directional movement, not flat confidence
- Multi-ticker toggle; quarter-over-quarter trend visible at a glance

### Keywords `/keywords`
- Track any keyword or phrase frequency across all ingested quarters
- Bar chart per keyword across companies
- Spot emerging themes before they become consensus (e.g. "credit costs", "AI capex")

### Coverage `/pipeline`
- Add companies by NSE ticker or name (auto-discovers from Screener.in)
- Finds transcript PDFs on NSE first (exact filing time), then Screener.in, then the BSE API
- Optional LlamaParse for PDF extraction (falls back to `pdf-parse`)
- Free accounts: 2 companies max (tracked in `user_companies`). Adding a third, in Coverage or in the Alerts panel, answers 402 "Free accounts can track up to 2 companies…"
- **Plan** panel: Premium status, and **Upgrade: ₹499 for 30 days** through Razorpay Checkout (see [Auth & Paywall](#auth--paywall))
- **Alerts** panel: switch on email alerts and edit your companies (see below)
- Email notification on discovery + ingestion

### Daily Filings `/daily-feed` ✦ NEW
- Scrapes NSE corporate announcements for every tracked company on a rolling 24h window, with the BSE API as a fallback (the BSE API has answered every request with an Akamai 403 since at least Nov 2026; BSE PDFs on www.bseindia.com still download)
- If a company can't be fetched from either exchange, the Telegram digest names it and the error (e.g. `NSE HTTP 403; BSE HTTP 403`) instead of reporting zero filings
- Groq (`GROQ_FAST_MODEL`, default `openai/gpt-oss-20b`) scores each filing's investor relevance 1–5 and tags a category (earnings / board / investor_meet / press_release / management_change / acquisition / regulatory / fund_raising / merger_demerger / credit_rating / order_win / auditor / dividend_buyback / other)
- Announcement tags (2026-12-14): credit ratings, order wins, mergers/demergers, fund raising (not ESOP allotments), auditor changes and dividends/buybacks are tagged by rule from the exchange subject and title (`src/backend/utils/filing-tags.ts`), which overrides the model. Each has a tab on the Daily Feed (empty tabs are hidden), and the Telegram digest shows the tag before the title, e.g. `[Order win]`
- Filings scoring at or above a configurable importance threshold get their PDF fetched and summarized by a second Groq pass — 1–2 sentence summary, key points, sentiment, and "what to watch next"
- Lower-scoring filings are still recorded, just without the PDF fetch — kept lightweight for routine/administrative disclosures
- Telegram digest grouped by ticker, chunked to stay under message limits, deduped against previously-seen filings by PDF URL
- Tracked companies are fully configurable — add or remove tickers via the `companies` table (`/api/companies`); the scraper picks up whatever is currently registered, no code change needed
- The default watchlist lives in `src/backend/watchlist.ts` (WOCKPHARMA, IONEXCHANG, TRUALT, MOREPENLAB, RUBICON, IVALUE, VENKEYS, SUNPHARMA). `npm run watchlist` makes the database match it.
- Daily job at 16:00 IST runs filings, credit ratings, insider/deal signals, results (+ valuation), FDA and orders, shareholding, prices, a few quarters of promise/red-flag catch-up, and price reactions; each step reports its own failures to Telegram. See [Scheduled jobs](#scheduled-jobs).

### Call audio: same-day analysis ✦ NEW
Companies file the written transcript days after an earnings call, but SEBI LODR makes them publish the call's audio recording within 24 hours, usually as an NSE announcement such as "Audio recording of the Earnings Call" (2026-12-21). With `AUDIO_TRANSCRIBE=1` the 16:00 job:
- **Finds** recording announcements among the stored daily filings of deep companies from the last 3 days (`src/backend/utils/audio-call.ts`: subject rules exclude transcripts, schedules and AGMs), and takes the link from the announcement text, else from the attachment PDF. A direct `.mp3/.m4a/.wav/.mp4/…` link is downloaded; a company page is searched for the file (links naming the quarter first). YouTube/Zoom links are skipped (no downloader). The quarter comes from the text ("Q2 & H1 FY27", "quarter ended September 30, 2026"), else it is the last quarter ended.
- **Transcribes** the recording with Groq Whisper (`GROQ_WHISPER_MODEL`, default `whisper-large-v3-turbo`). Downloads are capped (`AUDIO_MAX_MB`, `AUDIO_DOWNLOAD_TIMEOUT_SECONDS`) and must be audio/video. Groq takes 25 MB per file; larger recordings are cut into 20-minute mono MP3 pieces with `ffmpeg` (installed on GitHub's ubuntu runners). Without ffmpeg the call fails with a message saying so.
- **Ingests** the text through the normal pipeline as a **provisional** transcript (`quarter_index.transcript_kind = 'audio'`, chunk payload `transcriptKind: 'audio'`), so Research, red flags, promises, sentiment and the overview work the same day. Whisper doesn't identify speakers, so the whole call is one speaker with role `Other`, split into prepared remarks and Q&A at the moderator's first-question cue. Promise extraction reads `Other`, so it still runs. Management scoring and Sector Pulse read only CEO/CFO chunks and find nothing until the official transcript arrives. Analyst questions are not separated from management's answers.
- **Replaces** the provisional quarter when the written transcript arrives, from the daily filings (same step) or from discovery (Friday refresh, Coverage). The quarter's vectors, sentiment rows, red flags and their price reactions, promises, management score and sector narrative are deleted. Earlier promises resolved against the audio go back to pending, and the overview is rebuilt. Then the written transcript is ingested and analysed again.
- At most `AUDIO_PER_DAY` (2) recordings a day, watched companies first. Attempts are kept in `audio_calls`, and a failed one is retried on later days, up to 3 tries. The transcript is stored, so a retry after Groq's daily cap doesn't pay for Whisper again. Audio minutes go into the step's `job_runs` cost (`audio 58min`).
- Telegram (watched companies): "🎙 TICKER Q2FY27 call analysed from the audio recording", with the red flags, the promise count and the recording link, marked as not yet the official transcript.
- Pages: a **from audio** badge on the quarter in the Overview company cards, Research citations, Red Flags and Promises. Coverage shows `already_ingested (from audio; official transcript not filed yet)` for those quarters.

### Scorecard `/scorecard` ✦ NEW
All from NSE's public JSON endpoints, no LLM involved:
- **Quarterly numbers** — revenue, EBITDA, PAT, EPS and margins from the results XBRL each company files (NSE "Integrated Filing", periods from Mar-2025), with QoQ and YoY. EBITDA = PBT − exceptional items + finance costs + depreciation − other income. A Telegram message goes out when a new quarter is filed, listing the revenue/margin promises management made in the previous quarters. Promise resolution also reads these figures.
- **Insider and deal activity** — insider trades and pledges (PIT Reg 7 XBRL), SAST Reg 29 disclosures, the promoter pledge snapshot, and bulk/block deals. New rows go to Telegram daily; promoter selling or pledging, rising pledge %, invoked pledges and all bulk/block deals are marked ⚠️.
- **Signal check** (2026-12-20) — whether each kind of event moves the stock more than noise would. Each company and date counts once, the moves are averaged over periods as long as the horizon (1, 7 or 28 calendar days) so overlapping windows don't count twice, and a t-statistic is taken on those period averages. "signal" needs |t| ≥ 3 and the same direction in the earlier and later half of the data; "weak" needs |t| ≥ 2; fewer than 20 periods is "too few". The page also says how many of the tests would reach |t| ≥ 2 by chance. Two transcript events are measured for it: **call tone vs last call** (signed chunk sentiment, "fell"/"rose" at a change of 0.10 or more) and **earlier promises** resolved by the call ("mostly missed", "some missed", "none missed"). Rules in `src/backend/services/signal-check.service.ts` and `src/backend/utils/transcript-events.ts`, fixed before looking at results. Reactions only go back `LOOKBACK_DAYS` (400), so most checks will read "too few" until a year or two of events has built up.
- **Price reactions** — the stock's move and NIFTY 50's move 1, 5 and 20 sessions after every filing, red flag, signal, FDA event and credit-rating action (2026-12-20: labelled upgrade / downgrade / reaffirm / watch_negative / …, one per rating letter), summarised by filing importance, flag severity and signal type. Returns compound NSE's adjusted previous close, so splits and bonuses don't distort them. Events filed after 15:30 IST are measured from that day's close; earlier or untimed events from the previous close. Red flags are measured from the transcript's NSE filing time. Prices come from NSE's daily market-wide price file (the `prices` step); per-company NSE history is fetched only for deep-tier and watched companies, within `REACTIONS_FETCH_MINUTES` (2026-12-21: the old per-company fetch took ~35 minutes at market-wide coverage and timed the daily job out)
- **Results-day brief** — board meetings are synced from NSE; at 19:00 IST the evening before a results meeting, Telegram gets the last quarter's numbers, the promises from the last call, older open promises, red flags, "what to watch" from recent filings, 90 days of insider/deal activity, and the guidance in the last investor presentation (if filed in the last 120 days).

- **Valuation** — market cap, P/E and EV/EBITDA from NSE closes, shares outstanding (paid-up capital ÷ face value) and trailing-12-month PAT/EBITDA, against the stock's own 2-year range and percentile. Uses only quarters filed by each date (no look-ahead). P/E shows n/a for a trailing loss. Sent with every new result.
- **Shareholding** — promoter, FII, DII and mutual-fund holdings per quarter from NSE's shareholding-pattern XBRL. Flags promoter moves ≥0.5 pp, FII/DII ≥1 pp, MF ≥0.5 pp, shareholder count ±15%, and named institutions (≥1%) that enter or drop off.
- **US FDA tracker** (pharma names; identities in `src/backend/watchlist.ts`) — ANDA/NDA approvals and recalls from openFDA, plus the company's NSE disclosures: Form 483s, OAI, warning letters and close-outs, import alerts, EIRs, clean inspections, filings. Vague disclosures ("update on US FDA inspection") are classified by reading the PDF. Every event feeds the price-reaction table.
- **Order book** — contract wins from NSE announcements; the value is read from the text, then the PDF, then the LLM. Prefers the company's own INR figure over a foreign-currency amount (`USD_INR`, `EUR_INR` env for conversions). Last-12-month inflow vs TTM revenue.

API: `GET /api/market/reactions/summary`, `/reactions?type=filing|red_flag|signal|fda|rating`, `/financials?ticker=`, `/signals?ticker=&days=`, `/calendar`, `/valuation?ticker=`, `/shareholding?ticker=`, `/fda?ticker=&days=`, `/orders?ticker=`.

### Company `/company` ✦ NEW
One page per company (2026-12-14):
- **Business overview and growth catalysts** — written by the main Groq model from the latest earnings call (prepared remarks first, up to `OVERVIEW_MAX_WINDOWS` parts), the filed results, the computed fundamentals and the last 120 days of important filings. The previous page is fed back in, so each catalyst is marked new, continuing, changed or dropped. Rebuilt by the 16:00 job after a new call is ingested (`OVERVIEW_PER_DAY`, default 2), with a Telegram note listing the catalysts; **Rebuild** on the page does it now. Quotes are kept so figures can be checked.
- **Forensic checks** — fixed accounting rules on what the company files, next to the transcript-based red flags: operating cash flow vs profit, receivable and inventory days vs a year earlier, other income as a share of profit, recurring "exceptional" items, cash and borrowings held together, a debt jump, share-count dilution, goodwill vs equity, promoter pledge, promoter stake falling, auditor resignation, and (2026-12-20) a credit rating downgraded or put on watch with negative implications in the last 12 months (High below investment grade). Balance sheet and cash flow come from the Q2/Q4 results XBRL (`quarterly_financials.statements`). Working-capital and cash/debt checks are skipped for lenders and insurers. Not covered: contingent liabilities and related-party transactions (annual report notes only). New or worse Medium/High flags go to Telegram.
- **Forensic checks** — fixed accounting rules on what the company files, next to the transcript-based red flags: operating cash flow vs profit, receivable and inventory days vs a year earlier, other income as a share of profit, recurring "exceptional" items, cash and borrowings held together, a debt jump, share-count dilution, goodwill vs equity, promoter pledge, promoter stake falling, auditor resignation. Balance sheet and cash flow come from the Q2/Q4 results XBRL (`quarterly_financials.statements`). Working-capital and cash/debt checks are skipped for lenders and insurers. New or worse Medium/High flags go to Telegram.
- **Annual-report checks** (2026-12-20) — related-party transactions and contingent liabilities, which only the annual report's notes carry. The 16:00 job finds the annual report among the stored NSE announcements of deep and covered companies (subjects like "Annual Report", "Reg. 34 (1) Annual Report"; not newspaper ads, BRSR or secretarial reports), downloads the PDF, and finds the related-party note (Ind AS 24) and the contingent liabilities note by text search, consolidated statements first. Only those pages go to the main Groq model (`ANNUAL_REPORT_MAX_CHARS` per report, `ANNUAL_REPORTS_PER_RUN` reports a run), which copies the current-year figures with a quote each. Figures not printed on those pages are dropped; the unit (₹ crore / lakh / million) comes from the note's headers and figures are stored in rupees. Four checks: related-party sales and purchases 10%+ of revenue (High 25%; subsidiaries left out of a consolidated note, since they're eliminated), loans and guarantees to related parties other than subsidiaries 5%+ of net worth (High 10%), contingent liabilities 25%+ of net worth (High 50%), contingent liabilities up 50%+ on the previous year's report. Revenue and net worth are the same fiscal year's, same basis, from the results XBRL; anything missing is "not checked". Not run for lenders and insurers. The Company page shows the figures with their quotes and links to the PDF pages. Only NSE announcements are searched (no annual-reports listing endpoint), and a fiscal year is assumed to end on 31 March.
- **Fundamentals** — quarter and TTM growth, TTM EBITDA margin change, ROCE (TTM EBIT ÷ equity + debt), debt/equity and its change, CWIP ÷ fixed assets, and price vs its 50/200-day averages and 52-week high. Never mixes standalone and consolidated figures.
- **Peers** (2026-12-20) — the company next to the other tracked companies in its sector: TTM revenue, revenue and PAT growth, TTM EBITDA margin and its change, ROCE, debt/equity (all from the results XBRL), plus the latest management score, the share of resolved promises delivered (partial counts half) and Medium/High red flags in the latest analysed call. Rank within the sector on each, and the sector median. Lenders and insurers skip margin, ROCE and debt/equity. No prices are used. Built by the 16:00 job (`peers` step, one `views_cache` row per sector).
- **Credit ratings** (2026-12-20) — every action in the company's credit-rating filings: agency (CRISIL, ICRA, CARE, India Ratings, Acuité, Brickwork, Infomerics), instrument, assigned / reaffirmed / upgraded / downgraded / watch / withdrawn / outlook changed, rating from → to, outlook. Read by rules from the title and the PDF (`src/backend/utils/credit-rating.ts`), with the rating scale (AAA > AA+ > … > D; A1+ > A1 > … > A4 > D) deciding upgrade or downgrade when the letter only says "revised". Letters the rules can't read go to the fast model (`RATING_EXTRACT_PER_RUN`, not for listed-tier companies); its ratings are kept only if they appear word for word in the PDF and are marked "AI-read". Telegram for watched companies on upgrades, downgrades and negative watch only.
- **From the latest presentation** (2026-12-20, deep tier) — guidance (metric, target, timeframe), segment figures and operating KPIs from the latest investor/earnings presentation, each with its quote and page. The main model reads the deck (`PRESENTATIONS_PER_RUN` a day); every figure is checked against the deck (`utils/number-check.ts`) and ones not found there are marked ⚠, facts with neither a matching quote nor a matching figure are dropped. Kept apart from the Guidance Promise Tracker: deck guidance mostly repeats the same day's call, and promises are resolved against the next call's transcript, so mixing them would duplicate promises in other words.
- **Scans** the company is in.

### Scans `/scans` ✦ NEW
Fixed rules over the tracked companies, re-run by the 16:00 job (2026-12-14). Each rule is shown on the page.
- **Fundamental**: High growth (quarter revenue +15%, PAT +20% YoY) · Growth leader (that, plus ROCE 15%+, debt/equity < 1, price > 50-day > 200-day average, within 15% of the 52-week high) · Margin expansion (TTM EBITDA margin +100 bp) · Cutting debt (−15% in a year, profit growing) · Heavy capex (CWIP 15%+ of fixed assets, revenue +15%) · High ROCE, low debt (ROCE 20%+, D/E ≤ 0.5)
- **Holdings**: promoter buying/selling (±0.5 pp in a quarter) · FII buying/selling (±1 pp) · mutual funds buying (+0.5 pp or a new fund at 1%+) · retail rush (shareholders +15%) · high promoter pledge (10%+ of the promoter holding)
- **Forensic flags** tab: every stored flag across companies.
- Telegram gets one message when a company enters or leaves a fundamental scan. Holdings changes already have their own per-company message, so holdings scans aren't sent again. A scan with missing data counts as "not enough data", never as a match.

### Coverage tiers ✦ NEW
Every company has a tier (2026-12-15, [docs/COVERAGE_PLAN.md](docs/COVERAGE_PLAN.md)):
- **listed** — exchange data only: prices, results XBRL, shareholding, pledges, insider trades, deals, filings with rule-based tags, fundamentals, scans, forensic checks. No AI.
- **covered** — the above, plus AI classification of filings the rules can't place, and summaries of importance 4–5 filings (capped per day).
- **deep** — the above, plus transcripts: Research, red flags, promises, sentiment, management, overview. New deep companies get their last 4 transcripts from the deep queue, `DEEP_PER_DAY` (1) a day.
- **watch** (a flag on any tier) — only watched companies send Telegram alerts (results, holdings, signals, forensic, scans, overviews, results-day briefs). The filings digest counts the rest.

The daily job reads NSE market-wide (one call per data type: announcements, insider filings, SAST, bulk/block deals, board meetings, results filings, shareholding filings, pledges, and the daily price file for every stock), so its time no longer grows with the number of companies. Each step's seconds, NSE calls and Groq tokens are written to `job_runs` (`/version`, `npm run check-deploy`).

### Results Tracker `/results` ✦ NEW
Every tracked company's results for the quarter being reported: revenue and PAT growth on the same basis a year earlier, EBITDA margin change, and the stock's move against NIFTY 50 the session after filing and over 5 sessions. Sort by any column, filter by sector or watched.

### Market `/market` ✦ NEW
The last session across tracked companies: NIFTY 50, NIFTY 500 and 16 sector indices (day, week, year), advances vs declines, new 52-week highs and lows (split-adjusted), sector moves and the top gainers and losers.

### Relative Performance `/relative` ✦ NEW
Each stock and sector against the Nifty 500 over 1 week, 1 month, 3 months, 6 months and 1 year. Sectors are the equal-weight average of the tracked stocks in them; click one to see its stocks. Returns compound NSE's adjusted closes, so splits and bonuses don't distort them.

### Most Scan Matched ✦ NEW
The first tab of `/scans`: companies sorted by how many scans they're in, with the scans named.

### Email alerts for your companies ✦ NEW
Every signed-in user can get an email about their own companies (2026-12-20). The Alerts panel on Coverage (`/pipeline`) switches email on or off, picks daily or weekly, and adds or removes companies.
- **Opt-in twice:** nothing is sent unless the server has `USER_ALERTS=1` (default off) **and** the user switched email on. The address is the user's verified primary email, read from Clerk on the server when they switch it on (never from the request), and cleared when they switch it off.
- **Your companies** are your `user_companies` rows, the same list the free-tier limit counts: companies you added in Coverage, plus companies already in coverage that you add in the panel. Free accounts: 2 (402 at the limit, as in Coverage). Removing one frees the slot.
- **What's in it**, new since your last email: results (revenue, EBITDA, PAT with YoY/QoQ, as in the Telegram results message), Medium/High red flags, Medium/High forensic flags, filings of importance 4+ with their summary, shareholding changes, and promises judged missed. Only what the companies filed and EarningsLens's analysis of it: no prices, valuations, P/E or price reactions (exchange data; showing it to third parties is an open licensing question).
- **When:** the last step of the 16:00 daily job, at most one email per user per day or week, none when nothing is new, at most `USER_ALERTS_PER_RUN` (200) a run, one at a time. `last_sent_at` moves only when Brevo accepts the email; failures go to Telegram like other steps.
- **Unsubscribe:** every email says why it was sent and has an unsubscribe link (`BACKEND_PUBLIC_URL/api/alerts/unsubscribe?token=…`, also sent as a `List-Unsubscribe` header). The token is 32 random bytes; the page looks the same whether or not it matched. Without `BACKEND_PUBLIC_URL` nothing is sent.
- Code: `services/user-alerts-digest.ts` (the email, pure, `tests/user-alerts.test.ts`), `services/user-alerts.service.ts` (data and sending), `routes/alerts.route.ts`, `frontend/AlertsPanel.tsx`.

### Saturday digest ✦ NEW
09:00 IST every Saturday, one Telegram message: the week's results (watched companies in full, the best and worst 3 of the rest by profit growth), scan entries and exits, new Medium/High forensic flags, holdings changes, and the coverage counts. The same job keeps the transcript store inside the free Qdrant cluster (8-bit vectors in memory, 8 quarters per company).

### Telegram bot ✦ NEW
Two-way bot on the same token as the alerts (webhook at `/api/telegram/webhook`, verified by Telegram's secret-token header; only `TELEGRAM_CHAT_ID` and `TELEGRAM_ALLOWED_CHAT_IDS` get answers):

`/brief` · `/results` · `/val` · `/holdings` · `/forensic` · `/scans [TICKER]` · `/overview` · `/orders` · `/fda` · `/signals` · `/ask [TICKER] question` · `/watchlist` · `/watch` · `/unwatch` · `/add TICKER [tier]` · `/coverage` · `/help`

Tickers can be partial (`/val sun`, `/brief morepen`). The webhook and command menu are registered when the Render server starts.

### Public company pages `/c/<ticker>`
2026-12-20. One server-rendered, indexable page per company, no sign-in, to bring in search traffic. Needs both switches: `PUBLIC_PAGES=1` on the backend (Render) and `NEXT_PUBLIC_PUBLIC_PAGES=1` on the frontend (Vercel); with either off, `/c/<ticker>` is a 404. **On in production since 2026-12-21.** The pages carry no prices or price-derived figures; whether NSE allows the filings-derived figures publicly is still open (`docs/DATA_RIGHTS.md`).
- On Vercel, add `NEXT_PUBLIC_PUBLIC_PAGES` as type **Config**, not Secret (a `NEXT_PUBLIC_` value is built into the browser code), for **Production**, then redeploy **without the build cache**: the value is fixed at build time, and robots.txt is built as a static file.
- Only deep-tier companies with at least one analysed call have a page; any other ticker is a 404.
- **Shown**: company name and sector; the latest overview (business, segments, growth catalysts with their quotes, risks, and any figures the number check couldn't find in the sources); the latest quarter's red flags (type, severity, evidence quote cut to 300 characters); guidance promises (quarter, category, quote cut to 300 characters, status); the management-quality composite per quarter; revenue, EBITDA, PAT and EPS per quarter from the results XBRL, with the filing date; promoter/FII/DII/MF/public shareholding % per quarter; links to the transcript PDFs and results XBRL files. Each page says "Source: company filings and EarningsLens analysis of the earnings call" and has a sign-up link.
- **Left out on purpose**: NSE prices and everything computed from them (market cap, P/E, EV/EBITDA, valuation ranges, price reactions, moves vs NIFTY, 52-week high/low, price vs moving averages, Results Tracker / Market / Relative views), transcript text beyond the short quotes, forensic checks, fundamentals, scans, sentiment, insider trades and deals, Q&A history.
- The backend builds the response field by field from an allowlist (`src/backend/services/public.service.ts`, `buildPublicCompanyPage`); a test feeds it rows full of price fields and checks none come out.
- Caching: the API sends `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`; the page and sitemap revalidate hourly (ISR). The API allows each client IP a burst of 60 requests, refilled at 1 per second (in-process, per server).
- `/sitemap.xml` lists `/c/<ticker>` for every eligible company and `/robots.txt` allows `/c/` and disallows the signed-in pages. With the feature off, the sitemap has only `/` and robots allows everything.

### Overview `/`
- Company list grouped by sector with inline sentiment badge (latest quarter)
- Stats bar: total companies · quarters processed · coverage %
- Expandable cards with AI-generated insights + Q&A history
- Free, no auth required

---

## What's Stored Where

### Qdrant — `earnings_transcripts` collection

Each ~512-token chunk becomes a vector with payload. Vector dimensions depend on the embedding provider:

| Provider | Model | Dimensions |
|----------|-------|-----------|
| Voyage AI (`VOYAGE_API_KEY` set) | `voyage-finance-2` | 1024 |
| HuggingFace (fallback) | `BAAI/bge-small-en-v1.5` | 384 |

> **Note:** switching providers requires deleting the Qdrant collection and re-ingesting all transcripts — vector dimensions are not compatible.

| Field | Type | Description |
|-------|------|-------------|
| `ticker` | keyword | NSE ticker symbol |
| `quarter` | keyword | Indian fiscal quarter (`Q2FY25`) |
| `fiscalYear` | integer | FY end year |
| `speakerRole` | keyword | `CEO` / `CFO` / `Analyst` / `Other` |
| `speakerName` | string | Parsed speaker name |
| `topic` | string | Inferred topic label |
| `text` | string | Raw chunk text |
| `source` | string | Transcript PDF URL (NSE or BSE) |
| `publishedAt` | keyword | ISO date (no-lookahead enforcement) |
| `chunkIndex` | integer | Position in the transcript (absent on chunks ingested before Nov 2026) |
| `section` | keyword | `prepared` or `qa` (from the first analyst turn) |

Also: `query_log` collection — every RAG query as a vector for semantic dedup.

### Turso — Relational tables

**`companies`** — ticker, name, sector, bse_code  
**`quarter_index`** — ingestion status per ticker + quarter (pdf_url, ingested_at)  
**`sentiment_scores`** — Groq-classified label + score per chunk, averaged per quarter  
**`query_log`** — every RAG query + LLM answer + user rating  
**`insights`** — AI-generated insight cards per ticker  
**`management_scores`** — confidence / transparency / follow_through / composite per quarter  
**`guidance_promises`** — extracted forward-looking commitments, status, resolution note  
**`red_flags`** — flag type, severity, verbatim evidence per ticker + quarter  
**`sector_narratives`** — cached sector theme analysis per sector + quarter  
**`users`** — Clerk user ID + is_premium flag (set by hand, no end date)  
**`billing_orders`** — Razorpay orders: user, amount, days, test mode, status (`created`/`paid`), payment id, Premium end date (UTC)  
**`user_companies`** — each user's companies: the free-tier limit and the alert emails  
**`user_alert_prefs`** — per-user alert emails: on/off (default off), daily/weekly, Clerk email, last sent, unsubscribe token  
**`daily_filings`** — scraped NSE/BSE announcements: title, category, importance score, AI insights, filing time, dedup'd by PDF URL  
**`price_history`** — daily close and NSE-adjusted previous close per ticker (and `NIFTY 50`, `NIFTY 500` and the sector indices). The daily job fills it from NSE's one-file-per-session price list. Per-symbol history loads (`ensurePrices`) ask NSE's MCP server first (`services/nse-mcp.service.ts`; stocks from 23 Dec 2021, indices from 23 Dec 2024, split and bonus ex-dates adjusted from NSE's corporate actions), then nseindia.com's history pages for older ranges or when the server fails  
**`price_reactions`** — 1/5/20-session stock and NIFTY returns after each filing, red flag, signal, FDA event and credit-rating action  
**`quarterly_financials`** — revenue, EBITDA, PAT, EPS, shares, debt, cash per quarter and basis, from results XBRL; `statements` (JSON) holds the rest of the balance sheet and the year-to-date cash flow from Q2/Q4 filings  
**`forensic_flags`** — current forensic flag per company and check, with first-seen date  
**`annual_report_facts`** — related-party transactions and contingent liabilities per company and fiscal year, from the annual report PDF: basis, unit, PDF pages, figures in rupees with quotes and verified flags; status (`done` / `no_notes` / `failed`, retried up to 3 times)  
**`scan_members`** — companies in each fundamental/holdings scan at the last run, with since date  
**`company_overviews`** — LLM business overview and growth catalysts per company, with the call quarter it came from  
**`scan_history`** — scan entries and exits over time (the Saturday digest)  
**`views_cache`** — Market, Relative Performance, Results Tracker and Most Scan Matched and one peer table per sector (`peers:<sector>`), built by the daily job  
`guidance_promises.resolved_at` and `shareholding.created_at` are set by triggers (`scripts/init-db.ts`) and tell the alert emails what's new  
`companies` also holds `tier`, `watch`, `backfilled_at` (history loaded), `deep_checked_at`, `scanned_at`, `forensic_at`; `quarter_index.pruned_at` marks transcripts removed from Qdrant  
**`board_meetings`** — NSE board meetings; `brief_sent_at` marks the results-day brief  
**`market_signals`** — insider trades, SAST, pledge snapshots, bulk/block deals  
**`fda_events`** — US FDA events per pharma ticker (openFDA + NSE disclosures)  
**`shareholding`** — promoter/FII/DII/MF % per quarter, named ≥1% institutions  
**`order_wins`** — contract wins with value, client and extraction method  
**`credit_ratings`** — rating actions per filing and instrument: agency, action, rating from/to, outlook, direction (−1/0/+1), filing time, `rule` or `model`, evidence quote  
**`presentation_facts`** — guidance, segment figures and KPIs from investor presentations, with quote, page and a verified flag; `daily_filings.extracted_at` marks filings the rating and presentation readers have read  
**`job_runs`** — last run of each scheduled job (shown on `/version` and by `npm run check-deploy`)  
**`audio_calls`** — earnings-call recordings found in the filings: quarter, audio URL, status, tries, audio seconds, transcript. `quarter_index.transcript_kind` is `audio` for a provisional transcript from the recording, `written` otherwise  

---

## Auth & Paywall

Powered by **Clerk** (`@clerk/nextjs` v5).

- `/` — public, no auth required
- All other routes — inline Clerk sign-in component (no redirect)
- `/c/<ticker>` — public company pages, when turned on (see [Public company pages](#public-company-pages-cticker-off-by-default))
- Backend — every `/api` route requires a Clerk session token (`Authorization: Bearer`, attached by `src/frontend/api.ts`), except: the read-only routes the public overview uses (`GET /api/companies`, `GET /api/insights/:ticker`, `GET /api/sentiment`); the public company page routes (`GET /api/public/companies`, `GET /api/public/company/:ticker`, 404 unless `PUBLIC_PAGES=1`); the alert emails' unsubscribe link (`GET /api/alerts/unsubscribe`, authorised by its token); and the QStash-signed schedule/worker routes. See `src/backend/middleware/auth.ts`.
- Free users — 2 company limit in Coverage (enforced at API level, 402 response; the user id comes from the verified token)
- Premium users — `is_premium = 1` in `users` (set by hand, no end date), or paid Premium from **Razorpay** (2026-12-21, demo): the Plan panel on Coverage opens Razorpay Checkout for a one-time payment (`PREMIUM_PRICE_INR`, default ₹499) for `PREMIUM_DAYS` (default 30) days. The backend creates the order, checks Razorpay's payment signature, and stores the order and its end date in `billing_orders`; paying again adds time. With test keys (`rzp_test_…`) no money moves and the panel says so (test UPI ID `success@razorpay`). No subscriptions or webhooks; live use would need KYC, live keys, and policy pages.

---

## Notifications

**Telegram** (`TELEGRAM_CHAT_ID`): daily filings digest, insider/deal activity, new results with valuation, FDA events, order wins, shareholding changes, credit-rating upgrades/downgrades/negative watch, calls analysed from their audio, new forensic flags (including annual-report checks), results-day briefs, and a ⚠️ line for any step that failed with its error.

**Email via Brevo** (`NOTIFICATION_EMAIL`): transcript discovery and ingestion, generated insights, and a copy of each research question. The weekly newsletter goes to `BREVO_TO_EMAIL`. `BREVO_FROM_EMAIL` must be a sender verified in your Brevo account.

**User alert emails** (`USER_ALERTS=1`, off by default): to each user who switched them on, about their own companies. See [Email alerts for your companies](#email-alerts-for-your-companies--new).

---

## Scheduled jobs

NSE blocks Render's servers (HTTP 403 since 2026-11-18), so the NSE jobs run on **GitHub Actions** (`.github/workflows/jobs.yml`), whose runners NSE answers. Render serves the website, the API and the bot.

| Time (IST) | Job | What it does |
|------------|-----|--------------|
| Daily 16:00 | `daily` | Filings, credit ratings, signals, results, FDA, orders, shareholding, prices (all market-wide), analysis catch-up, price reactions, forensic checks, scans, views, peers, history for new companies (10 min), deep queue, call audio (with `AUDIO_TRANSCRIBE=1`), company overviews, investor presentations, new annual reports (`annual-reports` step; looks back 180 days of filings in May–October, 30 days otherwise, and reads a PDF only for a report not read yet), user alert emails (with `USER_ALERTS=1`) |
| Daily 16:00, last step | `daily` → `user-alerts` | Alert emails to users who switched them on, about their companies (only with `USER_ALERTS=1`; at most `USER_ALERTS_PER_RUN`) |
| Saturday 09:00 | `weekly` | Saturday digest; Qdrant upkeep |
| On demand | `coverage` | Adds companies (`-f seed="nifty500:listed nifty50:deep"`, or `all:listed` for every NSE equity) and loads their history for up to 40 min. Re-run until `/coverage` shows nothing left to load. `gh workflow run jobs.yml -f job=coverage -f seed="…"` |
| Once | `backfill-checks` | `db:init`, then re-reads every results XBRL (balance sheet + cash flow), 8 quarters of shareholding, announcement tags on stored filings, and a silent first forensic/scan run. `gh workflow run jobs.yml -f job=backfill-checks` |
| Daily 16:00, with `AUDIO_TRANSCRIBE=1` | `daily` (`audio` step) | Earnings calls from their audio recordings (`AUDIO_PER_DAY`, 2), and provisional quarters swapped for written transcripts filed since |
| Daily 19:00 | `evening` | Results-day briefs for board meetings tomorrow |
| Friday 12:00 | `refresh` | New transcripts for the last 2 quarters of every company |

- Settings come from one encrypted repository secret, `EARNINGSLENS_ENV`, holding the contents of `.env.local`: `gh secret set EARNINGSLENS_ENV < .env.local`. Update it whenever a key changes.
- Feature switches can also be set as repository variables, which win over the same key in the secret: `AUDIO_TRANSCRIBE`, `AUDIO_PER_DAY`, `USER_ALERTS`, `USER_ALERTS_PER_RUN`, `RATING_EXTRACT_PER_RUN`, `PRESENTATIONS_PER_RUN`, `ANNUAL_REPORTS_PER_RUN` (e.g. `gh variable set USER_ALERTS --body 1`; `gh variable delete USER_ALERTS` to fall back to the secret). The job log prints each one it applies.
- Run one now: `gh workflow run jobs.yml -f job=daily`. Locally: `npx tsx scripts/run-job.ts daily`.
- GitHub can start scheduled runs several minutes late, and disables schedules in a repo with no commits for 60 days (re-enable from the Actions tab).
- To run the jobs on Render again, set `NSE_JOBS_HERE=1` there. `scripts/vm/` holds an alternative cron setup for an Indian VM.
- Groq's free tier allows a limited number of tokens per day. When it runs out, analysis stops for the day and the daily job catches up `ANALYSIS_CATCHUP_PER_DAY` quarters at a time.

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | Next.js 14 App Router, Tailwind CSS, Recharts |
| Auth | Clerk (`@clerk/nextjs` v5) |
| Backend | Express.js (TypeScript) |
| LLM | Groq: `openai/gpt-oss-120b` (main), `openai/gpt-oss-20b` (fast tier). The Llama 3.x models were shut down on 2026-08-16. |
| Embeddings | Voyage AI `voyage-finance-2` (1024-dim, primary) · HuggingFace `BAAI/bge-small-en-v1.5` (384-dim, fallback) |
| Sentiment | Groq LLM classification (JSON-mode, financial domain) |
| Speech to text | Groq Whisper `whisper-large-v3-turbo` (call audio, optional); ffmpeg to split long recordings |
| Reranking | Cohere `rerank-v3.5` (optional, RAG quality improvement) |
| PDF Parsing | LlamaParse (optional) · `pdf-parse` (fallback) |
| Web Scraping | Firecrawl (optional) · axios (fallback) |
| Market data | NSE's MCP server `mcp.nseindia.in/bhavcopy/cm/mcp` (official, free, no key) for daily stock and index prices · nseindia.com for filings, announcements, board meetings, insider trades and older prices |
| Vector DB | Qdrant Cloud |
| Relational DB | Turso (LibSQL / SQLite edge) |
| Market data | NSE public JSON endpoints, XBRL filings and filing PDFs (rating letters, investor presentations, annual reports); openFDA |
| Notifications | Telegram Bot API (alerts + two-way bot) · Brevo email |
| Scheduled jobs | GitHub Actions (NSE jobs) · QStash / node-cron on Render (newsletter, keep-alive) |
| Background Jobs | Upstash QStash (optional, async ingestion queue) |

---

## Quick Start

```bash
# 1. Install
npm install

# 2. Configure environment
cp .env.local.example .env.local
# Fill in all variables (see table below)

# 3. Init DB (idempotent — safe to re-run)
npm run db:init

# 4. Run (frontend :8000, backend :3001)
npm run dev
```

---

## Environment Variables

### Required

| Variable | Description |
|----------|-------------|
| `TURSO_DATABASE_URL` | LibSQL URL (`libsql://...`) |
| `TURSO_AUTH_TOKEN` | Turso auth token |
| `QDRANT_URL` | Qdrant cluster URL |
| `QDRANT_API_KEY` | Qdrant API key |
| `GROQ_API_KEY` | Groq API key |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clerk publishable key |
| `CLERK_SECRET_KEY` | Clerk secret key. Needed by **both** the frontend and the Express backend: the backend verifies the session token on every `/api` call and refuses requests in production if this is unset. |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL` | Clerk sign-in path (set to `/sign-in`) |
| `NEXT_PUBLIC_CLERK_SIGN_UP_URL` | Clerk sign-up path (set to `/sign-up`) |
| `NEXT_PUBLIC_CLERK_AFTER_SIGN_IN_URL` | Post sign-in redirect (set to `/`) |
| `NEXT_PUBLIC_CLERK_AFTER_SIGN_UP_URL` | Post sign-up redirect (set to `/`) |
| `HUGGINGFACE_API_TOKEN` | HuggingFace token (embedding fallback) |

### Optional — enhance features

| Variable | Default | Description |
|----------|---------|-------------|
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Main Groq model (synthesis, red flags, promises, filing insights) |
| `GROQ_FAST_MODEL` | `openai/gpt-oss-20b` | Cheap Groq model (sentiment, filing classification, diff digests) |
| `GROQ_CONCURRENCY` | `1` | Max simultaneous Groq calls per process |
| `GROQ_MAX_WAIT_SECONDS` | `90` | Longest rate-limit wait; a longer one is treated as the daily cap |
| `ANALYSIS_WINDOW_CHARS` | `10000` | Window size when red flags, promises and diff read a whole transcript |
| `ANALYSIS_CATCHUP_PER_DAY` | `3` | Quarters the daily job analyses when promises/red flags are missing |
| `OVERVIEW_PER_DAY` | `2` | Company overviews the daily job rebuilds after new calls (about 5 Groq calls each) |
| `OVERVIEW_MAX_WINDOWS` | `4` | Transcript parts an overview reads (prepared remarks first) |
| `ANNUAL_REPORTS_PER_RUN` | `1` | Annual reports the daily job reads per run (2 Groq calls each; `0` turns it off) |
| `ANNUAL_REPORT_MAX_CHARS` | `16000` | Characters of an annual report sent to the model (the related-party and contingent liabilities notes only) |
| `DEEP_PER_DAY` | `1` | New deep-coverage companies whose last 4 transcripts the daily job ingests |
| `AUDIO_TRANSCRIBE` | — | Set `1` to analyse earnings calls from their audio recordings the same day (Groq Whisper, billed per audio minute, plus a full transcript analysis per call). Off by default |
| `AUDIO_PER_DAY` | `2` | Call recordings transcribed per day |
| `GROQ_WHISPER_MODEL` | `whisper-large-v3-turbo` | Groq speech-to-text model (`whisper-large-v3` is more accurate and costs more) |
| `AUDIO_MAX_MB` / `AUDIO_DOWNLOAD_TIMEOUT_SECONDS` | `300` / `300` | Largest recording downloaded, and the download timeout |
| `FILING_CLASSIFY_PER_RUN` | `300` | Filings the model classifies per run (after the rules; listed-tier filings never) |
| `FILING_SUMMARIES_PER_DAY` | `40` | Filing PDFs summarised per run (deep: importance 3+, covered: 4+) |
| `RATING_EXTRACT_PER_RUN` | `20` | Credit-rating letters the fast model reads per run when the rules find no rating (never listed tier) |
| `PRESENTATIONS_PER_RUN` | `2` | Investor presentations of deep companies the main model reads per run (one call each) |
| `BACKFILL_MINUTES_DAILY` | `10` | Time the daily job spends loading history for new companies |
| `COVERAGE_BACKFILL_MINUTES` | `40` | Time the `coverage` job spends loading history |
| `PRICE_HISTORY_DAYS` / `PRICE_BACKFILL_MINUTES` | `730` / `15` | Price history kept, and time per run to fill it (newest sessions first) |
| `TRANSCRIPT_QUARTERS_KEPT` | `8` | Transcript quarters per company kept in Qdrant |
| `VOYAGE_API_KEY` | — | Voyage AI key — enables `voyage-finance-2` embeddings (1024-dim). Requires Qdrant collection delete + full re-ingest when switching from HuggingFace. |
| `COHERE_API_KEY` | — | Cohere key — enables reranking in RAG. Silently skipped if absent. |
| `LLAMA_CLOUD_API_KEY` | — | LlamaParse key — better PDF extraction. Falls back to `pdf-parse`. |
| `FIRECRAWL_API_KEY` | — | Firecrawl key — Screener pages, and a fallback for NSE calls that return 403 on the web server |
| `FIRECRAWL_NSE_DAILY_CAP` | `25` | Max NSE calls per day routed through Firecrawl |
| `NSE_FIRECRAWL_FALLBACK` | — | Set `0` to disable the Firecrawl fallback |
| `NSE_MCP` | — | Set `0` to stop using NSE's MCP server (`mcp.nseindia.in`) for daily price history; nseindia.com is then the only source |
| `NSE_JOBS_HERE` | — | Set `1` to schedule the NSE jobs on the Render server instead of GitHub Actions |
| `PUBLIC_PAGES` | — | Backend. Set `1` to serve `/api/public/*` for the public company pages; 404 otherwise |
| `NEXT_PUBLIC_PUBLIC_PAGES` | — | Frontend. Set `1` to serve `/c/<ticker>` and list them in the sitemap; 404 otherwise. Needs `PUBLIC_PAGES=1` on the backend too |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | — | Backend (Render). Razorpay API keys for the Premium payment; `rzp_test_…` keys = test mode, no money moves. Without them the Plan panel says payments aren't set up |
| `PREMIUM_PRICE_INR` / `PREMIUM_DAYS` | `499` / `30` | Price of one Premium period in rupees, and its length in days |
| `REACTIONS_FETCH_MINUTES` | `10` | Daily job: time the price-reaction step may spend fetching NSE history for deep and watched companies |
| `USD_INR` / `EUR_INR` | `88` / `95` | Conversion for order values stated only in USD/EUR |
| `TELEGRAM_ACCESS_TOKEN` | — | Telegram bot token for alerts and the bot |
| `TELEGRAM_CHAT_ID` | — | Chat that receives alerts and may use the bot |
| `TELEGRAM_ALLOWED_CHAT_IDS` | — | Extra comma-separated chat IDs allowed to use the bot |
| `TELEGRAM_WEBHOOK_SECRET` | derived from the bot token | Webhook secret token (`[A-Za-z0-9_-]`) |
| `BREVO_API_KEY` | — | Brevo key for email |
| `BREVO_FROM_EMAIL` | — | Sender address, verified in Brevo |
| `BREVO_FROM_NAME` | `EarningsLens` | Sender display name |
| `NOTIFICATION_EMAIL` | — | Recipient of alert emails |
| `USER_ALERTS` | — | Set `1` to send alert emails to users who switched them on (daily job, last step). Off by default |
| `USER_ALERTS_PER_RUN` | `200` | Max user alert emails per daily run |
| `BREVO_TO_EMAIL` | — | Recipient of the weekly newsletter |
| `SENTRY_DSN` | — | Sentry DSN for backend error tracking |
| `NEXT_PUBLIC_SENTRY_DSN` | — | Sentry DSN for frontend error tracking |
| `QSTASH_TOKEN` | — | Upstash QStash token — enables async ingestion queue. Without it, ingestion runs synchronously. |
| `QSTASH_CURRENT_SIGNING_KEY` | — | QStash signing key (worker verification) |
| `QSTASH_NEXT_SIGNING_KEY` | — | QStash next signing key |
| `BACKEND_PUBLIC_URL` | — | Public URL of Express backend — required for QStash to deliver jobs in production, and the base of the unsubscribe link in user alert emails (none are sent without it) |

### Infrastructure

| Variable | Default | Description |
|----------|---------|-------------|
| `NEXT_PUBLIC_API_URL` | `http://localhost:3001` | Backend URL (used by Next.js frontend) |
| `BACKEND_PORT` | `3001` | Express port (Render sets `PORT` automatically) |
| `FRONTEND_URL` | `http://localhost:8000` | CORS origin for Express — dev frontend runs on `:8000`. User alert emails link to `FRONTEND_URL/pipeline` to change settings |

---

## Scripts

```bash
npm run dev              # Start frontend (:8000) + backend (:3001) concurrently
npm run dev:frontend     # Next.js dev server only
npm run dev:backend      # Express backend with hot reload only
npm run build            # Next.js production build (Vercel)
npm run build:backend    # Compile Express backend to dist/ (Render)
npm run start:backend    # Run compiled backend: node dist/backend/server.js
npm run db:init          # Create/migrate all Turso tables (idempotent)
npm run ingest           # Bulk ingest pending queue from quarter_index (in-process, no server needed)
npm run watchlist        # Dry run: DB vs src/backend/watchlist.ts; add -- --apply [--discover] to change it
npm run backfill         # One-off history load; or pass steps: signals financials legacy meetings transcripts fda shareholding valuation analysis reactions
npm run check-deploy     # Is the latest commit live on Render and Vercel? Bot webhook and last job runs too (-- --wait to poll)
npm test                 # Unit tests (node:test via tsx)
npm run typecheck        # Typecheck backend, frontend and eval/
npm run eval             # RAG eval: retrieval accuracy, answer faithfulness, cost per query (eval/README.md)
npm run eval:redflags    # Red-flag scanner eval: per-category precision/recall, severity, evidence grounding, cost
npm run eval:promises    # Promise eval: extraction precision/recall, resolution accuracy and false "missed" rate
npm run eval:label       # Sample stored red flags/promises to label: -- --task redflags|promises --n 30
```

---

## Deployment

### Frontend — Vercel

1. Import repo on [vercel.com](https://vercel.com) — Next.js auto-detected
2. Add environment variables:
   ```
   NEXT_PUBLIC_API_URL=https://your-backend.onrender.com
   NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_...
   CLERK_SECRET_KEY=sk_live_...
   NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in
   NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up
   NEXT_PUBLIC_SENTRY_DSN=https://...
   NEXT_PUBLIC_PUBLIC_PAGES=1   # type Config, Production; public company pages
   ```
   A `NEXT_PUBLIC_` value is fixed when the site is built: after changing one, redeploy without the build cache.
3. Deploy — Vercel gives you `earningslens.vercel.app`

### Backend — Render

1. New Web Service → connect repo
2. **Build command:** `npm ci && npm run build:backend`
3. **Start command:** `node dist/backend/server.js`
4. Add environment variables (all required + optional keys, plus):
   ```
   NODE_ENV=production
   FRONTEND_URL=https://earningslens.vercel.app
   BACKEND_PUBLIC_URL=https://your-backend.onrender.com
   PUBLIC_PAGES=1                  # public company pages API
   RAZORPAY_KEY_ID=rzp_test_...     # Premium payments (test keys for the demo)
   RAZORPAY_KEY_SECRET=...
   ```
5. After first deploy, update `FRONTEND_URL` on Render to match your actual Vercel URL

> Render free tier sleeps after 15 min idle (~30s cold start). Upgrade to Starter ($7/mo) for always-on.

### Scheduled jobs — GitHub Actions

`gh secret set EARNINGSLENS_ENV < .env.local` once; `.github/workflows/jobs.yml` does the rest. See [Scheduled jobs](#scheduled-jobs).

### Checking a deploy

`npm run check-deploy` compares `origin/main` with the commit each server reports at `/version` (`https://<backend>/version`, `https://<frontend>/version`), checks the Telegram webhook, and shows the last run of each scheduled job.

---

## API Reference

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/companies` | All companies with quarter status + stats |
| POST | `/api/companies/add-and-discover` | Add company + auto-fetch PDFs |
| POST | `/api/ingest` | Ingest transcript text for a quarter |
| POST | `/api/ingest/worker` | QStash worker endpoint (async ingestion) |
| POST | `/api/query` | RAG query (answer + citations + sentiment) |
| GET | `/api/sentiment?ticker=` | Sentiment history per ticker |
| GET | `/api/management?ticker=` | Management quality scores |
| POST | `/api/management/analyze` | Run management quality analysis |
| GET | `/api/promises?ticker=` | Guidance promises (all or by quarter) |
| POST | `/api/promises/extract` | Extract promises from a quarter |
| POST | `/api/promises/resolve` | Resolve pending promises against new quarter |
| GET | `/api/redflags?ticker=` | Red flags per company |
| GET | `/api/redflags/feed?days=7` | Site-wide red flag feed |
| POST | `/api/redflags/scan` | Manual red flag scan for a quarter |
| GET | `/api/diff?ticker=&q1=&q2=` | Quarter diff (keyword delta + semantic) |
| GET | `/api/diff/quarters?ticker=` | Available quarters for diff selector |
| GET | `/api/sector?sector=&quarter=` | Sector narrative (cached or generate) |
| GET | `/api/sector/evolution?sector=` | Last 4 cached sector narratives |
| GET | `/api/sector/sectors` | List all available sectors |
| GET | `/api/sector/quarters?sector=` | Ingested quarters for a sector |
| GET | `/api/insights/:ticker` | Stored insights + Q&A logs |
| POST | `/api/insights/generate/:ticker` | Generate / regenerate AI insights |
| GET | `/api/quarters` | Quarter index |
| GET | `/api/daily-filings` | Daily filings feed (paginated, filterable) |
| GET | `/api/daily-filings/latest-date` | Most recent scrape date |
| GET | `/api/daily-filings/status` | Live scrape stage/progress |
| POST | `/api/daily-filings/run` | Trigger the daily jobs (QStash-verified) |
| GET | `/api/market/reactions/summary` | Average move after each event type, vs NIFTY 50 |
| GET | `/api/market/reactions/check` | Signal check: t-statistic and halves per event type, label and horizon |
| GET | `/api/market/financials?ticker=` | Quarters with QoQ/YoY and related guidance |
| GET | `/api/market/valuation?ticker=` | Market cap, P/E, EV/EBITDA vs 2-year range |
| GET | `/api/market/shareholding?ticker=` | Shareholding by quarter with flags |
| GET | `/api/market/fda?ticker=&days=` | US FDA events |
| GET | `/api/market/orders?ticker=` | Order wins and 12-month inflow vs revenue |
| GET | `/api/market/signals?ticker=&days=` | Insider trades, SAST, pledges, deals |
| GET | `/api/market/calendar` | Results board meetings, next 45 days |
| POST | `/api/market/briefs/run` | Send results-day briefs (QStash-verified) |
| GET | `/api/public/company/:ticker` | Public company page data, allowlisted fields only (no auth; 404 unless `PUBLIC_PAGES=1` and the company is deep tier with an analysed call) |
| GET | `/api/public/companies` | Tickers that have a public page (no auth; 404 unless `PUBLIC_PAGES=1`) |
| GET | `/api/company/profile?ticker=` | Overview, forensic checks, fundamentals and scans for one company |
| GET | `/api/company/peers?ticker=` | The company's sector peers, ranks and medians (built daily) |
| GET | `/api/company/profile?ticker=` | Overview, forensic checks, fundamentals, scans, credit-rating history and the latest presentation's facts for one company |
| GET | `/api/company/profile?ticker=` | Overview, forensic checks (with the annual-report figures behind them), fundamentals and scans for one company |
| GET | `/api/company/scans` | Every scan, its rule and its members |
| GET | `/api/company/forensic` | Stored forensic flags across companies |
| POST | `/api/company/overview/refresh` | Rebuild one company's overview now (Groq) |
| GET | `/api/views/results` · `/market` · `/relative` · `/most-matched` | The cached views (built daily) |
| GET | `/api/views/coverage` | Company counts by tier |
| GET | `/api/companies?scope=all` | Every tracked company with tier and watch (the default lists deep coverage with transcript status) |
| POST | `/api/telegram/webhook` | Telegram bot updates (secret-token header) |
| GET | `/api/billing/status` | Plan: Premium state and end date, price, test mode |
| POST | `/api/billing/order` | Razorpay order for one Premium period |
| POST | `/api/billing/verify` | Check Razorpay Checkout's payment signature and record Premium |
| GET | `/api/alerts/prefs` | Your alert settings: `emailEnabled`, `frequency`, `email`, `lastSentAt` |
| PUT | `/api/alerts/prefs` | `{ emailEnabled?, frequency?: "daily" \| "weekly" }`; switching on reads your email from Clerk |
| GET | `/api/alerts/watchlist` | Your companies and the free-tier limit (`null` for premium) |
| POST | `/api/alerts/watchlist` | `{ ticker }`: add a company already in coverage (402 at the free-tier limit, 404 if not in coverage) |
| DELETE | `/api/alerts/watchlist/:ticker` | Remove one of your companies |
| GET | `/api/alerts/unsubscribe?token=` | Public: turns alert emails off for the token; same page whether or not it matched |
| GET | `/health` | Backend health check |
| GET | `/version` | Running commit, models, bot status, last job runs |
