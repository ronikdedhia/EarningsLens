'use client';

import { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '@/frontend/api';
import { useCompanyTickers } from './hooks/useCompanyTickers';
import PeerTable from './PeerTable';

// 2026-12-14: one page per company: business overview and growth catalysts (LLM, from the
// latest call), forensic accounting checks and fundamentals (from the filed numbers), and the
// scans it matches. Data: GET /api/company/profile.
// 2026-12-20: + credit-rating history (from rating filings) and facts from the latest investor
// presentation (guidance, segments, KPIs, each with its page and a verified flag).
// 2026-12-20: the annual-report figures (related-party transactions, contingent liabilities) behind
// four of the forensic checks, with their quotes and links to the PDF pages.

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

interface Catalyst { title: string; detail: string; evidence: string; status: string }
interface Overview {
  business: string; segments: Array<{ name: string; detail: string }>; revenueDrivers: string[];
  catalysts: Catalyst[]; risks: string[]; changedSinceLast: string;
  numbersChecked?: number; unverified?: string[];
}
interface StoredOverview { ticker: string; quarter: string; overview: Overview; sources: string[]; generatedAt: string }
interface Flag { checkId: string; label: string; severity: 'Low' | 'Medium' | 'High'; detail: string; periodEnd: string; firstSeen: string | null }
interface Metrics {
  quarter: string | null; basis: string | null; revenueYoY: number | null; patYoY: number | null;
  ttmRevenue: number | null; ttmPat: number | null; ttmRevenueYoY: number | null; ttmPatYoY: number | null;
  ttmEbitdaMargin: number | null; marginChangeBps: number | null; balanceSheetDate: string | null;
  debt: number | null; debtChangePct: number | null; debtToEquity: number | null; roce: number | null;
  cwipPct: number | null; close: number | null; fromHighPct: number | null; sma50: number | null; sma200: number | null;
}
interface Rating {
  id: number; agency: string; instrument: string; action: string; label: string; ratingFrom: string | null; ratingTo: string | null;
  outlook: string | null; direction: number; ratedAt: string; method: 'rule' | 'model'; evidence: string;
}
interface Fact { kind: 'guidance' | 'segment' | 'kpi'; name: string; value: string; unit: string; period: string; quote: string; page: number | null; verified: boolean; unverified: string[] }
interface Presentation { filingId: number; title: string; pdfUrl: string; filedAt: string; quarter: string | null; facts: Fact[] }
interface RptItem { type: string; relationship: string; counterparty: string; amount: number; closingBalance: boolean; quote: string; verified: boolean }
interface ContingentItem { kind: string; description: string; amount: number; quote: string; verified: boolean }
interface NoteBase { basis: string; unit: string; pages: number[] }
interface AnnualReport {
  fiscalYear: number; pdfUrl: string; filedDate: string; status: 'done' | 'no_notes' | 'failed'; note: string;
  rpt: (NoteBase & { items: RptItem[] }) | null;
  contingent: (NoteBase & { total: number | null; totalQuote: string; totalFromItems: boolean; items: ContingentItem[] }) | null;
}
interface Profile {
  company: { ticker: string; name: string; sector: string };
  overview: StoredOverview | null;
  metrics: Metrics;
  forensic: { flags: Flag[]; notChecked: string[]; checks: Array<{ id: string; label: string; rule: string }>; annualReports?: AnnualReport[] | null };   // null for lenders and insurers
  scans: { matches: Array<{ scan: string; label: string; detail: string }>; unknown: number };
  ratings?: Rating[];
  presentation?: Presentation | null;
}

const SEVERITY: Record<string, string> = {
  High:   'bg-rose-500/20 text-rose-300 border border-rose-500/30',
  Medium: 'bg-orange-500/20 text-orange-300 border border-orange-500/30',
  Low:    'bg-slate-500/20 text-slate-300 border border-slate-500/30',
};
const STATUS: Record<string, string> = {
  new:        'bg-emerald-500/20 text-emerald-300',
  changed:    'bg-sky-500/20 text-sky-300',
  continuing: 'bg-slate-600/40 text-slate-300',
  dropped:    'bg-slate-800 text-slate-500 line-through',
};
const pct = (v: number | null, d = 1) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`);
const num = (v: number | null, d = 1, unit = '') => (v == null ? '—' : `${v.toFixed(d)}${unit}`);
const cr = (v: number | null) => (v == null ? '—' : `₹${(v / 1e7).toLocaleString('en-IN', { maximumFractionDigits: 0 })} Cr`);
const tone = (v: number | null) => (v == null ? 'text-slate-500' : v > 0 ? 'text-emerald-400' : v < 0 ? 'text-rose-400' : 'text-slate-300');

function Section({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="glass rounded-xl p-4">
      <div className="flex items-center justify-between mb-2 gap-2">
        <h3 className="text-sm font-semibold text-white">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}

const ACTION: Record<string, string> = {
  upgrade: 'Upgraded', downgrade: 'Downgraded', reaffirm: 'Reaffirmed', assign: 'Assigned', withdraw: 'Withdrawn',
  watch_negative: 'Watch (negative)', watch_positive: 'Watch (positive)', watch_developing: 'Watch (developing)',
  outlook_up: 'Outlook improved', outlook_down: 'Outlook cut', outlook_change: 'Outlook changed',
};

function RatingHistory({ ratings }: { ratings: Rating[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="text-slate-500">
          <tr className="border-b border-slate-700 text-left">
            <th className="py-1.5 pr-3">Date</th><th className="pr-3">Agency</th><th className="pr-3">Instrument</th>
            <th className="pr-3">Action</th><th className="pr-3">Rating</th><th>Outlook</th>
          </tr>
        </thead>
        <tbody>
          {ratings.map(r => (
            <tr key={r.id} className="border-b border-slate-800" title={r.evidence}>
              <td className="py-1.5 pr-3 text-slate-400 whitespace-nowrap">{r.ratedAt.slice(0, 10)}</td>
              <td className="pr-3 text-slate-200">{r.agency}</td>
              <td className="pr-3 text-slate-300">{r.instrument}</td>
              <td className={`pr-3 ${tone(r.direction)}`}>{ACTION[r.label] ?? r.label}{r.method === 'model' && <span className="text-slate-500"> · AI-read</span>}</td>
              <td className="pr-3 text-slate-200 whitespace-nowrap">{r.ratingFrom ? `${r.ratingFrom} → ` : ''}{r.ratingTo ?? '—'}</td>
              <td className="text-slate-400">{r.outlook ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FactRows({ facts, guidance }: { facts: Fact[]; guidance?: boolean }) {
  return (
    <ul className="space-y-1">
      {facts.map((f, i) => (
        <li key={i} className="text-xs text-slate-300" title={f.quote}>
          <b className="text-slate-100">{f.name}</b>: {f.value}{f.unit && !guidance ? ` ${f.unit}` : ''}
          {f.period && <span className="text-slate-400"> ({f.period})</span>}
          {f.page && <span className="text-slate-500"> · p.{f.page}</span>}
          {!f.verified && <span className="text-amber-400"> · ⚠ not verified{f.unverified.length ? `: ${f.unverified.join(', ')}` : ''}</span>}
          {guidance && f.quote && <div className="text-[11px] text-slate-500 italic ml-2">“{f.quote}”</div>}
        </li>
      ))}
    </ul>
  );
}

function PresentationFacts({ p }: { p: Presentation }) {
  const guidance = p.facts.filter(f => f.kind === 'guidance');
  const segments = p.facts.filter(f => f.kind === 'segment');
  const kpis = p.facts.filter(f => f.kind === 'kpi');
  return (
    <div className="space-y-3">
      {guidance.length > 0 && <div><div className="text-xs text-slate-500 mb-1">Guidance</div><FactRows facts={guidance} guidance /></div>}
      {segments.length > 0 && <div><div className="text-xs text-slate-500 mb-1">Segments</div><FactRows facts={segments} /></div>}
      {kpis.length > 0 && <div><div className="text-xs text-slate-500 mb-1">Operating KPIs</div><FactRows facts={kpis} /></div>}
      {!p.facts.length && <p className="text-xs text-slate-400">No guidance or figures could be read from this deck.</p>}
      <p className="text-[11px] text-slate-500">
        <a href={p.pdfUrl} target="_blank" rel="noopener noreferrer" className="underline hover:text-slate-300">{p.title}</a>, filed {p.filedAt.slice(0, 10)} ·
        read by an AI model; figures are checked against the deck and marked ⚠ when not found there. Kept apart from the call promises.
      </p>
    </div>
  );
}

function MetricsGrid({ m }: { m: Metrics }) {
  const cells: Array<[string, string, number | null]> = [
    [`Revenue YoY (${m.quarter ?? '—'})`, pct(m.revenueYoY), m.revenueYoY],
    ['PAT YoY', pct(m.patYoY), m.patYoY],
    ['TTM revenue', `${cr(m.ttmRevenue)} (${pct(m.ttmRevenueYoY)})`, m.ttmRevenueYoY],
    ['TTM PAT', `${cr(m.ttmPat)} (${pct(m.ttmPatYoY)})`, m.ttmPatYoY],
    ['TTM EBITDA margin', `${num(m.ttmEbitdaMargin, 1, '%')} (${m.marginChangeBps == null ? '—' : `${m.marginChangeBps >= 0 ? '+' : ''}${m.marginChangeBps.toFixed(0)} bp`})`, m.marginChangeBps],
    ['ROCE', num(m.roce, 1, '%'), null],
    ['Debt/equity', num(m.debtToEquity, 2), null],
    ['Debt vs a year ago', pct(m.debtChangePct), m.debtChangePct == null ? null : -m.debtChangePct],
    ['CWIP / fixed assets', num(m.cwipPct, 0, '%'), null],
    ['From 52-week high', m.fromHighPct == null ? '—' : `−${m.fromHighPct.toFixed(1)}%`, null],
    ['Price vs 50 / 200-day', m.close == null || m.sma50 == null || m.sma200 == null ? '—'
      : `${m.close > m.sma50 ? 'above' : 'below'} / ${m.close > m.sma200 ? 'above' : 'below'}`, null],
  ];
  return (
    <>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        {cells.map(([label, value, sign]) => (
          <div key={label} className="rounded-lg bg-slate-800/60 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
            <div className={`text-xs font-medium ${sign == null ? 'text-slate-200' : tone(sign)}`}>{value}</div>
          </div>
        ))}
      </div>
      <p className="text-[11px] text-slate-500 mt-2">
        From the results XBRL ({m.basis ?? 'n/a'}). Balance sheet{m.balanceSheetDate ? ` as of ${m.balanceSheetDate}` : ': none filed yet'}; companies file it with Q2 and Q4 results only.
      </p>
    </>
  );
}

const RPT_TYPE: Record<string, string> = {
  sales: 'Sales', purchases: 'Purchases', loans_given: 'Loans given', loans_taken: 'Loans taken', guarantees_given: 'Guarantees given',
  investments: 'Investments', remuneration: 'Remuneration', other: 'Other',
};
const RELATION: Record<string, string> = {
  subsidiary: 'subsidiary', wholly_owned_subsidiary: 'wholly owned subsidiary', associate: 'associate', joint_venture: 'JV',
  kmp: 'KMP', promoter_entity: 'promoter entity', other: 'other',
};
// NSE archive URLs only; never a javascript: or other scheme from stored data
const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : undefined);

function PageLinks({ url, pages }: { url: string; pages: number[] }) {
  const href = safeUrl(url);
  return (
    <span className="text-slate-500">PDF p. {pages.map((p, i) => (
      <span key={p}>{i > 0 && ', '}{href ? <a href={`${href}#page=${p}`} target="_blank" rel="noopener noreferrer" className="underline hover:text-slate-300">{p}</a> : p}</span>
    ))}</span>
  );
}

function Unverified({ n }: { n: number }) {
  return n ? <p className="text-[11px] text-amber-400 mt-1">⚠ {n} figure{n > 1 ? 's' : ''} the model read could not be found in the note&apos;s pages; not shown and not used in the checks.</p> : null;
}

function AnnualReportFacts({ reports }: { reports: AnnualReport[] }) {
  if (!reports.length) {
    return <p className="text-[11px] text-slate-500 mt-3">No annual report read yet. The 16:00 job reads new ones from the NSE filings (May to October, mostly).</p>;
  }
  return (
    <div className="mt-4 space-y-3">
      {reports.map(r => {
        const href = safeUrl(r.pdfUrl);
        const rptItems = r.rpt?.items.filter(i => i.verified) ?? [];
        const clItems = r.contingent?.items.filter(i => i.verified) ?? [];
        return (
          <div key={r.fiscalYear} className="rounded-lg bg-slate-800/60 p-3 text-xs">
            <div className="flex items-center gap-2 flex-wrap mb-2">
              <span className="font-semibold text-white">FY{r.fiscalYear} annual report</span>
              <span className="text-slate-500">filed {r.filedDate}</span>
              {href && <a href={href} target="_blank" rel="noopener noreferrer" className="text-sky-400 hover:text-sky-300 underline">PDF</a>}
            </div>
            {r.note && <p className="text-[11px] text-slate-500 mb-2">{r.status === 'failed' ? 'Could not be read: ' : ''}{r.note}</p>}
            {r.rpt && (
              <div className="mb-3">
                <div className="text-slate-400 mb-1">Related-party transactions · {r.rpt.basis.toLowerCase()} · <PageLinks url={r.pdfUrl} pages={r.rpt.pages} /></div>
                {rptItems.length ? (
                  <ul className="space-y-1">
                    {rptItems.map((i, k) => (
                      <li key={k} className="text-slate-300">
                        <b className="text-slate-100">{RPT_TYPE[i.type] ?? i.type}</b> {cr(i.amount)}{i.closingBalance ? ' (year-end balance)' : ''}
                        <span className="text-slate-500"> · {i.counterparty} ({RELATION[i.relationship] ?? i.relationship})</span>
                        {i.quote && <span className="block text-[11px] text-slate-500 italic">“{i.quote}”</span>}
                      </li>
                    ))}
                  </ul>
                ) : <p className="text-slate-500">No figures found in the note.</p>}
                <Unverified n={r.rpt.items.length - rptItems.length} />
              </div>
            )}
            {r.contingent && (
              <div>
                <div className="text-slate-400 mb-1">Contingent liabilities · {r.contingent.basis.toLowerCase()} · <PageLinks url={r.pdfUrl} pages={r.contingent.pages} /></div>
                <p className="text-slate-300"><b className="text-slate-100">Total {cr(r.contingent.total)}</b>{r.contingent.totalFromItems ? ' (sum of the components below; no total found in the note)' : ''}
                  {r.contingent.totalQuote && <span className="block text-[11px] text-slate-500 italic">“{r.contingent.totalQuote}”</span>}</p>
                {clItems.length > 0 && (
                  <ul className="space-y-1 mt-1">
                    {clItems.map((i, k) => (
                      <li key={k} className="text-slate-300">
                        <b className="text-slate-100">{i.kind === 'tax' ? 'Tax' : i.kind === 'guarantee' ? 'Guarantees' : 'Other'}</b> {cr(i.amount)}<span className="text-slate-500"> · {i.description}</span>
                        {i.quote && <span className="block text-[11px] text-slate-500 italic">“{i.quote}”</span>}
                      </li>
                    ))}
                  </ul>
                )}
                <Unverified n={r.contingent.items.length - clItems.length} />
              </div>
            )}
          </div>
        );
      })}
      <p className="text-[11px] text-slate-500">Read by an AI model from the note&apos;s pages only; every figure shown was found printed on those pages. Amounts converted from the report&apos;s stated unit.</p>
    </div>
  );
}

export default function CompanyProfile() {
  const tickers = useCompanyTickers();
  const [ticker, setTicker] = useState('');
  const [data, setData] = useState<Profile | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showRules, setShowRules] = useState(false);

  // ?ticker=X from the Scans page links; read on mount (useSearchParams needs a Suspense boundary)
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('ticker');
    if (t) setTicker(t.toUpperCase());
  }, []);
  useEffect(() => { if (!ticker && tickers.length) setTicker(tickers[0]); }, [tickers, ticker]);

  const load = useCallback(async () => {
    if (!ticker) return;
    setError('');
    setLoading(true);
    try {
      const r = await apiFetch(`${API}/api/company/profile?ticker=${encodeURIComponent(ticker)}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error ?? 'failed');
      setData(d);
    } catch (e) {
      setData(null);
      setError(`Could not load ${ticker}: ${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
  }, [ticker]);
  useEffect(() => { load(); }, [load]);

  const refresh = async () => {
    setRefreshing(true);
    setError('');
    try {
      const r = await apiFetch(`${API}/api/company/overview/refresh`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticker }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error ?? 'failed');
      setData(p => (p ? { ...p, overview: d } : p));
    } catch (e) {
      setError(`Overview not rebuilt: ${(e as Error).message}`);
    } finally {
      setRefreshing(false);
    }
  };

  const o = data?.overview?.overview;
  const live = o?.catalysts.filter(c => c.status !== 'dropped') ?? [];
  const dropped = o?.catalysts.filter(c => c.status === 'dropped') ?? [];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-lg font-bold text-white">{data ? `${data.company.name}` : 'Company'}</h2>
          <p className="text-xs text-slate-400 mt-0.5">Business and growth catalysts from the latest call; accounting checks and fundamentals from the filed numbers</p>
        </div>
        <select value={ticker} onChange={e => setTicker(e.target.value)}
          className="text-xs bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-slate-200">
          {tickers.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>
      {error && <p className="text-xs text-rose-400">{error}</p>}
      {loading && !data && <p className="text-xs text-slate-400">Loading…</p>}

      {data && (
        <>
          <Section
            title="Business overview"
            right={<button onClick={refresh} disabled={refreshing}
              className="text-[11px] px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 disabled:opacity-50">
              {refreshing ? 'Rebuilding… (about a minute)' : data.overview ? 'Rebuild' : 'Build now'}</button>}
          >
            {o ? (
              <div className="space-y-3 text-xs text-slate-300">
                <p className="leading-relaxed">{o.business}</p>
                {o.segments.length > 0 && (
                  <div>
                    <div className="text-slate-500 mb-1">Segments</div>
                    <ul className="space-y-0.5">{o.segments.map(s => <li key={s.name}><b className="text-slate-200">{s.name}</b> — {s.detail}</li>)}</ul>
                  </div>
                )}
                {o.revenueDrivers.length > 0 && (
                  <div>
                    <div className="text-slate-500 mb-1">What moves revenue</div>
                    <ul className="list-disc ml-4 space-y-0.5">{o.revenueDrivers.map(d => <li key={d}>{d}</li>)}</ul>
                  </div>
                )}
                {o.unverified && o.unverified.length > 0 ? (
                  <p className="text-[11px] text-amber-400">
                    ⚠ {o.unverified.length} of {o.numbersChecked ?? o.unverified.length} figures on this page are not in the sources: {o.unverified.join(', ')}. They may be computed or wrong; check before relying on them.
                  </p>
                ) : o.numbersChecked ? (
                  <p className="text-[11px] text-emerald-400">All {o.numbersChecked} figures on this page were found in the sources.</p>
                ) : null}
                <p className="text-[11px] text-slate-500">
                  From the {data.overview!.quarter} call · {data.overview!.sources.join(' · ')} · built {data.overview!.generatedAt.slice(0, 10)} · written by an AI model from those sources only; check the quotes before relying on a figure.
                </p>
              </div>
            ) : (
              <p className="text-xs text-slate-400">Not built yet. The 16:00 job builds it after a transcript is ingested, or use Build now.</p>
            )}
          </Section>

          {o && (
            <Section title={`Growth catalysts (${live.length})`}>
              {o.changedSinceLast && <p className="text-xs text-slate-400 mb-3 italic">{o.changedSinceLast}</p>}
              <div className="grid md:grid-cols-2 gap-2">
                {live.map(c => (
                  <div key={c.title} className="rounded-lg bg-slate-800/60 p-3">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-xs font-semibold text-white">{c.title}</span>
                      <span className={`text-[10px] px-1.5 py-0.5 rounded ${STATUS[c.status] ?? STATUS.continuing}`}>{c.status}</span>
                    </div>
                    <p className="text-xs text-slate-300">{c.detail}</p>
                    {c.evidence && <p className="text-[11px] text-slate-500 mt-1 italic">“{c.evidence}”</p>}
                  </div>
                ))}
              </div>
              {dropped.length > 0 && (
                <p className="text-[11px] text-slate-500 mt-2">No longer mentioned: {dropped.map(c => c.title).join(', ')}</p>
              )}
              {o.risks.length > 0 && (
                <div className="mt-3">
                  <div className="text-xs text-slate-500 mb-1">Risks</div>
                  <ul className="list-disc ml-4 text-xs text-slate-300 space-y-0.5">{o.risks.map(r => <li key={r}>{r}</li>)}</ul>
                </div>
              )}
            </Section>
          )}

          {data.presentation && (
            <Section title={`From the latest presentation${data.presentation.quarter ? ` (${data.presentation.quarter})` : ''}`}>
              <PresentationFacts p={data.presentation} />
            </Section>
          )}

          <Section
            title={`Forensic checks — ${data.forensic.flags.length ? `${data.forensic.flags.length} flag${data.forensic.flags.length > 1 ? 's' : ''}` : 'no flags'}`}
            right={<button onClick={() => setShowRules(s => !s)} className="text-[11px] text-slate-400 hover:text-slate-200">{showRules ? 'Hide rules' : 'Show rules'}</button>}
          >
            {data.forensic.flags.length ? (
              <ul className="space-y-1.5">
                {data.forensic.flags.map(f => (
                  <li key={f.checkId} className="flex items-start gap-2 text-xs">
                    <span className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded ${SEVERITY[f.severity]}`}>{f.severity}</span>
                    <span className="text-slate-300"><b className="text-slate-100">{f.label}</b>: {f.detail}
                      {f.firstSeen && <span className="text-slate-500"> · since {f.firstSeen.slice(0, 10)}</span>}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-xs text-emerald-400">No accounting flags on the filed numbers.</p>}
            {data.forensic.notChecked.length > 0 && (
              <p className="text-[11px] text-slate-500 mt-2">Not enough data yet for: {data.forensic.notChecked.join(', ')}.</p>
            )}
            {showRules && (
              <ul className="mt-3 space-y-0.5 text-[11px] text-slate-400">
                {data.forensic.checks.map(c => <li key={c.id}><b className="text-slate-300">{c.label}</b> — {c.rule}</li>)}
              </ul>
            )}
            {data.forensic.annualReports && <AnnualReportFacts reports={data.forensic.annualReports} />}
          </Section>

          {data.ratings && data.ratings.length > 0 && (
            <Section title="Credit ratings">
              <RatingHistory ratings={data.ratings} />
              <p className="text-[11px] text-slate-500 mt-2">From the rating letters the company filed. Read by rules; “AI-read” rows by a model, kept only when the rating appears word for word in the letter.</p>
            </Section>
          )}

          <Section title="Fundamentals">
            <MetricsGrid m={data.metrics} />
          </Section>

          <Section title={`Peers${data.company.sector ? ` in ${data.company.sector}` : ''}`}>
            <PeerTable ticker={data.company.ticker} />
          </Section>
          <Section title="Scans">
            {data.scans.matches.length ? (
              <ul className="space-y-1 text-xs">
                {data.scans.matches.map(s => <li key={s.scan}><b className="text-emerald-300">{s.label}</b> <span className="text-slate-400">— {s.detail}</span></li>)}
              </ul>
            ) : <p className="text-xs text-slate-400">In no scan right now.</p>}
            {data.scans.unknown > 0 && <p className="text-[11px] text-slate-500 mt-2">{data.scans.unknown} scans need data that isn't stored yet.</p>}
          </Section>
        </>
      )}
    </div>
  );
}
