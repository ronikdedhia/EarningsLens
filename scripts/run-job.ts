/**
 * Runs one scheduled job and exits. Used by cron on the Mumbai VM, because NSE
 * blocks Render's US servers (403 since 2026-11-18).
 *
 *   npx tsx scripts/run-job.ts daily     # 16:00 IST: filings, signals, results, FDA, orders, shareholding, prices
 *   npx tsx scripts/run-job.ts evening   # 19:00 IST: results-day briefs
 *   npx tsx scripts/run-job.ts refresh   # Fri 12:00 IST: new transcripts for every company
 *   npx tsx scripts/run-job.ts backfill-checks   # once: history for forensic checks and scans
 *   npx tsx scripts/run-job.ts weekly    # Sat 09:00 IST: the weekly digest
 *   COVERAGE_SEED="nifty500:listed" npx tsx scripts/run-job.ts coverage   # add companies + load their history
 */
import * as dotenv from 'dotenv';
import * as path from 'path';
dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
// Ingest here instead of queueing to Render through QStash.
process.env.QSTASH_TOKEN = '';

import { recordJob } from '../src/backend/services/job-runs.service';

async function main() {
  const job = process.argv[2];
  if (job === 'daily') {
    const { runDailyJobs } = await import('../src/backend/services/jobs.service');
    const { summarizeDaily } = await import('../src/backend/services/jobs.service');
    await recordJob('daily', () => runDailyJobs(), summarizeDaily);
  } else if (job === 'evening') {
    const { runEveningJobs } = await import('../src/backend/services/jobs.service');
    await recordJob('evening', () => runEveningJobs(), r => `briefs sent: ${r.sent.join(', ') || 'none'}; failures: ${r.failures.length}`);
  } else if (job === 'refresh') {
    const { runRefreshAll } = await import('../src/backend/routes/companies.route');
    const { waitForBackgroundAnalysis } = await import('../src/backend/graphs/ingest.graph');
    await recordJob('refresh', async () => { await runRefreshAll(); await waitForBackgroundAnalysis(); return 'done'; }, r => r);
  } else if (job === 'weekly') {
    // 2026-12-15: Saturday 09:00 IST digest
    const { runWeeklyDigest } = await import('../src/backend/services/weekly.service');
    const { storageUpkeep } = await import('../src/backend/services/coverage.service');
    await recordJob('weekly', async () => {
      const text = await runWeeklyDigest();
      const storage = await storageUpkeep().catch(err => `storage upkeep failed: ${String(err).slice(0, 120)}`);
      return `${text.length} chars; ${storage}`;
    }, r => r);
  } else if (job === 'coverage') {
    // 2026-12-15 (docs/COVERAGE_PLAN.md): COVERAGE_SEED="nifty500:listed nifty50:deep all:listed" adds
    // companies, then loads history for up to COVERAGE_BACKFILL_MINUTES (40). Re-run until nothing is left.
    const { seedCoverage, runBackfill } = await import('../src/backend/services/coverage.service');
    await recordJob('coverage', async () => {
      const seeded: string[] = [];
      for (const spec of (process.env.COVERAGE_SEED ?? '').split(/\s+/).filter(Boolean)) {
        if (!/^(nifty50|niftynext50|nifty500|all):(listed|covered|deep)$/.test(spec)) throw new Error(`bad COVERAGE_SEED entry: ${spec}`);
        const [index, tier] = spec.split(':');
        const r = await seedCoverage(index, (tier ?? 'listed') as 'listed' | 'covered' | 'deep');
        seeded.push(`${index}:${tier} +${r.added}/${r.total}`);
      }
      const b = await runBackfill(Number(process.env.COVERAGE_BACKFILL_MINUTES) || 40);
      return `${seeded.join(', ') || 'no seed'}; backfilled ${b.done}, ${b.remaining} left; ${b.failures.length} failures`;
    }, r => r);
  } else if (job === 'backfill-checks') {
    // 2026-12-14: one-off history for the forensic checks and scans, from GitHub Actions
    // (NSE answers its runners): `gh workflow run jobs -f job=backfill-checks`
    const { execFileSync } = await import('node:child_process');
    await recordJob('backfill-checks', async () => {
      // New tables and the statements column first (idempotent)
      execFileSync('npx', ['tsx', 'scripts/init-db.ts'], { stdio: 'inherit' });
      execFileSync('npx', ['tsx', 'scripts/backfill.ts', 'legacy', 'shareholding', 'tags', 'checks'], { stdio: 'inherit' });
      return 'done';
    }, r => r);
  } else {
    console.error('usage: run-job.ts daily|evening|refresh|weekly|coverage|backfill-checks');
    process.exit(2);
  }
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
