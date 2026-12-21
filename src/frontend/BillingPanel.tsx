'use client';
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/frontend/api';

// 2026-12-21: Premium through Razorpay Checkout (demo: one-time payment for a fixed period).
// Data: /api/billing/status, /order, /verify (billing.route.ts).
const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';
const CHECKOUT_JS = 'https://checkout.razorpay.com/v1/checkout.js';

interface Status {
  configured: boolean; testMode: boolean; priceInr: number; days: number;
  premium: boolean; lifetime: boolean; premiumUntil: string | null;
}
interface RazorpayResponse { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }
interface RazorpayInstance { open: () => void; on: (event: string, cb: (r: { error?: { description?: string } }) => void) => void }
declare global { interface Window { Razorpay?: new (options: Record<string, unknown>) => RazorpayInstance } }

function loadCheckout(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = CHECKOUT_JS;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Could not load Razorpay Checkout'));
    document.body.appendChild(s);
  });
}

const ist = (utc: string) => new Date(`${utc.replace(' ', 'T')}Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

export default function BillingPanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await apiFetch(`${API}/api/billing/status`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error ?? 'failed');
      setStatus(d);
    } catch (e) {
      setError(`Could not load your plan: ${(e as Error).message}`);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const upgrade = async () => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await loadCheckout();
      const r = await apiFetch(`${API}/api/billing/order`, { method: 'POST' });
      const order = await r.json();
      if (!r.ok) throw new Error(order.error ?? 'could not start the payment');
      const rzp = new window.Razorpay!({
        key: order.keyId,
        order_id: order.orderId,
        amount: order.amountPaise,
        currency: order.currency,
        name: 'EarningsLens',
        description: `Premium, ${order.days} days${order.testMode ? ' (test mode)' : ''}`,
        theme: { color: '#f59e0b' },
        handler: async (resp: RazorpayResponse) => {
          try {
            const v = await apiFetch(`${API}/api/billing/verify`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(resp),
            });
            const d = await v.json();
            if (!v.ok) throw new Error(d.error ?? 'payment could not be verified');
            setMessage(`Premium is active until ${ist(d.premiumUntil)}.`);
            await load();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        },
        modal: { ondismiss: () => setBusy(false) },
      });
      rzp.on('payment.failed', r2 => { setError(`Payment failed: ${r2.error?.description ?? 'unknown reason'}`); setBusy(false); });
      rzp.open();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <section className="glass rounded-2xl p-6 space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h2 className="text-lg font-semibold text-white">Plan</h2>
        {status?.testMode && (
          <span className="text-[11px] px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
            Test mode: no real money is charged
          </span>
        )}
      </div>
      {!status && !error && <p className="text-sm text-slate-400">Loading…</p>}
      {status && (
        status.premium ? (
          <p className="text-sm text-slate-200">
            <b className="text-emerald-300">Premium</b>
            {status.lifetime ? ' (no end date)' : status.premiumUntil ? ` until ${ist(status.premiumUntil)}` : ''}. No limit on the
            companies you track.
            {!status.lifetime && status.configured && (
              <button onClick={upgrade} disabled={busy}
                className="ml-3 text-amber-300 underline disabled:opacity-40">Add {status.days} more days</button>
            )}
          </p>
        ) : (
          <div className="flex items-center gap-4 flex-wrap">
            <p className="text-sm text-slate-300">Free: up to 2 companies. Premium removes the limit.</p>
            <button onClick={upgrade} disabled={busy || !status.configured}
              className="px-4 py-2 bg-amber-400 text-gray-900 font-semibold text-sm rounded-xl hover:bg-amber-300 disabled:opacity-40">
              {busy ? 'Opening…' : `Upgrade: ₹${status.priceInr} for ${status.days} days`}
            </button>
            {!status.configured && <span className="text-xs text-slate-500">Payments aren&apos;t set up yet.</span>}
          </div>
        )
      )}
      {status?.testMode && status.configured && (
        <p className="text-[11px] text-slate-500">
          Test payment: choose UPI and enter success@razorpay, or use a card from{' '}
          <a href="https://razorpay.com/docs/payments/payments/test-card-details/" target="_blank" rel="noreferrer" className="underline">Razorpay&apos;s test cards</a>.
        </p>
      )}
      {message && <p className="text-sm text-emerald-300">{message}</p>}
      {error && <p className="text-sm text-rose-400">{error}</p>}
    </section>
  );
}
