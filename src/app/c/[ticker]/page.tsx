import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  fetchPublicCompany, metaDescription, publicPagesOn, SITE_URL, type PublicCompanyPage,
} from '@/frontend/public-pages';

// 2026-12-20: public, indexable company page, server-rendered and cached for an hour.
// No sign-in (no AuthGate; src/middleware.ts protects nothing). 404 unless
// NEXT_PUBLIC_PUBLIC_PAGES=1 and the backend has a page for the ticker. Shows filings-derived
// figures and our call analysis only: no prices or anything computed from them.

export const revalidate = 3600;   // a literal: Next reads segment config statically

interface Props { params: { ticker: string } }

const SIGN_UP = process.env.NEXT_PUBLIC_CLERK_SIGN_UP_URL ?? '/sign-up';

async function load(ticker: string): Promise<PublicCompanyPage> {
  if (!publicPagesOn()) notFound();
  const page = await fetchPublicCompany(decodeURIComponent(ticker));
  if (!page) notFound();
  return page;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  if (!publicPagesOn()) return {};
  const p = await fetchPublicCompany(decodeURIComponent(params.ticker)).catch(() => null);
  if (!p) return {};
  const title = `${p.name} (${p.ticker}): results, shareholding and earnings call analysis — EarningsLens`;
  const description = metaDescription(p);
  const url = `${SITE_URL}/c/${encodeURIComponent(p.ticker)}`;
  return { title, description, alternates: { canonical: url }, openGraph: { title, description, url, type: 'website' } };
}

const SEVERITY: Record<string, string> = {
  High:   'bg-rose-500/20 text-rose-300 border border-rose-500/30',
  Medium: 'bg-orange-500/20 text-orange-300 border border-orange-500/30',
  Low:    'bg-slate-500/20 text-slate-300 border border-slate-500/30',
};
const PROMISE: Record<string, string> = {
  delivered: 'bg-emerald-500/20 text-emerald-300',
  partial:   'bg-amber-500/20 text-amber-300',
  missed:    'bg-rose-500/20 text-rose-300',
  pending:   'bg-slate-600/40 text-slate-300',
};
const STATUS: Record<string, string> = {
  new:        'bg-emerald-500/20 text-emerald-300',
  changed:    'bg-sky-500/20 text-sky-300',
  continuing: 'bg-slate-600/40 text-slate-300',
};
const cr = (v: number | null) => (v == null ? '—' : `₹${(v / 1e7).toLocaleString('en-IN', { maximumFractionDigits: v / 1e7 >= 1000 ? 0 : 1 })} Cr`);
const pct = (v: number | null) => (v == null ? '—' : `${v.toFixed(2)}%`);
const scoreTone = (v: number) => (v >= 70 ? 'text-emerald-400' : v >= 50 ? 'text-amber-400' : 'text-rose-400');

function Section({ title, children, note }: { title: string; children: React.ReactNode; note?: string }) {
  return (
    <section className="glass rounded-xl p-4">
      <h2 className="text-sm font-semibold text-white mb-2">{title}</h2>
      {children}
      {note && <p className="text-[11px] text-slate-500 mt-2">{note}</p>}
    </section>
  );
}

export default async function PublicCompanyRoute({ params }: Props) {
  const p = await load(params.ticker);
  const o = p.overview;
  return (
    <article className="space-y-6">
      <header>
        <p className="text-[11px] uppercase tracking-wide text-slate-500">{p.sector} · NSE: {p.ticker}</p>
        <h1 className="text-2xl text-white mt-1" style={{ fontFamily: 'var(--font-display), Georgia, serif' }}>{p.name}</h1>
        <p className="text-xs text-slate-400 mt-1">
          Source: company filings and EarningsLens analysis of the earnings call{o ? ` (${o.quarter})` : ''}.
        </p>
      </header>

      {o && (
        <Section title="Business overview" note={`Written by an AI model from the ${o.quarter} call and the company's filings${o.generatedAt ? `, ${o.generatedAt.slice(0, 10)}` : ''}. Check the quotes and filings before relying on a figure.`}>
          <div className="space-y-3 text-xs text-slate-300">
            <p className="leading-relaxed">{o.business}</p>
            {o.segments.length > 0 && (
              <ul className="space-y-0.5">{o.segments.map(s => <li key={s.name}><b className="text-slate-200">{s.name}</b> — {s.detail}</li>)}</ul>
            )}
            {o.unverifiedFigures.length > 0 && (
              <p className="text-[11px] text-amber-400">⚠ Not found in the sources: {o.unverifiedFigures.join(', ')}.</p>
            )}
          </div>
        </Section>
      )}

      {o && o.catalysts.length > 0 && (
        <Section title="Growth catalysts">
          <div className="grid md:grid-cols-2 gap-2">
            {o.catalysts.map(c => (
              <div key={c.title} className="rounded-lg bg-slate-800/60 p-3">
                <div className="flex items-center gap-2 mb-1">
                  <h3 className="text-xs font-semibold text-white">{c.title}</h3>
                  <span className={`text-[10px] px-1.5 py-0.5 rounded ${STATUS[c.status] ?? STATUS.continuing}`}>{c.status}</span>
                </div>
                <p className="text-xs text-slate-300">{c.detail}</p>
                {c.quote && <blockquote className="text-[11px] text-slate-500 mt-1 italic">“{c.quote}”</blockquote>}
              </div>
            ))}
          </div>
          {o.risks.length > 0 && (
            <div className="mt-3">
              <h3 className="text-xs text-slate-500 mb-1">Risks</h3>
              <ul className="list-disc ml-4 text-xs text-slate-300 space-y-0.5">{o.risks.map(r => <li key={r}>{r}</li>)}</ul>
            </div>
          )}
        </Section>
      )}

      {p.redFlags && (
        <Section title={`Red flags in the ${p.redFlags.quarter} call`}>
          {p.redFlags.flags.length ? (
            <ul className="space-y-2">
              {p.redFlags.flags.map(f => (
                <li key={f.type} className="text-xs">
                  <span className={`text-[10px] px-1.5 py-0.5 rounded mr-2 ${SEVERITY[f.severity] ?? SEVERITY.Low}`}>{f.severity}</span>
                  <b className="text-slate-100">{f.type}</b>
                  {f.quote && <blockquote className="text-[11px] text-slate-500 mt-1 italic">“{f.quote}”</blockquote>}
                </li>
              ))}
            </ul>
          ) : <p className="text-xs text-emerald-400">None found.</p>}
        </Section>
      )}

      {p.promises.length > 0 && (
        <Section title="Guidance promises">
          <ul className="space-y-2">
            {p.promises.map((g, i) => (
              <li key={`${g.quarter}-${i}`} className="text-xs text-slate-300">
                <span className={`text-[10px] px-1.5 py-0.5 rounded mr-2 ${PROMISE[g.status] ?? PROMISE.pending}`}>{g.status}</span>
                <span className="text-slate-500">{g.quarter} · {g.category}</span>
                <blockquote className="italic mt-0.5">“{g.quote}”</blockquote>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {p.management.length > 0 && (
        <Section title="Management quality (composite, 0–100)" note="Confidence, transparency and follow-through, scored by EarningsLens from each call.">
          <div className="flex flex-wrap gap-2">
            {p.management.map(m => (
              <div key={m.quarter} className="rounded-lg bg-slate-800/60 px-3 py-2 text-center">
                <div className="text-[10px] uppercase tracking-wide text-slate-500">{m.quarter}</div>
                <div className={`text-sm font-semibold ${scoreTone(m.composite)}`}>{Math.round(m.composite)}</div>
              </div>
            ))}
          </div>
        </Section>
      )}

      {p.financials.length > 0 && (
        <Section title="Quarterly results" note="From the results XBRL the company files with NSE. EBITDA = PBT − exceptional items + finance costs + depreciation − other income.">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-slate-500 text-left">
                <tr><th className="py-1 pr-3">Quarter</th><th className="pr-3">Revenue</th><th className="pr-3">EBITDA</th><th className="pr-3">PAT</th><th className="pr-3">EPS</th><th className="pr-3">Basis</th><th>Filed</th></tr>
              </thead>
              <tbody className="text-slate-300">
                {[...p.financials].reverse().map(f => (
                  <tr key={f.periodEnd} className="border-t border-white/[0.06]">
                    <td className="py-1 pr-3 text-slate-200">{f.quarter}</td><td className="pr-3">{cr(f.revenue)}</td><td className="pr-3">{cr(f.ebitda)}</td>
                    <td className="pr-3">{cr(f.pat)}</td><td className="pr-3">{f.eps == null ? '—' : `₹${f.eps.toFixed(2)}`}</td>
                    <td className="pr-3 text-slate-500">{f.basis}</td><td className="text-slate-500">{f.filedAt}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}

      {p.shareholding.length > 0 && (
        <Section title="Shareholding (% of shares)" note="From the shareholding-pattern XBRL filed each quarter.">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-slate-500 text-left">
                <tr><th className="py-1 pr-3">Quarter</th><th className="pr-3">Promoter</th><th className="pr-3">FII</th><th className="pr-3">DII</th><th className="pr-3">Mutual funds</th><th>Public</th></tr>
              </thead>
              <tbody className="text-slate-300">
                {[...p.shareholding].reverse().map(s => (
                  <tr key={s.periodEnd} className="border-t border-white/[0.06]">
                    <td className="py-1 pr-3 text-slate-200">{s.quarter}</td><td className="pr-3">{pct(s.promoter)}</td><td className="pr-3">{pct(s.fii)}</td>
                    <td className="pr-3">{pct(s.dii)}</td><td className="pr-3">{pct(s.mf)}</td><td>{pct(s.publicPct)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}

      <Section title="Sources">
        <p className="text-xs text-slate-400 mb-2">Source: company filings and EarningsLens analysis of the earnings call. Quotes are short excerpts; read the full documents at the source.</p>
        {p.sources.length > 0 && (
          <ul className="space-y-0.5 text-xs">
            {p.sources.map(s => (
              <li key={s.url}><a href={s.url} target="_blank" rel="noopener noreferrer nofollow" className="text-amber-400 hover:underline">{s.label}</a></li>
            ))}
          </ul>
        )}
      </Section>

      <section className="glass rounded-xl p-5 text-center space-y-2">
        <p className="text-sm text-white">Research every call, track promises across quarters and get red-flag alerts.</p>
        <Link href={SIGN_UP} className="inline-block px-4 py-2 text-sm font-semibold rounded-xl" style={{ background: 'rgba(245,158,11,0.9)', color: '#111' }}>
          Sign up for EarningsLens
        </Link>
      </section>
    </article>
  );
}
