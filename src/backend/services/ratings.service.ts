import { HumanMessage } from '@langchain/core/messages';
import { db, watchedTickers } from './turso.service';
import { escapeHtml } from './telegram.service';
import { fetchPdfText } from '../utils/pdf';
import { chatModel, withLlmSlot, DailyLimitError } from './llm';
import { istDate, addDays } from './nse.service';
import { CreditRatingExtractSchema } from '../schemas';
import {
  parseRatingFiling, acceptModelRatings, ratingChange, ACTION_WORDS,
  type RatingAction, type ModelRating,
} from '../utils/credit-rating';

// 2026-12-20: credit-rating actions from the filings tagged credit_rating (utils/filing-tags.ts).
// The rules in utils/credit-rating.ts read the title and the PDF; the fast model reads only what
// they can't (scanned letters, ratings written without the agency prefix), at most
// RATING_EXTRACT_PER_RUN (20) a run and never for listed-tier companies, and every rating it
// returns must appear verbatim in the PDF. One row per filing and instrument in credit_ratings;
// the daily job runs this right after the filings step, so price reactions and the forensic
// check see today's actions.

export interface RatingFilingInput {
  id:          number;
  ticker:      string;
  title:       string;
  pdfUrl:      string;
  textContent: string;   // stored when the filing was summarised, else ''
  tier:        string;
}

export interface StoredRating extends RatingAction {
  id?:       number;
  ticker:    string;
  filingId?: number;
  ratedAt:   string;     // the filing's exchange time (or date)
  method:    'rule' | 'model';
}

export interface RatingDeps {
  fetchText?: (url: string) => Promise<string>;
  extract?:   (text: string, title: string) => Promise<ModelRating[]>;
}

/** Model calls made so far this run, and the cap. */
export interface ModelBudget { calls: number; cap: number }

async function extractWithModel(text: string, title: string): Promise<ModelRating[]> {
  const model = chatModel('fast', { temperature: 0, maxTokens: 600 }).withStructuredOutput(CreditRatingExtractSchema);
  const r = await withLlmSlot(() => model.invoke([new HumanMessage(
    'This is a credit-rating disclosure an Indian listed company filed with the stock exchange. List every rating action in it.\n' +
    '- agency: CRISIL, ICRA, CARE, India Ratings, Acuite, Brickwork or Infomerics\n' +
    '- instrument: e.g. long-term bank facilities, short-term bank facilities, NCDs, commercial paper, fixed deposits\n' +
    '- action: assigned, reaffirmed, upgraded, downgraded, watch_positive, watch_negative, watch_developing, withdrawn or outlook_changed\n' +
    '- ratingTo / ratingFrom: the rating copied EXACTLY as written in the text (e.g. "CARE AA-", "[ICRA]A1+"); ratingFrom only if a previous rating is given, else null\n' +
    '- outlook: Stable, Positive, Negative, Developing or null\n' +
    '- evidence: the sentence or table row, copied exactly, under 200 characters\n' +
    'Ignore rating-history tables of past years. Return an empty list if the text states no rating.\n\n' +
    `Title: ${title}\n\n${text.slice(0, 6000)}`,
  )]));
  return r.ratings;
}

/**
 * Reads one filing. `done` false means "try again next run": the PDF couldn't be fetched, or the
 * rules found nothing and the model cap for this run is used up.
 * Throws DailyLimitError when Groq's daily cap is reached.
 */
export async function readRatingFiling(f: RatingFilingInput, budget: ModelBudget, deps: RatingDeps = {}):
    Promise<{ actions: RatingAction[]; method: 'rule' | 'model' | null; done: boolean }> {
  let text = f.textContent.length > 200 ? f.textContent : '';
  if (!text) {
    try {
      text = await (deps.fetchText ?? fetchPdfText)(f.pdfUrl);
    } catch {
      const fromTitle = parseRatingFiling(f.title, '');
      return { actions: fromTitle, method: fromTitle.length ? 'rule' : null, done: fromTitle.length > 0 };
    }
  }
  const rules = parseRatingFiling(f.title, text);
  if (rules.length) return { actions: rules, method: 'rule', done: true };
  // Listed tier never reaches the model (docs/COVERAGE_PLAN.md); an empty PDF has nothing to read
  if (f.tier === 'listed' || text.trim().length < 100) return { actions: [], method: null, done: true };
  if (budget.calls >= budget.cap) return { actions: [], method: null, done: false };
  budget.calls++;
  try {
    const raw = await (deps.extract ?? extractWithModel)(text, f.title);
    const actions = acceptModelRatings(raw, text);
    return { actions, method: actions.length ? 'model' : null, done: true };
  } catch (err) {
    if (err instanceof DailyLimitError) throw err;
    // Marked as read anyway: retrying a response that failed validation spends tokens every day
    console.error(`[ratings] ${f.ticker} model read failed:`, String(err).slice(0, 200));
    return { actions: [], method: null, done: true };
  }
}

/** Telegram goes out for these only; a reaffirmation or a new rating isn't news. */
export function alertWorthy(r: Pick<RatingAction, 'action'>): boolean {
  return r.action === 'upgraded' || r.action === 'downgraded' || r.action === 'watch_negative';
}

export function formatRatingMessage(rows: StoredRating[]): string | null {
  if (!rows.length) return null;
  const lines = [`🏦 <b>Credit ratings</b> — ${rows.length} change${rows.length > 1 ? 's' : ''}`];
  for (const r of rows.slice(0, 15)) {
    lines.push(`  ${r.direction > 0 ? '🟢' : '🔴'} <b>${escapeHtml(r.ticker)}</b> ${escapeHtml(r.agency)} ${escapeHtml(ACTION_WORDS[r.action])} ` +
      `${escapeHtml(r.instrument)}: ${escapeHtml(ratingChange(r))}${r.outlook ? ` (${escapeHtml(r.outlook)})` : ''}` +
      `${r.method === 'model' ? ' · AI-read' : ''} <i>${escapeHtml(r.ratedAt.slice(0, 10))}</i>`);
  }
  if (rows.length > 15) lines.push(`  … ${rows.length - 15} more`);
  return lines.join('\n');
}

// ── Store ─────────────────────────────────────────────────────────────────────
async function insertRatings(filingId: number, rows: StoredRating[]): Promise<number> {
  if (!rows.length) return 0;
  const res = await db().batch(rows.map(r => ({
    sql: `INSERT OR IGNORE INTO credit_ratings
            (ticker, filing_id, agency, instrument, action, rating_from, rating_to, outlook, direction, rated_at, method, evidence)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [r.ticker, filingId, r.agency, r.instrument, r.action, r.ratingFrom ?? '', r.ratingTo ?? '', r.outlook ?? '',
      r.direction, r.ratedAt, r.method, r.evidence],
  })), 'write');
  return res.reduce((n, x) => n + (x.rowsAffected ?? 0), 0);
}

export async function listCreditRatings(ticker: string, sinceIso?: string): Promise<StoredRating[]> {
  const { rows } = await db().execute({
    sql: `SELECT * FROM credit_ratings WHERE ticker = ? ${sinceIso ? 'AND rated_at >= ?' : ''} ORDER BY rated_at DESC, id LIMIT 200`,
    args: sinceIso ? [ticker, sinceIso] : [ticker],
  });
  const s = (v: unknown) => (v == null || v === '' ? null : String(v));
  return rows.map(r => ({
    id: Number(r.id), ticker: String(r.ticker), filingId: Number(r.filing_id), agency: String(r.agency) as StoredRating['agency'],
    instrument: String(r.instrument), action: String(r.action) as StoredRating['action'],
    ratingFrom: s(r.rating_from), ratingTo: s(r.rating_to), outlook: s(r.outlook) as StoredRating['outlook'],
    direction: Number(r.direction) as StoredRating['direction'], ratedAt: String(r.rated_at),
    method: String(r.method) as StoredRating['method'], evidence: String(r.evidence ?? ''),
  }));
}

/**
 * Reads the credit-rating filings of the last `sinceDays` not read yet (newest first, at most
 * `limit` PDFs a run) and stores their rating actions. Telegram: upgrades, downgrades and negative
 * watches of watched companies filed in the last 3 days (so a first run over old filings is quiet).
 */
export async function syncCreditRatings(opts: { sinceDays?: number; limit?: number } = {}, deps: RatingDeps = {}):
    Promise<{ read: number; stored: number; modelCalls: number; messages: string[]; stoppedByQuota: boolean }> {
  const today = istDate(new Date());
  const { rows } = await db().execute({
    sql: `SELECT f.id, f.ticker, f.title, f.pdf_url, f.text_content, f.filing_date, f.filed_at, COALESCE(c.tier, 'listed') AS tier
          FROM daily_filings f LEFT JOIN companies c ON c.ticker = f.ticker
          WHERE f.filing_cat = 'credit_rating' AND f.extracted_at IS NULL AND f.filing_date >= ?
          ORDER BY f.filing_date DESC, f.id DESC LIMIT ?`,
    args: [addDays(today, -(opts.sinceDays ?? 30)), opts.limit ?? 100],
  });
  const budget: ModelBudget = { calls: 0, cap: Number(process.env.RATING_EXTRACT_PER_RUN) || 20 };
  const watched = await watchedTickers();
  const alerts: StoredRating[] = [];
  let read = 0, stored = 0, stoppedByQuota = false;
  for (const r of rows) {
    const f: RatingFilingInput = { id: Number(r.id), ticker: String(r.ticker), title: String(r.title ?? ''),
      pdfUrl: String(r.pdf_url ?? ''), textContent: String(r.text_content ?? ''), tier: String(r.tier) };
    let res: Awaited<ReturnType<typeof readRatingFiling>>;
    try {
      res = await readRatingFiling(f, budget, deps);
    } catch (err) {
      if (!(err instanceof DailyLimitError)) throw err;
      stoppedByQuota = true;
      budget.cap = budget.calls;   // rules only for the rest of this run
      res = await readRatingFiling(f, budget, deps);
    }
    const ratedAt = String(r.filed_at || r.filing_date);
    const rowsToStore = res.actions.map(a => ({ ...a, ticker: f.ticker, ratedAt, method: res.method ?? 'rule' as const }));
    stored += await insertRatings(f.id, rowsToStore);
    if (res.done) {
      await db().execute({ sql: `UPDATE daily_filings SET extracted_at = datetime('now') WHERE id = ?`, args: [f.id] });
      read++;
    }
    if (watched.has(f.ticker) && String(r.filing_date) >= addDays(today, -3)) alerts.push(...rowsToStore.filter(alertWorthy));
  }
  const msg = formatRatingMessage(alerts);
  return { read, stored, modelCalls: budget.calls, messages: msg ? [msg] : [], stoppedByQuota };
}
