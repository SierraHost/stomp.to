import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import * as svc from "../../src/worker/services/pages";
import { CAPS } from "../../src/worker/services/usage";
import {
  confirmSubscription, fileReport, listMessages, listSubscribers, peekSubscription, removeSubscription, sendMessage, subscribe, subscribersCsv,
} from "../../src/worker/services/visitors";
import { makeUser, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

const db = () => getDb(env.DB);
const ORIGIN = "https://stomp.test";

async function page(email = `${uniqueHandle("o")}@example.com`) {
  const owner = await makeUser(email);
  const p = await svc.createPage(db(), owner, uniqueHandle("v"));
  return svc.updateProfile(db(), p.id, { displayName: "Maya" });
}

const linkFrom = (text: string, path: string) => new URL(text.match(new RegExp(`https://stomp\\.test${path}\\?t=[A-Za-z0-9_-]+`))![0]).searchParams.get("t")!;

describe("subscribe (double opt-in)", () => {
  it("emails a confirm link, then confirms, then removes", async () => {
    const p = await page();
    const { sent, mailer } = fakeMailer();
    await subscribe(liveEnv(mailer), p, " Fan@Example.COM ", "web", ORIGIN);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("fan@example.com");
    expect(sent[0]!.from).toEqual({ name: "stomp.to", email: "login@example.com" });
    expect(sent[0]!.subject).toBe("Confirm your subscription to Maya");
    const token = linkFrom(sent[0]!.text!, "/s/confirm");
    expect(linkFrom(sent[0]!.text!, "/s/remove")).toBe(token);
    expect((await listSubscribers(db(), p.id))[0]).toMatchObject({ status: "pending" });

    expect(await peekSubscription(db(), token)).toMatchObject({ status: "pending", pageName: "Maya" });
    await confirmSubscription(db(), token);
    expect((await listSubscribers(db(), p.id))[0]).toMatchObject({ email: "fan@example.com", status: "confirmed" });

    // Already confirmed: no second email, same generic answer.
    await subscribe(liveEnv(mailer), p, "fan@example.com", "mcp", ORIGIN);
    expect(sent).toHaveLength(1);

    await removeSubscription(db(), token);
    expect(await listSubscribers(db(), p.id)).toEqual([]);
    await expect(confirmSubscription(db(), token)).rejects.toMatchObject({ code: "invalid_token" });
  });

  it("re-sends with a fresh token while pending, so only the newest link works", async () => {
    const p = await page();
    const { sent, mailer } = fakeMailer();
    await subscribe(liveEnv(mailer), p, "a@example.com", "web", ORIGIN);
    await subscribe(liveEnv(mailer), p, "a@example.com", "web", ORIGIN);
    const [first, second] = sent.map((m) => linkFrom(m.text!, "/s/confirm"));
    expect(first).not.toBe(second);
    expect(await peekSubscription(db(), first!)).toBeNull();
    expect(await peekSubscription(db(), second!)).not.toBeNull();
    expect(await listSubscribers(db(), p.id)).toHaveLength(1);
  });

  it("refuses when the owner turned sign-ups off, and rejects bad addresses", async () => {
    const p = await page();
    await expect(subscribe(env, { ...p, allowSubscribe: false }, "a@example.com", "web", ORIGIN)).rejects.toMatchObject({ code: "not_found" });
    await expect(subscribe(env, p, "nope", "web", ORIGIN)).rejects.toThrow();
  });

  it("exports confirmed subscribers as CSV, defusing spreadsheet formulas", () => {
    const csv = subscribersCsv([
      { email: "a@example.com", status: "confirmed", via: "web", createdAt: 0, confirmedAt: Date.UTC(2026, 10, 1), phone: "+15035550123", smsConsentAt: Date.UTC(2026, 10, 1) },
      { email: "=cmd@example.com", status: "confirmed", via: "mcp", createdAt: 0, confirmedAt: null, phone: null, smsConsentAt: null },
      { email: "pending@example.com", status: "pending", via: "web", createdAt: 0, confirmedAt: null, phone: null, smsConsentAt: null },
    ]);
    expect(csv).toBe(
      "email,subscribed_at,source,phone,sms_consent_at\na@example.com,2026-11-01T00:00:00.000Z,web,'+15035550123,2026-11-01T00:00:00.000Z\n'=cmd@example.com,1970-01-01T00:00:00.000Z,ai,,\n",
    );
  });
});

describe("sendMessage", () => {
  it("emails the owner with Reply-To set to the visitor, and keeps a copy", async () => {
    const ownerEmail = `${uniqueHandle("own")}@example.com`;
    const p = await page(ownerEmail);
    const { sent, mailer } = fakeMailer();
    await sendMessage(liveEnv(mailer), p, { fromName: "Sam\r\nBcc: x@evil.test", fromEmail: "Sam@Example.com", message: "Hi! Commissions open?" }, "mcp", ORIGIN);
    expect(sent).toHaveLength(1);
    const m = sent[0]!;
    expect(m.to).toBe(ownerEmail);
    expect(m.replyTo).toEqual({ email: "sam@example.com", name: "Sam Bcc: x@evil.test" });
    expect(m.from).toEqual({ name: "Sam Bcc: x@evil.test via stomp.to", email: "login@example.com" });
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.text).toContain("Hi! Commissions open?");
    expect(m.text).toContain("AI assistant");
    expect(await listMessages(db(), p.id)).toHaveLength(1);
  });

  it(`caps messages at ${CAPS.messagesPerPage} a day per page`, async () => {
    const p = await page();
    for (let i = 0; i < CAPS.messagesPerPage; i++) await sendMessage(env, p, { fromName: "A", fromEmail: "a@example.com", message: `m${i}` }, "web", ORIGIN);
    await expect(sendMessage(env, p, { fromName: "A", fromEmail: "a@example.com", message: "one more" }, "web", ORIGIN)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("refuses when messages are off", async () => {
    const p = await page();
    await expect(sendMessage(env, { ...p, allowMessages: false }, { fromName: "A", fromEmail: "a@example.com", message: "x" }, "web", ORIGIN)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("fileReport", () => {
  it("stores the report and emails the contact address from the team's sender", async () => {
    const { sent, mailer } = fakeMailer();
    await fileReport(liveEnv(mailer, { CONTACT_EMAIL: "reports@example.com" }), { handle: "scammer1", reason: "Scam or phishing", details: "Fake bank login", contact: "me@example.com" }, ORIGIN);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "reports@example.com", from: { email: "hello@example.com" }, replyTo: "me@example.com", subject: "Report: Scam or phishing on @scammer1" });
  });

  it("rejects unknown reasons", async () => {
    await expect(fileReport(env, { handle: "x", reason: "Because" as never }, ORIGIN)).rejects.toThrow();
  });
});

describe("phone numbers on the sign-up box", () => {
  it("normalizes numbers to E.164", async () => {
    const { toE164 } = await import("../../src/shared/phone");
    expect(toE164("+1", "(503) 555-0123")).toBe("+15035550123");
    expect(toE164("+1", "1 503 555 0123")).toBe("+15035550123");
    expect(toE164("+44", "07700 900123")).toBe("+447700900123");
    expect(toE164("+1", "+44 7700 900123")).toBe("+447700900123");
    expect(toE164("+1", "555")).toBeNull();
    expect(toE164("+1", "call me")).toBeNull();
  });

  it("stores a number with the consent words, only when asked for and agreed to, and removal deletes it", async () => {
    const { subscriberPhones } = await import("../../src/worker/db/schema");
    const { eq } = await import("drizzle-orm");
    let p = await page();
    const { sent, mailer } = fakeMailer();
    // Not asked for: a number sent anyway is ignored.
    await subscribe(liveEnv(mailer), p, "quiet@example.com", "web", ORIGIN, { dialCode: "+1", number: "5035550100", consent: true });
    expect((await listSubscribers(db(), p.id))[0]).toMatchObject({ email: "quiet@example.com", phone: null });
    p = await svc.updateSettings(db(), p.id, { askPhone: true });
    await expect(subscribe(liveEnv(mailer), p, "fan@example.com", "web", ORIGIN, { dialCode: "+1", number: "5035550123", consent: false })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(subscribe(liveEnv(mailer), p, "fan@example.com", "web", ORIGIN, { dialCode: "+1", number: "12", consent: true })).rejects.toMatchObject({ code: "invalid_input" });
    await subscribe(liveEnv(mailer), p, "fan@example.com", "web", ORIGIN, { dialCode: "+1", number: "(503) 555-0123", consent: true });
    const mail = sent[sent.length - 1]!;
    expect(mail.html).toContain("+15035550123");
    const token = linkFrom(mail.text!, "/s/confirm");
    await confirmSubscription(db(), token);
    const fan = (await listSubscribers(db(), p.id)).find((s) => s.email === "fan@example.com")!;
    expect(fan).toMatchObject({ phone: "+15035550123", status: "confirmed" });
    const [stored] = await db().select().from(subscriberPhones).where(eq(subscriberPhones.pageId, p.id));
    expect(stored!.consentText).toBe("I agree to get text messages from Maya at this number. Consent isn't a condition of any purchase. Message and data rates may apply. Reply STOP to stop.");
    await removeSubscription(db(), token);
    expect(await db().select().from(subscriberPhones).where(eq(subscriberPhones.pageId, p.id))).toHaveLength(0);
  });
});
