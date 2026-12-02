import { createScheduledController, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { pastWatch, runTaxWatch, STATE_THRESHOLDS, type StateThreshold } from "../../src/worker/services/taxWatch";
import { fakeMailer, liveEnv } from "../mail";

beforeEach(() => setStoreEnabledForTests(true));
afterEach(() => {
  setStoreEnabledForTests(false);
  vi.restoreAllMocks();
});

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const of = (code: string) => STATE_THRESHOLDS.find((t) => t.state === code)!;
type Sent = { to: string; from: { email: string }; subject: string; text: string; html: string };
const toHello = (sent: unknown[]) => (sent as Sent[]).filter((m) => m.to === "hello@example.com");

/** Sales in a state on a day, as recordPaidSession adds them up. */
const addSales = (state: string, day: string, count: number, cents: number) =>
  env.DB.prepare("INSERT INTO state_totals (state, day, count, cents) VALUES (?, ?, ?, ?) ON CONFLICT (state, day) DO UPDATE SET count = count + excluded.count, cents = cents + excluded.cents")
    .bind(state, day, count, cents)
    .run();

describe("the thresholds table", () => {
  it("covers every state and DC, each checked within the last year against a source", () => {
    const codes = STATE_THRESHOLDS.map((t) => t.state);
    expect(codes).toHaveLength(51);
    expect(new Set(codes).size).toBe(51);
    expect(codes).toContain("DC");
    for (const t of STATE_THRESHOLDS) {
      expect(t.name.length).toBeGreaterThan(3);
      expect(t.source).toMatch(/^https:\/\/[^\s]+$/);
      expect(t.checked).toMatch(/^\d{4}-\d\d-\d\d$/);
      expect(Date.now() - Date.parse(t.checked)).toBeLessThan(365 * DAY);
      if (t.cents === null) expect(t.count).toBeNull();
      if (t.count !== null) expect(t.rule === "and" || t.rule === "or").toBe(true);
      else expect(t.rule).toBeNull();
    }
  });

  it("lists the states without a statewide sales tax with no threshold", () => {
    for (const code of ["DE", "MT", "NH", "OR", "AK"]) expect(of(code)).toMatchObject({ cents: null, count: null, rule: null });
  });

  it("has the states that differ from $100,000", () => {
    expect(of("CA")).toMatchObject({ cents: 50_000_000, count: null });
    expect(of("TX")).toMatchObject({ cents: 50_000_000, count: null });
    expect(of("NY")).toMatchObject({ cents: 50_000_000, count: 100, rule: "and" });
    expect(of("AL")).toMatchObject({ cents: 25_000_000, count: null });
    expect(of("MS")).toMatchObject({ cents: 25_000_000, count: null });
    expect(of("AR")).toMatchObject({ cents: 10_000_000, count: 200, rule: "or" });
    expect(of("FL")).toMatchObject({ cents: 10_000_000, count: null });
  });
});

describe("which states are past 75%", () => {
  const t = (over: Partial<StateThreshold>): StateThreshold => ({ ...of("FL"), ...over });
  it("goes by the amount alone where there's no transaction count", () => {
    const ca = of("CA");
    expect(pastWatch(ca, { count: 1, cents: 37_500_000 })).toBe(false);
    expect(pastWatch(ca, { count: 1, cents: 37_500_001 })).toBe(true);
    expect(pastWatch(ca, { count: 10_000, cents: 100 })).toBe(false);
  });
  it("takes either one where either counts", () => {
    const ar = of("AR");
    expect(pastWatch(ar, { count: 151, cents: 100 })).toBe(true);
    expect(pastWatch(ar, { count: 150, cents: 7_500_000 })).toBe(false);
    expect(pastWatch(ar, { count: 2, cents: 7_600_000 })).toBe(true);
  });
  it("needs both where both must be reached", () => {
    const ny = of("NY");
    expect(pastWatch(ny, { count: 50, cents: 45_000_000 })).toBe(false);
    expect(pastWatch(ny, { count: 90, cents: 30_000_000 })).toBe(false);
    expect(pastWatch(ny, { count: 90, cents: 45_000_000 })).toBe(true);
  });
  it("never flags a state without sales tax", () => {
    expect(pastWatch(of("OR"), { count: 1_000_000, cents: 1_000_000_000 })).toBe(false);
    expect(pastWatch(t({ cents: null, count: null, rule: null }), { count: 9, cents: 9 })).toBe(false);
  });
});

describe("the weekly email", () => {
  it("emails hello@example.com the trailing 12 months per state, flags states past 75%, and goes once a week", async () => {
    // A week of its own, years ahead, so other tests' sales and markers don't meet this one's.
    const now = Date.UTC(2031, 0, 6, 15); // a Monday
    await addSales("CA", iso(now - 10 * DAY), 120, 30_000_000);
    await addSales("CA", iso(now - 200 * DAY), 30, 8_000_000);
    // More than 12 months ago: left out.
    await addSales("TX", iso(now - 400 * DAY), 900, 49_000_000);
    await addSales("TX", iso(now - 30 * DAY), 2, 5_000);
    await addSales("NY", iso(now - 5 * DAY), 50, 45_000_000);
    await addSales("OR", iso(now - 3 * DAY), 3, 4_500);
    const { sent, mailer } = fakeMailer();
    const e = liveEnv(mailer);
    expect(await runTaxWatch(e, now)).toMatchObject({ sent: true, flagged: ["CA"] });
    const [mail] = toHello(sent);
    expect(mail!.from.email).toBe("hello@example.com");
    expect(mail!.subject).toBe("Sales-tax watch: 1 state past 75%");
    expect(mail!.text).toContain("CA California: 150 sales, $380,000.00 of $500,000.00 (76%)");
    expect(mail!.text).toContain("NY New York: 50 sales, $450,000.00");
    expect(mail!.text).toContain("TX Texas: 2 sales, $50.00");
    expect(mail!.text).toContain("OR Oregon: 3 sales, $45.00 (no statewide sales tax)");
    expect(mail!.text).not.toContain("$490,000");
    expect(mail!.text).toMatch(/checked \d{4}-\d\d-\d\d/);

    // The same week again (a re-run, a day later): nothing more.
    expect(await runTaxWatch(e, now)).toMatchObject({ sent: false });
    expect(await runTaxWatch(e, now + DAY)).toMatchObject({ sent: false });
    expect(toHello(sent)).toHaveLength(1);
    // Next week: the next one.
    expect(await runTaxWatch(e, now + 7 * DAY)).toMatchObject({ sent: true });
    expect(toHello(sent)).toHaveLength(2);
  });

  it("says when no state is past 75%, and tries again the same week if the email fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = Date.UTC(2033, 5, 6, 15);
    const failing = liveEnv({ send: async () => Promise.reject(new Error("mail down")) } as unknown as SendEmail);
    await expect(runTaxWatch(failing, now)).rejects.toThrow("mail down");
    const { sent, mailer } = fakeMailer();
    expect(await runTaxWatch(liveEnv(mailer), now)).toMatchObject({ sent: true, flagged: [] });
    expect(toHello(sent)[0]!.subject).toBe("Sales-tax watch: no state past 75%");
  });

  it("sends nothing while the store is off, and goes that week once it's on", async () => {
    const now = Date.UTC(2035, 2, 5, 15); // a Monday
    await addSales("CA", iso(now - 2 * DAY), 3, 9_000);
    // No test override: the env the cron passes in decides, as in production, whatever wrangler.jsonc says.
    setStoreEnabledForTests(null);
    const { sent, mailer } = fakeMailer();
    expect(await runTaxWatch(liveEnv(mailer, { STORE_ENABLED: "0" }), now)).toEqual({ sent: false, flagged: [] });
    expect(toHello(sent)).toHaveLength(0);
    // Nothing marks the week as done, so the watch still goes once the store is on.
    expect(await runTaxWatch(liveEnv(mailer, { STORE_ENABLED: "1" }), now)).toMatchObject({ sent: true });
    expect(toHello(sent)).toHaveLength(1);
  });

  it("follows the store switch, so turning the store off stops it even where STORE_ENABLED says 1", async () => {
    const now = Date.UTC(2035, 2, 12, 15); // a Monday
    await addSales("CA", iso(now - 2 * DAY), 3, 9_000);
    setStoreEnabledForTests(false);
    const { sent, mailer } = fakeMailer();
    expect(await runTaxWatch(liveEnv(mailer, { STORE_ENABLED: "1" }), now)).toEqual({ sent: false, flagged: [] });
    expect(toHello(sent)).toHaveLength(0);
  });

  it("runs on Monday's cron, apart from the weekly summaries", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { sent, mailer } = fakeMailer();
    await worker.scheduled!(createScheduledController({ cron: "0 15 * * MON" }), liveEnv(mailer, { AI: undefined }));
    expect(toHello(sent).filter((m) => m.subject.startsWith("Sales-tax watch"))).toHaveLength(1);
  });
});
