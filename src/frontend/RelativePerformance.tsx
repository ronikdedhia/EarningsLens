'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { apiFetch } from '@/frontend/api';

// 2026-12-15: each tracked stock and sector against the Nifty 500 over 1W/1M/3M/6M/1Y
// (GET /api/views/relative, built by the 16:00 job; returns compound NSE's adjusted closes).

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';
const PERIODS = ['1W', '1M', '3M', '6M', '1Y'] as const;
type Period = typeof PERIODS[number];

interface StockRow { ticker: string; name: string; sector: string; tier: string; watch: boolean; ret: Record<Period, number | null>; excess: Record<Period, number | null> }
interface SectorRow { sector: string; stocks: number; ret: Record<Period, number | null>; excess: Record<Period, number | null> }
interface Relative { asOf: string | null; benchmark: string; index: Record<Period, number | null>; stocks: StockRow[]; sectors: SectorRow[] }

const pct = (v: number | null | undefined, d = 1) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`);
const tone = (v: number | null | undefined) => (v == null ? 'text-slate-500' : v > 0 ? 'text-emerald-400' : v < 0 ? 'text-rose-400' : 'text-slate-300');

export default function RelativePerformance() {
  const [data, setData] = useState<Relative | null>(null);
  const [error, setError] = useState('');
  const [view, setView] = useState<'sectors' | 'stocks'>('sectors');
  const [period, setPeriod] = useState<Period>('3M');
  const [sector, setSector] = useState('');
  const [onlyWatched, setOnlyWatched] = useState(false);
  const [q, setQ] = useState('');

  useEffect(() => {
    apiFetch(`${API}/api/views/relative`).then(async r => {
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      setData(d.content);
    }).catch(e => setError(String(e.message ?? e)));
  }, []);

  const stocks = useMemo(() => (data?.stocks ?? [])
    .filter(s => (!sector || s.sector === sector) && (!onlyWatched || s.watch) && (!q || s.ticker.includes(q.toUpperCase()) || s.name.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => (b.excess[period] ?? -9) - (a.excess[period] ?? -9)), [data, sector, onlyWatched, q, period]);
  const sectors = useMemo(() => [...(data?.sectors ?? [])].sort((a, b) => (b.excess[period] ?? -9) - (a.excess[period] ?? -9)), [data, period]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-bold text-white">Relative Performance</h2>
        <p className="text-xs text-slate-400 mt-0.5">
          Return minus the {data?.benchmark ?? 'Nifty 500'} over the same sessions{data?.asOf ? ` · to ${data.asOf}` : ''}
          {data ? ` · ${data.benchmark}: ${PERIODS.map(p => `${p} ${pct(data.index[p])}`).join(', ')}` : ''}
        </p>
      </div>
      {error && <p className="text-xs text-rose-400">{error}</p>}
      <div className="flex flex-wrap gap-2 items-center text-xs">
        {(['sectors', 'stocks'] as const).map(v => (
          <button key={v} onClick={() => setView(v)} className={`px-3 py-1.5 rounded ${view === v ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-slate-200'}`}>
            {v === 'sectors' ? 'Sectors' : 'Stocks'}
          </button>
        ))}
        <span className="text-slate-600">|</span>
        {PERIODS.map(p => (
          <button key={p} onClick={() => setPeriod(p)} className={`px-2 py-1.5 rounded ${period === p ? 'bg-emerald-700/60 text-white' : 'text-slate-400 hover:text-slate-200'}`}>{p}</button>
        ))}
        {view === 'stocks' && (
          <>
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search" className="bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-slate-200 w-36" />
            <select value={sector} onChange={e => setSector(e.target.value)} className="bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-slate-200">
              <option value="">All sectors</option>
              {(data?.sectors ?? []).map(s => <option key={s.sector} value={s.sector}>{s.sector}</option>)}
            </select>
            <label className="flex items-center gap-1 text-slate-300"><input type="checkbox" checked={onlyWatched} onChange={e => setOnlyWatched(e.target.checked)} /> Watched only</label>
          </>
        )}
      </div>
      <section className="glass rounded-xl p-4 overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-slate-400">
            <tr className="border-b border-slate-700">
              <th className="text-left py-2">{view === 'sectors' ? 'Sector' : 'Stock'}</th>
              {PERIODS.map(p => <th key={p} className={`text-right px-2 ${p === period ? 'text-white' : ''}`}>{p} vs index</th>)}
              <th className="text-right px-2">{period} return</th>
            </tr>
          </thead>
          <tbody>
            {view === 'sectors' ? sectors.map(s => (
              <tr key={s.sector} className="border-b border-slate-800 cursor-pointer hover:bg-slate-800/40" onClick={() => { setSector(s.sector); setView('stocks'); }}>
                <td className="py-1.5 text-slate-200">{s.sector} <span className="text-slate-500">({s.stocks})</span></td>
                {PERIODS.map(p => <td key={p} className={`text-right px-2 ${tone(s.excess[p])}`}>{pct(s.excess[p])}</td>)}
                <td className={`text-right px-2 ${tone(s.ret[period])}`}>{pct(s.ret[period])}</td>
              </tr>
            )) : stocks.slice(0, 500).map(s => (
              <tr key={s.ticker} className="border-b border-slate-800">
                <td className="py-1.5">
                  <Link href={`/company?ticker=${encodeURIComponent(s.ticker)}`} className="font-semibold text-white hover:underline">{s.ticker}</Link>
                  {s.watch && <span className="ml-1 text-amber-300">★</span>}<span className="text-slate-500"> {s.sector}</span>
                </td>
                {PERIODS.map(p => <td key={p} className={`text-right px-2 ${tone(s.excess[p])}`}>{pct(s.excess[p])}</td>)}
                <td className={`text-right px-2 ${tone(s.ret[period])}`}>{pct(s.ret[period])}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {view === 'stocks' && stocks.length > 500 && <p className="text-[11px] text-slate-500 mt-2">Showing the first 500 of {stocks.length}; narrow by sector or search.</p>}
        <p className="text-[11px] text-slate-500 mt-2">Sector figures are the equal-weight average of the tracked stocks in it; click a sector to see its stocks.</p>
      </section>
    </div>
  );
}
