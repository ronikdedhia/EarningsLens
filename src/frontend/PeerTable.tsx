'use client';
import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/frontend/api';

// 2026-12-20: the company next to its sector peers on filed numbers and call analysis.
// Data: GET /api/company/peers (peers.service.ts, built by the 16:00 job).
const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

type Metric = 'ttmRevenue' | 'revenueYoY' | 'patYoY' | 'ttmEbitdaMargin' | 'marginChangeBps' | 'roce'
  | 'debtToEquity' | 'management' | 'promisesKept' | 'redFlags';
interface PeerRow extends Partial<Record<Metric, number | null>> {
  ticker: string; name: string; quarter: string | null; basis: string | null; stale: boolean;
  managementQuarter: string | null; promisesResolved: number; redFlagQuarter: string | null;
}
interface PeerSector {
  sector: string; lenders: boolean; rows: PeerRow[];
  medians: Partial<Record<Metric, number | null>>;
  ranks: Record<string, Partial<Record<Metric, number | null>>>;
  counts: Partial<Record<Metric, number>>;
}
interface PeersResponse { ticker: string; sector: string | null; updatedAt?: string; peers: PeerSector | null; reason: string | null }

const sign = (v: number, d: number, unit: string) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}${unit}`;
const COLUMNS: Array<{ key: Metric; label: string; title: string; fmt: (v: number) => string; lenders?: false }> = [
  { key: 'ttmRevenue', label: 'TTM revenue', title: 'Last four quarters, ₹ crore', fmt: v => (v / 1e7).toLocaleString('en-IN', { maximumFractionDigits: 0 }) },
  { key: 'revenueYoY', label: 'Rev YoY', title: 'Latest quarter vs a year earlier', fmt: v => sign(v, 1, '%') },
  { key: 'patYoY', label: 'PAT YoY', title: 'Latest quarter vs a year earlier (blank from a loss)', fmt: v => sign(v, 1, '%') },
  { key: 'ttmEbitdaMargin', label: 'EBITDA margin', title: 'TTM', fmt: v => `${v.toFixed(1)}%`, lenders: false },
  { key: 'marginChangeBps', label: 'Margin Δ', title: 'TTM EBITDA margin vs a year earlier, basis points', fmt: v => sign(v, 0, ' bp'), lenders: false },
  { key: 'roce', label: 'ROCE', title: 'TTM EBIT / (equity + debt)', fmt: v => `${v.toFixed(1)}%`, lenders: false },
  { key: 'debtToEquity', label: 'D/E', title: 'Debt / equity, latest balance sheet', fmt: v => v.toFixed(2), lenders: false },
  { key: 'management', label: 'Mgmt', title: 'Latest management-quality composite, 0–100', fmt: v => v.toFixed(0) },
  { key: 'promisesKept', label: 'Promises kept', title: 'Resolved promises delivered (partial counts half)', fmt: v => `${v.toFixed(0)}%` },
  { key: 'redFlags', label: 'Red flags', title: 'Medium and High flags in the latest analysed call', fmt: v => v.toFixed(0) },
];

export default function PeerTable({ ticker }: { ticker: string }) {
  const [data, setData] = useState<PeersResponse | null>(null);
  const [error, setError] = useState('');
  const [sortKey, setSortKey] = useState<Metric>('ttmRevenue');

  useEffect(() => {
    if (!ticker) return;
    let live = true;
    setError('');
    apiFetch(`${API}/api/company/peers?ticker=${encodeURIComponent(ticker)}`)
      .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error ?? 'failed'); return d; })
      .then(d => { if (live) setData(d); })
      .catch(e => { if (live) { setData(null); setError((e as Error).message); } });
    return () => { live = false; };
  }, [ticker]);

  const peers = data?.peers ?? null;
  const columns = useMemo(() => COLUMNS.filter(c => !(peers?.lenders && c.lenders === false)), [peers]);
  const rows = useMemo(() => {
    if (!peers) return [];
    // best first in the chosen column; companies without a value go last
    return [...peers.rows].sort((a, b) => {
      const ra = peers.ranks[a.ticker]?.[sortKey], rb = peers.ranks[b.ticker]?.[sortKey];
      return (ra ?? Infinity) - (rb ?? Infinity) || a.ticker.localeCompare(b.ticker);
    });
  }, [peers, sortKey]);

  if (error) return <p className="text-xs text-rose-400">Could not load peers: {error}</p>;
  if (!data) return <p className="text-xs text-slate-400">Loading peers…</p>;
  if (!peers || data.reason) {
    return <p className="text-xs text-slate-400">No peer table{data.sector ? ` for ${data.sector}` : ''}: {data.reason ?? 'not built yet'}.</p>;
  }
  const self = peers.ranks[ticker] ?? {};
  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-3 text-[11px]">
        {columns.filter(c => self[c.key] != null).map(c => (
          <span key={c.key} className="px-2 py-1 rounded bg-slate-800 text-slate-300" title={c.title}>
            {c.label}: <b className="text-white">{self[c.key]}</b> of {peers.counts[c.key]}
          </span>
        ))}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-slate-400">
            <tr className="border-b border-slate-700">
              <th className="text-left py-2 pr-3">Company</th>
              {columns.map(c => (
                <th key={c.key} className="text-right px-2">
                  <button
                    onClick={() => setSortKey(c.key)}
                    title={`${c.title}. Click to rank by this column.`}
                    className={sortKey === c.key ? 'text-white underline' : 'hover:text-slate-200'}
                  >{c.label}</button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.ticker} className={`border-b border-slate-800 ${r.ticker === ticker ? 'bg-sky-500/10' : ''}`}>
                <td className="py-1.5 pr-3 text-slate-200" title={r.name}>
                  <a href={`/company?ticker=${encodeURIComponent(r.ticker)}`} className="hover:underline">{r.ticker}</a>
                  <span className="text-slate-500"> {r.quarter ?? '—'}{r.stale ? ' (older)' : ''}</span>
                </td>
                {columns.map(c => {
                  const v = r[c.key];
                  return <td key={c.key} className="text-right px-2 text-slate-300">{v == null ? '—' : c.fmt(v)}</td>;
                })}
              </tr>
            ))}
            <tr className="text-slate-400">
              <td className="py-1.5 pr-3">Sector median</td>
              {columns.map(c => {
                const v = peers.medians[c.key];
                return <td key={c.key} className="text-right px-2">{v == null ? '—' : c.fmt(v)}</td>;
              })}
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-slate-500 mt-2">
        Tracked companies in {peers.sector}, from each company&apos;s results XBRL (consolidated where filed) and
        EarningsLens&apos;s reading of the calls. “(older)” means that company hasn&apos;t filed the sector&apos;s latest quarter yet.
        {peers.lenders ? ' Margin, ROCE and debt/equity are left out for lenders and insurers.' : ''}
        {data.updatedAt ? ` Built ${data.updatedAt.slice(0, 10)}.` : ''}
      </p>
    </div>
  );
}
