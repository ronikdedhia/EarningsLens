'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { apiFetch } from '@/frontend/api';

// 2026-12-15: the day across every tracked company (GET /api/views/market, built by the 16:00 job
// from NSE's daily price file): indices, breadth, sector moves, gainers and losers, 52-week highs and lows.

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

interface Mover { ticker: string; name: string; sector: string; close: number; change: number }
interface Market {
  asOf: string | null; covered: number;
  breadth: { advances: number; declines: number; unchanged: number; highs: number; lows: number };
  gainers: Mover[]; losers: Mover[]; highs: Mover[]; lows: Mover[];
  sectors: Array<{ sector: string; stocks: number; change: number; up: number }>;
  indices: Array<{ name: string; close: number | null; day: number | null; week: number | null; year: number | null }>;
}

const pct = (v: number | null | undefined, d = 1) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`);
const tone = (v: number | null | undefined) => (v == null ? 'text-slate-500' : v > 0 ? 'text-emerald-400' : v < 0 ? 'text-rose-400' : 'text-slate-300');
const name = (t: string) => <Link href={`/company?ticker=${encodeURIComponent(t)}`} className="font-semibold text-white hover:underline">{t}</Link>;

function MoverList({ title, rows }: { title: string; rows: Mover[] }) {
  return (
    <section className="glass rounded-xl p-4">
      <h3 className="text-sm font-semibold text-white mb-2">{title}</h3>
      {rows.length ? (
        <table className="w-full text-xs"><tbody>
          {rows.map(m => (
            <tr key={m.ticker} className="border-b border-slate-800">
              <td className="py-1">{name(m.ticker)} <span className="text-slate-500">{m.sector}</span></td>
              <td className="text-right text-slate-300">₹{m.close.toLocaleString('en-IN', { maximumFractionDigits: 1 })}</td>
              <td className={`text-right w-16 ${tone(m.change)}`}>{pct(m.change)}</td>
            </tr>
          ))}
        </tbody></table>
      ) : <p className="text-xs text-slate-500">None.</p>}
    </section>
  );
}

export default function MarketPage() {
  const [m, setM] = useState<Market | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    apiFetch(`${API}/api/views/market`).then(async r => {
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      setM(d.content);
    }).catch(e => setError(String(e.message ?? e)));
  }, []);
  const b = m?.breadth;
  const total = b ? b.advances + b.declines + b.unchanged : 0;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-bold text-white">Market</h2>
        <p className="text-xs text-slate-400 mt-0.5">{m?.asOf ? `Session ${m.asOf} · ${m.covered} tracked stocks traded` : 'The last session across tracked companies'}</p>
      </div>
      {error && <p className="text-xs text-rose-400">{error}</p>}
      {m && (
        <>
          <section className="glass rounded-xl p-4 overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-slate-400"><tr className="border-b border-slate-700">
                <th className="text-left py-2">Index</th><th className="text-right">Close</th><th className="text-right">Day</th><th className="text-right">Week</th><th className="text-right">Year</th>
              </tr></thead>
              <tbody>
                {m.indices.map(i => (
                  <tr key={i.name} className="border-b border-slate-800">
                    <td className="py-1 text-slate-200">{i.name}</td>
                    <td className="text-right text-slate-300">{i.close?.toLocaleString('en-IN', { maximumFractionDigits: 0 }) ?? '—'}</td>
                    <td className={`text-right ${tone(i.day)}`}>{pct(i.day)}</td>
                    <td className={`text-right ${tone(i.week)}`}>{pct(i.week)}</td>
                    <td className={`text-right ${tone(i.year)}`}>{pct(i.year, 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          {b && total > 0 && (
            <section className="glass rounded-xl p-4">
              <h3 className="text-sm font-semibold text-white mb-2">Breadth</h3>
              <div className="flex h-3 rounded overflow-hidden">
                <div className="bg-emerald-500" style={{ width: `${(b.advances / total) * 100}%` }} />
                <div className="bg-slate-500" style={{ width: `${(b.unchanged / total) * 100}%` }} />
                <div className="bg-rose-500" style={{ width: `${(b.declines / total) * 100}%` }} />
              </div>
              <p className="text-xs text-slate-300 mt-2">
                {b.advances} up · {b.declines} down · {b.unchanged} unchanged · A/D {(b.advances / Math.max(1, b.declines)).toFixed(2)} ·
                {' '}{b.highs} new 52-week highs · {b.lows} new lows
              </p>
            </section>
          )}
          <section className="glass rounded-xl p-4">
            <h3 className="text-sm font-semibold text-white mb-2">Sectors today <span className="text-slate-500 font-normal">(equal-weight average of tracked stocks)</span></h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {m.sectors.map(s => (
                <div key={s.sector} className="rounded-lg bg-slate-800/60 px-3 py-2">
                  <div className="text-[11px] text-slate-400 truncate">{s.sector}</div>
                  <div className={`text-xs font-medium ${tone(s.change)}`}>{pct(s.change)} <span className="text-slate-500 font-normal">{s.up}/{s.stocks} up</span></div>
                </div>
              ))}
            </div>
          </section>
          <div className="grid md:grid-cols-2 gap-4">
            <MoverList title="Top gainers" rows={m.gainers} />
            <MoverList title="Top losers" rows={m.losers} />
            <MoverList title={`New 52-week highs (${m.breadth.highs})`} rows={m.highs} />
            <MoverList title={`New 52-week lows (${m.breadth.lows})`} rows={m.lows} />
          </div>
        </>
      )}
    </div>
  );
}
