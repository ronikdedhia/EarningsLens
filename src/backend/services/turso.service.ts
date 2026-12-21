import { createClient, type Client } from '@libsql/client';
import { provisionalCleanupStatements, type TranscriptKind } from '../utils/audio-call';

let _db: Client | null = null;

export function db(): Client {
  if (!_db) {
    const url = process.env.TURSO_DATABASE_URL!
      .replace(/^libsql:\/\//, 'https://')
      .replace(/^wss?:\/\//, 'https://');
    _db = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });
  }
  return _db;
}

// ── Types ────────────────────────────────────────────────────────────────────

export type Tier = 'listed' | 'covered' | 'deep';
export const TIERS: Tier[] = ['listed', 'covered', 'deep'];

export interface Company {
  ticker: string;
  name: string;
  sector: string;
  bseCode: string | null;
  tier: Tier;          // 2026-12-15 (docs/COVERAGE_PLAN.md): how much runs for this company
  watch: boolean;      // sends Telegram alerts
}

const COMPANY_COLS = 'ticker, name, sector, bse_code AS bseCode, tier, watch';
function toCompany(r: Record<string, unknown>): Company {
  const tier = String(r.tier ?? 'deep') as Tier;
  return { ticker: String(r.ticker), name: String(r.name), sector: String(r.sector ?? ''), bseCode: (r.bseCode as string) ?? null,
    tier: TIERS.includes(tier) ? tier : 'deep', watch: Number(r.watch ?? 1) === 1 };
}

export interface QuarterRow {
  ticker: string;
  quarter: string;
  fiscalYear: number;
  publishedAt: string;
  pdfUrl: string;
  ingestedAt: string | null;
}

export interface QuarterStatus {
  quarter: string;
  fiscalYear: number;
  pdfUrl: string;
  ingestedAt: string | null;
  status: 'ingested' | 'pending' | 'missing';
  fromAudio?: boolean;   // 2026-12-21: provisional transcript from the call recording
}

export interface CompanyStatus extends Company {
  quarters: QuarterStatus[];
}

export interface SentimentRow {
  quarter: string;
  sentiment: string;
  score: number;
}

// ── Companies ────────────────────────────────────────────────────────────────

export async function getCompany(ticker: string): Promise<Company | null> {
  const { rows } = await db().execute({
    sql: `SELECT ${COMPANY_COLS} FROM companies WHERE ticker = ?`,
    args: [ticker],
  });
  return rows.length ? toCompany(rows[0] as unknown as Record<string, unknown>) : null;
}

/** Every tracked company, or only those in `tiers` (e.g. ['deep'] for transcript work). */
export async function listCompanies(tiers?: Tier[]): Promise<Company[]> {
  const { rows } = await db().execute(`SELECT ${COMPANY_COLS} FROM companies ORDER BY ticker`);
  const all = rows.map(r => toCompany(r as unknown as Record<string, unknown>));
  return tiers ? all.filter(c => tiers.includes(c.tier)) : all;
}

/** 2026-12-15: tickers whose first scan / forensic run is still to come (their results are a baseline). */
export async function firstTimeTickers(column: 'scanned_at' | 'forensic_at'): Promise<Set<string>> {
  const { rows } = await db().execute(`SELECT ticker FROM companies WHERE ${column} IS NULL`);
  return new Set(rows.map(r => String(r.ticker)));
}

export async function markChecked(column: 'scanned_at' | 'forensic_at', tickers: string[]): Promise<void> {
  for (let i = 0; i < tickers.length; i += 400) {
    const chunk = tickers.slice(i, i + 400);
    await db().execute({ sql: `UPDATE companies SET ${column} = datetime('now') WHERE ticker IN (${chunk.map(() => '?').join(',')})`, args: chunk });
  }
}

/** Tickers whose Telegram alerts are wanted (companies.watch = 1). */
export async function watchedTickers(): Promise<Set<string>> {
  const { rows } = await db().execute('SELECT ticker FROM companies WHERE watch = 1');
  return new Set(rows.map(r => String(r.ticker)));
}

export async function setWatch(ticker: string, watch: boolean): Promise<boolean> {
  const r = await db().execute({ sql: 'UPDATE companies SET watch = ? WHERE ticker = ?', args: [watch ? 1 : 0, ticker] });
  return (r.rowsAffected ?? 0) > 0;
}

export async function setTier(ticker: string, tier: Tier): Promise<boolean> {
  const r = await db().execute({ sql: 'UPDATE companies SET tier = ? WHERE ticker = ?', args: [tier, ticker] });
  return (r.rowsAffected ?? 0) > 0;
}

/** Adds or updates many companies at once (coverage backfills). Never lowers a tier or clears a watch. */
export async function upsertCompanies(rows: Array<{ ticker: string; name: string; sector: string; tier: Tier }>): Promise<number> {
  const rank = `CASE tier WHEN 'deep' THEN 3 WHEN 'covered' THEN 2 ELSE 1 END`;
  const newRank = (t: Tier) => (t === 'deep' ? 3 : t === 'covered' ? 2 : 1);
  let changed = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const res = await db().batch(rows.slice(i, i + 200).map(c => ({
      sql: `INSERT INTO companies (ticker, name, sector, exchange, tier, watch) VALUES (?, ?, ?, 'NSE', ?, 0)
            ON CONFLICT (ticker) DO UPDATE SET tier = CASE WHEN ${rank} < ? THEN excluded.tier ELSE tier END`,
      args: [c.ticker, c.name, c.sector, c.tier, newRank(c.tier)],
    })), 'write');
    changed += res.reduce((n, r) => n + (r.rowsAffected ?? 0), 0);
  }
  return changed;
}

export async function coverageCounts(): Promise<{ tiers: Record<Tier, number>; watched: number; deepWithoutTranscripts: number }> {
  const [{ rows }, pending] = await Promise.all([
    db().execute('SELECT tier, SUM(watch) AS w, COUNT(*) AS n FROM companies GROUP BY tier'),
    db().execute(`SELECT COUNT(*) AS n FROM companies c WHERE c.tier = 'deep' AND NOT EXISTS
                  (SELECT 1 FROM quarter_index q WHERE q.ticker = c.ticker AND q.ingested_at IS NOT NULL AND q.ingested_at != '')`),
  ]);
  const tiers: Record<Tier, number> = { listed: 0, covered: 0, deep: 0 };
  let watched = 0;
  for (const r of rows) { tiers[String(r.tier) as Tier] = Number(r.n); watched += Number(r.w ?? 0); }
  return { tiers, watched, deepWithoutTranscripts: Number(pending.rows[0]?.n ?? 0) };
}

export async function getBseCode(ticker: string): Promise<string | null> {
  const { rows } = await db().execute({
    sql: 'SELECT bse_code FROM companies WHERE ticker = ?',
    args: [ticker],
  });
  return (rows[0]?.bse_code as string) ?? null;
}

export async function addCompany(ticker: string, name: string, sector: string, bseCode?: string,
                                 opts: { tier?: Tier; watch?: boolean } = {}): Promise<boolean> {
  const result = await db().execute({
    sql: `INSERT INTO companies (ticker, name, sector, bse_code, exchange, tier, watch) VALUES (?, ?, ?, ?, 'NSE', ?, ?)
          ON CONFLICT (ticker) DO NOTHING`,
    args: [ticker, name, sector, bseCode ?? null, opts.tier ?? 'deep', opts.watch === false ? 0 : 1],
  });
  return (result.rowsAffected ?? 0) > 0;
}

export async function setBseCode(ticker: string, code: string): Promise<void> {
  await db().execute({
    sql: 'UPDATE companies SET bse_code = ? WHERE ticker = ?',
    args: [code, ticker],
  });
}

// Returns all companies joined with their quarter rows for the dashboard
export async function listCompaniesWithStatus(): Promise<CompanyStatus[]> {
  const { rows } = await db().execute(`
    SELECT c.ticker, c.name, c.sector, c.bse_code AS bseCode, c.tier, c.watch,
           qi.quarter, qi.fiscal_year AS fiscalYear, qi.pdf_url AS pdfUrl, qi.ingested_at AS ingestedAt,
           qi.transcript_kind AS transcriptKind
    FROM companies c
    LEFT JOIN quarter_index qi ON c.ticker = qi.ticker
    ORDER BY c.ticker, qi.quarter DESC
  `);

  const map = new Map<string, CompanyStatus>();
  for (const row of rows) {
    const ticker = row.ticker as string;
    if (!map.has(ticker)) {
      map.set(ticker, {
        ticker,
        name:     row.name as string,
        sector:   row.sector as string,
        bseCode:  (row.bseCode as string) ?? null,
        tier:     toCompany(row as unknown as Record<string, unknown>).tier,
        watch:    Number(row.watch ?? 1) === 1,
        quarters: [],
      });
    }
    if (row.quarter) {
      const pdfUrl    = (row.pdfUrl as string) ?? '';
      const ingestedAt = (row.ingestedAt as string) ?? null;
      map.get(ticker)!.quarters.push({
        quarter:    row.quarter as string,
        fiscalYear: row.fiscalYear as number,
        pdfUrl,
        ingestedAt,
        status: ingestedAt ? 'ingested' : pdfUrl ? 'pending' : 'missing',
        ...(ingestedAt && row.transcriptKind === 'audio' ? { fromAudio: true } : {}),
      });
    }
  }

  return Array.from(map.values());
}

export async function getSystemStats(): Promise<{
  companies: number; ingested: number; pending: number; sectors: number; aiInsights: number;
}> {
  const [compRes, ingRes, pendRes, sectorRes, insightRes] = await Promise.all([
    db().execute('SELECT COUNT(*) AS n FROM companies'),
    db().execute("SELECT COUNT(*) AS n FROM quarter_index WHERE ingested_at != ''"),
    db().execute("SELECT COUNT(*) AS n FROM quarter_index WHERE pdf_url != '' AND ingested_at = ''"),
    db().execute('SELECT COUNT(DISTINCT sector) AS n FROM companies'),
    db().execute('SELECT COUNT(*) AS n FROM insights'),
  ]);
  return {
    companies:  (compRes.rows[0]?.n    as number) ?? 0,
    ingested:   (ingRes.rows[0]?.n     as number) ?? 0,
    pending:    (pendRes.rows[0]?.n    as number) ?? 0,
    sectors:    (sectorRes.rows[0]?.n  as number) ?? 0,
    aiInsights: (insightRes.rows[0]?.n as number) ?? 0,
  };
}

export async function getTodayQueryCount(): Promise<number> {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const { rows } = await db().execute({
    sql: "SELECT COUNT(*) AS n FROM query_log WHERE created_at >= ?",
    args: [`${today}T00:00:00.000Z`],
  });
  return (rows[0]?.n as number) ?? 0;
}

// ── Quarter index ─────────────────────────────────────────────────────────────

export async function isQuarterIngested(ticker: string, quarter: string): Promise<boolean> {
  const { rows } = await db().execute({
    sql: "SELECT 1 FROM quarter_index WHERE ticker = ? AND quarter = ? AND ingested_at != '' LIMIT 1",
    args: [ticker, quarter],
  });
  return rows.length > 0;
}

export async function getPendingIngestions(): Promise<QuarterRow[]> {
  const { rows } = await db().execute(
    `SELECT ticker, quarter, fiscal_year AS fiscalYear, published_at AS publishedAt,
            pdf_url AS pdfUrl, ingested_at AS ingestedAt
     FROM quarter_index
     WHERE pdf_url != '' AND ingested_at = ''
     ORDER BY ticker, quarter`
  );
  return rows as unknown as QuarterRow[];
}

/**
 * `transcriptFiledAt` is the exchange broadcast time of the transcript
 * ("YYYY-MM-DD HH:MM:SS" IST) when known; price reactions to red flags are
 * measured from it. `publishedAt` stays the approximate results date.
 */
export async function registerQuarter(row: Omit<QuarterRow, 'ingestedAt'> & { transcriptFiledAt?: string }): Promise<void> {
  await db().execute({
    // The production table predates init-db.ts and has `source TEXT NOT NULL`;
    // leaving it out made every discovery insert fail.
    sql: `INSERT INTO quarter_index (ticker, quarter, fiscal_year, published_at, source, pdf_url, ingested_at, transcript_filed_at)
          VALUES (?, ?, ?, ?, ?, ?, '', ?)
          ON CONFLICT (ticker, quarter) DO UPDATE SET
            pdf_url = excluded.pdf_url,
            source  = excluded.source,
            transcript_filed_at = COALESCE(excluded.transcript_filed_at, quarter_index.transcript_filed_at)`,
    args: [row.ticker, row.quarter, row.fiscalYear, row.publishedAt, row.pdfUrl, row.pdfUrl, row.transcriptFiledAt ?? null],
  });
}

export async function markIngested(ticker: string, quarter: string, kind: TranscriptKind = 'written'): Promise<void> {
  await db().execute({
    sql: 'UPDATE quarter_index SET ingested_at = ?, transcript_kind = ? WHERE ticker = ? AND quarter = ?',
    args: [new Date().toISOString(), kind, ticker, quarter],
  });
}

// ── Provisional transcripts from call audio (2026-12-21, utils/audio-call.ts) ──

/** Whether the quarter is ingested and from which kind of transcript; null when there's no row. */
export async function getTranscriptStatus(ticker: string, quarter: string): Promise<{ ingested: boolean; kind: TranscriptKind } | null> {
  const { rows } = await db().execute({
    sql: 'SELECT ingested_at, transcript_kind FROM quarter_index WHERE ticker = ? AND quarter = ?',
    args: [ticker, quarter],
  });
  if (!rows.length) return null;
  return { ingested: !!rows[0].ingested_at, kind: rows[0].transcript_kind === 'audio' ? 'audio' : 'written' };
}

/** Ingested from the official written transcript (a provisional audio one doesn't count). */
export async function hasWrittenTranscript(ticker: string, quarter: string): Promise<boolean> {
  const s = await getTranscriptStatus(ticker, quarter);
  return !!s?.ingested && s.kind === 'written';
}

/**
 * Row for a quarter about to be ingested from audio. pdf_url stays empty so bulk-ingest never tries
 * to read the recording as a PDF; source holds the recording URL. An existing row is left alone.
 */
export async function registerAudioQuarter(row: { ticker: string; quarter: string; fiscalYear: number; publishedAt: string; audioUrl: string }): Promise<void> {
  await db().execute({
    sql: `INSERT INTO quarter_index (ticker, quarter, fiscal_year, published_at, source, pdf_url, ingested_at, transcript_kind)
          VALUES (?, ?, ?, ?, ?, '', '', 'audio')
          ON CONFLICT (ticker, quarter) DO NOTHING`,
    args: [row.ticker, row.quarter, row.fiscalYear, row.publishedAt, row.audioUrl],
  });
}

/** Removes what was derived from a provisional transcript before the official one is ingested. */
export async function clearProvisionalQuarter(ticker: string, quarter: string): Promise<void> {
  await db().batch(provisionalCleanupStatements(ticker, quarter), 'write');
}

/** "TICKER QUARTER" keys of quarters currently ingested from audio (for the "from audio" badge). */
export async function audioQuarterKeys(ticker?: string): Promise<Set<string>> {
  const { rows } = await db().execute({
    sql: `SELECT ticker, quarter FROM quarter_index WHERE transcript_kind = 'audio'
            AND ingested_at IS NOT NULL AND ingested_at != ''${ticker ? ' AND ticker = ?' : ''}`,
    args: ticker ? [ticker] : [],
  });
  return new Set(rows.map(r => `${r.ticker} ${r.quarter}`));
}

// ── Sentiment ────────────────────────────────────────────────────────────────

export async function saveSentimentScore(
  ticker: string, quarter: string, topic: string, label: string, score: number
): Promise<void> {
  await db().execute({
    sql: `INSERT INTO sentiment_scores (ticker, quarter, topic, sentiment_label, sentiment_score)
          VALUES (?, ?, ?, ?, ?)`,
    args: [ticker, quarter, topic, label, score],
  });
}

// ── Query log ────────────────────────────────────────────────────────────────

export async function saveQueryLog(params: {
  query: string;
  answer: string;
  ticker?: string;
  quarters?: string[];
}): Promise<number> {
  const result = await db().execute({
    sql: `INSERT INTO query_log (query, answer, ticker, quarters) VALUES (?, ?, ?, ?)`,
    args: [
      params.query,
      params.answer,
      params.ticker ?? null,
      params.quarters?.length ? JSON.stringify(params.quarters) : null,
    ],
  });
  return Number(result.lastInsertRowid);
}

export async function rateQuery(id: number, rating: 1 | -1): Promise<void> {
  await db().execute({
    sql: 'UPDATE query_log SET rating = ? WHERE id = ?',
    args: [rating, id],
  });
}

export async function getSentimentHistory(ticker: string, topic?: string): Promise<SentimentRow[]> {
  const { rows } = topic
    ? await db().execute({
        sql: `SELECT quarter, sentiment_label AS sentiment, AVG(sentiment_score) AS score
              FROM sentiment_scores WHERE ticker = ? AND topic = ?
              GROUP BY quarter ORDER BY quarter`,
        args: [ticker, topic],
      })
    : await db().execute({
        sql: `SELECT quarter, sentiment_label AS sentiment, AVG(sentiment_score) AS score
              FROM sentiment_scores WHERE ticker = ?
              GROUP BY quarter ORDER BY quarter`,
        args: [ticker],
      });
  return rows as unknown as SentimentRow[];
}

// ── Insights ─────────────────────────────────────────────────────────────────

export interface InsightRow {
  id: number;
  ticker: string;
  title: string;
  content: string;
  generatedAt: string;
}

export async function getInsights(ticker: string): Promise<InsightRow[]> {
  const { rows } = await db().execute({
    sql: 'SELECT id, ticker, title, content, generated_at AS generatedAt FROM insights WHERE ticker = ? ORDER BY id',
    args: [ticker],
  });
  return rows as unknown as InsightRow[];
}

export async function saveInsight(ticker: string, title: string, content: string): Promise<void> {
  await db().execute({
    sql: 'INSERT INTO insights (ticker, title, content) VALUES (?, ?, ?)',
    args: [ticker, title, content],
  });
}

export async function deleteInsights(ticker: string): Promise<void> {
  await db().execute({
    sql: 'DELETE FROM insights WHERE ticker = ?',
    args: [ticker],
  });
}

export async function getQueryLogsForTicker(ticker: string): Promise<Array<{
  id: number; query: string; answer: string; createdAt: string;
}>> {
  const { rows } = await db().execute({
    sql: 'SELECT id, query, answer, created_at AS createdAt FROM query_log WHERE ticker = ? ORDER BY id DESC LIMIT 10',
    args: [ticker],
  });
  return rows as unknown as Array<{ id: number; query: string; answer: string; createdAt: string }>;
}

// ── User / Paywall ────────────────────────────────────────────────────────────

export async function getUserCompanyCount(clerkUserId: string): Promise<number> {
  const { rows } = await db().execute({
    sql: 'SELECT COUNT(*) AS n FROM user_companies WHERE clerk_user_id = ?',
    args: [clerkUserId],
  });
  return (rows[0]?.n as number) ?? 0;
}

/** 2026-12-21: is_premium (set by hand) or paid Premium that hasn't ended (billing.service.ts). */
export async function isUserPremium(clerkUserId: string): Promise<boolean> {
  const { rows } = await db().execute({
    sql: 'SELECT is_premium FROM users WHERE clerk_user_id = ?',
    args: [clerkUserId],
  });
  if (Number(rows[0]?.is_premium ?? 0) === 1) return true;
  const { paidPremiumUntil, sqlTime } = await import('./billing.service');
  const until = await paidPremiumUntil(clerkUserId);
  return !!until && until > sqlTime(new Date());
}

export async function upsertUser(clerkUserId: string): Promise<void> {
  await db().execute({
    sql: `INSERT INTO users (clerk_user_id) VALUES (?) ON CONFLICT (clerk_user_id) DO NOTHING`,
    args: [clerkUserId],
  });
}

export async function trackUserCompany(clerkUserId: string, ticker: string): Promise<void> {
  await upsertUser(clerkUserId);
  await db().execute({
    sql: `INSERT INTO user_companies (clerk_user_id, ticker) VALUES (?, ?) ON CONFLICT DO NOTHING`,
    args: [clerkUserId, ticker],
  });
}
export const FREE_COMPANY_LIMIT = 2;
/**
 * 2026-12-20: the free-tier rule in one place, for Coverage (add-and-discover) and the alerts
 * watchlist. null when the user may track another company, otherwise the 402 response body.
 */
export async function companyLimitError(clerkUserId: string): Promise<null | { error: string; limitReached: true; count: number; limit: number }> {
  const [count, premium] = await Promise.all([getUserCompanyCount(clerkUserId), isUserPremium(clerkUserId)]);
  if (premium || count < FREE_COMPANY_LIMIT) return null;
  return {
    error: `Free accounts can track up to ${FREE_COMPANY_LIMIT} companies. Upgrade to Premium for unlimited coverage.`,
    limitReached: true,
    count,
    limit: FREE_COMPANY_LIMIT,
  };
}
/** 2026-12-20: the user's companies (their alerts watchlist), oldest first. */
export async function listUserCompanies(clerkUserId: string): Promise<Array<{ ticker: string; name: string; sector: string; addedAt: string }>> {
  const { rows } = await db().execute({
    sql: `SELECT uc.ticker, COALESCE(c.name, uc.ticker) AS name, COALESCE(c.sector, '') AS sector, uc.added_at
          FROM user_companies uc LEFT JOIN companies c ON c.ticker = uc.ticker
          WHERE uc.clerk_user_id = ? ORDER BY uc.added_at, uc.ticker`,
    args: [clerkUserId],
  });
  return rows.map(r => ({ ticker: String(r.ticker), name: String(r.name), sector: String(r.sector), addedAt: String(r.added_at) }));
}
export async function untrackUserCompany(clerkUserId: string, ticker: string): Promise<boolean> {
  const res = await db().execute({
    sql: 'DELETE FROM user_companies WHERE clerk_user_id = ? AND ticker = ?',
    args: [clerkUserId, ticker],
  });
  return res.rowsAffected > 0;
}

// ── Management Quality ────────────────────────────────────────────────────────

export interface ManagementScoreRow {
  id: number;
  ticker: string;
  quarter: string;
  confidence: number;
  transparency: number;
  followThrough: number;
  composite: number;
  summary: string;
  hedgeWords: string[];
  prevPromises: string[];
  deliveryNote: string;
  createdAt: string;
}

export async function getIngestedQuarters(ticker: string): Promise<string[]> {
  const { rows } = await db().execute({
    sql: `SELECT quarter FROM quarter_index WHERE ticker = ? AND ingested_at IS NOT NULL AND ingested_at != ''
            AND pruned_at IS NULL ORDER BY quarter`,
    args: [ticker],
  });
  return rows.map(r => r.quarter as string);
}

export async function saveManagementScore(
  row: Omit<ManagementScoreRow, 'id' | 'createdAt'>
): Promise<void> {
  await db().execute({
    sql: `INSERT INTO management_scores
          (ticker, quarter, confidence, transparency, follow_through, composite, summary, hedge_words, prev_promises, delivery_note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (ticker, quarter) DO UPDATE SET
            confidence     = excluded.confidence,
            transparency   = excluded.transparency,
            follow_through = excluded.follow_through,
            composite      = excluded.composite,
            summary        = excluded.summary,
            hedge_words    = excluded.hedge_words,
            prev_promises  = excluded.prev_promises,
            delivery_note  = excluded.delivery_note`,
    args: [
      row.ticker, row.quarter, row.confidence, row.transparency,
      row.followThrough, row.composite, row.summary,
      JSON.stringify(row.hedgeWords),
      JSON.stringify(row.prevPromises),
      row.deliveryNote,
    ],
  });
}

// ── Sector Narratives ─────────────────────────────────────────────────────────

export interface SectorTheme {
  theme: string;
  summary: string;
  companies: string[];
  optimistic: string[];
  cautious: string[];
}

export interface SectorEmergingTopic {
  topic: string;
  companies: string[];
  context: string;
}

export interface SectorNarrativeRow {
  id: number;
  sector: string;
  quarter: string;
  themes: SectorTheme[];
  emerging: SectorEmergingTopic[];
  generatedAt: string;
}

export async function saveSectorNarrative(
  sector: string,
  quarter: string,
  themes: SectorTheme[],
  emerging: SectorEmergingTopic[],
): Promise<void> {
  await db().execute({
    sql: `INSERT INTO sector_narratives (sector, quarter, themes, emerging)
          VALUES (?, ?, ?, ?)
          ON CONFLICT (sector, quarter) DO UPDATE SET
            themes       = excluded.themes,
            emerging     = excluded.emerging,
            generated_at = datetime('now')`,
    args: [sector, quarter, JSON.stringify(themes), JSON.stringify(emerging)],
  });
}

export async function getSectorNarrative(
  sector: string,
  quarter: string,
): Promise<SectorNarrativeRow | null> {
  const { rows } = await db().execute({
    sql: `SELECT id, sector, quarter, themes, emerging, generated_at AS generatedAt
          FROM sector_narratives WHERE sector = ? AND quarter = ?`,
    args: [sector, quarter],
  });
  if (!rows.length) return null;
  const r = rows[0];
  return {
    id:          r.id as number,
    sector:      r.sector as string,
    quarter:     r.quarter as string,
    themes:      JSON.parse((r.themes   as string) || '[]'),
    emerging:    JSON.parse((r.emerging as string) || '[]'),
    generatedAt: r.generatedAt as string,
  };
}

export async function listSectorNarratives(sector: string, limit = 4): Promise<SectorNarrativeRow[]> {
  const { rows } = await db().execute({
    sql: `SELECT id, sector, quarter, themes, emerging, generated_at AS generatedAt
          FROM sector_narratives WHERE sector = ?
          ORDER BY quarter DESC LIMIT ?`,
    args: [sector, limit],
  });
  return rows.map(r => ({
    id:          r.id as number,
    sector:      r.sector as string,
    quarter:     r.quarter as string,
    themes:      JSON.parse((r.themes   as string) || '[]'),
    emerging:    JSON.parse((r.emerging as string) || '[]'),
    generatedAt: r.generatedAt as string,
  }));
}

// ── Red Flag Scanner ──────────────────────────────────────────────────────────

export interface RedFlagRow {
  id: number;
  ticker: string;
  quarter: string;
  flagType: string;
  severity: 'Low' | 'Medium' | 'High';
  evidence: string;
  detectedAt: string;
}

export async function saveRedFlags(rows: Omit<RedFlagRow, 'id' | 'detectedAt'>[]): Promise<void> {
  for (const row of rows) {
    await db().execute({
      sql: `INSERT INTO red_flags (ticker, quarter, flag_type, severity, evidence)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (ticker, quarter, flag_type) DO UPDATE SET
              severity = excluded.severity,
              evidence = excluded.evidence`,
      args: [row.ticker, row.quarter, row.flagType, row.severity, row.evidence],
    });
  }
}

export async function getRedFlags(ticker: string, quarter?: string): Promise<RedFlagRow[]> {
  const { rows } = quarter
    ? await db().execute({
        sql: `SELECT id, ticker, quarter, flag_type AS flagType, severity, evidence, detected_at AS detectedAt
              FROM red_flags WHERE ticker = ? AND quarter = ? ORDER BY severity DESC, id`,
        args: [ticker, quarter],
      })
    : await db().execute({
        sql: `SELECT id, ticker, quarter, flag_type AS flagType, severity, evidence, detected_at AS detectedAt
              FROM red_flags WHERE ticker = ? ORDER BY quarter DESC, severity DESC`,
        args: [ticker],
      });
  return rows as unknown as RedFlagRow[];
}

export async function getRecentRedFlags(days = 7, limit = 50): Promise<RedFlagRow[]> {
  const { rows } = await db().execute({
    sql: `SELECT id, ticker, quarter, flag_type AS flagType, severity, evidence, detected_at AS detectedAt
          FROM red_flags
          WHERE detected_at >= datetime('now', ?)
          ORDER BY detected_at DESC LIMIT ?`,
    args: [`-${days} days`, limit],
  });
  return rows as unknown as RedFlagRow[];
}

// ── Guidance Promise Tracker ──────────────────────────────────────────────────

export interface GuidancePromiseRow {
  id: number;
  ticker: string;
  quarterPromised: string;
  speaker: string;
  category: string;
  verbatimQuote: string;
  timeframe: string;
  confidenceScore: number;
  directLanguage: boolean;
  status: 'pending' | 'delivered' | 'partial' | 'missed';
  resolutionNote: string;
  resolvedInQuarter: string;
  createdAt: string;
}

export async function savePromises(rows: Omit<GuidancePromiseRow, 'id' | 'createdAt'>[]): Promise<void> {
  for (const row of rows) {
    await db().execute({
      sql: `INSERT INTO guidance_promises
            (ticker, quarter_promised, speaker, category, verbatim_quote, timeframe,
             confidence_score, direct_language, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
            ON CONFLICT (ticker, quarter_promised, verbatim_quote) DO NOTHING`,
      args: [
        row.ticker, row.quarterPromised, row.speaker, row.category,
        row.verbatimQuote, row.timeframe, row.confidenceScore,
        row.directLanguage ? 1 : 0,
      ],
    });
  }
}

export async function getPromises(ticker: string, quarter?: string): Promise<GuidancePromiseRow[]> {
  const { rows } = quarter
    ? await db().execute({
        sql: `SELECT id, ticker, quarter_promised AS quarterPromised, speaker, category,
                     verbatim_quote AS verbatimQuote, timeframe, confidence_score AS confidenceScore,
                     direct_language AS directLanguage, status, resolution_note AS resolutionNote,
                     resolved_in_quarter AS resolvedInQuarter, created_at AS createdAt
              FROM guidance_promises WHERE ticker = ? AND quarter_promised = ? ORDER BY id`,
        args: [ticker, quarter],
      })
    : await db().execute({
        sql: `SELECT id, ticker, quarter_promised AS quarterPromised, speaker, category,
                     verbatim_quote AS verbatimQuote, timeframe, confidence_score AS confidenceScore,
                     direct_language AS directLanguage, status, resolution_note AS resolutionNote,
                     resolved_in_quarter AS resolvedInQuarter, created_at AS createdAt
              FROM guidance_promises WHERE ticker = ? ORDER BY quarter_promised DESC, id`,
        args: [ticker],
      });
  return rows.map(r => ({ ...r, directLanguage: r.directLanguage === 1 })) as unknown as GuidancePromiseRow[];
}

export async function getPendingPromises(ticker: string): Promise<GuidancePromiseRow[]> {
  const { rows } = await db().execute({
    sql: `SELECT id, ticker, quarter_promised AS quarterPromised, speaker, category,
                 verbatim_quote AS verbatimQuote, timeframe, confidence_score AS confidenceScore,
                 direct_language AS directLanguage, status, resolution_note AS resolutionNote,
                 resolved_in_quarter AS resolvedInQuarter, created_at AS createdAt
          FROM guidance_promises WHERE ticker = ? AND status = 'pending' ORDER BY quarter_promised, id`,
    args: [ticker],
  });
  return rows.map(r => ({ ...r, directLanguage: r.directLanguage === 1 })) as unknown as GuidancePromiseRow[];
}

export async function updatePromiseStatus(
  id: number,
  status: 'delivered' | 'partial' | 'missed',
  resolutionNote: string,
  resolvedInQuarter: string,
): Promise<void> {
  await db().execute({
    sql: `UPDATE guidance_promises
          SET status = ?, resolution_note = ?, resolved_in_quarter = ?
          WHERE id = ?`,
    args: [status, resolutionNote, resolvedInQuarter, id],
  });
}

export async function getManagementScores(ticker: string): Promise<ManagementScoreRow[]> {
  const { rows } = await db().execute({
    sql: `SELECT id, ticker, quarter, confidence, transparency,
                 follow_through AS followThrough, composite, summary,
                 hedge_words AS hedgeWords, prev_promises AS prevPromises,
                 delivery_note AS deliveryNote, created_at AS createdAt
          FROM management_scores WHERE ticker = ? ORDER BY quarter`,
    args: [ticker],
  });
  return rows.map(r => ({
    ...r,
    followThrough: r.followThrough as number,
    hedgeWords:   JSON.parse((r.hedgeWords  as string) || '[]'),
    prevPromises: JSON.parse((r.prevPromises as string) || '[]'),
  })) as unknown as ManagementScoreRow[];
}

// ── Daily Filings ─────────────────────────────────────────────────────────────

export interface FilingInsights {
  summary:    string;
  keyPoints:  string[];
  sentiment:  'positive' | 'negative' | 'neutral';
  actionable: boolean;
  watchFor:   string;
  unverified?: string[];   // figures not found in the filing text (2026-12-15)
}

export interface DailyFilingRow {
  id:           number;
  ticker:       string;
  filingDate:   string;
  category:     string;      // raw BSE category name
  title:        string;
  pdfUrl:       string;
  textContent:  string;
  importance:   number;      // 1–5
  isImportant:  boolean;
  filingCat:    string;      // normalised: earnings | board | investor_meet | ...
  insights:     FilingInsights | null;
  sentiment:    string;
  filedAt?:     string;      // exchange broadcast time, "YYYY-MM-DD HH:MM:SS" IST
  createdAt:    string;
}

export async function isDailyFilingKnown(pdfUrl: string): Promise<boolean> {
  const { rows } = await db().execute({
    sql:  'SELECT 1 FROM daily_filings WHERE pdf_url = ? LIMIT 1',
    args: [pdfUrl],
  });
  return rows.length > 0;
}

export async function saveDailyFiling(row: Omit<DailyFilingRow, 'id' | 'createdAt'>): Promise<number> {
  const result = await db().execute({
    sql: `INSERT INTO daily_filings
          (ticker, filing_date, category, title, pdf_url, text_content,
           importance, is_important, filing_cat, insights, sentiment, filed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (pdf_url) DO UPDATE SET
            text_content = excluded.text_content,
            importance   = excluded.importance,
            is_important = excluded.is_important,
            insights     = excluded.insights,
            sentiment    = excluded.sentiment,
            filed_at     = COALESCE(excluded.filed_at, daily_filings.filed_at)`,
    args: [
      row.ticker, row.filingDate, row.category, row.title, row.pdfUrl,
      row.textContent, row.importance, row.isImportant ? 1 : 0,
      row.filingCat, JSON.stringify(row.insights ?? null), row.sentiment,
      row.filedAt || null,
    ],
  });
  return Number(result.lastInsertRowid);
}

export async function getDailyFilings(opts: {
  date?:        string;
  ticker?:      string;
  importantOnly?: boolean;
  limit?:       number;
}): Promise<DailyFilingRow[]> {
  const conditions: string[] = [];
  const args: (string | number)[] = [];

  if (opts.date)        { conditions.push('filing_date = ?'); args.push(opts.date); }
  if (opts.ticker)      { conditions.push('ticker = ?');      args.push(opts.ticker.toUpperCase()); }
  if (opts.importantOnly) { conditions.push('is_important = 1'); }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = opts.limit ?? 100;
  args.push(limit);

  const { rows } = await db().execute({
    sql: `SELECT id, ticker, filing_date AS filingDate, category, title, pdf_url AS pdfUrl,
                 text_content AS textContent, importance, is_important AS isImportant,
                 filing_cat AS filingCat, insights, sentiment, created_at AS createdAt
          FROM daily_filings ${where}
          ORDER BY filing_date DESC, importance DESC
          LIMIT ?`,
    args,
  });

  return rows.map(r => ({
    ...r,
    isImportant: r.isImportant === 1,
    insights:    r.insights ? JSON.parse(r.insights as string) : null,
  })) as unknown as DailyFilingRow[];
}

/**
 * 2026-12-14: re-tags stored filings with `tag` (utils/filing-tags.tagFromTitle). saveDailyFiling
 * never updates filing_cat, so filings saved before a new tag existed need this once.
 * Returns the number of rows changed.
 */
export async function retagDailyFilings(tag: (title: string, category: string) => string | null): Promise<number> {
  const { rows } = await db().execute('SELECT id, title, category, filing_cat FROM daily_filings');
  const stmts = rows.flatMap(r => {
    const next = tag(String(r.title ?? ''), String(r.category ?? ''));
    return next && next !== r.filing_cat ? [{ sql: 'UPDATE daily_filings SET filing_cat = ? WHERE id = ?', args: [next, Number(r.id)] }] : [];
  });
  for (let i = 0; i < stmts.length; i += 200) await db().batch(stmts.slice(i, i + 200), 'write');
  return stmts.length;
}

export async function getLatestFilingDate(): Promise<string | null> {
  const { rows } = await db().execute(
    'SELECT MAX(filing_date) AS d FROM daily_filings'
  );
  return (rows[0]?.d as string) ?? null;
}

// ── Newsletter ────────────────────────────────────────────────────────────────

export async function getAllInsights(): Promise<InsightRow[]> {
  const { rows } = await db().execute(
    'SELECT id, ticker, title, content, generated_at AS generatedAt FROM insights ORDER BY ticker, id'
  );
  return rows as unknown as InsightRow[];
}
