import axios from 'axios';
import {
  nseGet, nseArchiveText, nseDate, istNoon, addDays, parseNseAnnouncements, parseInsiderFilings, parseBoardMeetings,
  parseResultFilings, parseNseDateTime, type NseAnnouncement, type NseInsiderFiling, type NseBoardMeeting,
  type NseResultFiling,
} from './nse.service';

// 2026-12-15 (docs/COVERAGE_PLAN.md, phase 2): market-wide NSE feeds. One call per data type per day
// replaces one call per company: announcements, insider (PIT) filings, SAST Reg 29, bulk and block
// deals, board meetings, results filings, shareholding filings and the pledge list all answer
// without a symbol (checked 2026-12-15), and the daily "sec_bhavdata_full" file has every stock's
// prices. Callers keep only the companies they track.

const NSE_ARCHIVES = 'https://nsearchives.nseindia.com';

/** Splits [from, to] into pieces of at most `days` days (NSE caps some date ranges). */
export function datePieces(fromIso: string, toIso: string, days: number): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let a = fromIso; a <= toIso; a = addDays(a, days)) {
    const b = addDays(a, days - 1) < toIso ? addDays(a, days - 1) : toIso;
    out.push([a, b]);
  }
  return out;
}

const range = (fromIso: string, toIso: string) => ({ from_date: nseDate(istNoon(fromIso)), to_date: nseDate(istNoon(toIso)) });
const rowsOf = (d: unknown): Array<Record<string, any>> =>
  Array.isArray(d) ? d : Array.isArray((d as { data?: unknown })?.data) ? (d as { data: Array<Record<string, any>> }).data : [];

export async function marketAnnouncements(fromIso: string, toIso: string): Promise<NseAnnouncement[]> {
  const out: NseAnnouncement[] = [];
  for (const [a, b] of datePieces(fromIso, toIso, 7)) {
    out.push(...parseNseAnnouncements(await nseGet('corporate-announcements', { index: 'equities', ...range(a, b) }), ''));
  }
  return out;
}

export async function marketInsiderFilings(fromIso: string, toIso: string): Promise<NseInsiderFiling[]> {
  const out: NseInsiderFiling[] = [];
  for (const [a, b] of datePieces(fromIso, toIso, 30)) {
    out.push(...parseInsiderFilings(await nseGet('corporates-pit-gg', { index: 'equities', ...range(a, b) })));
  }
  return out;
}

export async function marketSast(fromIso: string, toIso: string): Promise<Array<Record<string, any>>> {
  const out: Array<Record<string, any>> = [];
  for (const [a, b] of datePieces(fromIso, toIso, 30)) {
    out.push(...rowsOf(await nseGet('corporate-sast-reg29', { index: 'equities', ...range(a, b) })));
  }
  return out;
}

export async function marketDeals(kind: 'bulk_deals' | 'block_deals', fromIso: string, toIso: string): Promise<Array<Record<string, any>>> {
  const out: Array<Record<string, any>> = [];
  for (const [a, b] of datePieces(fromIso, toIso, 30)) {
    out.push(...rowsOf(await nseGet('historicalOR/bulk-block-short-deals', {
      optionType: kind, from: nseDate(istNoon(a)), to: nseDate(istNoon(b)),
    })));
  }
  return out;
}

export async function marketBoardMeetings(fromIso: string, toIso: string): Promise<NseBoardMeeting[]> {
  return parseBoardMeetings(await nseGet('corporate-board-meetings', { index: 'equities', ...range(fromIso, toIso) }), '');
}

/** Results filings (Integrated Filing) broadcast in [from, to], every page. */
export async function marketResultFilings(fromIso: string, toIso: string): Promise<NseResultFiling[]> {
  const out: NseResultFiling[] = [];
  const seen = new Set<number>();
  for (const [a, b] of datePieces(fromIso, toIso, 14)) {
    let fetched = 0;
    for (let page = 1; page <= 100; page++) {
      const d = await nseGet<{ data?: unknown; totalCount?: number }>('integrated-filing-results', {
        index: 'equities', type: 'Integrated Filing- Financials', ...range(a, b), page, size: 100,
      });
      const raw = rowsOf(d).length;
      fetched += raw;
      const fresh = parseResultFilings(d).filter(f => !seen.has(f.seqId));
      fresh.forEach(f => seen.add(f.seqId));
      out.push(...fresh);
      if (raw < 100 || fetched >= Number(d?.totalCount ?? 0)) break;
    }
  }
  return out;
}

export interface ShareholdingFiling { symbol: string; date?: string; recordId?: string; xbrl?: string; broadcastDate?: string; submissionDate?: string }

export async function marketShareholdingFilings(fromIso: string, toIso: string): Promise<ShareholdingFiling[]> {
  const out: ShareholdingFiling[] = [];
  for (const [a, b] of datePieces(fromIso, toIso, 31)) {
    out.push(...rowsOf(await nseGet('corporate-share-holdings-master', { index: 'equities', ...range(a, b) }))
      .map(r => ({ ...r, symbol: String(r.symbol ?? '').toUpperCase() }) as ShareholdingFiling));
  }
  return out;
}

/** The pledge list, one row per company. Rows carry the company NAME only (no symbol). */
export async function marketPledges(): Promise<Array<Record<string, string | null>>> {
  return rowsOf(await nseGet('corporate-pledgedata', { index: 'equities' }));
}

// ── Company names and the equity list ─────────────────────────────────────────

/** "20 Microns Limited" / "20 MICRONS LTD." → "20microns": matches the pledge list to EQUITY_L. */
export function normName(name: string): string {
  return name.toLowerCase().replace(/\b(limited|ltd)\b\.?/g, '').replace(/[^a-z0-9]/g, '');
}

export interface ListedEquity { symbol: string; name: string; series: string; listedOn: string; isin: string }

/** Splits one CSV line, honouring double quotes (company names contain commas). */
export function csvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (ch === ',' && !q) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map(s => s.trim());
}

export function parseEquityList(csv: string): ListedEquity[] {
  const [head, ...lines] = csv.split(/\r?\n/).filter(Boolean);
  const cols = csvLine(head).map(c => c.toUpperCase());
  const at = (name: string) => cols.indexOf(name);
  return lines.map(l => csvLine(l)).map(c => ({
    symbol: (c[at('SYMBOL')] ?? '').toUpperCase(), name: c[at('NAME OF COMPANY')] ?? '', series: c[at('SERIES')] ?? '',
    listedOn: parseNseDateTime(c[at('DATE OF LISTING')] ?? '')?.date ?? '', isin: c[at('ISIN NUMBER')] ?? '',
  })).filter(e => e.symbol);
}

async function archiveText(path: string): Promise<string> {
  return nseArchiveText(`${NSE_ARCHIVES}${path}`);
}

/**
 * Every NSE main-board equity (EQ, BE and BZ series; SME stocks aren't in this file).
 * 2026-12-15: EQUITY_L.csv answers 403 to GitHub's runners (Akamai), while the daily price file and
 * the shareholding list don't; on a 403 the list is rebuilt from those two (symbols that traded in
 * the last session, names from the last 120 days of shareholding filings).
 */
export async function equityList(): Promise<ListedEquity[]> {
  try {
    return parseEquityList(await archiveText('/content/equities/EQUITY_L.csv'));
  } catch (err) {
    if (!(axios.isAxiosError(err) && err.response?.status === 403)) throw err;
    return equityListFromFeeds();
  }
}

export async function equityListFromFeeds(today = new Date().toISOString().slice(0, 10)): Promise<ListedEquity[]> {
  let bhav: BhavRow[] | null = null;
  for (let d = today, tries = 0; !bhav && tries < 10; d = addDays(d, -1), tries++) bhav = await fetchBhavcopy(d);
  const names = new Map<string, string>();
  for (const f of await marketShareholdingFilings(addDays(today, -120), today)) {
    const n = String((f as unknown as Record<string, unknown>).name ?? '');
    if (f.symbol && n && !names.has(f.symbol)) names.set(f.symbol, n);
  }
  return equitiesFromFeeds(bhav ?? [], names);
}

/** Pure: one entry per symbol traded in a main-board series, named when a filing gives the name. */
export function equitiesFromFeeds(bhav: BhavRow[], names: Map<string, string>): ListedEquity[] {
  const out = new Map<string, ListedEquity>();
  for (const r of bhav) {
    if (!out.has(r.symbol) || r.series === 'EQ') out.set(r.symbol, { symbol: r.symbol, name: names.get(r.symbol) ?? r.symbol, series: r.series, listedOn: '', isin: '' });
  }
  return [...out.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export interface IndexMember { symbol: string; name: string; industry: string }

/** Index constituents with NSE's industry ("nifty500", "nifty50", "niftynext50", …). */
export async function indexMembers(index: string): Promise<IndexMember[]> {
  const [head, ...lines] = (await archiveText(`/content/indices/ind_${index}list.csv`)).split(/\r?\n/).filter(Boolean);
  const cols = csvLine(head).map(c => c.toUpperCase());
  return lines.map(csvLine).map(c => ({
    symbol: (c[cols.indexOf('SYMBOL')] ?? '').toUpperCase(), name: c[cols.indexOf('COMPANY NAME')] ?? '', industry: c[cols.indexOf('INDUSTRY')] ?? '',
  })).filter(m => m.symbol);
}

// ── Daily prices for every stock (one file per session) ───────────────────────

export interface BhavRow { symbol: string; series: string; date: string; prevClose: number; open: number; high: number; low: number; close: number; volume: number; turnoverLacs: number; deliveryPct: number | null }

const BHAV_SERIES = new Set(['EQ', 'BE', 'BZ']);

/** sec_bhavdata_full: one row per symbol and series; only main-board equity series are kept. */
export function parseBhavcopy(csv: string): BhavRow[] {
  const [head, ...lines] = csv.split(/\r?\n/).filter(Boolean);
  if (!head) return [];
  const cols = head.split(',').map(c => c.trim().toUpperCase());
  const at = (n: string) => cols.indexOf(n);
  const num = (v: string | undefined) => { const n = Number((v ?? '').trim()); return Number.isFinite(n) ? n : NaN; };
  const out: BhavRow[] = [];
  for (const line of lines) {
    const c = line.split(',').map(x => x.trim());
    const series = c[at('SERIES')] ?? '';
    if (!BHAV_SERIES.has(series)) continue;
    const close = num(c[at('CLOSE_PRICE')]), prevClose = num(c[at('PREV_CLOSE')]);
    if (!(close > 0) || !(prevClose > 0)) continue;
    const deliv = num(c[at('DELIV_PER')]);
    out.push({
      symbol: (c[at('SYMBOL')] ?? '').toUpperCase(), series, date: parseNseDateTime(c[at('DATE1')] ?? '')?.date ?? '',
      prevClose, open: num(c[at('OPEN_PRICE')]), high: num(c[at('HIGH_PRICE')]), low: num(c[at('LOW_PRICE')]), close,
      volume: num(c[at('TTL_TRD_QNTY')]), turnoverLacs: num(c[at('TURNOVER_LACS')]), deliveryPct: Number.isFinite(deliv) ? deliv : null,
    });
  }
  return out.filter(r => r.symbol && r.date);
}

/** The session's file, or null on a holiday / before NSE posts it (HTTP 404). */
export async function fetchBhavcopy(iso: string): Promise<BhavRow[] | null> {
  const [y, m, d] = iso.split('-');
  try {
    return parseBhavcopy(await archiveText(`/products/content/sec_bhavdata_full_${d}${m}${y}.csv`));
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 404) return null;
    throw err;
  }
}
