'use client';

import { useEffect, useState } from 'react';
import { apiFetch } from '@/frontend/api';

// 2026-12-20: email alerts about the user's own companies (backend routes/alerts.route.ts).
// Off until the user switches it on; every email has an unsubscribe link.

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

type Frequency = 'daily' | 'weekly';
interface Prefs { emailEnabled: boolean; frequency: Frequency; email: string | null; lastSentAt: string | null }
interface MyCompany { ticker: string; name: string; sector: string }

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try { return await res.json(); } catch { return {}; }
}

export default function AlertsPanel() {
  const [prefs, setPrefs]         = useState<Prefs | null>(null);
  const [companies, setCompanies] = useState<MyCompany[]>([]);
  const [limit, setLimit]         = useState<number | null>(null);
  const [ticker, setTicker]       = useState('');
  const [busy, setBusy]           = useState(false);
  const [error, setError]         = useState('');

  useEffect(() => {
    (async () => {
      try {
        const [p, w] = await Promise.all([apiFetch(`${API}/api/alerts/prefs`), apiFetch(`${API}/api/alerts/watchlist`)]);
        const [pj, wj] = await Promise.all([readJson(p), readJson(w)]);
        if (!p.ok || !w.ok) { setError(String(pj.error ?? wj.error ?? 'Could not load your alert settings.')); return; }
        setPrefs(pj as unknown as Prefs);
        setCompanies((wj.companies as MyCompany[]) ?? []);
        setLimit((wj.limit as number | null) ?? null);
      } catch {
        setError('Could not reach the server.');
      }
    })();
  }, []);

  async function savePrefs(change: Partial<Pick<Prefs, 'emailEnabled' | 'frequency'>>) {
    setBusy(true); setError('');
    try {
      const res = await apiFetch(`${API}/api/alerts/prefs`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
      });
      const data = await readJson(res);
      if (!res.ok) { setError(String(data.error ?? 'Could not save.')); return; }
      setPrefs(data as unknown as Prefs);
    } catch {
      setError('Could not reach the server.');
    } finally { setBusy(false); }
  }

  async function changeCompanies(method: 'POST' | 'DELETE', t: string) {
    setBusy(true); setError('');
    try {
      const res = method === 'POST'
        ? await apiFetch(`${API}/api/alerts/watchlist`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticker: t }) })
        : await apiFetch(`${API}/api/alerts/watchlist/${encodeURIComponent(t)}`, { method });
      const data = await readJson(res);
      if (!res.ok) { setError(String(data.error ?? 'Could not update your companies.')); return; }
      setCompanies((data.companies as MyCompany[]) ?? []);
      if (method === 'POST') setTicker('');
    } catch {
      setError('Could not reach the server.');
    } finally { setBusy(false); }
  }

  const atLimit = limit != null && companies.length >= limit;

  return (
    <div className="glass rounded-2xl p-6 space-y-5">
      <div>
        <p className="text-xs font-semibold uppercase tracking-widest text-amber-400">Alerts</p>
        <p className="text-xs mt-1" style={{ color: 'rgba(255,255,255,0.3)' }}>
          An email when your companies file results, important filings or shareholding changes, or get new red flags,
          forensic flags or missed promises. Nothing is sent on days with nothing new. Every email has an unsubscribe link.
        </p>
      </div>

      {error && (
        <div className="rounded-xl px-4 py-3 text-sm text-red-300"
          style={{ background: 'rgba(248,113,113,0.08)', border: '1px solid rgba(248,113,113,0.2)' }}>
          {error}
        </div>
      )}

      {!prefs && !error && (
        <p className="text-sm" style={{ color: 'rgba(255,255,255,0.4)' }}>Loading…</p>
      )}

      {prefs && (
        <div className="flex items-center gap-4 flex-wrap">
          <label className="flex items-center gap-2 text-sm cursor-pointer" style={{ color: 'rgba(255,255,255,0.75)' }}>
            <input
              type="checkbox"
              checked={prefs.emailEnabled}
              disabled={busy}
              onChange={e => savePrefs({ emailEnabled: e.target.checked })}
              className="accent-amber-400"
            />
            Email alerts
          </label>
          <select
            value={prefs.frequency}
            disabled={busy}
            onChange={e => savePrefs({ frequency: e.target.value as Frequency })}
            className="glass-input rounded-xl px-3 py-1.5 text-sm focus:outline-none"
          >
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
          </select>
          {prefs.emailEnabled && prefs.email && (
            <span className="text-xs" style={{ color: 'rgba(255,255,255,0.35)' }}>to {prefs.email}</span>
          )}
        </div>
      )}

      {prefs && (
        <div className="space-y-2 pt-3" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
          <p className="text-xs uppercase tracking-widest" style={{ color: 'rgba(255,255,255,0.25)' }}>
            Your companies{limit != null ? ` (${companies.length}/${limit})` : ''}
          </p>
          {!companies.length && (
            <p className="text-xs" style={{ color: 'rgba(255,255,255,0.3)' }}>None yet. Add a company that is already in coverage.</p>
          )}
          {companies.map(c => (
            <div key={c.ticker} className="flex items-center gap-3 px-4 py-2 rounded-xl"
              style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
              <span className="font-mono text-amber-400 text-sm font-semibold w-28 shrink-0">{c.ticker}</span>
              <span className="text-sm flex-1 truncate" style={{ color: 'rgba(255,255,255,0.75)' }}>{c.name}</span>
              <button
                onClick={() => changeCompanies('DELETE', c.ticker)}
                disabled={busy}
                className="text-xs disabled:opacity-40"
                style={{ color: 'rgba(255,255,255,0.35)' }}
              >
                Remove
              </button>
            </div>
          ))}
          <form
            onSubmit={e => { e.preventDefault(); if (ticker.trim()) changeCompanies('POST', ticker.trim().toUpperCase()); }}
            className="flex gap-3 pt-1"
          >
            <input
              value={ticker}
              onChange={e => setTicker(e.target.value)}
              placeholder={atLimit ? 'Free accounts: limit reached' : 'NSE ticker, e.g. SUNPHARMA'}
              disabled={busy || atLimit}
              className="flex-1 glass-input rounded-xl px-4 py-2 text-sm focus:outline-none"
            />
            <button
              type="submit"
              disabled={busy || atLimit || !ticker.trim()}
              className="px-4 py-2 bg-amber-400 text-gray-900 font-semibold text-sm rounded-xl
                         hover:bg-amber-300 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
            >
              Add
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
