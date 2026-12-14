'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { apiFetch } from '@/frontend/api';

// 2026-12-14: every fundamental and holdings scan with the companies in it at the last 16:00
// run, plus forensic flags across companies. Data: GET /api/company/scans and /forensic.

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

interface Member { ticker: string; detail: string; since: string }
interface Scan { id: string; label: string; kind: 'fundamental' | 'holdings'; rule: string; members: Member[] }
interface Matched { ticker: string; name: string; sector: string; count: number; fundamental: string[]; holdings: string[] }
interface Flag { ticker: string; checkId: string; label: string; severity: 'Low' | 'Medium' | 'High'; detail: string; firstSeen: string }

const TABS = [
  { key: 'most', label: 'Most matched' },
  { key: 'fundamental', label: 'Fundamental' },
  { key: 'holdings',    label: 'Holdings' },
  { key: 'forensic',    label: 'Forensic flags' },
] as const;
const SEVERITY: Record<string, string> = {
  High:   'bg-rose-500/20 text-rose-300 border border-rose-500/30',
  Medium: 'bg-orange-500/20 text-orange-300 border border-orange-500/30',
  Low:    'bg-slate-500/20 text-slate-300 border border-slate-500/30',
};

export default function Scans() {
  const [tab, setTab] = useState<typeof TABS[number]['key']>('most');
  const [most, setMost] = useState<Matched[]>([]);
  const [scans, setScans] = useState<Scan[]>([]);
  const [flags, setFlags] = useState<Flag[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    Promise.all([
      apiFetch(`${API}/api/company/scans`).then(r => r.json()),
      apiFetch(`${API}/api/company/forensic`).then(r => r.json()),
      apiFetch(`${API}/api/views/most-matched`).then(r => (r.ok ? r.json() : { content: [] })).catch(() => ({ content: [] })),
    ]).then(([s, f, m]) => { setScans(s.scans ?? []); setFlags(f.flags ?? []); setMost(m.content ?? []); })
      .catch(() => setError('Could not load scans.'));
  }, []);

  const shown = scans.filter(s => s.kind === tab);
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-bold text-white">Scans</h2>
        <p className="text-xs text-slate-400 mt-0.5">Fixed rules on the filed results, shareholding and prices of the tracked companies, re-run daily at 16:00</p>
      </div>
      {error && <p className="text-xs text-rose-400">{error}</p>}
      <div className="flex gap-1 border-b border-slate-700">
        {TABS.map(t => {
          const n = t.key === 'forensic' ? flags.length : t.key === 'most' ? most.length
            : scans.filter(s => s.kind === t.key).reduce((a, s) => a + s.members.length, 0);
          return (
            <button key={t.key} onClick={() => setTab(t.key)}
              className={`text-xs px-3 py-1.5 rounded-t-lg border border-b-0 ${tab === t.key ? 'border-slate-600 bg-slate-800 text-white' : 'border-transparent text-slate-500 hover:text-slate-300'}`}>
              {t.label} <span className="text-slate-500">{n}</span>
            </button>
          );
        })}
      </div>

      {tab === 'most' ? (
        <section className="glass rounded-xl p-4 overflow-x-auto">
          {most.length ? (
            <table className="w-full text-xs">
              <thead className="text-slate-400"><tr className="border-b border-slate-700">
                <th className="text-left py-2">Company</th><th className="text-right px-2">Scans</th><th className="text-left px-2">Fundamental</th><th className="text-left px-2">Holdings</th>
              </tr></thead>
              <tbody>
                {most.slice(0, 200).map(m => (
                  <tr key={m.ticker} className="border-b border-slate-800 align-top">
                    <td className="py-1.5"><Link href={`/company?ticker=${encodeURIComponent(m.ticker)}`} className="font-semibold text-white hover:underline">{m.ticker}</Link> <span className="text-slate-500">{m.sector}</span></td>
                    <td className="text-right px-2 text-emerald-300 font-semibold">{m.count}</td>
                    <td className="px-2 text-slate-300">{m.fundamental.join(', ') || '—'}</td>
                    <td className="px-2 text-slate-400">{m.holdings.join(', ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="text-xs text-slate-400">Built by the 16:00 job after the first scan run.</p>}
        </section>
      ) : tab === 'forensic' ? (
        <section className="glass rounded-xl p-4">
          {flags.length ? (
            <ul className="space-y-1.5">
              {flags.map(f => (
                <li key={`${f.ticker}${f.checkId}`} className="flex items-start gap-2 text-xs">
                  <span className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded ${SEVERITY[f.severity]}`}>{f.severity}</span>
                  <span className="text-slate-300">
                    <Link href={`/company?ticker=${encodeURIComponent(f.ticker)}`} className="font-semibold text-white hover:underline">{f.ticker}</Link>
                    {' '}<b className="text-slate-200">{f.label}</b>: {f.detail}
                  </span>
                </li>
              ))}
            </ul>
          ) : <p className="text-xs text-slate-400">No forensic flags stored. They appear after the first 16:00 run (or the backfill-checks job).</p>}
        </section>
      ) : (
        <div className="grid md:grid-cols-2 gap-3">
          {shown.map(s => (
            <section key={s.id} className="glass rounded-xl p-4">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-sm font-semibold text-white">{s.label}</h3>
                <span className="text-xs text-slate-400">{s.members.length}</span>
              </div>
              <p className="text-[11px] text-slate-500 mb-2">{s.rule}</p>
              {s.members.length ? (
                <ul className="space-y-1 text-xs">
                  {s.members.map(m => (
                    <li key={m.ticker}>
                      <Link href={`/company?ticker=${encodeURIComponent(m.ticker)}`} className="font-semibold text-emerald-300 hover:underline">{m.ticker}</Link>
                      <span className="text-slate-400"> — {m.detail}</span>
                      <span className="text-slate-600"> · since {m.since.slice(0, 10)}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-xs text-slate-500">No company matches.</p>}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
