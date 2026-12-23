import axios from 'axios';
import type { DailyBar } from './nse.service';

// NSE's own MCP servers (2026-12-23): official, free, no key. Plain JSON-RPC over HTTPS: one
// `tools/call` POST per request, no session. Checked 2026-12-23:
//   historical  stocks from 2021-12-23, at most 3 months per get_stock_history call
//               indices from 2024-12-23, at most 12 months per get_index_history call
//   live        index quotes refreshed every minute (cm_get_index_quote)
// Errors come back as a normal result with an "error" field, not as JSON-RPC errors.
// Prices only: filings, announcements and the rest are not served, so those stay on nseindia.com.
export const MCP_HISTORY = 'https://mcp.nseindia.in/bhavcopy/cm/mcp';
export const MCP_LIVE = 'https://mcp.nseindia.in/cmmkt/mcp';

export type McpPost = (url: string, body: unknown) => Promise<unknown>;

const defaultPost: McpPost = async (url, body) => {
  const { data } = await axios.post(url, body, {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    timeout: 30_000,
  });
  return data;
};

let rpcId = 0;

/** Calls one tool and returns its parsed JSON payload; throws on any error. */
export async function mcpCall<T = Record<string, unknown>>(url: string, tool: string, args: Record<string, unknown>,
                                                           post: McpPost = defaultPost): Promise<T> {
  const res = await post(url, { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: tool, arguments: args } }) as {
    error?: { message?: string }; result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  };
  if (res?.error) throw new Error(`NSE MCP ${tool}: ${res.error.message ?? 'error'}`);
  const text = res?.result?.content?.find(c => c.type === 'text')?.text;
  if (!text) throw new Error(`NSE MCP ${tool}: empty result`);
  if (res.result?.isError) throw new Error(`NSE MCP ${tool}: ${text.slice(0, 200)}`);
  const payload = JSON.parse(text) as T & { error?: string };
  if (payload?.error) throw new Error(`NSE MCP ${tool}: ${payload.error}`);
  return payload;
}

/** Same series order as parseSecurityHistory: EQ first. */
const SERIES_RANK: Record<string, number> = { EQ: 0, BE: 1, BZ: 2, SM: 3, ST: 4 };

/** get_stock_history rows → one bar per date from the best equity series. Warrants, bonds and other
 *  non-equity series are dropped (asked for HDFC before its merger, the server returned only W3 warrant rows). */
export function parseMcpStockHistory(payload: unknown): DailyBar[] {
  const rows = (payload as { data?: unknown })?.data;
  if (!Array.isArray(rows)) throw new Error('NSE MCP stock history: expected data[]');
  const best = new Map<string, { rank: number; bar: DailyBar }>();
  for (const r of rows as Array<Record<string, unknown>>) {
    const rank = SERIES_RANK[String(r.series)];
    const date = String(r.date ?? '');
    const close = Number(r.close);
    const prevClose = Number(r.prevClose);
    if (rank === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !(close > 0) || !(prevClose > 0)) continue;
    const cur = best.get(date);
    if (!cur || rank < cur.rank) best.set(date, { rank, bar: { date, close, prevClose } });
  }
  return [...best.values()].map(v => v.bar).sort((a, b) => a.date.localeCompare(b.date));
}

export function parseMcpIndexCloses(payload: unknown): Array<{ date: string; close: number }> {
  const rows = (payload as { data?: unknown })?.data;
  if (!Array.isArray(rows)) throw new Error('NSE MCP index history: expected data[]');
  return (rows as Array<Record<string, unknown>>)
    .map(r => ({ date: String(r.date ?? ''), close: Number(r.close) }))
    .filter(b => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && b.close > 0);
}

/** Calls `fetchWindow(endIso)` for windows ending at toIso and stepping back until fromIso is covered.
 *  Each window returns rows for roughly `stepDays` days ending at endIso. */
export async function walkBack<T extends { date: string }>(fromIso: string, toIso: string, stepDays: number,
                                                          fetchWindow: (endIso: string) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  let end = toIso;
  while (end >= fromIso) {
    out.push(...await fetchWindow(end));
    end = addDays(end, -stepDays);
  }
  return out;
}

// One window a little shorter than the server's cap, so consecutive windows overlap instead of leaving a gap.
const STOCK_STEP_DAYS = 85;   // months: 3
const INDEX_STEP_DAYS = 360;  // months: 12

/** exDate → price factor for splits and bonuses (TECHM 1:1 bonus on 2026-11-30 → 0.5). Dividends are 1. */
export function parseAdjustmentFactors(payload: unknown): Map<string, number> {
  const actions = (payload as { actions?: unknown })?.actions;
  if (!Array.isArray(actions)) throw new Error('NSE MCP corporate actions: expected actions[]');
  const out = new Map<string, number>();
  for (const a of actions as Array<Record<string, unknown>>) {
    const f = Number(a.adjustmentFactor);
    const d = String(a.exDate ?? '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && f > 0 && f !== 1) out.set(d, (out.get(d) ?? 1) * f);
  }
  return out;
}

/** The server's prevClose is the raw previous close, NOT adjusted on ex-dates (TECHM 2026-11-30: prevClose
 *  1813.9, close 950.5 after a 1:1 bonus). DailyBar.prevClose must be adjusted, so scale it by the factor. */
export function adjustPrevCloses(bars: DailyBar[], factors: Map<string, number>): DailyBar[] {
  return bars.map(b => factors.has(b.date) ? { ...b, prevClose: b.prevClose * factors.get(b.date)! } : b);
}

/** Daily stock bars from the MCP server, [fromIso, toIso], prevClose adjusted for splits and bonuses. */
export async function mcpStockBars(symbol: string, fromIso: string, toIso: string, post?: McpPost): Promise<DailyBar[]> {
  const bars = await walkBack(fromIso, toIso, STOCK_STEP_DAYS, async end =>
    parseMcpStockHistory(await mcpCall(MCP_HISTORY, 'get_stock_history', { symbol, months: 3, endDate: end }, post)));
  const factors = parseAdjustmentFactors(await mcpCall(MCP_HISTORY, 'get_corporate_actions',
    { symbol, fromDate: fromIso, toDate: toIso }, post));
  return adjustPrevCloses(dedupe(bars).filter(b => b.date >= fromIso && b.date <= toIso), factors);
}

/** Daily index closes from the MCP server, [fromIso, toIso]; the server spells names its own way
 *  ("Nifty 50"), but answers to NSE's upper-case names. */
export async function mcpIndexCloses(indexName: string, fromIso: string, toIso: string,
                                     post?: McpPost): Promise<Array<{ date: string; close: number }>> {
  const closes = await walkBack(fromIso, toIso, INDEX_STEP_DAYS, async end =>
    parseMcpIndexCloses(await mcpCall(MCP_HISTORY, 'get_index_history', { indexName, months: 12, endDate: end }, post)));
  return dedupe(closes).filter(b => b.date >= fromIso && b.date <= toIso);
}

function dedupe<T extends { date: string }>(rows: T[]): T[] {
  return [...new Map(rows.map(r => [r.date, r])).values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** True when bars reach back to within `slackDays` of fromIso (weekends and holidays at the start). */
export function coversStart(bars: Array<{ date: string }>, fromIso: string, slackDays = 7): boolean {
  return bars.length > 0 && bars[0].date <= addDays(fromIso, slackDays);
}

// Same as nse.service's addDays; kept here so the two modules don't import each other.
function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function mcpEnabled(): boolean {
  return process.env.NSE_MCP !== '0';
}
