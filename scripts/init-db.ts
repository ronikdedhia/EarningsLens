/**
 * Idempotent DB setup — safe to re-run at any time.
 * Creates tables if missing, adds new columns to existing tables.
 * Usage: npx tsx scripts/init-db.ts
 */
import * as dotenv from 'dotenv';
import * as path from 'path';
import { WATCHLIST } from '../src/backend/watchlist';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

function httpUrl(raw: string): string {
  return raw.replace(/^libsql:\/\//, 'https://').replace(/^wss?:\/\//, 'https://');
}

const BASE = httpUrl(process.env.TURSO_DATABASE_URL!);

async function runPipeline(
  statements: string[],
  { ignoreDuplicateColumn = false } = {}
): Promise<void> {
  const res = await fetch(`${BASE}/v2/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.TURSO_AUTH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [
        ...statements.map((sql) => ({ type: 'execute', stmt: { sql } })),
        { type: 'close' },
      ],
    }),
  });

  if (!res.ok) throw new Error(`Turso HTTP ${res.status}: ${await res.text()}`);

  const { results } = await res.json();
  results.forEach((r: { type: string; error?: { message: string } }, i: number) => {
    if (r.type !== 'error') return;
    const msg = r.error?.message ?? '';
    if (ignoreDuplicateColumn && msg.includes('duplicate column name')) return;
    throw new Error(`Statement ${i + 1} failed: ${msg}`);
  });
}

/** Rows of a single SELECT, each as an array of cell values. */
async function queryRows(sql: string): Promise<unknown[][]> {
  const res = await fetch(`${BASE}/v2/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.TURSO_AUTH_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql } }, { type: 'close' }] }),
  });
  if (!res.ok) throw new Error(`Turso HTTP ${res.status}: ${await res.text()}`);
  const { results } = await res.json();
  const rows = results[0]?.response?.result?.rows ?? [];
  return rows.map((r: Array<{ value?: unknown }>) => r.map(c => c?.value ?? null));
}

// ── Create tables (skipped silently if already exist) ────────────────────────

const CREATE_TABLES = [
  `CREATE TABLE IF NOT EXISTS companies (
    ticker     TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    sector     TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  // pdf_url  : BSE/NSE PDF link — set this to queue a transcript for ingestion
  // ingested_at : NULL = pending · timestamp = done (idempotency guard)
  `CREATE TABLE IF NOT EXISTS quarter_index (
    ticker       TEXT NOT NULL,
    quarter      TEXT NOT NULL,
    fiscal_year  INTEGER NOT NULL,
    published_at TEXT NOT NULL,
    pdf_url      TEXT NOT NULL DEFAULT '',
    ingested_at  TEXT,
    PRIMARY KEY (ticker, quarter),
    FOREIGN KEY (ticker) REFERENCES companies(ticker)
  )`,

  `CREATE TABLE IF NOT EXISTS sentiment_scores (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker          TEXT NOT NULL,
    quarter         TEXT NOT NULL,
    topic           TEXT NOT NULL,
    sentiment_label TEXT NOT NULL CHECK (sentiment_label IN ('positive','negative','neutral')),
    sentiment_score REAL NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  // Persists every RAG query + LLM answer; vectors live in Qdrant query_log collection
  `CREATE TABLE IF NOT EXISTS query_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    query      TEXT NOT NULL,
    answer     TEXT NOT NULL,
    ticker     TEXT,
    quarters   TEXT,
    rating     INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS management_scores (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker         TEXT NOT NULL,
    quarter        TEXT NOT NULL,
    confidence     REAL NOT NULL,
    transparency   REAL NOT NULL,
    follow_through REAL NOT NULL,
    composite      REAL NOT NULL,
    summary        TEXT NOT NULL DEFAULT '',
    hedge_words    TEXT NOT NULL DEFAULT '[]',
    prev_promises  TEXT NOT NULL DEFAULT '[]',
    delivery_note  TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(ticker, quarter)
  )`,

  // 2026-12-21: Razorpay demo payments, one row per order (billing.service.ts, which also creates it on first use)
  `CREATE TABLE IF NOT EXISTS billing_orders (
    order_id      TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    amount_paise  INTEGER NOT NULL,
    currency      TEXT NOT NULL DEFAULT 'INR',
    days          INTEGER NOT NULL,
    test_mode     INTEGER NOT NULL DEFAULT 1,
    status        TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created','paid')),
    payment_id    TEXT,
    premium_until TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    paid_at       TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    clerk_user_id TEXT PRIMARY KEY,
    is_premium    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE TABLE IF NOT EXISTS user_companies (
    clerk_user_id TEXT NOT NULL,
    ticker        TEXT NOT NULL,
    added_at      TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (clerk_user_id, ticker)
  )`,

  `CREATE TABLE IF NOT EXISTS sector_narratives (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    sector       TEXT NOT NULL,
    quarter      TEXT NOT NULL,
    themes       TEXT NOT NULL DEFAULT '[]',
    emerging     TEXT NOT NULL DEFAULT '[]',
    generated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(sector, quarter)
  )`,

  `CREATE TABLE IF NOT EXISTS red_flags (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker      TEXT NOT NULL,
    quarter     TEXT NOT NULL,
    flag_type   TEXT NOT NULL,
    severity    TEXT NOT NULL CHECK (severity IN ('Low','Medium','High')),
    evidence    TEXT NOT NULL DEFAULT '',
    detected_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(ticker, quarter, flag_type)
  )`,

  `CREATE TABLE IF NOT EXISTS guidance_promises (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker              TEXT NOT NULL,
    quarter_promised    TEXT NOT NULL,
    speaker             TEXT NOT NULL DEFAULT '',
    category            TEXT NOT NULL DEFAULT 'Other',
    verbatim_quote      TEXT NOT NULL,
    timeframe           TEXT NOT NULL DEFAULT '',
    confidence_score    REAL NOT NULL DEFAULT 3,
    direct_language     INTEGER NOT NULL DEFAULT 0,
    status              TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','delivered','partial','missed')),
    resolution_note     TEXT NOT NULL DEFAULT '',
    resolved_in_quarter TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(ticker, quarter_promised, verbatim_quote)
  )`,

  `CREATE TABLE IF NOT EXISTS daily_filings (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker       TEXT NOT NULL,
    filing_date  TEXT NOT NULL,
    category     TEXT NOT NULL DEFAULT '',
    title        TEXT NOT NULL,
    pdf_url      TEXT NOT NULL,
    text_content TEXT NOT NULL DEFAULT '',
    importance   INTEGER NOT NULL DEFAULT 1,
    is_important INTEGER NOT NULL DEFAULT 0,
    filing_cat   TEXT NOT NULL DEFAULT 'other',
    insights     TEXT NOT NULL DEFAULT 'null',
    sentiment    TEXT NOT NULL DEFAULT 'neutral',
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(pdf_url)
  )`,

  // Daily closes from NSE. prev_close is NSE's adjusted previous close, so
  // compounding close/prev_close stays correct across splits and bonuses.
  // ticker 'NIFTY 50' holds the index.
  `CREATE TABLE IF NOT EXISTS price_history (
    ticker     TEXT NOT NULL,
    trade_date TEXT NOT NULL,
    close      REAL NOT NULL,
    prev_close REAL NOT NULL,
    PRIMARY KEY (ticker, trade_date)
  )`,

  // Stock and NIFTY 50 move 1, 5 and 20 sessions after each filing, red flag or signal
  `CREATE TABLE IF NOT EXISTS price_reactions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type  TEXT NOT NULL,   -- filing | red_flag | signal | fda
    event_id    INTEGER NOT NULL,
    ticker      TEXT NOT NULL,
    event_date  TEXT NOT NULL,
    label       TEXT NOT NULL,
    category    TEXT NOT NULL DEFAULT '',
    base_date   TEXT,
    ret_1d      REAL, ret_5d REAL, ret_20d REAL,
    nifty_1d    REAL, nifty_5d REAL, nifty_20d REAL,
    complete    INTEGER NOT NULL DEFAULT 0,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(event_type, event_id)
  )`,

  // Quarterly figures from results XBRL, full rupees
  `CREATE TABLE IF NOT EXISTS quarterly_financials (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker        TEXT NOT NULL,
    quarter       TEXT NOT NULL,
    period_end    TEXT NOT NULL,
    basis         TEXT NOT NULL CHECK (basis IN ('Consolidated','Standalone')),
    revenue       REAL, other_income REAL, finance_costs REAL, depreciation REAL,
    exceptional   REAL, pbt REAL, pat REAL, eps REAL, ebitda REAL,
    filed_at      TEXT NOT NULL DEFAULT '',
    seq_id        INTEGER NOT NULL,
    source_url    TEXT NOT NULL DEFAULT '',
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(ticker, period_end, basis)
  )`,

  `CREATE TABLE IF NOT EXISTS board_meetings (
    ticker        TEXT NOT NULL,
    meeting_date  TEXT NOT NULL,
    purpose       TEXT NOT NULL DEFAULT '',
    description   TEXT NOT NULL DEFAULT '',
    is_results    INTEGER NOT NULL DEFAULT 0,
    brief_sent_at TEXT,
    PRIMARY KEY (ticker, meeting_date)
  )`,

  // Insider trades (PIT), SAST Reg 29, pledge snapshots, bulk and block deals
  `CREATE TABLE IF NOT EXISTS market_signals (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker        TEXT NOT NULL,
    signal_type   TEXT NOT NULL CHECK (signal_type IN ('insider','sast','pledge','bulk_deal','block_deal')),
    event_date    TEXT NOT NULL,
    event_minutes INTEGER,
    party         TEXT NOT NULL DEFAULT '',
    category      TEXT NOT NULL DEFAULT '',
    direction     TEXT NOT NULL DEFAULT '',
    quantity      REAL, value REAL, price REAL,
    detail        TEXT NOT NULL DEFAULT '',
    dedup_key     TEXT NOT NULL UNIQUE,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  // US FDA events: approvals and recalls from openFDA, warning letters / 483s /
  // inspections / import alerts from the company's NSE disclosures
  `CREATE TABLE IF NOT EXISTS fda_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker        TEXT NOT NULL,
    event_type    TEXT NOT NULL,
    event_date    TEXT NOT NULL,
    event_minutes INTEGER,
    source        TEXT NOT NULL,          -- nse | openfda
    title         TEXT NOT NULL DEFAULT '',
    detail        TEXT NOT NULL DEFAULT '',
    url           TEXT NOT NULL DEFAULT '',
    dedup_key     TEXT NOT NULL UNIQUE,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  // Quarterly shareholding pattern from NSE's SHP XBRL; percentages are 0–100
  `CREATE TABLE IF NOT EXISTS shareholding (
    ticker        TEXT NOT NULL,
    period_end    TEXT NOT NULL,
    promoter      REAL, fii REAL, dii REAL, mf REAL, public_pct REAL,
    total_shares  REAL,
    shareholders  INTEGER,
    holders       TEXT NOT NULL DEFAULT '[]',   -- named institutions at or above 1%
    filed_at      TEXT NOT NULL DEFAULT '',
    record_id     TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (ticker, period_end)
  )`,

  // Contract wins from NSE "Bagging/Receiving of orders" announcements
  `CREATE TABLE IF NOT EXISTS order_wins (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker         TEXT NOT NULL,
    announced_date TEXT NOT NULL,
    value_inr      REAL,
    currency       TEXT NOT NULL DEFAULT 'INR',
    value_text     TEXT NOT NULL DEFAULT '',
    client         TEXT NOT NULL DEFAULT '',
    description    TEXT NOT NULL DEFAULT '',
    method         TEXT NOT NULL DEFAULT 'none',  -- text | pdf | llm | none
    source_url     TEXT NOT NULL UNIQUE,
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  // 2026-12-14: accounting checks on the filed statements (forensic.service.ts); one row per
  // company and check, replaced on each run, so the table is always the current state.
  `CREATE TABLE IF NOT EXISTS forensic_flags (
    ticker      TEXT NOT NULL,
    check_id    TEXT NOT NULL,
    severity    TEXT NOT NULL CHECK (severity IN ('Low','Medium','High')),
    detail      TEXT NOT NULL DEFAULT '',
    period_end  TEXT NOT NULL DEFAULT '',
    first_seen  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (ticker, check_id)
  )`,

  // 2026-12-14: which companies each fundamental / holdings scan matches now (scans.service.ts)
  `CREATE TABLE IF NOT EXISTS scan_members (
    scan        TEXT NOT NULL,
    ticker      TEXT NOT NULL,
    detail      TEXT NOT NULL DEFAULT '',
    since       TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (scan, ticker)
  )`,

  // 2026-12-15: scan entries and exits over time (the Saturday digest reports the week's)
  `CREATE TABLE IF NOT EXISTS scan_history (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    scan    TEXT NOT NULL,
    ticker  TEXT NOT NULL,
    event   TEXT NOT NULL CHECK (event IN ('entered','left')),
    detail  TEXT NOT NULL DEFAULT '',
    at      TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  // 2026-12-15: market page, relative performance, results tracker and most-matched, computed by
  // the daily job (market-views.service.ts) so a page view is one row read, not 500k price rows
  `CREATE TABLE IF NOT EXISTS views_cache (
    name       TEXT PRIMARY KEY,
    content    TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  // 2026-12-14: LLM business overview and growth catalysts, one per company (overview.service.ts)
  `CREATE TABLE IF NOT EXISTS company_overviews (
    ticker       TEXT PRIMARY KEY,
    quarter      TEXT NOT NULL,             -- latest transcript quarter it was built from
    content      TEXT NOT NULL,             -- CompanyOverview JSON
    sources      TEXT NOT NULL DEFAULT '[]',
    generated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  // 2026-12-21: earnings-call audio recordings found in daily_filings and their transcription
  // (audio-transcripts.service.ts). One row per announcement; transcript is kept so a quarter whose
  // ingestion failed (e.g. Groq's daily cap) is retried without paying for Whisper again.
  `CREATE TABLE IF NOT EXISTS audio_calls (
    filing_url    TEXT PRIMARY KEY,            -- daily_filings.pdf_url of the announcement
    ticker        TEXT NOT NULL,
    quarter       TEXT NOT NULL DEFAULT '',
    filing_date   TEXT NOT NULL,
    audio_url     TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'failed',   -- done | failed | skipped
    detail        TEXT NOT NULL DEFAULT '',
    tries         INTEGER NOT NULL DEFAULT 0,
    audio_seconds REAL,
    transcript    TEXT,
    attempted_on  TEXT,                        -- IST date of the last download/transcription attempt
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  // 2026-12-20: per-user alert emails (user-alerts.service.ts). Opt-in: email_enabled starts at 0.
  // The user's companies are their user_companies rows. email is the verified Clerk primary address,
  // read when alerts are switched on and cleared when they're off. unsubscribe_token is 32 random bytes (hex), used by the link in
  // every email. Times are datetime('now') strings (UTC).
  `CREATE TABLE IF NOT EXISTS user_alert_prefs (
    clerk_user_id     TEXT PRIMARY KEY,
    email             TEXT NOT NULL DEFAULT '',
    email_enabled     INTEGER NOT NULL DEFAULT 0,
    frequency         TEXT NOT NULL DEFAULT 'daily' CHECK (frequency IN ('daily','weekly')),
    last_sent_at      TEXT,
    unsubscribe_token TEXT NOT NULL UNIQUE,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  // 2026-12-20: credit-rating actions read from credit_rating filings (ratings.service.ts), one row
  // per filing and instrument. '' (not NULL) for unknown ratings/outlook so UNIQUE dedups them.
  `CREATE TABLE IF NOT EXISTS credit_ratings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker      TEXT NOT NULL,
    filing_id   INTEGER NOT NULL,          -- daily_filings.id
    agency      TEXT NOT NULL,             -- CRISIL | ICRA | CARE | India Ratings | Acuité | Brickwork | Infomerics
    instrument  TEXT NOT NULL DEFAULT '',
    action      TEXT NOT NULL,             -- assigned | reaffirmed | upgraded | downgraded | watch_* | withdrawn | outlook_changed
    rating_from TEXT NOT NULL DEFAULT '',
    rating_to   TEXT NOT NULL DEFAULT '',
    outlook     TEXT NOT NULL DEFAULT '',
    direction   INTEGER NOT NULL DEFAULT 0 CHECK (direction IN (-1, 0, 1)),
    rated_at    TEXT NOT NULL,             -- exchange time of the filing
    method      TEXT NOT NULL CHECK (method IN ('rule','model')),
    evidence    TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(filing_id, agency, instrument, rating_to)
  )`,
  // 2026-12-20: guidance, segment figures and KPIs from investor presentations of deep-coverage
  // companies (presentations.service.ts). Guidance: name = metric, value = target, period =
  // timeframe. verified = quote found in the PDF and every figure matched (utils/number-check.ts).
  `CREATE TABLE IF NOT EXISTS presentation_facts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker      TEXT NOT NULL,
    filing_id   INTEGER NOT NULL,          -- daily_filings.id
    quarter     TEXT NOT NULL DEFAULT '',  -- e.g. Q2FY27, when the deck says
    kind        TEXT NOT NULL CHECK (kind IN ('guidance','segment','kpi')),
    name        TEXT NOT NULL,
    value       TEXT NOT NULL DEFAULT '',
    unit        TEXT NOT NULL DEFAULT '',
    period      TEXT NOT NULL DEFAULT '',
    quote       TEXT NOT NULL DEFAULT '',
    page        INTEGER,
    verified    INTEGER NOT NULL DEFAULT 0,
    unverified  TEXT NOT NULL DEFAULT '[]',  -- figures not found in the PDF
    filed_at    TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  // 2026-12-20: related-party transactions and contingent liabilities read from each annual report
  // (annual-report.service.ts), one row per company and fiscal year (end year). rpt / contingent are
  // JSON: basis, unit, PDF pages, items in full rupees with quotes and verified flags.
  `CREATE TABLE IF NOT EXISTS annual_report_facts (
    ticker       TEXT NOT NULL,
    fiscal_year  INTEGER NOT NULL,
    pdf_url      TEXT NOT NULL,
    filed_date   TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL CHECK (status IN ('done','no_notes','failed')),
    note         TEXT NOT NULL DEFAULT '',     -- why a note is missing, or the error
    rpt          TEXT,
    contingent   TEXT,
    chars_sent   INTEGER NOT NULL DEFAULT 0,   -- characters sent to the model
    tries        INTEGER NOT NULL DEFAULT 1,
    extracted_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (ticker, fiscal_year)
  )`,
];

// ── Migrations: add columns to existing tables ───────────────────────────────
// SQLite has no "ADD COLUMN IF NOT EXISTS" — we run each and ignore
// "duplicate column name" errors, which means the column already exists.

const ADD_COLUMNS = [
  `ALTER TABLE quarter_index ADD COLUMN pdf_url     TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE quarter_index ADD COLUMN ingested_at TEXT`,
  `ALTER TABLE companies     ADD COLUMN bse_code    TEXT`,
  `ALTER TABLE query_log     ADD COLUMN rating      INTEGER`,
  `ALTER TABLE daily_filings ADD COLUMN filed_at    TEXT`,
  `ALTER TABLE quarter_index ADD COLUMN transcript_filed_at TEXT`,
  // Older databases created quarter_index with `source TEXT NOT NULL`; registerQuarter writes it.
  `ALTER TABLE quarter_index ADD COLUMN source TEXT NOT NULL DEFAULT ''`,
  // Valuation inputs from the results XBRL (balance sheet only in Q2/Q4 filings)
  `ALTER TABLE quarterly_financials ADD COLUMN shares REAL`,
  `ALTER TABLE quarterly_financials ADD COLUMN debt   REAL`,
  `ALTER TABLE quarterly_financials ADD COLUMN cash   REAL`,
  // 2026-12-14: rest of the balance sheet + year-to-date cash flow, JSON (forensic checks, scans)
  `ALTER TABLE quarterly_financials ADD COLUMN statements TEXT`,
  // 2026-12-15 (coverage plan): tier = listed | covered | deep; watch = sends Telegram alerts.
  // Existing companies get deep + watch (the defaults); new ones are inserted with explicit values.
  `ALTER TABLE companies ADD COLUMN tier  TEXT NOT NULL DEFAULT 'deep'`,
  `ALTER TABLE companies ADD COLUMN watch INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE companies ADD COLUMN exchange TEXT NOT NULL DEFAULT 'NSE'`,
  // when the one-off history (results XBRL, shareholding) was loaded; NULL = still to do
  `ALTER TABLE companies ADD COLUMN backfilled_at TEXT`,
  // last time the deep queue looked for transcripts (companies without any are retried weekly)
  `ALTER TABLE companies ADD COLUMN deep_checked_at TEXT`,
  // first scan / forensic run for the company: its first results are a baseline, not news
  `ALTER TABLE companies ADD COLUMN scanned_at TEXT`,
  `ALTER TABLE companies ADD COLUMN forensic_at TEXT`,
  // transcript quarters whose vectors were removed to stay inside the free Qdrant cluster (8 kept)
  `ALTER TABLE quarter_index ADD COLUMN pruned_at TEXT`,
  // failed history loads; after 3 the company is marked loaded so it stops blocking the queue
  `ALTER TABLE companies ADD COLUMN backfill_tries INTEGER NOT NULL DEFAULT 0`,
  // 2026-12-21: 'audio' = provisional transcript from the call recording, replaced by the written one
  `ALTER TABLE quarter_index ADD COLUMN transcript_kind TEXT NOT NULL DEFAULT 'written'`,
  // 2026-12-20: when a promise was resolved and when a shareholding quarter was first stored, so the
  // user alert emails can tell what is new since the last one. Set by the triggers below.
  `ALTER TABLE guidance_promises ADD COLUMN resolved_at TEXT`,
  `ALTER TABLE shareholding ADD COLUMN created_at TEXT`,
  `ALTER TABLE daily_filings ADD COLUMN extracted_at TEXT`,
];
// 2026-12-20: triggers instead of app code, so the Render server (which resolves promises on
// ingestion) never writes a column that a not-yet-migrated database lacks. Rows from before this
// keep NULL and never count as new. Must run after ADD_COLUMNS.
const CREATE_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS trg_promises_resolved_at
   AFTER UPDATE OF status ON guidance_promises
   WHEN NEW.status <> 'pending' AND NEW.status <> OLD.status
   BEGIN
     UPDATE guidance_promises SET resolved_at = datetime('now') WHERE id = NEW.id;
   END`,
  // Fires on the first insert only: saveShareholding's ON CONFLICT path is an UPDATE.
  `CREATE TRIGGER IF NOT EXISTS trg_shareholding_created_at
   AFTER INSERT ON shareholding
   BEGIN
     UPDATE shareholding SET created_at = datetime('now') WHERE ticker = NEW.ticker AND period_end = NEW.period_end;
   END`,
  // 2026-12-20: when the rating or presentation reader last read this filing's PDF; NULL = not yet
];

// price_reactions was first created with CHECK (event_type IN ('filing','red_flag','signal')).
// SQLite can't drop a CHECK, so rebuild the table once when the old definition is found.
const REBUILD_PRICE_REACTIONS = [
  `CREATE TABLE price_reactions_v2 (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type  TEXT NOT NULL,
    event_id    INTEGER NOT NULL,
    ticker      TEXT NOT NULL,
    event_date  TEXT NOT NULL,
    label       TEXT NOT NULL,
    category    TEXT NOT NULL DEFAULT '',
    base_date   TEXT,
    ret_1d      REAL, ret_5d REAL, ret_20d REAL,
    nifty_1d    REAL, nifty_5d REAL, nifty_20d REAL,
    complete    INTEGER NOT NULL DEFAULT 0,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(event_type, event_id)
  )`,
  `INSERT INTO price_reactions_v2 SELECT id, event_type, event_id, ticker, event_date, label, category, base_date,
     ret_1d, ret_5d, ret_20d, nifty_1d, nifty_5d, nifty_20d, complete, updated_at FROM price_reactions`,
  `DROP TABLE price_reactions`,
  `ALTER TABLE price_reactions_v2 RENAME TO price_reactions`,
];

// ── Indexes ───────────────────────────────────────────────────────────────────

const CREATE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_qi_ticker   ON quarter_index (ticker)`,
  `CREATE INDEX IF NOT EXISTS idx_qi_pending  ON quarter_index (ingested_at) WHERE ingested_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_sent_ticker ON sentiment_scores (ticker, quarter)`,
  `CREATE INDEX IF NOT EXISTS idx_mgmt_ticker ON management_scores (ticker)`,
  `CREATE INDEX IF NOT EXISTS idx_sector_quarter   ON sector_narratives (sector, quarter)`,
  `CREATE INDEX IF NOT EXISTS idx_redflags_ticker  ON red_flags (ticker, quarter)`,
  `CREATE INDEX IF NOT EXISTS idx_redflags_recent  ON red_flags (detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_promises_ticker  ON guidance_promises (ticker, quarter_promised)`,
  `CREATE INDEX IF NOT EXISTS idx_promises_pending ON guidance_promises (status) WHERE status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS idx_daily_filings_ticker_date ON daily_filings (ticker, filing_date)`,
  `CREATE INDEX IF NOT EXISTS idx_daily_filings_date        ON daily_filings (filing_date DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_daily_filings_important   ON daily_filings (is_important, filing_date DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_reactions_ticker   ON price_reactions (ticker, event_date)`,
  `CREATE INDEX IF NOT EXISTS idx_reactions_pending  ON price_reactions (event_type, complete)`,
  `CREATE INDEX IF NOT EXISTS idx_financials_ticker  ON quarterly_financials (ticker, period_end)`,
  `CREATE INDEX IF NOT EXISTS idx_meetings_date      ON board_meetings (meeting_date)`,
  `CREATE INDEX IF NOT EXISTS idx_signals_ticker     ON market_signals (ticker, event_date DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_fda_ticker         ON fda_events (ticker, event_date DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_orders_ticker      ON order_wins (ticker, announced_date DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_prices_date        ON price_history (trade_date)`,
  `CREATE INDEX IF NOT EXISTS idx_scan_history_at    ON scan_history (at)`,
  `CREATE INDEX IF NOT EXISTS idx_financials_period  ON quarterly_financials (period_end)`,
  `CREATE INDEX IF NOT EXISTS idx_audio_calls_day    ON audio_calls (attempted_on)`,
  `CREATE INDEX IF NOT EXISTS idx_ratings_ticker     ON credit_ratings (ticker, rated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_ratings_filing     ON credit_ratings (filing_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pres_facts_ticker  ON presentation_facts (ticker, filing_id)`,
];

// ── Seed companies ────────────────────────────────────────────────────────────

// Single source: src/backend/watchlist.ts. Removing a company there does not
// delete it here; run scripts/update-watchlist.ts for that.
const sql = (s: string) => `'${s.replace(/'/g, "''")}'`;
const SEED_COMPANIES = [
  `INSERT OR IGNORE INTO companies (ticker, name, sector, bse_code) VALUES\n` +
  WATCHLIST.map(c => `    (${sql(c.ticker)}, ${sql(c.name)}, ${sql(c.sector)}, ${sql(c.bseCode)})`).join(',\n'),
];

async function main() {
  if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
    console.error('TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be set in .env.local');
    process.exit(1);
  }

  console.log('Endpoint:', BASE);

  console.log('\nCreating tables...');
  await runPipeline(CREATE_TABLES);
  console.log(`  ✓ ${CREATE_TABLES.length} tables (incl. price_reactions, quarterly_financials, board_meetings, market_signals)`);

  console.log('\nApplying column migrations...');
  // Run one-per-statement so a "duplicate column" on one doesn't abort others
  for (const sql of ADD_COLUMNS) {
    await runPipeline([sql], { ignoreDuplicateColumn: true });
  }
  console.log('  ✓ pdf_url, ingested_at, bse_code, exchange (skipped if already present)');

  const def = await queryRows(`SELECT sql FROM sqlite_master WHERE name = 'price_reactions'`);
  if (/CHECK\s*\(\s*event_type/i.test(String(def[0]?.[0] ?? ''))) {
    console.log('\nRebuilding price_reactions without the old event_type CHECK...');
    await runPipeline(REBUILD_PRICE_REACTIONS);
    console.log('  ✓ rebuilt');
  }

  console.log('\nCreating triggers...');
  await runPipeline(CREATE_TRIGGERS);
  console.log(`  ✓ ${CREATE_TRIGGERS.length} triggers (promise resolved_at, shareholding created_at)`);
  console.log('\nCreating indexes...');
  await runPipeline(CREATE_INDEXES);
  console.log('  ✓ indexes (daily_filings indexes included)');

  console.log('\nSeeding companies...');
  await runPipeline(SEED_COMPANIES);
  console.log(`  ✓ ${WATCHLIST.length} watchlist companies (skipped if already present)`);

  console.log('\nDone. Re-runnable at any time — existing data is never overwritten.');
}

main().catch((e) => { console.error(e.message); process.exit(1); });
