import { db, listCompanies, upsertCompanies, getCompany, addCompany, setTier, setWatch, coverageCounts, type Tier } from './turso.service';
import { equityList, indexMembers } from './market-feeds.service';
import { syncFinancials } from './financials.service';
import { syncShareholding } from './shareholding.service';
import { escapeHtml } from './telegram.service';
import { DailyLimitError } from './llm';
import { istDate, addDays } from './nse.service';

// 2026-12-15 (docs/COVERAGE_PLAN.md): which companies are tracked and at what depth.
//   seedCoverage     adds index members / the whole NSE equity list at a tier (never lowers one)
//   runBackfill      loads each new company's history (results XBRL incl. pre-2025, 8 quarters of
//                    shareholding) within a time budget, deep and covered first; resumable
//   runDeepQueue     ingests the last 4 transcripts for deep companies that have none, a few a day
//   addOrPromote     /add TICKER [tier] in the bot

export const SEED_INDEXES: Record<string, string> = { nifty50: 'nifty50', niftynext50: 'niftynext50', nifty500: 'nifty500' };

/** Adds the members of an NSE index, or every listed equity (index 'all'), at `tier`. */
export async function seedCoverage(index: string, tier: Tier): Promise<{ added: number; total: number }> {
  if (index === 'all') {
    const eq = await equityList();
    const sectors = new Map((await indexMembers('nifty500').catch(() => [])).map(m => [m.symbol, m.industry]));
    const rows = eq.filter(e => ['EQ', 'BE', 'BZ'].includes(e.series))
      .map(e => ({ ticker: e.symbol, name: e.name, sector: sectors.get(e.symbol) || 'Other', tier }));
    return { added: await upsertCompanies(rows), total: rows.length };
  }
  const members = await indexMembers(SEED_INDEXES[index] ?? index);
  const rows = members.map(m => ({ ticker: m.symbol, name: m.name, sector: m.industry || 'Other', tier }));
  return { added: await upsertCompanies(rows), total: rows.length };
}

/** Companies whose history hasn't been loaded yet: deep first, then covered, then listed. */
export async function backfillQueue(): Promise<string[]> {
  const { rows } = await db().execute(`SELECT ticker FROM companies WHERE backfilled_at IS NULL
    ORDER BY CASE tier WHEN 'deep' THEN 0 WHEN 'covered' THEN 1 ELSE 2 END, watch DESC, ticker`);
  return rows.map(r => String(r.ticker));
}

/**
 * Loads history for queued companies until `budgetMinutes` runs out (default 45). Results XBRL
 * from Sep 2023 (valuation and the forensic year-ago checks need it) and 8 quarters of
 * shareholding, both silent (no Telegram). Prices arrive with the next daily run.
 */
export async function runBackfill(budgetMinutes = 45, batch = 10): Promise<{ done: number; remaining: number; failures: string[] }> {
  const deadline = Date.now() + budgetMinutes * 60_000;
  const queue = await backfillQueue();
  const failures: string[] = [];
  let done = 0;
  for (let i = 0; i < queue.length && Date.now() < deadline; i += batch) {
    const tickers = queue.slice(i, i + batch);
    const f = await syncFinancials({ tickers, includeLegacy: true, notifyOlderThanDays: 0 });
    const s = await syncShareholding({ tickers, quarters: 8, announce: false });
    failures.push(...f.failures, ...s.failures);
    const failed = new Set([...f.failures, ...s.failures].map(x => x.split(':')[0].trim().split(' ')[0]));
    const ok = tickers.filter(t => !failed.has(t));
    const bad = tickers.filter(t => failed.has(t));
    if (ok.length) {
      await db().execute({ sql: `UPDATE companies SET backfilled_at = datetime('now') WHERE ticker IN (${ok.map(() => '?').join(',')})`, args: ok });
    }
    if (bad.length) {
      // 2026-12-15: a company that keeps failing (no filings on NSE, delisted) stops blocking the queue
      // after 3 tries: marked loaded with whatever was stored.
      await db().execute({ sql: `UPDATE companies SET backfill_tries = backfill_tries + 1 WHERE ticker IN (${bad.map(() => '?').join(',')})`, args: bad });
      await db().execute({ sql: `UPDATE companies SET backfilled_at = datetime('now') WHERE backfill_tries >= 3 AND backfilled_at IS NULL AND ticker IN (${bad.map(() => '?').join(',')})`, args: bad });
      console.log(`[backfill] failed: ${[...f.failures, ...s.failures].slice(0, 10).join(' | ')}`);
    }
    done += ok.length;
    console.log(`[backfill] ${i + tickers.length}/${queue.length} (${ok.length} ok)`);
  }
  return { done, remaining: (await backfillQueue()).length, failures };
}

/** Deep companies without any ingested transcript, not tried in the last 7 days; watched first. */
export async function deepQueue(today = istDate(new Date())): Promise<string[]> {
  const { rows } = await db().execute({
    sql: `SELECT c.ticker FROM companies c WHERE c.tier = 'deep'
            AND (c.deep_checked_at IS NULL OR c.deep_checked_at < ?)
            AND NOT EXISTS (SELECT 1 FROM quarter_index q WHERE q.ticker = c.ticker AND q.ingested_at IS NOT NULL AND q.ingested_at != '')
          ORDER BY c.watch DESC, c.ticker`,
    args: [addDays(today, -7)],
  });
  return rows.map(r => String(r.ticker));
}

/** Ingests the last 4 transcripts for up to `limit` queued deep companies. Stops at Groq's daily cap. */
export async function runDeepQueue(limit = 1): Promise<{ done: string[]; remaining: number; stoppedByQuota: boolean }> {
  const { discoverAndIngestTicker } = await import('../routes/companies.route');
  const { waitForBackgroundAnalysis } = await import('../graphs/ingest.graph');
  const queue = await deepQueue();
  const done: string[] = [];
  for (const t of queue.slice(0, limit)) {
    await db().execute({ sql: `UPDATE companies SET deep_checked_at = ? WHERE ticker = ?`, args: [istDate(new Date()), t] });
    try {
      const r = await discoverAndIngestTicker(t, 4);
      await waitForBackgroundAnalysis();
      done.push(`${t} (${r.filter(x => x.status.startsWith('ingested')).length}/4)`);
    } catch (err) {
      if (err instanceof DailyLimitError) return { done, remaining: queue.length - done.length, stoppedByQuota: true };
      console.error(`[deep] ${t}:`, String(err).slice(0, 200));
    }
  }
  return { done, remaining: queue.length - done.length, stoppedByQuota: false };
}

/** /add TICKER [tier]: tracks a new company (name from NSE's list) or raises its tier; always watched. */
export async function addOrPromote(ticker: string, tier: Tier = 'deep'): Promise<string> {
  const t = ticker.trim().toUpperCase();
  const cur = await getCompany(t);
  if (cur) {
    const rank = (x: Tier) => ({ listed: 1, covered: 2, deep: 3 })[x];
    if (rank(tier) > rank(cur.tier)) await setTier(t, tier);
    await setWatch(t, true);
    return `${escapeHtml(t)}: ${rank(tier) > rank(cur.tier) ? `${cur.tier} → <b>${tier}</b>` : `already ${cur.tier}`}, watched.`;
  }
  const listed = (await equityList()).find(e => e.symbol === t);
  if (!listed) return `${escapeHtml(t)} isn't on NSE's equity list. Use the exact NSE symbol.`;
  const sectors = new Map((await indexMembers('nifty500').catch(() => [])).map(m => [m.symbol, m.industry]));
  await addCompany(t, listed.name, sectors.get(t) || 'Other', undefined, { tier, watch: true });
  return `Added <b>${escapeHtml(t)}</b> (${escapeHtml(listed.name)}) as ${tier}, watched. History loads in the next backfill run` +
    (tier === 'deep' ? '; transcripts within a few days (deep queue).' : '.');
}

export async function formatCoverage(): Promise<string> {
  const c = await coverageCounts();
  const [{ rows: b }, deep] = await Promise.all([
    db().execute('SELECT COUNT(*) AS n FROM companies WHERE backfilled_at IS NULL'), deepQueue(),
  ]);
  const total = c.tiers.deep + c.tiers.covered + c.tiers.listed;
  return [
    `🗂 <b>Coverage</b>: ${total} companies, ${c.watched} watched`,
    `  deep ${c.tiers.deep} · covered ${c.tiers.covered} · listed ${c.tiers.listed}`,
    `  history still to load: ${Number(b[0]?.n ?? 0)} · deep without transcripts: ${c.deepWithoutTranscripts} (${deep.length} due)`,
  ].join('\n');
}

export async function listTracked(): Promise<number> {
  return (await listCompanies()).length;
}

// ── Transcript storage (phase 5) ──────────────────────────────────────────────

/**
 * Keeps the newest `keep` (8) transcript quarters per company in Qdrant and marks older ones
 * pruned (their promises, red flags and sentiment stay in Turso). Returns quarters pruned.
 */
export async function pruneOldQuarters(keep = Number(process.env.TRANSCRIPT_QUARTERS_KEPT) || 8): Promise<string[]> {
  const { deleteQuarterChunks } = await import('./qdrant.service');
  const { quarterToInt } = await import('../utils/transcript');
  const { rows } = await db().execute(`SELECT ticker, quarter FROM quarter_index
    WHERE ingested_at IS NOT NULL AND ingested_at != '' AND pruned_at IS NULL`);
  const by = new Map<string, string[]>();
  for (const r of rows) (by.get(String(r.ticker)) ?? by.set(String(r.ticker), []).get(String(r.ticker))!).push(String(r.quarter));
  const pruned: string[] = [];
  for (const [ticker, quarters] of by) {
    const old = quarters.sort((a, b) => quarterToInt(b) - quarterToInt(a)).slice(keep);
    for (const q of old) {
      await deleteQuarterChunks(ticker, q);
      await db().execute({ sql: `UPDATE quarter_index SET pruned_at = datetime('now') WHERE ticker = ? AND quarter = ?`, args: [ticker, q] });
      pruned.push(`${ticker} ${q}`);
    }
  }
  return pruned;
}

/** Saturday upkeep: quantize the vectors once, prune old quarters, report the size. */
export async function storageUpkeep(): Promise<string> {
  const { optimizeStorage, collectionStats } = await import('./qdrant.service');
  const q = await optimizeStorage().catch(err => `quantization failed: ${String((err as Error).message ?? err).slice(0, 80)}`);
  const pruned = await pruneOldQuarters();
  const stats = await collectionStats().catch(() => ({ points: null, status: '?' }));
  return `Qdrant: ${stats.points ?? '?'} chunks (${stats.status}); ${q}; ${pruned.length} old quarters pruned`;
}
