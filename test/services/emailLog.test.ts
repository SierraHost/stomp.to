import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { emailLog, users } from "../../src/worker/db/schema";
import { cleanupEmailLog, emailStats } from "../../src/worker/services/emailLog";
import { sendMail } from "../../src/worker/services/mail";
import { addBlock, createPage } from "../../src/worker/services/pages";
import { runStartEmails } from "../../src/worker/services/startEmails";
import { call, db, makeUser, signIn, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

const DAY = 86_400_000;
const ORIGIN = "https://stomp.test";
const STAFF = env.ADMIN_EMAILS!.split(",")[0]!.trim();

const logFor = (to: string) => db().select().from(emailLog).where(eq(emailLog.to, to));

/** Someone who signed up `daysAgo` days ago, with an empty page. */
async function newcomer(now: number, daysAgo: number) {
  const email = `${uniqueHandle("log")}@example.com`;
  const userId = await makeUser(email);
  await db().update(users).set({ createdAt: now - daysAgo * DAY }).where(eq(users.id, userId));
  const page = await createPage(db(), userId, uniqueHandle("log"));
  return { email, userId, page };
}

async function startEmail(now: number, daysAgo = 1.05) {
  const who = await newcomer(now, daysAgo);
  const { sent, mailer } = fakeMailer();
  const e = liveEnv(mailer, { MAILING_ADDRESS: "Example Co, 123 Test St, Testville, CA 90000" });
  await runStartEmails(e, now, ORIGIN);
  const [row] = await logFor(who.email);
  return { ...who, e, sent, row: row! };
}

describe("the email log", () => {
  it("records every email sent: what kind, who to, the subject and when, untracked unless asked", async () => {
    const { mailer } = fakeMailer();
    const to = `${uniqueHandle("plain")}@example.com`;
    await sendMail(liveEnv(mailer), { kind: "purchase-code", from: "login", to, subject: "Your code", text: "123456", html: "<p>123456</p>" });
    const [row] = await logFor(to);
    expect(row).toMatchObject({ kind: "purchase-code", to, subject: "Your code", tracked: false, opens: 0, clicks: 0 });
    expect(row!.sentAt).toBeGreaterThan(Date.now() - 60_000);
  });

  it("logs nothing when no email went out (local dev and tests)", async () => {
    const to = `${uniqueHandle("dev")}@example.com`;
    await sendMail(env, { kind: "purchase-code", from: "login", to, subject: "Your code", text: "1", html: "<p>1</p>" });
    expect(await logFor(to)).toHaveLength(0);
  });

  it("tracks getting-started emails: an open pixel, and the button goes through a click link", async () => {
    const { sent, row, email } = await startEmail(Date.now());
    expect(row).toMatchObject({ kind: "start-1", tracked: true });
    const mail = sent.find((m) => m.to === email)!;
    expect(mail.html).toContain(`${ORIGIN}/mail/o/${row.id}.gif`);
    expect(mail.html).toContain(`${ORIGIN}/mail/c/${row.id}?u=%2Fedit%3Ffrom%3Dstart-1`);
    expect(mail.text).toContain(`${ORIGIN}/mail/c/${row.id}?u=%2Fedit%3Ffrom%3Dstart-1`);
    // The unsubscribe link is never a tracked click.
    expect(mail.headers!["List-Unsubscribe"]).toContain("/start-emails/off?");
  });

  it("counts opens from the pixel", async () => {
    const { row } = await startEmail(Date.now());
    const res = await call(`/mail/o/${row.id}.gif`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/gif");
    expect(res.headers.get("cache-control")).toContain("no-store");
    await call(`/mail/o/${row.id}.gif`);
    const [after] = await db().select().from(emailLog).where(eq(emailLog.id, row.id));
    expect(after).toMatchObject({ opens: 2 });
    expect(after!.openedAt).toBeGreaterThan(0);
  });

  it("counts clicks and sends people on, only ever to a stomp.to page", async () => {
    const { row } = await startEmail(Date.now());
    const res = await call(`/mail/c/${row.id}?u=${encodeURIComponent("/edit?from=start-1")}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/edit?from=start-1`);
    const [after] = await db().select().from(emailLog).where(eq(emailLog.id, row.id));
    expect(after).toMatchObject({ clicks: 1 });
    // A click is also an open, for mail apps that block the pixel.
    expect(after!.openedAt).toBeGreaterThan(0);
    // A tab or newline after the first slash: the URL parser drops it and would read "//evil.example".
    for (const bad of ["//evil.example/x", "https://evil.example/x", "/\\evil.example", "javascript:alert(1)", "/\t/evil.example", "/\n/evil.example", "/\r\n/evil.example/x"]) {
      const r = await call(`/mail/c/${row.id}?u=${encodeURIComponent(bad)}`);
      expect(r.headers.get("location")).toBe(`${ORIGIN}/`);
    }
  });

  it("answers unknown ids without an error, and counts nothing", async () => {
    expect((await call("/mail/o/nope.gif")).status).toBe(200);
    const res = await call(`/mail/c/nope?u=${encodeURIComponent("/edit")}`);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/edit`);
  });

  it("credits the last getting-started email when someone starts their page", async () => {
    const now = Date.now();
    const { e, row, page, userId } = await startEmail(now);
    await addBlock(db(), page.id, { type: "link", title: "My shop", url: "https://example.com/shop" });
    const signup = (await db().query.users.findFirst({ where: eq(users.id, userId) }))!.createdAt;
    await runStartEmails(e, signup + 3 * DAY + 60_000, ORIGIN);
    const [after] = await db().select().from(emailLog).where(eq(emailLog.id, row.id));
    expect(after!.convertedAt).toBeGreaterThan(0);
  });

  it("adds it up by email for the dashboard, with the latest emails", async () => {
    const now = Date.now();
    const { row } = await startEmail(now);
    await call(`/mail/o/${row.id}.gif`);
    await call(`/mail/c/${row.id}?u=%2Fedit`);
    const stats = await emailStats(db(), now - DAY);
    const start1 = stats.kinds.find((k) => k.kind === "start-1")!;
    expect(start1.label).toBe("Getting started, day 1");
    expect(start1.sent).toBeGreaterThanOrEqual(1);
    expect(start1.opened).toBeGreaterThanOrEqual(1);
    expect(start1.clicked).toBeGreaterThanOrEqual(1);
    expect(start1.tracked).toBe(true);
    expect(stats.recent.some((r) => r.id === row.id && r.opened && r.clicked)).toBe(true);
  });

  it("shows staff the emails on /admin", async () => {
    const { email } = await startEmail(Date.now());
    const res = await call("/admin?days=7", { cookie: await signIn(STAFF) });
    const html = await res.text();
    expect(html).toContain("Emails");
    expect(html).toContain("Getting started, day 1");
    expect(html).toContain(email);
  });

  it("forgets emails after 90 days", async () => {
    const { row } = await startEmail(Date.now());
    await db().update(emailLog).set({ sentAt: Date.now() - 91 * DAY }).where(eq(emailLog.id, row.id));
    await cleanupEmailLog(db());
    expect(await db().select().from(emailLog).where(eq(emailLog.id, row.id))).toHaveLength(0);
  });
});
