import { Router, Request, Response } from 'express';
import { getPromises, audioQuarterKeys } from '../services/turso.service';
import { extractPromisesForQuarter, resolvePromisesForQuarter } from '../services/promises.service';

const router = Router();

// GET /api/promises?ticker=HDFCBANK[&quarter=Q3FY25]
router.get('/', async (req: Request, res: Response) => {
  const { ticker, quarter } = req.query as { ticker?: string; quarter?: string };
  if (!ticker) return res.status(400).json({ error: 'ticker required' });

  const [rows, audio] = await Promise.all([getPromises(ticker.toUpperCase(), quarter), audioQuarterKeys(ticker.toUpperCase())]);
  // 2026-12-21: fromAudio = made in a call known so far only from its audio recording
  return res.json({ promises: rows.map(p => ({ ...p, fromAudio: audio.has(`${p.ticker} ${p.quarterPromised}`) })) });
});

// POST /api/promises/extract  { ticker, quarter }
router.post('/extract', async (req: Request, res: Response) => {
  const { ticker, quarter } = req.body;
  if (!ticker || !quarter) return res.status(400).json({ error: 'ticker and quarter required' });

  try {
    const promises = await extractPromisesForQuarter(ticker.toUpperCase(), quarter);
    return res.json({ promises, extracted: promises.length });
  } catch (err) {
    return res.status(502).json({ error: (err as Error).message });
  }
});

// POST /api/promises/resolve  { ticker, quarter }  — check pending promises against new quarter
router.post('/resolve', async (req: Request, res: Response) => {
  const { ticker, quarter } = req.body;
  if (!ticker || !quarter) return res.status(400).json({ error: 'ticker and quarter required' });

  try {
    const { resolved } = await resolvePromisesForQuarter(ticker.toUpperCase(), quarter);
    return res.json({ resolved });
  } catch (err) {
    return res.status(502).json({ error: (err as Error).message });
  }
});

export { router as promisesRouter };
