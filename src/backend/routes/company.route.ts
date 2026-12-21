import { Router, Request, Response } from 'express';
import { getCompany } from '../services/turso.service';
import { forensicChecks, forensicInputFor, listForensicFlags, FORENSIC_CHECKS } from '../services/forensic.service';
import { SCANS, listScanMembers, scanInputFor, evaluateScans } from '../services/scans.service';
import { getOverview, buildOverview } from '../services/overview.service';
import { DailyLimitError } from '../services/llm';
import { readPeers, MIN_PEERS } from '../services/peers.service';
import { listCreditRatings } from '../services/ratings.service';
import { getLatestPresentation } from '../services/presentations.service';
import { reactionLabel } from '../utils/credit-rating';

// 2026-12-14: Company page (overview, growth catalysts, forensic checks, fundamentals, scans)
// 2026-12-20: + credit-rating history and the latest investor presentation's facts
// and the Scans page. All behind sign-in (middleware/auth.ts: not in PUBLIC_GET).

const router = Router();
// Express 4 doesn't catch a rejected async handler: the request would hang instead of failing
const safe = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) =>
  fn(req, res).catch(err => {
    console.error(`[company] ${req.method} ${req.path}:`, String(err).slice(0, 200));
    if (!res.headersSent) res.status(500).json({ error: 'failed to load company data' });
  });
const ticker = (req: Request) => (req.query.ticker as string | undefined)?.trim().toUpperCase() || undefined;

// GET /api/company/profile?ticker=X — everything the Company page shows, computed from stored data
router.get('/profile', safe(async (req: Request, res: Response) => {
  const t = ticker(req);
  if (!t) return res.status(400).json({ error: 'ticker required' });
  const company = await getCompany(t);
  if (!company) return res.status(404).json({ error: `${t} is not tracked` });
  const [fInput, sInput, stored, overview, ratings, presentation] = await Promise.all([
    forensicInputFor(t, company.sector), scanInputFor(t), listForensicFlags(t), getOverview(t),
    listCreditRatings(t).catch(() => []), getLatestPresentation(t).catch(() => null),   // tables absent before db:init
  ]);
  // 2026-12-20: the annual-report figures behind the RPT / contingent-liability checks, latest 2 years
  // (null for lenders and insurers: these checks don't run for them and their reports aren't read)
  const annualReports = fInput.financial ? null : (fInput.annualReports ?? []).slice(0, 2);
  const forensic = forensicChecks(fInput);
  const firstSeen = new Map(stored.map(s => [s.checkId, s.firstSeen]));
  const scans = evaluateScans(t, sInput);
  return res.json({
    company,
    overview,
    metrics: sInput.metrics,
    forensic: {
      flags: forensic.flags.map(f => ({ ...f, label: FORENSIC_CHECKS[f.checkId]?.label ?? f.checkId, firstSeen: firstSeen.get(f.checkId) ?? null })),
      notChecked: forensic.notChecked.map(id => FORENSIC_CHECKS[id]?.label ?? id),
      checks: Object.entries(FORENSIC_CHECKS).map(([id, c]) => ({ id, ...c })),
      annualReports,
    },
    scans: {
      matches: scans.matches.map(m => ({ ...m, label: SCANS.find(s => s.id === m.scan)?.label ?? m.scan })),
      unknown: scans.unknown.length,
    },
    ratings: ratings.map(r => ({ ...r, label: reactionLabel(r.action, r.direction) })),
    presentation,
  });
}));

// GET /api/company/peers?ticker=X — the company's sector peers, built by the 16:00 job (peers.service.ts)
router.get('/peers', safe(async (req: Request, res: Response) => {
  const t = ticker(req);
  if (!t) return res.status(400).json({ error: 'ticker required' });
  const company = await getCompany(t);
  if (!company) return res.status(404).json({ error: `${t} is not tracked` });
  if (!company.sector.trim()) return res.json({ ticker: t, sector: null, peers: null, reason: 'no sector on record' });
  const view = await readPeers(company.sector);
  if (!view) return res.json({ ticker: t, sector: company.sector, peers: null, reason: 'not built yet: the 16:00 job builds it' });
  const enough = view.content.rows.length >= MIN_PEERS;
  return res.json({ ticker: t, sector: company.sector, updatedAt: view.updatedAt, peers: view.content,
    reason: enough ? null : `only ${view.content.rows.length} tracked companies in this sector` });
}));

// GET /api/company/scans — every scan, its rule, and the companies in it at the last daily run
router.get('/scans', safe(async (_req: Request, res: Response) => {
  const members = await listScanMembers();
  return res.json({
    scans: SCANS.map(s => ({ id: s.id, label: s.label, kind: s.kind, rule: s.rule,
      members: members.filter(m => m.scan === s.id).map(m => ({ ticker: m.ticker, detail: m.detail, since: m.since })) })),
  });
}));

// GET /api/company/forensic — stored flags across companies (latest daily run)
router.get('/forensic', safe(async (_req: Request, res: Response) => {
  const flags = await listForensicFlags();
  return res.json({ flags: flags.map(f => ({ ...f, label: FORENSIC_CHECKS[f.checkId]?.label ?? f.checkId })) });
}));

// POST /api/company/overview/refresh { ticker } — rebuild the overview now (Groq: ~5 calls)
router.post('/overview/refresh', safe(async (req: Request, res: Response) => {
  const t = String(req.body?.ticker ?? '').trim().toUpperCase();
  if (!t) return res.status(400).json({ error: 'ticker required' });
  try {
    return res.json(await buildOverview(t));
  } catch (err) {
    if (err instanceof DailyLimitError) return res.status(429).json({ error: `Groq daily limit reached; try again in ${Math.ceil(err.waitSeconds / 60)} min` });
    return res.status(422).json({ error: String((err as Error).message ?? err).slice(0, 200) });
  }
}));

export { router as companyRouter };
