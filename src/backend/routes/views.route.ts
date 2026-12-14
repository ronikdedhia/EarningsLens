import { Router, Request, Response } from 'express';
import { readView, type ViewName } from '../services/market-views.service';
import { coverageCounts } from '../services/turso.service';

// 2026-12-15: Market page, Relative Performance, Results Tracker and Most Scan Matched, built by the
// 16:00 job (market-views.service.ts buildViews). Behind sign-in like the other research pages.

const router = Router();

const VIEWS: Record<string, ViewName> = { market: 'market', relative: 'relative', results: 'results', 'most-matched': 'most_matched' };

// GET /api/views/coverage — company counts by tier
router.get('/coverage', (_req: Request, res: Response) => {
  coverageCounts().then(c => res.json(c)).catch(err => res.status(500).json({ error: String(err).slice(0, 120) }));
});

// GET /api/views/:name — market | relative | results | most-matched
router.get('/:name', (req: Request, res: Response) => {
  const name = VIEWS[req.params.name];
  if (!name) return res.status(404).json({ error: 'unknown view' });
  readView(name)
    .then(v => (v ? res.json({ ...v }) : res.status(404).json({ error: 'not built yet: the 16:00 job builds it' })))
    .catch(err => res.status(500).json({ error: String(err).slice(0, 120) }));
});

export { router as viewsRouter };
