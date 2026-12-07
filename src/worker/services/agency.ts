import { platformBilling } from "../billing";
import { getDb } from "../db/client";
import type { Env } from "../env";
import { countClientPages } from "./members";
import { staffReady } from "./staff";

/**
 * The Agency job's own cron trigger (wrangler.jsonc), daily at 04:37 UTC: alone in its run, so the daily housekeeping
 * at 04:17 can't use up the run's database queries before it.
 */
export const AGENCY_CRON = "37 4 * * *";

/**
 * Stripe updates a run asks for at most (each also reads and writes its plan: about 400 queries, of the 1,000 one run
 * may make). The rest wait a day, and the next run starts further along, so the same accounts don't always wait.
 */
export const AGENCY_UPDATES_A_RUN = 200;

/**
 * The accounts in the order today's run takes them: as listed while they fit in one run; past that, starting where
 * the day's turn falls (each day moves on by a run's share), so every account gets its turn within a few days.
 */
export function todaysTurn<T>(list: T[], now: number, perRun = AGENCY_UPDATES_A_RUN): T[] {
  if (list.length <= perRun) return list;
  const start = (Math.floor(now / 86_400_000) * perRun) % list.length;
  return [...list.slice(start), ...list.slice(0, start)];
}

/**
 * The daily job that keeps each Agency bill in step with the account's client pages. It counts every live account's
 * client pages in a few grouped reads, then, where the bill says otherwise, sets the subscription's quantity
 * (billing/, setAgencyClients; Stripe prorates). Each account is its own try, so one Stripe failure doesn't stop the
 * rest, and nothing with Stripe's ids is logged. Custom domains whose page stopped being a client page are stopped by
 * the daily housekeeping's own job (services/domains.ts, runDomainJobs), a day or so later.
 */
export async function runAgencyBilling(env: Env, now = Date.now()): Promise<string> {
  const db = getDb(env.DB);
  if (!(await staffReady(db))) return "skipped: migration 0016 isn't applied";
  const billing = platformBilling(env);
  const live = await billing.liveAgencies();
  const counts = await countClientPages(db, live.map((a) => a.userId));
  const n = { updated: 0, unchanged: 0, skipped: 0, failed: 0, waiting: 0 };
  const changed: { userId: string; count: number }[] = [];
  for (const account of live) {
    const count = Math.max(1, counts.get(account.userId) ?? 0);
    if (count === account.billedClients) n.unchanged++;
    else changed.push({ userId: account.userId, count });
  }
  for (const [i, account] of todaysTurn(changed, now).entries()) {
    if (i >= AGENCY_UPDATES_A_RUN) {
      n.waiting++;
      continue;
    }
    try {
      n[await billing.setAgencyClients(account.userId, account.count, now)]++;
    } catch (e) {
      n.failed++;
      console.error(`Agency client count failed for one account: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return `${n.updated} updated, ${n.unchanged} unchanged, ${n.skipped} skipped, ${n.failed} failed${n.waiting ? `, ${n.waiting} wait for tomorrow` : ""}`;
}
