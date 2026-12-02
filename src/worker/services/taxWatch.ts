/**
 * The weekly sales-tax watch (Monday's cron): one plain email to the site's team (taxWatchTo) with every US state's sales
 * count and amount over the last 12 months, across all sellers (state_totals, which recordPaidSession adds to), flagging
 * each state past 75% of its marketplace-facilitator threshold. A marketplace facilitator counts every sale it
 * facilitates into a state, whoever the seller, so these totals are what the thresholds are measured against. Whether a
 * site that takes a platform fee on Stripe-hosted checkouts on sellers' own accounts is a marketplace facilitator is a
 * question for a sales-tax adviser: this is the early warning either way.
 *
 * States measure over different periods (the calendar year, the last 12 months, the last four quarters) and some count
 * only taxable sales, so the watch's trailing 12 months of all sales errs early. Check each threshold again at its
 * source when a state comes close, and re-check the table (and bump `checked`) at least once a year.
 */
import type { Env } from "../env";
import { formatCents } from "./products";
import { contactEmail, emailHtml, type Mail, sendMail } from "./mail";
import { storeEnabled, storeRead } from "./store";

export type StateThreshold = {
  /** Two-letter code, as Stripe gives a US address's state. */
  state: string;
  name: string;
  /** The marketplace-facilitator threshold in sales (cents); null where there's no statewide sales tax. */
  cents: number | null;
  /** The number of sales (transactions), where the state counts them too. */
  count: number | null;
  /** How the two combine: "or" (either one), "and" (both); null without a count. */
  rule: "and" | "or" | null;
  /** When this was last checked against `source` (YYYY-MM-DD). */
  checked: string;
  source: string;
  note?: string;
};

/**
 * Sources, all read on 2026-11-24:
 * - Sales Tax Institute, "Economic Nexus State by State Chart", as of 8/1/2026: each state's threshold, which applies to
 *   marketplace facilitators too, counting all the sales they facilitate (STI).
 * - Streamlined Sales Tax Governing Board, "Marketplace Facilitator State Guidance": the facilitator thresholds of
 *   Georgia ($100,000, no transaction count) and Oklahoma ($10,000: collect, or notice and reporting instead) (SST).
 * - Connecticut DRS, OCG-8: a marketplace facilitator facilitates at least $250,000 in the prior 12 months (CT_DRS).
 * - Pennsylvania Department of Revenue, online retailers: more than $100,000, the notice option gone (PA_DOR).
 * - Kentucky's 200-transaction test ended August 1, 2026 (HB 757), Illinois's on January 1, 2026 and Utah's on July 1,
 *   2025, as the STI chart shows.
 */
const STI = "https://www.salestaxinstitute.com/resources/economic-nexus-state-guide";
const SST = "https://www.streamlinedsalestax.org/for-businesses/marketplace-facilitator";
const CT_DRS = "https://portal.ct.gov/-/media/drs/publications/ocg/ocg-8.pdf";
const PA_DOR = "https://www.pa.gov/agencies/revenue/resources/tax-types-and-information/sales-use-and-hotel-occupancy-tax/online-retailers";
const CHECKED = "2026-11-24";

/** Dollars in cents. */
const usd = (dollars: number) => dollars * 100;
const amount = (state: string, name: string, dollars: number, source = STI, note?: string): StateThreshold => ({
  state,
  name,
  cents: usd(dollars),
  count: null,
  rule: null,
  checked: CHECKED,
  source,
  ...(note && { note }),
});
const either = (state: string, name: string, dollars: number, count: number): StateThreshold => ({ state, name, cents: usd(dollars), count, rule: "or", checked: CHECKED, source: STI });
const none = (state: string, name: string, note = "No statewide sales tax"): StateThreshold => ({ state, name, cents: null, count: null, rule: null, checked: CHECKED, source: STI, note });

/** Every state and DC, with its marketplace-facilitator threshold. */
export const STATE_THRESHOLDS: StateThreshold[] = [
  amount("AL", "Alabama", 250_000),
  none("AK", "Alaska", "No statewide sales tax (some towns collect through the Alaska Remote Seller Sales Tax Commission, $100,000)"),
  amount("AZ", "Arizona", 100_000),
  either("AR", "Arkansas", 100_000, 200),
  amount("CA", "California", 500_000),
  amount("CO", "Colorado", 100_000),
  amount("CT", "Connecticut", 250_000, CT_DRS, "A marketplace facilitator: $250,000 facilitated in the prior 12 months (sellers on their own: $100,000 and 200 sales)"),
  none("DE", "Delaware"),
  either("DC", "District of Columbia", 100_000, 200),
  amount("FL", "Florida", 100_000),
  amount("GA", "Georgia", 100_000, SST, "Marketplace facilitators: $100,000, no transaction count"),
  either("HI", "Hawaii", 100_000, 200),
  amount("ID", "Idaho", 100_000),
  amount("IL", "Illinois", 100_000, STI, "The 200-transaction test ended January 1, 2026"),
  amount("IN", "Indiana", 100_000),
  amount("IA", "Iowa", 100_000),
  amount("KS", "Kansas", 100_000, STI, "Marketplace facilitators count taxable sales"),
  amount("KY", "Kentucky", 100_000, STI, "The 200-transaction test ended August 1, 2026"),
  amount("LA", "Louisiana", 100_000),
  amount("ME", "Maine", 100_000),
  either("MD", "Maryland", 100_000, 200),
  amount("MA", "Massachusetts", 100_000),
  either("MI", "Michigan", 100_000, 200),
  either("MN", "Minnesota", 100_000, 200),
  amount("MS", "Mississippi", 250_000),
  amount("MO", "Missouri", 100_000),
  none("MT", "Montana"),
  either("NE", "Nebraska", 100_000, 200),
  either("NV", "Nevada", 100_000, 200),
  none("NH", "New Hampshire"),
  either("NJ", "New Jersey", 100_000, 200),
  amount("NM", "New Mexico", 100_000),
  { state: "NY", name: "New York", cents: usd(500_000), count: 100, rule: "and", checked: CHECKED, source: STI, note: "More than $500,000 and more than 100 sales, over the last four quarters" },
  amount("NC", "North Carolina", 100_000),
  amount("ND", "North Dakota", 100_000),
  either("OH", "Ohio", 100_000, 200),
  amount("OK", "Oklahoma", 10_000, SST, "Marketplace facilitators from $10,000: collect, or follow notice and reporting rules instead (remote sellers: $100,000)"),
  none("OR", "Oregon"),
  amount("PA", "Pennsylvania", 100_000, PA_DOR),
  either("RI", "Rhode Island", 100_000, 200),
  amount("SC", "South Carolina", 100_000),
  amount("SD", "South Dakota", 100_000),
  amount("TN", "Tennessee", 100_000),
  amount("TX", "Texas", 500_000),
  amount("UT", "Utah", 100_000),
  either("VT", "Vermont", 100_000, 200),
  either("VA", "Virginia", 100_000, 200),
  amount("WA", "Washington", 100_000),
  either("WV", "West Virginia", 100_000, 200),
  amount("WI", "Wisconsin", 100_000),
  amount("WY", "Wyoming", 100_000),
];

/** The share of a threshold that gets a state flagged. */
export const WATCH_SHARE = 0.75;

export type StateSales = { count: number; cents: number };

/** Past 75%: of the amount; of either the amount or the count where either counts; of both where both must be reached. */
export function pastWatch(t: StateThreshold, s: StateSales): boolean {
  if (t.cents === null) return false;
  const money = s.cents > t.cents * WATCH_SHARE;
  if (t.count === null) return money;
  const sales = s.count > t.count * WATCH_SHARE;
  return t.rule === "and" ? money && sales : money || sales;
}

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
const percent = (part: number, whole: number) => `${Math.floor((part / whole) * 100)}%`;
const longDay = (ms: number) => new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/** The Monday (UTC) of `now`'s week: the watch goes once per week. */
function mondayOf(now: number): string {
  const d = new Date(now);
  return iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY);
}

/** One state's line: "CA California: 150 sales, $380,000.00 of $500,000.00 (76%)". */
function line(code: string, t: StateThreshold | undefined, s: StateSales): string {
  const head = `${code}${t ? ` ${t.name}` : ""}: ${plural(s.count, "sale")}, ${formatCents(s.cents)}`;
  if (!t) return `${head} (not a state in the watch's table)`;
  if (t.cents === null) return `${head} (${t.note?.startsWith("No statewide") ? "no statewide sales tax" : t.note})`;
  const money = ` of ${formatCents(t.cents)} (${percent(s.cents, t.cents)})`;
  if (t.count === null) return head + money;
  return `${head}${money}, ${t.rule} ${s.count.toLocaleString("en-US")} of ${plural(t.count, "sale")} (${percent(s.count, t.count)})`;
}

/** The week's email, from each state's sales over the last 12 months. */
export function taxWatchMail(totals: Map<string, StateSales>, now: number, to: string): { mail: Mail; flagged: string[] } {
  const byCode = new Map(STATE_THRESHOLDS.map((t) => [t.state, t]));
  const states = [...totals.entries()].sort((a, b) => b[1].cents - a[1].cents || a[0].localeCompare(b[0]));
  const flagged = states.filter(([code, s]) => byCode.has(code) && pastWatch(byCode.get(code)!, s));
  const n = flagged.length;
  const subject = n ? `Sales-tax watch: ${plural(n, "state")} past 75%` : "Sales-tax watch: no state past 75%";
  const intro = `Sales per US state over the 12 months to ${longDay(now)}, across every stomp.to seller.`;
  const past = n ? ["Past 75% of a marketplace-facilitator threshold:", ...flagged.map(([code, s]) => line(code, byCode.get(code), s))] : ["No state is past 75% of its threshold."];
  const all = states.length ? ["Every state with sales:", ...states.map(([code, s]) => line(code, byCode.get(code), s))] : ["No sales in the last 12 months."];
  const caveat = `States measure over different periods and some count only taxable sales, so this is an early warning, not a filing decision. Thresholds checked ${CHECKED}; each one's source is in src/worker/services/taxWatch.ts.`;
  const text = [intro, "", ...past, "", ...all, "", caveat].join("\n");
  return {
    flagged: flagged.map(([code]) => code),
    mail: {
      kind: "tax-watch",
      from: "team",
      to,
      subject,
      text,
      html: emailHtml({ title: subject, paragraphs: [intro, past.join("\n"), all.join("\n")], footer: caveat }),
    },
  };
}

/** Who gets the watch: TAX_WATCH_EMAIL, else the contact address (CONTACT_EMAIL). Null when neither is set. */
export const taxWatchTo = (env: Pick<Env, "TAX_WATCH_EMAIL" | "CONTACT_EMAIL">): string | null => env.TAX_WATCH_EMAIL?.trim() || contactEmail(env);

/**
 * Sends the week's watch, once per week (a marker for the week's Monday; a re-run sends nothing, and a failed email
 * gives the marker back so a re-run can). Nothing while the store is off (STORE_ENABLED), before migration 0008, or
 * with nobody to send it to (taxWatchTo).
 */
export async function runTaxWatch(env: Env, now = Date.now()): Promise<{ sent: boolean; flagged: string[] }> {
  const to = taxWatchTo(env);
  if (!storeEnabled(env) || !to) return { sent: false, flagged: [] };
  const since = new Date(now);
  since.setUTCFullYear(since.getUTCFullYear() - 1);
  const rows = await storeRead(
    async () =>
      (
        await env.DB.prepare("SELECT upper(trim(state)) AS state, SUM(count) AS count, SUM(cents) AS cents FROM state_totals WHERE day > ? AND day <= ? GROUP BY upper(trim(state))")
          .bind(iso(since.getTime()), iso(now))
          .all<{ state: string; count: number; cents: number }>()
      ).results,
    null,
  );
  if (!rows) return { sent: false, flagged: [] };
  const week = mondayOf(now);
  const marked = await env.DB.prepare("INSERT INTO usage_counters (key, day, count) VALUES ('tax-watch', ?, 1) ON CONFLICT DO NOTHING RETURNING count").bind(week).first();
  if (!marked) return { sent: false, flagged: [] };
  const release = () => env.DB.prepare("DELETE FROM usage_counters WHERE key = 'tax-watch' AND day = ?").bind(week).run();
  const { mail, flagged } = taxWatchMail(new Map(rows.map((r) => [r.state, { count: r.count, cents: r.cents }])), now, to);
  let sent: boolean;
  try {
    sent = await sendMail(env, mail);
  } catch (e) {
    await release();
    throw e;
  }
  if (!sent) await release();
  return { sent, flagged };
}
