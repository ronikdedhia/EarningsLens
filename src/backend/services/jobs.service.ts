import { runDailyFilingsScrape } from '../graphs/daily-filings.graph';
import { syncSignals, formatSignalsMessage } from './signals.service';
import { syncFinancials } from './financials.service';
import { syncPriceReactions, syncMarketPrices, ensurePrices } from './reactions.service';
import { sendResultsBriefs } from './briefs.service';
import { notifyAsync, escapeHtml } from './telegram.service';
import { updateScrapeStage } from '../routes/daily-filings.route';
import { getValuation, valuationLines } from './valuation.service';
import { syncCorporateEvents, reclassifyVagueFdaEvents } from './corporate-events.service';
import { syncShareholding } from './shareholding.service';
import { runAnalysisCatchUp } from './analysis-catchup.service';
import { NIFTY, NIFTY_500, SECTOR_INDICES, istDate, addDays, describeFetchError } from './nse.service';
import { listCompanies, watchedTickers } from './turso.service';
import { runForensic } from './forensic.service';
import { runAnnualReports } from './annual-report.service';
import { runScans } from './scans.service';
import { refreshOverviews } from './overview.service';
import { runDeepQueue, runBackfill } from './coverage.service';
import { buildViews } from './market-views.service';
import { buildPeerViews } from './peers.service';
import { runAudioTranscripts } from './audio-transcripts.service';
import { syncCreditRatings } from './ratings.service';
import { syncPresentations } from './presentations.service';
import { snapshot, diff, formatStep, type StepCost } from './usage.service';
import { sendUserAlerts } from './user-alerts.service';

async function send(html: string | null) {
  if (!html) return;
  try { await notifyAsync(html); } catch (err) { console.error('[jobs] Telegram send failed:', String(err)); }
}

function failureNote(label: string, failures: string[]): string | null {
  if (!failures.length) return null;
  return `⚠️ ${escapeHtml(label)}: ${failures.length} problem(s) — ${failures.slice(0, 6).map(escapeHtml).join('; ')}${failures.length > 6 ? '; …' : ''}`;
}

export interface DailyJobsResult {
  saved:      number;
  important:  number;
  signals:    number;
  financials: number;
  reactions:  number;
  fda?:          number;
  orders?:       number;
  shareholding?: number;
  forensic?:     number;   // companies with at least one forensic flag
  annualReports?: number;  // annual reports read this run
  scans?:        number;   // scan matches across companies
  companies?:    number;
  userAlerts?:   number;   // 2026-12-20: alert emails sent to users
  steps?:        StepCost[];   // 2026-12-15 (coverage plan, phase 0): time, NSE calls and Groq tokens per step
}

/** "daily 412s, 520 co | filings 40s nse 2+0 llm 31/9.8k | …" for job_runs. */
export function summarizeDaily(r: DailyJobsResult): string {
  const total = (r.steps ?? []).reduce((a, s) => a + s.seconds, 0);
  return [`${Math.round(total)}s, ${r.companies ?? '?'} co, ${r.saved} filings, ${r.financials} results, ${r.signals} signals`,
    ...(r.steps ?? []).map(formatStep)].join(' | ');
}

let dailyInFlight: Promise<DailyJobsResult> | null = null;

/**
 * 16:00 IST job. Each step runs even if an earlier one failed, and each step's
 * failures are reported in Telegram instead of disappearing into logs.
 * 2026-12-15: market-wide NSE feeds (one call per data type, not per company); alerts only for
 * watched companies; every step's cost is recorded (docs/COVERAGE_PLAN.md).
 */
export function runDailyJobs(targetDate?: string): Promise<DailyJobsResult> {
  if (dailyInFlight) return dailyInFlight;
  dailyInFlight = (async () => {
    const result: DailyJobsResult = { saved: 0, important: 0, signals: 0, financials: 0, reactions: 0, steps: [] };
    const step = async (name: string, detail: string, fn: () => Promise<void>) => {
      updateScrapeStage(name, detail);
      const t0 = Date.now(), u0 = snapshot();
      try {
        await fn();
      } catch (err) {
        console.error(`[jobs] ${name} failed:`, err);
        if (name === 'filings') await send(`⚠️ Daily filings scrape failed: ${escapeHtml(String((err as Error).message ?? err).slice(0, 200))}`);
      }
      const cost = { step: name, seconds: (Date.now() - t0) / 1000, usage: diff(u0) };
      result.steps!.push(cost);
      console.log(`[jobs] ${formatStep(cost)}`);
    };
    const companies = await listCompanies();
    result.companies = companies.length;
    const watched = await watchedTickers();

    await step('filings', 'NSE filings, market-wide', async () => {
      Object.assign(result, await runDailyFilingsScrape(targetDate));
    });

    // 2026-12-20: rating actions from today's credit_rating filings, before the reactions and
    // forensic steps that read them. Rules first; the fast model (its own Groq limit, not the main
    // model's) only for letters the rules can't read, RATING_EXTRACT_PER_RUN a run.
    await step('ratings', 'credit rating actions from rating filings', async () => {
      const r = await syncCreditRatings();
      for (const m of r.messages) await send(m);
      if (r.read) console.log(`[jobs] ratings: ${r.read} filings read, ${r.stored} actions, ${r.modelCalls} by model${r.stoppedByQuota ? ' (Groq daily cap)' : ''}`);
    });
    await step('signals', 'insider trades, SAST, pledges, bulk/block deals', async () => {
      const s = await syncSignals({ sinceDays: 7 });
      result.signals = s.added.length;
      await send(formatSignalsMessage(s.added.filter(x => watched.has(x.ticker))));
      await send(failureNote('Insider/deal fetch', s.failures));
    });

    await step('financials', 'results XBRL', async () => {
      const f = await syncFinancials();
      result.financials = f.stored;
      for (const m of f.messages.filter(x => watched.has(x.ticker))) {
        // Valuation goes with every result: is the quarter already priced in?
        const v = await getValuation(m.ticker).then(valuationLines).catch(() => [] as string[]);
        await send(v.length ? `${m.message}\n\n<b>Valuation</b>\n${v.map(l => `  ${escapeHtml(l)}`).join('\n')}` : m.message);
      }
      await send(failureNote('Results fetch', f.failures));
    });

    await step('fda-orders', 'US FDA events and order wins', async () => {
      const c = await syncCorporateEvents({ sinceDays: 7 });
      await reclassifyVagueFdaEvents(5).catch(() => 0);
      result.fda = c.fda.length;
      result.orders = c.orders.length;
      for (const m of c.messages) await send(m);
      await send(failureNote('FDA/orders fetch', c.failures));
    });

    await step('shareholding', 'quarterly shareholding patterns', async () => {
      const s = await syncShareholding();
      result.shareholding = s.stored;
      for (const m of s.messages) await send(m);
      await send(failureNote('Shareholding fetch', s.failures));
    });

    await step('analysis', 'promises and red flags for quarters still missing them', async () => {
      const a = await runAnalysisCatchUp(Number(process.env.ANALYSIS_CATCHUP_PER_DAY) || 3);
      if (a.done.length) console.log('[jobs] analysis catch-up:', a.done.join(', '), `(${a.remaining} left)`);
    });

    // Keep every company's prices current: the web server can't reach NSE, so /val, the Scorecard,
    // the Market page and Relative Performance read what this job stores.
    await step('prices', 'daily closes, market-wide', async () => {
      const today = istDate(new Date());
      const from = addDays(today, -Math.max(400, Number(process.env.PRICE_HISTORY_DAYS) || 730));
      const p = await syncMarketPrices(from, today, companies.map(c => c.ticker));
      if (p.remaining) console.log(`[jobs] prices: ${p.days} sessions loaded, ${p.remaining} older ones left for the next runs`);
      const failures = [...p.failures];
      for (const t of [NIFTY, NIFTY_500, ...SECTOR_INDICES]) {
        await ensurePrices(t, from, today).catch(err => failures.push(`${t}: ${describeFetchError(err)}`));
      }
      await send(failureNote('Price data', failures));
    });

    await step('reactions', 'price moves after events', async () => {
      const r = await syncPriceReactions();
      result.reactions = r.updated;
      await send(failureNote('Price data', r.failures));
    });

    // 2026-12-14: forensic checks and scans read what the steps above stored (results,
    // shareholding, pledges, filings, prices), so they run after them.
    await step('forensic', 'accounting checks on the filed numbers', async () => {
      const fz = await runForensic();
      result.forensic = fz.flagged;
      for (const m of fz.messages) await send(m);
      await send(failureNote('Forensic checks', fz.failures));
    });

    await step('scans', 'fundamental and holdings scans', async () => {
      const sc = await runScans();
      result.scans = sc.matches;
      await send(sc.message);
      await send(failureNote('Scans', sc.failures));
    });

    // 2026-12-15: Market page, Relative Performance, Results Tracker, Most Scan Matched
    await step('views', 'market page, relative performance, results tracker', async () => {
      const v = await buildViews();
      console.log(`[jobs] views: ${v.stocks} stocks, ${v.results} results this season`);
    });
    // 2026-12-20: peer tables per sector (filed numbers, management score, promises, red flags)
    await step('peers', 'peer comparison by sector', async () => {
      const p = await buildPeerViews();
      console.log(`[jobs] peers: ${p.companies} companies in ${p.sectors} sectors`);
    });

    // History for companies added since the last run (bounded, resumable; deep and covered first)
    await step('backfill', 'history for newly tracked companies', async () => {
      const b = await runBackfill(Number(process.env.BACKFILL_MINUTES_DAILY) || 10);
      if (b.done) console.log(`[jobs] backfill: ${b.done} companies (${b.remaining} left)`);
    });

    // LLM, last: the Groq daily cap is shared with the analysis catch-up above
    await step('deep-queue', 'transcripts for new deep-coverage companies', async () => {
      const q = await runDeepQueue(Number(process.env.DEEP_PER_DAY) || 1);
      if (q.done.length) console.log('[jobs] deep coverage:', q.done.join(', '), `(${q.remaining} waiting)`);
    });

    // 2026-12-21: same-day call analysis from the audio recording (off unless AUDIO_TRANSCRIBE=1:
    // Whisper is billed per audio minute and each call is a full transcript analysis). Before
    // overviews, so a call analysed from its audio gets its company page today.
    if (process.env.AUDIO_TRANSCRIBE === '1') {
      await step('audio', 'earnings calls from their audio recordings', async () => {
        const a = await runAudioTranscripts(Number(process.env.AUDIO_PER_DAY) || 2);
        for (const m of a.messages) await send(m);
        if (a.done.length || a.replaced.length) {
          console.log('[jobs] audio:', a.done.join(', ') || 'none', '| replaced by transcripts:', a.replaced.join(', ') || 'none');
        }
        await send(failureNote('Call audio', a.failures));
      });
    }
    await step('overviews', 'company pages after new earnings calls', async () => {
      const o = await refreshOverviews(Number(process.env.OVERVIEW_PER_DAY) || 2);
      for (const m of o.messages) await send(m);
      if (o.done.length) console.log('[jobs] overviews:', o.done.join(', '), `(${o.remaining} left)`);
    });
    // 2026-12-20: guidance, segments and KPIs from new investor presentations (deep tier, main model)
    await step('presentations', 'investor presentations: guidance, segments, KPIs', async () => {
      const p = await syncPresentations(Number(process.env.PRESENTATIONS_PER_RUN) || 2);
      if (p.done.length) console.log('[jobs] presentations:', p.done.join(', '), `(${p.remaining} left)`);
      await send(failureNote('Presentations', p.failures));
    });

    // 2026-12-20: related-party transactions and contingent liabilities from new annual reports.
    // Finding them is one query on the filings stored above; a PDF is read only for a report not
    // read yet (ANNUAL_REPORTS_PER_RUN, default 1, at most ANNUAL_REPORT_MAX_CHARS sent to the model),
    // so outside May–October this step almost always does nothing. The forensic checks are re-run
    // for a company whose report was read, so its new flags go out today.
    await step('annual-reports', 'related-party and contingent-liability notes from new annual reports', async () => {
      const a = await runAnnualReports();
      result.annualReports = a.done.length;
      if (a.done.length || a.pending) console.log('[jobs] annual reports:', a.done.join(', ') || 'none', `(${a.pending} waiting${a.stoppedByQuota ? ', Groq daily cap' : ''})`);
      if (a.tickers.length) {
        const fz = await runForensic({ tickers: a.tickers });
        for (const m of fz.messages) await send(m);
      }
      await send(failureNote('Annual reports', a.failures));
    });

    // 2026-12-20: emails to users about their own companies, last, so they include what every step
    // above stored. Off unless USER_ALERTS=1; only users who switched email on get one.
    await step('user-alerts', 'alert emails to users who opted in', async () => {
      if (process.env.USER_ALERTS !== '1') return;
      const a = await sendUserAlerts();
      result.userAlerts = a.sent;
      console.log(`[jobs] user alerts: ${a.sent} sent, ${a.skipped} with nothing new, ${a.failures.length} failed`);
      await send(failureNote('User alert emails', a.failures));
    });
    return result;
  })().finally(() => { dailyInFlight = null; });
  return dailyInFlight;
}

let eveningInFlight: Promise<{ sent: string[]; failures: string[] }> | null = null;

/** 19:00 IST job: briefs for results meetings tomorrow. */
export function runEveningJobs(): Promise<{ sent: string[]; failures: string[] }> {
  if (eveningInFlight) return eveningInFlight;
  eveningInFlight = (async () => {
    const r = await sendResultsBriefs();
    await send(failureNote('Results calendar', r.failures));
    return r;
  })().finally(() => { eveningInFlight = null; });
  return eveningInFlight;
}
