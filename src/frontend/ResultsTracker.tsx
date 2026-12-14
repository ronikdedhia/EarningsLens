'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { apiFetch } from '@/frontend/api';
import { useCompanies } from './hooks/useCompanyTickers';

// 2026-12-15: every tracked company's results this season in one table (GET /api/views/results,
// built by the 16:00 job): growth on the same basis a year earlier, EBITDA margin change, and the
// stock's move vs NIFTY 50 the session after filing and over 5 sessions.

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

interface Row {
  ticker: string; name: string; sector: string; quarter: string; basis: string; filedAt: string;
  revenue: number | null; revenueYoY: number | null; pat: number | null; patYoY: number | null;
  marginBps: number | null; react1d: number | null; react5d: number | null;
}
type SortKey = 'filedAt' | 'revenueYoY' | 'patYoY' | 'marginBps' | 'react1d' | 'react5d' | 'revenue';

const pct = (v: number | null, d = 0) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`);
const tone = (v: number | null) => (v == null ? 'text-slate-500' : v > 0 ? 'text-emerald-400' : v < 0 ? 'text-rose-400' : 'text-slate-300');
const cr = (v: number | null) => (v == null ? '—' : (v / 1e7).toLocaleString('en-IN', { maximumFractionDigits: 0 }));

export default function ResultsTracker() {
  const companies = useCompanies();
  const watched = useMemo(() => new Set(companies.filter(c => c.watch).map(c => c.ticker)), [companies]);
  const [data, setData] = useState<{ periodEnd: string | null; tracked: number; rows: Row[] } | null>(null);
  const [updated, setUpdated] = useState('');
  const [error, setError] = useState('');
  const [onlyWatched, setOnlyWatched] = useState(false);
  const [sector, setSector] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'filedAt', desc: true });

  useEffect(() => {
    apiFetch(`${API}/api/views/results`).then(async r => {
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      setData(d.content); setUpdated(d.updatedAt);
    }).catch(e => setError(String(e.message ?? e)));
  }, []);

  const rows = useMemo(() => {
    const list = (data?.rows ?? []).filter(r => (!onlyWatched || watched.has(r.ticker)) && (!sector || r.sector === sector)
      && (!q || r.ticker.includes(q.toUpperCase()) || r.name.toLowerCase().includes(q.toLowerCase())));
    const v = (r: Row) => r[sort.key];
    return [...list].sort((a, b) => {
      const x = v(a), y = v(b);
      if (x == null) return 1;
      if (y == null) return -1;
      return (x < y ? -1 : x > y ? 1 : 0) * (sort.desc ? -1 : 1);
    });
  }, [data, onlyWatched, watched, sector, q, sort]);
  const sectors = useMemo(() => [...new Set((data?.rows ?? []).map(r => r.sector))].sort(), [data]);
  const beat = rows.filter(r => (r.patYoY ?? -1) > 0).length;

  const th = (key: SortKey, label: string) => (
    <th className="text-right px-2 py-2 cursor-pointer select-none hover:text-slate-200"
      onClick={() => setSort(s => ({ key, desc: s.key === key ? !s.desc : true }))}>
      {label}{sort.key === key ? (sort.desc ? ' ↓' : ' ↑') : ''}
    </th>
  );

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-bold text-white">Results Tracker</h2>
        <p className="text-xs text-slate-400 mt-0.5">
          {data?.periodEnd ? `Quarter ending ${data.periodEnd}: ${data.rows.length} of ${data.tracked} tracked companies reported` : 'Results season'}
          {rows.length ? ` · profit up for ${beat} of ${rows.length} shown` : ''}{updated ? ` · updated ${updated.slice(0, 16)} UTC` : ''}
        </p>
      </div>
      {error && <p className="text-xs text-rose-400">{error}</p>}
      <div className="flex flex-wrap gap-2 items-center text-xs">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search company"
          className="bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-slate-200 w-48" />
        <select value={sector} onChange={e => setSector(e.target.value)} className="bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-slate-200">
          <option value="">All sectors</option>
          {sectors.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <label className="flex items-center gap-1 text-slate-300">
          <input type="checkbox" checked={onlyWatched} onChange={e => setOnlyWatched(e.target.checked)} /> Watched only
        </label>
      </div>
      <section className="glass rounded-xl p-4 overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-slate-400">
            <tr className="border-b border-slate-700">
              <th className="text-left py-2 pr-3">Company</th>
              {th('filedAt', 'Filed')}
              {th('revenue', 'Revenue ₹Cr')}
              {th('revenueYoY', 'Revenue YoY')}
              {th('patYoY', 'PAT YoY')}
              {th('marginBps', 'EBITDA margin')}
              {th('react1d', 'Next day vs NIFTY')}
              {th('react5d', '5 days vs NIFTY')}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={`${r.ticker}${r.quarter}`} className="border-b border-slate-800">
                <td className="py-1.5 pr-3">
                  <Link href={`/company?ticker=${encodeURIComponent(r.ticker)}`} className="font-semibold text-white hover:underline">{r.ticker}</Link>
                  {watched.has(r.ticker) && <span className="ml-1 text-amber-300">★</span>}
                  <span className="text-slate-500"> {r.sector}</span>
                </td>
                <td className="text-right px-2 text-slate-400">{r.filedAt.slice(0, 10)}</td>
                <td className="text-right px-2 text-slate-300">{cr(r.revenue)}</td>
                <td className={`text-right px-2 ${tone(r.revenueYoY)}`}>{pct(r.revenueYoY)}</td>
                <td className={`text-right px-2 ${tone(r.patYoY)}`}>{pct(r.patYoY)}</td>
                <td className={`text-right px-2 ${tone(r.marginBps)}`}>{r.marginBps == null ? '—' : `${r.marginBps >= 0 ? '+' : ''}${r.marginBps.toFixed(0)} bp`}</td>
                <td className={`text-right px-2 ${tone(r.react1d)}`}>{pct(r.react1d == null ? null : r.react1d * 100, 1)}</td>
                <td className={`text-right px-2 ${tone(r.react5d)}`}>{pct(r.react5d == null ? null : r.react5d * 100, 1)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && !error && <p className="text-xs text-slate-400 py-4">No results for this filter yet.</p>}
        <p className="text-[11px] text-slate-500 mt-3">Growth compares the same quarter a year earlier on the same basis (consolidated when filed). PAT growth is blank when the year-ago quarter was a loss.</p>
      </section>
    </div>
  );
}
