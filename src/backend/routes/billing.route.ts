import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { currentUserId } from '../middleware/auth';
import { billingConfig, billingStatus, createOrder, verifyPayment, BillingError, type HttpFetch } from '../services/billing.service';

// 2026-12-21: Razorpay demo payments (billing.service.ts). All routes need sign-in.
const VerifyBody = z.object({
  razorpay_order_id:   z.string().regex(/^order_[A-Za-z0-9]{6,40}$/),
  razorpay_payment_id: z.string().regex(/^pay_[A-Za-z0-9]{6,40}$/),
  razorpay_signature:  z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export function createBillingRouter(deps: { http?: HttpFetch } = {}): Router {
  const router = Router();
  const userOr401 = (res: Response): string | null => {
    const id = currentUserId(res);
    if (!id) res.status(401).json({ error: 'Sign in required' });
    return id ?? null;
  };
  const fail = (res: Response, err: unknown) => {
    if (err instanceof BillingError) return res.status(err.status).json({ error: err.message });
    console.error('[billing]', err);
    return res.status(500).json({ error: 'Something went wrong' });
  };

  // GET /api/billing/status — Premium state, price, and whether payments are set up
  router.get('/status', async (_req: Request, res: Response) => {
    const id = userOr401(res);
    if (!id) return;
    try { return res.json(await billingStatus(id)); } catch (err) { return fail(res, err); }
  });

  // POST /api/billing/order — a Razorpay order for one Premium period
  router.post('/order', async (_req: Request, res: Response) => {
    const id = userOr401(res);
    if (!id) return;
    const cfg = billingConfig();
    if (!cfg) return res.status(503).json({ error: 'Payments are not configured' });
    try { return res.json(await createOrder(id, cfg, deps.http)); } catch (err) { return fail(res, err); }
  });

  // POST /api/billing/verify — the response Razorpay Checkout handed the browser
  router.post('/verify', async (req: Request, res: Response) => {
    const id = userOr401(res);
    if (!id) return;
    const cfg = billingConfig();
    if (!cfg) return res.status(503).json({ error: 'Payments are not configured' });
    const body = VerifyBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'Invalid payment response' });
    try {
      const r = await verifyPayment(id, {
        orderId: body.data.razorpay_order_id, paymentId: body.data.razorpay_payment_id, signature: body.data.razorpay_signature,
      }, cfg);
      return res.json({ ok: true, ...r });
    } catch (err) { return fail(res, err); }
  });

  return router;
}

export const billingRouter = createBillingRouter();
