import { db, getCompany, getRedFlags, getPromises, getManagementScores, type Company, type RedFlagRow,
  type GuidancePromiseRow, type ManagementScoreRow } from './turso.service';
import { getOverview, type StoredOverview } from './overview.service';
import { listFinancials, type FinancialRow } from './market-store.service';
import { listShareholding, type ShareholdingRow } from './shareholding.service';
import { quarterFromPeriodEnd } from './financials.service';
import { quarterToInt } from '../utils/transcript';

// 2026-12-20: public, indexable company pages (/c/<ticker>), off unless PUBLIC_PAGES=1.
// Data rights for NSE prices are unresolved, so the response is built field by field from an
// allowlist: filings-derived figures (results XBRL, shareholding, filing dates) and our own
// analysis of the earnings call, with short quotes and links to the source files. Nothing
// computed from prices (valuation, P/E, market cap, reactions, moves vs NIFTY, 52-week high,
// moving averages) and never transcript text beyond a short quote. Never spread a DB row here:
// a column added later must not reach the public page by accident.

export const QUOTE_MAX = 300;
const PROMISES_MAX = 40;

export const publicPagesEnabled = () => process.env.PUBLIC_PAGES === '1';

export interface PublicCompanyPage {
  ticker:  string;
  name:    string;
  sector:  string;
  overview: {
    quarter:     string;
    business:    string;
    segments:    Array<{ name: string; detail: string }>;
    catalysts:   Array<{ title: string; detail: string; quote: string; status: string }>;
    risks:       string[];
    unverifiedFigures: string[];   // figures the number check could not find in the sources
    generatedAt: string;
  } | null;
  redFlags: { quarter: string; flags: Array<{ type: string; severity: string; quote: string }> } | null;
  promises: Array<{ quarter: string; category: string; quote: string; status: string }>;
  management: Array<{ quarter: string; composite: number }>;
  financials: Array<{
    quarter: string; periodEnd: string; basis: string; filedAt: string;
    revenue: number | null; ebitda: number | null; pat: number | null; eps: number | null;
  }>;
  shareholding: Array<{
    quarter: string; periodEnd: string;
    promoter: number | null; fii: number | null; dii: number | null; mf: number | null; publicPct: number | null;
  }>;
  sources: Array<{ label: string; url: string }>;
}

export interface PublicPageInput {
  company:      Pick<Company, 'ticker' | 'name' | 'sector'>;
  overview:     StoredOverview | null;
  redFlags:     RedFlagRow[];
  promises:     GuidancePromiseRow[];
  management:   ManagementScoreRow[];
  financials:   FinancialRow[];
  shareholding: ShareholdingRow[];
  transcripts:  Array<{ quarter: string; pdfUrl: string }>;
}

/** Cuts at a word boundary and adds an ellipsis; collapses whitespace. */
export function truncateQuote(s: unknown, max = QUOTE_MAX): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const str = (v: unknown) => (v == null ? '' : String(v));
const numOrNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const httpUrl = (v: unknown) => (/^https?:\/\//i.test(str(v)) ? str(v) : '');
const byQuarter = (a: string, b: string) => quarterToInt(a) - quarterToInt(b);

/** Deep tier with at least one analysed (ingested) call. */
export function isPublicEligible(company: Pick<Company, 'tier'> | null, analysedCalls: number): boolean {
  return !!company && company.tier === 'deep' && analysedCalls > 0;
}

/**
 * The public page, copied field by field from the stored rows. Pure: everything it reads is
 * passed in, so the test can feed rows carrying price-derived fields and check none come out.
 */
export function buildPublicCompanyPage(input: PublicPageInput): PublicCompanyPage {
  const { company, overview } = input;
  const o = overview?.overview;

  const latestFlagQuarter = [...new Set(input.redFlags.map(f => str(f.quarter)))].sort(byQuarter).pop();
  const flags = input.redFlags.filter(f => str(f.quarter) === latestFlagQuarter);

  // Consolidated when filed for that quarter, otherwise standalone (same rule as preferredViews)
  const consolidated = new Set(input.financials.filter(r => r.basis === 'Consolidated').map(r => r.periodEnd));
  const financials = input.financials
    .filter(r => r.basis === 'Consolidated' || !consolidated.has(r.periodEnd))
    .sort((a, b) => str(a.periodEnd).localeCompare(str(b.periodEnd)));

  const sources: PublicCompanyPage['sources'] = [];
  for (const t of [...input.transcripts].sort((a, b) => byQuarter(b.quarter, a.quarter))) {
    const url = httpUrl(t.pdfUrl);
    if (url) sources.push({ label: `${str(t.quarter)} earnings call transcript (PDF)`, url });
  }
  for (const r of [...financials].reverse()) {
    const url = httpUrl(r.sourceUrl);
    if (url) sources.push({ label: `${str(r.quarter)} results filing (${str(r.basis)}, XBRL)`, url });
  }

  return {
    ticker: str(company.ticker),
    name:   str(company.name),
    sector: str(company.sector),
    overview: o ? {
      quarter:   str(overview!.quarter),
      business:  str(o.business),
      segments:  (o.segments ?? []).map(s => ({ name: str(s.name), detail: str(s.detail) })),
      catalysts: (o.catalysts ?? []).filter(c => c.status !== 'dropped')
        .map(c => ({ title: str(c.title), detail: str(c.detail), quote: truncateQuote(c.evidence), status: str(c.status) })),
      risks:     (o.risks ?? []).map(str),
      unverifiedFigures: (o.unverified ?? []).map(str),
      generatedAt: str(overview!.generatedAt),
    } : null,
    redFlags: latestFlagQuarter ? {
      quarter: latestFlagQuarter,
      flags: flags.map(f => ({ type: str(f.flagType), severity: str(f.severity), quote: truncateQuote(f.evidence) })),
    } : null,
    promises: [...input.promises]
      .sort((a, b) => byQuarter(str(b.quarterPromised), str(a.quarterPromised)))
      .slice(0, PROMISES_MAX)
      .map(p => ({ quarter: str(p.quarterPromised), category: str(p.category), quote: truncateQuote(p.verbatimQuote), status: str(p.status) })),
    management: [...input.management]
      .sort((a, b) => byQuarter(str(a.quarter), str(b.quarter)))
      .map(m => ({ quarter: str(m.quarter), composite: Number(m.composite) || 0 })),
    financials: financials.map(r => ({
      quarter: str(r.quarter), periodEnd: str(r.periodEnd), basis: str(r.basis), filedAt: str(r.filedAt).slice(0, 10),
      revenue: numOrNull(r.revenue), ebitda: numOrNull(r.ebitda), pat: numOrNull(r.pat), eps: numOrNull(r.eps),
    })),
    shareholding: [...input.shareholding]
      .sort((a, b) => str(a.periodEnd).localeCompare(str(b.periodEnd)))
      .map(s => ({
        quarter: quarterFromPeriodEnd(str(s.periodEnd)) ?? str(s.periodEnd), periodEnd: str(s.periodEnd),
        promoter: numOrNull(s.promoter), fii: numOrNull(s.fii), dii: numOrNull(s.dii), mf: numOrNull(s.mf),
        publicPct: numOrNull(s.publicPct),
      })),
    sources,
  };
}

// ── Rate limit ────────────────────────────────────────────────────────────────

/**
 * Token bucket per key (client IP): `capacity` requests at once, refilled at `perSecond`.
 * Pure apart from the Map it is given; `now` is passed in so tests control time.
 */
export interface Bucket { tokens: number; at: number }
export function takeToken(buckets: Map<string, Bucket>, key: string, now: number,
  capacity = 60, perSecond = 1): boolean {
  const b = buckets.get(key) ?? { tokens: capacity, at: now };
  b.tokens = Math.min(capacity, b.tokens + ((now - b.at) / 1000) * perSecond);
  b.at = now;
  const ok = b.tokens >= 1;
  if (ok) b.tokens -= 1;
  buckets.set(key, b);
  // Bound memory: forget buckets that have refilled completely (they'd start full anyway)
  if (buckets.size > 10_000) {
    for (const [k, v] of buckets) if (v.tokens + ((now - v.at) / 1000) * perSecond >= capacity) buckets.delete(k);
  }
  return ok;
}

/**
 * The address the nearest proxy saw: the last X-Forwarded-For entry (a client can prepend
 * any values it likes, but not the one the proxy appends), else the socket address.
 */
export function clientKey(forwardedFor: string | string[] | undefined, remoteAddress: string | undefined): string {
  const h = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor ?? '';
  const last = h.split(',').map(s => s.trim()).filter(Boolean).pop();
  return last || remoteAddress || 'unknown';
}

// ── Data access ───────────────────────────────────────────────────────────────

async function analysedTranscripts(ticker: string): Promise<Array<{ quarter: string; pdfUrl: string }>> {
  const { rows } = await db().execute({
    sql: `SELECT quarter, pdf_url FROM quarter_index WHERE ticker = ? AND ingested_at IS NOT NULL AND ingested_at != ''`,
    args: [ticker],
  });
  return rows.map(r => ({ quarter: str(r.quarter), pdfUrl: str(r.pdf_url) }));
}

/** The page for one company, or null when it isn't eligible (not tracked, not deep, no analysed call). */
export async function getPublicCompanyPage(ticker: string): Promise<PublicCompanyPage | null> {
  const [company, transcripts] = await Promise.all([getCompany(ticker), analysedTranscripts(ticker)]);
  if (!company || !isPublicEligible(company, transcripts.length)) return null;
  const [overview, redFlags, promises, management, financials, shareholding] = await Promise.all([
    getOverview(ticker), getRedFlags(ticker), getPromises(ticker), getManagementScores(ticker),
    listFinancials(ticker), listShareholding(ticker),
  ]);
  return buildPublicCompanyPage({ company, overview, redFlags, promises, management, financials, shareholding, transcripts });
}

/** Tickers with a public page (the sitemap). */
export async function listPublicTickers(): Promise<string[]> {
  const { rows } = await db().execute(`
    SELECT c.ticker FROM companies c
    WHERE COALESCE(c.tier, 'deep') = 'deep'
      AND EXISTS (SELECT 1 FROM quarter_index q WHERE q.ticker = c.ticker AND q.ingested_at IS NOT NULL AND q.ingested_at != '')
    ORDER BY c.ticker`);
  return rows.map(r => str(r.ticker));
}
