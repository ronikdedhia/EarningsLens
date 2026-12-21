import { Router, Request, Response } from 'express';
import { listCompanies, listCompaniesWithStatus, getSystemStats, registerQuarter, getTranscriptStatus, addCompany, getCompany, getUserCompanyCount, isUserPremium, trackUserCompany } from '../services/turso.service';
import { discoverPdfUrl } from '../services/concall-discovery.service';
import { getCompanyInfoFromScreener, searchCompanies } from '../services/screener.service';
import { getLastNQuarters } from '../utils/quarters';
import { sendEmail, discoveryEmail } from '../services/email.service';
import { fetchPdfText } from '../utils/pdf';
import { qstashVerify } from '../middleware/qstash';
import { currentUserId } from '../middleware/auth';
import { enqueueOrRunIngestion } from '../services/ingestion.service';

const router = Router();

type DiscoverResult = { quarter: string; pdfUrl: string | null; status: string };

// Core per-ticker discovery logic — shared by the discover route and refresh-all.
// Ingestion is called in-process; it used to POST to this server over localhost,
// which also needed BACKEND_PORT to match the port Render actually assigned.
export async function discoverAndIngestTicker(ticker: string, n: number): Promise<DiscoverResult[]> {
  const quarters = getLastNQuarters(n);
  const results: DiscoverResult[] = [];

  for (const q of quarters) {
    // 2026-12-21: a quarter ingested from the call audio is provisional: keep looking for the
    // written transcript, which replaces it (ingest graph, utils/audio-call.ts transcriptPlan).
    const stored = await getTranscriptStatus(ticker, q.quarter);
    const fromAudio = !!stored?.ingested && stored.kind === 'audio';
    if (stored?.ingested && !fromAudio) {
      results.push({ quarter: q.quarter, pdfUrl: null, status: 'already_ingested' });
      continue;
    }

    let found: Awaited<ReturnType<typeof discoverPdfUrl>> = null;
    try {
      found = await discoverPdfUrl(ticker, q.quarter);
    } catch (err) {
      results.push({ quarter: q.quarter, pdfUrl: null, status: `error: ${(err as Error).message}` });
      continue;
    }

    if (!found) {
      results.push({ quarter: q.quarter, pdfUrl: null, status: fromAudio ? 'already_ingested (from audio; official transcript not filed yet)' : 'not_found' });
      continue;
    }
    const pdfUrl = found.pdfUrl;
    // The real filing date beats the approximate results date for no-lookahead filtering.
    const publishedAt = found.filedAt ? found.filedAt.slice(0, 10) : q.publishedAt;

    await registerQuarter({
      ticker, quarter: q.quarter, fiscalYear: q.fiscalYear, publishedAt, pdfUrl, transcriptFiledAt: found.filedAt,
    });

    let transcript: string;
    try {
      transcript = await fetchPdfText(pdfUrl);
      if (transcript.trim().length < 200) {
        results.push({ quarter: q.quarter, pdfUrl, status: 'queued (PDF too short — check URL)' });
        continue;
      }
    } catch (err) {
      results.push({ quarter: q.quarter, pdfUrl, status: `queued (download failed: ${(err as Error).message})` });
      continue;
    }

    try {
      const ingest = await enqueueOrRunIngestion({
        ticker, quarter: q.quarter, fiscalYear: q.fiscalYear, publishedAt, source: pdfUrl, transcript,
      });
      if (ingest.skipped) {
        results.push({ quarter: q.quarter, pdfUrl, status: 'already_ingested' });
      } else if (ingest.queued) {
        results.push({ quarter: q.quarter, pdfUrl, status: 'queued (processing in background)' });
      } else {
        results.push({ quarter: q.quarter, pdfUrl, status: `ingested (${ingest.chunks} chunks)` });
      }
    } catch (err) {
      results.push({ quarter: q.quarter, pdfUrl, status: `queued (ingest error: ${(err as Error).message})` });
    }
  }

  return results;
}

// Runs in background — checks every tracked company for new quarters (last 2 only)
export async function runRefreshAll(): Promise<void> {
  // 2026-12-15: transcripts are for deep-coverage companies only (docs/COVERAGE_PLAN.md)
  const companies = await listCompanies(['deep']);
  if (!companies.length) return;

  const newlyIngested: string[] = [];
  const errors: string[] = [];

  for (const company of companies) {
    try {
      // Only check last 2 quarters — historical quarters are seeded at add time
      const results = await discoverAndIngestTicker(company.ticker, 2);
      results
        .filter(r => r.status.startsWith('ingested'))
        .forEach(r => newlyIngested.push(`${company.ticker} ${r.quarter}`));
    } catch (err) {
      errors.push(`${company.ticker}: ${(err as Error).message}`);
    }
  }

  if (errors.length > 0) {
    console.error('[refresh] errors:', errors.slice(0, 10).join('\n'));
  }
}

// GET /api/companies — all companies with per-quarter ingestion status + system stats
// 2026-12-15: deep-coverage companies only (the transcript pages); ?scope=all returns every tracked
// company without quarters (ticker pickers on the Company, Scorecard and Market pages).
router.get('/', async (req: Request, res: Response) => {
  if (req.query.scope === 'all') {
    const companies = await listCompanies();
    return res.json({ companies: companies.map(c => ({ ticker: c.ticker, name: c.name, sector: c.sector, tier: c.tier, watch: c.watch })) });
  }
  const [companies, stats] = await Promise.all([
    listCompaniesWithStatus().then(cs => cs.filter(c => c.tier === 'deep')),
    getSystemStats(),
  ]);
  return res.json({ companies, stats });
});

// GET /api/companies/search?q=... — search Screener.in for matching companies
router.get('/search', async (req: Request, res: Response) => {
  const q = (req.query.q as string ?? '').trim();
  if (!q) return res.json([]);
  try {
    const results = await searchCompanies(q);
    return res.json(results);
  } catch (err) {
    return res.status(502).json({ error: `Company search failed: ${(err as Error).message}` });
  }
});

// POST /api/companies/refresh-all — check all tracked companies for new quarters
// Called weekly by QStash (Friday 12:00 IST) and node-cron fallback.
// Responds 202 immediately and runs in background to avoid QStash timeout.
router.post('/refresh-all', qstashVerify, async (_req: Request, res: Response) => {
  res.status(202).json({ status: 'started', message: 'Refresh running in background' });
  runRefreshAll().catch(err => console.error('[refresh-all] crashed:', err));
});

// GET /api/companies/:ticker — look up company info without creating anything
router.get('/:ticker', async (req: Request, res: Response) => {
  const t = req.params.ticker.toUpperCase();

  const existing = await getCompany(t);
  if (existing) return res.json({ ticker: t, name: existing.name, sector: existing.sector, bseCode: existing.bseCode, exists: true });

  const info = await getCompanyInfoFromScreener(t);
  if (!info) return res.status(404).json({ error: `Could not find company info for "${t}". Check the NSE ticker and try again.` });

  return res.json({ ticker: t, name: info.name, sector: info.sector, bseCode: null, exists: false });
});

// POST /api/companies — register a new company in the DB
router.post('/', async (req: Request, res: Response) => {
  const { ticker, name, sector, bseCode } = req.body as { ticker?: string; name?: string; sector?: string; bseCode?: string };

  if (!ticker?.trim() || !name?.trim() || !sector?.trim()) {
    return res.status(400).json({ error: 'ticker, name, and sector are required' });
  }

  const t = ticker.trim().toUpperCase();
  if (!/^[A-Z0-9&-]{1,20}$/.test(t)) {
    return res.status(400).json({ error: 'Invalid ticker format' });
  }

  const created = await addCompany(t, name.trim(), sector.trim(), bseCode?.trim() || undefined);
  return res.json({ ticker: t, created });
});

const FREE_COMPANY_LIMIT = 2;

// POST /api/companies/add-and-discover — single-step: look up name → create → discover
router.post('/add-and-discover', async (req: Request, res: Response) => {
  const { ticker } = req.body as { ticker?: string };
  // From the verified session token. It used to come from the request body, so
  // leaving it out (or sending someone else's id) skipped the free-tier limit.
  const userId = currentUserId(res);
  if (!ticker?.trim()) return res.status(400).json({ error: 'ticker is required' });

  const t = ticker.trim().toUpperCase();
  if (!/^[A-Z0-9&-]{1,20}$/.test(t)) return res.status(400).json({ error: 'Invalid ticker format' });

  // Per-user company limit for free accounts
  if (userId) {
    const [count, premium] = await Promise.all([
      getUserCompanyCount(userId),
      isUserPremium(userId),
    ]);
    if (!premium && count >= FREE_COMPANY_LIMIT) {
      return res.status(402).json({
        error: `Free accounts can track up to ${FREE_COMPANY_LIMIT} companies. Upgrade to Premium for unlimited coverage.`,
        limitReached: true,
        count,
        limit: FREE_COMPANY_LIMIT,
      });
    }
  }

  // Block if already in DB
  const existing = await getCompany(t);
  if (existing) return res.status(409).json({ error: `${t} is already added`, company: existing });

  // Look up company info from Screener.in
  const info = await getCompanyInfoFromScreener(t);
  const name   = info?.name   ?? t;
  const sector = info?.sector ?? 'Other';

  await addCompany(t, name, sector);

  if (userId) await trackUserCompany(userId, t);

  const results = await discoverAndNotify(t, 4);
  return res.json({ ticker: t, name, sector, results });
});

async function discoverAndNotify(ticker: string, n: number): Promise<DiscoverResult[]> {
  const results = await discoverAndIngestTicker(ticker, n);

  const ingested = results.filter(r => r.status.startsWith('ingested'));
  const queued   = results.filter(r => r.status.startsWith('queued'));

  if (ingested.length > 0 || queued.length > 0) {
    const qList = [...ingested, ...queued].map(r => r.quarter);
    const { subject, html } = discoveryEmail(ticker, ingested.length + queued.length, qList);
    sendEmail(subject, html).catch(() => {});
  }
  return results;
}

// POST /api/companies/:ticker/discover
// Discovers BSE transcript PDFs and immediately ingests them — URLs expire quickly.
router.post('/:ticker/discover', async (req: Request, res: Response) => {
  const ticker = req.params.ticker.toUpperCase();
  const n      = Math.min(parseInt(req.query.quarters as string) || 4, 12);
  const results = await discoverAndNotify(ticker, n);
  return res.json({ ticker, results });
});

export { router as companiesRouter };
