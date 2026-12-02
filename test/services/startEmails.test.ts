import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newId } from "../../src/worker/db/client";
import { pageMembers, users } from "../../src/worker/db/schema";
import { addBlock, createPage } from "../../src/worker/services/pages";
import { runStartEmails, START_EMAIL_DAYS } from "../../src/worker/services/startEmails";
import { eq } from "drizzle-orm";
import { call, db, makeUser, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

const DAY = 86_400_000;
const ADDRESS = "Example Co, 123 Test St, Testville, CA 90000";
const ORIGIN = "https://stomp.test";

/** Someone who signed up `daysAgo` days before `now`, with an empty page unless `page` is false. */
async function signedUp(now: number, daysAgo: number, page = true) {
  const email = `${uniqueHandle("new")}@example.com`;
  const userId = await makeUser(email);
  await db().update(users).set({ createdAt: now - daysAgo * DAY }).where(eq(users.id, userId));
  const created = page ? await createPage(db(), userId, uniqueHandle("start")) : null;
  return { email, userId, page: created };
}

/** A site's own pages, which three of the emails point at (options.ts links). */
const LINKS = { examples: "/examples", selling: "/selling", signups: "/signups" };

function run(now: number, extra: Record<string, unknown> = { MAILING_ADDRESS: ADDRESS }, links: Record<string, string> = LINKS) {
  const { sent, mailer } = fakeMailer();
  const e = liveEnv(mailer, extra);
  return { sent, go: (at = now) => runStartEmails(e, at, ORIGIN, { links }) };
}

const to = (sent: EmailMessageBuilder[], email: string) => sent.filter((m) => m.to === email);

describe("getting-started emails for people who haven't built their page", () => {
  it("runs on days 1, 3, 7, 10, 15, 18, 21, 25 and 30 after sign-up", () => {
    expect(START_EMAIL_DAYS).toEqual([1, 3, 7, 10, 15, 18, 21, 25, 30]);
  });

  it("sends the first one 24 hours after sign-up, not before, from hello@ with a one-click unsubscribe and the mailing address", async () => {
    const now = Date.now();
    const early = await signedUp(now, 0.9);
    const due = await signedUp(now, 1.05);
    const { sent, go } = run(now);
    await go();
    expect(to(sent, early.email)).toHaveLength(0);
    const [mail] = to(sent, due.email);
    expect(mail).toBeDefined();
    expect(mail!.from).toEqual({ name: "stomp.to", email: "hello@example.com" });
    expect(mail!.subject).toBe(`stomp.test/${due.page!.handle} is one paste away`);
    // The button goes through a click link (services/emailLog.ts) to the editor.
    expect(decodeURIComponent(mail!.text!)).toMatch(new RegExp(`${ORIGIN}/mail/c/\\w+\\?u=/edit\\?from=start-1`));
    expect(mail!.text).toContain(ADDRESS);
    expect(mail!.headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(mail!.headers!["List-Unsubscribe"]).toMatch(/^<https:\/\/stomp\.test\/start-emails\/off\?u=.+&t=.+>$/);
    // Running again the same hour sends nothing new.
    await go();
    expect(to(sent, due.email)).toHaveLength(1);
  });

  it("sends each later email once, on its day, and nothing after day 30", async () => {
    const now = Date.now();
    const { email, userId } = await signedUp(now, 1.05);
    const { sent, go } = run(now);
    const signup = (await db().query.users.findFirst({ where: eq(users.id, userId) }))!.createdAt;
    for (const day of START_EMAIL_DAYS) {
      await go(signup + day * DAY + 60_000);
      await go(signup + day * DAY + 3_600_000);
    }
    await go(signup + 45 * DAY);
    const mine = to(sent, email);
    expect(mine).toHaveLength(9);
    // The click link carries the path encoded (from%3Dstart-N); some emails have a literal "%" in their text.
    expect(mine.map((m) => m.text?.match(/from%3Dstart-(\d)/)?.[1])).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    expect(new Set(mine.map((m) => m.subject)).size).toBe(9);
    expect(decodeURIComponent(mine[2]!.text!)).toContain("u=/examples?from=start-3");
    // The selling email says what selling costs on this deployment (vitest.config.ts: 4%, or Pro at $15).
    expect(mine[6]!.text).toContain("stomp.to keeps 4% of a sale, or nothing with Pro at $15 a month.");
  });

  it("skips the emails about a site's own pages when it has none, and selling's while the store is off", async () => {
    const now = Date.now();
    const { email, userId } = await signedUp(now, 1.05);
    const { sent, go } = run(now, { MAILING_ADDRESS: ADDRESS, STORE_ENABLED: "0" }, { examples: "/examples", selling: "https://elsewhere.example/sell" });
    const signup = (await db().query.users.findFirst({ where: eq(users.id, userId) }))!.createdAt;
    for (const day of START_EMAIL_DAYS) await go(signup + day * DAY + 60_000);
    // Day 7's examples go; day 21's selling (store off, and not a path on the site) and day 25's sign-ups don't.
    expect(to(sent, email).map((m) => m.text?.match(/from%3Dstart-(\d)/)?.[1])).toEqual(["1", "2", "3", "4", "5", "6", "9"]);
  });

  it("sends only the latest email that's due when it falls behind, never a burst", async () => {
    const now = Date.now();
    const { email } = await signedUp(now, 10.2);
    const { sent, go } = run(now);
    await go();
    const mine = to(sent, email);
    expect(mine).toHaveLength(1);
    expect(decodeURIComponent(mine[0]!.text!)).toContain("from=start-4");
  });

  it("stops for good once there's anything on the page", async () => {
    const now = Date.now();
    const { email, page } = await signedUp(now, 1.05);
    const { sent, go } = run(now);
    await go();
    expect(to(sent, email)).toHaveLength(1);
    await addBlock(db(), page!.id, { type: "link", title: "My shop", url: "https://example.com/shop" });
    await go(now + 2.5 * DAY);
    await go(now + 10 * DAY);
    expect(to(sent, email)).toHaveLength(1);
  });

  it("asks someone who never picked a name to pick one", async () => {
    const now = Date.now();
    const { email } = await signedUp(now, 1.05, false);
    const { sent, go } = run(now);
    await go();
    const [mail] = to(sent, email);
    expect(mail!.subject).toBe("Your stomp.to name is waiting");
    // The button goes through a click link (services/emailLog.ts) to the editor.
    expect(decodeURIComponent(mail!.text!)).toMatch(new RegExp(`${ORIGIN}/mail/c/\\w+\\?u=/edit\\?from=start-1`));
  });

  it("leaves out people who joined to help with someone else's page", async () => {
    const now = Date.now();
    const owner = await signedUp(now, 40);
    const helper = await signedUp(now, 1.05, false);
    await db().insert(pageMembers).values({ pageId: owner.page!.id, userId: helper.userId, role: "editor", addedBy: owner.userId, addedAt: now });
    const { sent, go } = run(now);
    await go();
    expect(to(sent, helper.email)).toHaveLength(0);
  });

  it("sends nothing until there's a mailing address to put in the emails", async () => {
    const now = Date.now();
    const { email } = await signedUp(now, 1.05);
    const { sent, go } = run(now, {});
    expect(await go()).toMatchObject({ sent: 0 });
    expect(to(sent, email)).toHaveLength(0);
  });

  it("stops after one click on the unsubscribe link", async () => {
    const now = Date.now();
    const { email } = await signedUp(now, 1.05);
    const { sent, go } = run(now);
    await go();
    const link = to(sent, email)[0]!.headers!["List-Unsubscribe"]!.slice(1, -1).replace(ORIGIN, "");
    const page = await call(link);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Stop getting-started emails");
    const off = await call(link, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    expect(off.status).toBe(200);
    await go(now + 3 * DAY);
    expect(to(sent, email)).toHaveLength(1);
    // A wrong token changes nothing.
    const wrong = await call(`/start-emails/off?u=${newId()}&t=nope`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "" });
    expect(wrong.status).toBe(404);
  });
});

it("has the test env's database", () => expect(env.DB).toBeDefined());
