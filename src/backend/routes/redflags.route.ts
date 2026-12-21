import { Router, Request, Response } from 'express';
import { getRedFlags, getRecentRedFlags, audioQuarterKeys } from '../services/turso.service';
import { scanAndSaveRedFlags } from '../services/redflags.service';

const router = Router();

// GET /api/redflags?ticker=HDFCBANK[&quarter=Q3FY25]
router.get('/', async (req: Request, res: Response) => {
  const { ticker, quarter } = req.query as { ticker?: string; quarter?: string };
  if (!ticker) return res.status(400).json({ error: 'ticker required' });

  const [flags, audio] = await Promise.all([getRedFlags(ticker.toUpperCase(), quarter), audioQuarterKeys(ticker.toUpperCase())]);
  // 2026-12-21: fromAudio = found in the provisional transcript from the call recording
  return res.json({ flags: flags.map(f => ({ ...f, fromAudio: audio.has(`${f.ticker} ${f.quarter}`) })) });
});

// GET /api/redflags/feed?days=7
router.get('/feed', async (req: Request, res: Response) => {
  const days = Math.min(30, Math.max(1, Number(req.query.days ?? 7)));
  const [flags, audio] = await Promise.all([getRecentRedFlags(days, 50), audioQuarterKeys()]);
  return res.json({ flags: flags.map(f => ({ ...f, fromAudio: audio.has(`${f.ticker} ${f.quarter}`) })) });
});

// POST /api/redflags/scan  { ticker, quarter }
router.post('/scan', async (req: Request, res: Response) => {
  const { ticker, quarter } = req.body;
  if (!ticker || !quarter) return res.status(400).json({ error: 'ticker and quarter required' });

  try {
    const flags = await scanAndSaveRedFlags(ticker.toUpperCase(), quarter);
    return res.json({ flags, found: flags.length });
  } catch (err) {
    return res.status(502).json({ error: (err as Error).message });
  }
});

export { router as redflagsRouter };
