# What EarningsLens shows, and where it comes from

Written 2026-12-20 to settle what the site may show to people other than the owner. This is an
inventory and a list of questions, not legal advice: check the exchanges' current terms (or ask a
lawyer) before charging for, or widening access to, anything marked "exchange data".

"Shown to others" means anyone who isn't the owner, signed in or not. A free Clerk sign-up is open
to anyone, so the signed-in pages count as public for licensing purposes. Telegram alerts and emails
go only to the owner's chat and address, so they are internal.

## By source

| Source | What EarningsLens takes | Where it's shown | Status |
|---|---|---|---|
| Company filings on NSE (results XBRL, shareholding XBRL, PIT/SAST disclosures, board meetings, announcements) | Revenue, EBITDA, PAT, EPS, balance sheet, holdings, insider trades, pledges, results dates, filing titles and PDF links | Scorecard, Company, Scans, Results Tracker, Daily Feed (signed in) | Company disclosures. Showing the figures, with a link to the filing, is the common practice; storing and re-serving the exchange's own XBRL files is a grey area worth asking NSE about |
| Earnings-call transcripts and filing PDFs | Full text, embedded in Qdrant; quotes in answers, red flags, promises, overviews | Research, Red Flags, Promises, Diff, Management, Overview (overview page is public) | Company documents. Short quotes with a link to the source PDF are the safe pattern; never serve the full text |
| AI output on the above (Groq) | Summaries, scores, flags, insights | Most pages; insights and sentiment on the public overview | EarningsLens's own work |
| NSE prices: daily bhavcopy, adjusted closes, index values (NIFTY 50, NIFTY 500, sector indices) | Closes, previous closes, index levels | Market, Relative Performance, Results Tracker moves, price reactions and the signal check, Valuation (market cap, P/E, EV/EBITDA), Company page price vs 50/200-day and 52-week high, the "Growth leader" scan | **Exchange data.** Redistributing NSE prices, or figures calculated from them, normally needs a data licence from NSE (or NSE Indices for index values) or an exchange-authorised vendor. All of these pages are behind sign-in, but sign-up is open |
| NSE bulk/block deals | Deal rows | Scorecard signals, Telegram | Exchange data (DalalOS also lists it as exchange-produced) |
| openFDA | ANDA/NDA approvals, recalls | Scorecard FDA tab | US government data, public domain |
| Screener.in | Company search, transcript PDF discovery | Coverage page (search results) | Third-party site: check its terms on automated access before relying on it at scale |

The public routes (`src/backend/middleware/auth.ts`, `PUBLIC_GET`) are `GET /api/companies`,
`GET /api/insights/:ticker` and `GET /api/sentiment`. None of them returns prices or price-derived
figures. Everything price-based is already behind sign-in; the open question is only whether a free
sign-up is "public".

## Features added after this inventory (2026-12-20)

- **Public company pages** (`/c/<ticker>`, on in production since 2026-12-21): an explicit allowlist of filings-derived figures and EarningsLens's own analysis, quotes cut to 300 characters, no prices or price-derived fields (tested). AI-written overview text could still mention a price-derived figure in words; review a sample before turning it on.
- **User alert emails**: filings-derived data and EarningsLens's own analysis only; no prices, valuations or price reactions.
- **Peers, credit ratings, presentations, annual-report checks**: company filings and AI reading of them; no prices. Price reactions to rating actions and the signal check are price-based and stay behind sign-in like the rest.

- **Premium payments** (Razorpay, demo, test mode): no market data involved.

## Options for the exchange data

1. **Owner-only.** Keep the price-based pages (Market, Relative, Results Tracker moves, reactions,
   signal check, Valuation, the price parts of Company and Scans) visible to the owner and nobody
   else. No licence needed. Cheapest; the paid product is then the transcript analysis only.
2. **Licensed prices.** Buy end-of-day prices from NSE or an authorised vendor with display rights,
   and keep everything. Check the price before deciding; EOD-only licences cost far less than
   real-time ones.
3. **Filed figures from a licensed provider** (e.g. DalalOS Business+, ₹4,999/month in Dec 2026):
   covers showing results, ratios, shareholding, pledges, insider trades and results dates with
   their credit line. It does **not** cover prices, P/E or market cap (DalalOS holds no exchange
   licence), so it doesn't solve the price question on its own.

Whichever is chosen, the code change is small: a role check on the price-based routes in
`src/backend/routes/market.route.ts` and `src/backend/routes/views.route.ts`, and the matching
sections hidden in the frontend.
