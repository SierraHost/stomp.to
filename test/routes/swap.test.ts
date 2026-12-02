import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { usageCounters } from "../../src/worker/db/schema";
import type { Env } from "../../src/worker/env";
import { addContact, listContacts, receiveSwap, setContactTag } from "../../src/worker/services/contacts";
import { weekFacts } from "../../src/worker/services/digest";
import * as svc from "../../src/worker/services/pages";
import { setTurnstileFetcher } from "../../src/worker/services/turnstile";
import { CAPS, today } from "../../src/worker/services/usage";
import { callWith } from "../fixtures/store";
import { call, db, makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

/** A page with a contact card for Ana Ruiz; swap on unless `swap` is false. */
async function cardPage(swap = true) {
  const email = `${uniqueHandle("ana")}@example.com`;
  const owner = await makeUser(email);
  let page = await svc.createPage(db(), owner, uniqueHandle("swap"));
  page = await svc.addBlock(db(), page.id, { type: "contact", name: "Ana Ruiz", email: "ana@acme.example", company: "Acme Co" });
  const card = page.blocks.find((b) => b.type === "contact")!;
  if (swap) page = await svc.updateBlock(db(), page.id, card.id, { swap: true });
  return { page, ownerEmail: email };
}

const form = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

/** Turnstile on, with Siteverify vouching for every "swap" token. */
const SITE = { TURNSTILE_SITE_KEY: "0x4AAAAAAAtest-site", TURNSTILE_SECRET_KEY: "0x4AAAAAAAtest-secret" };
beforeEach(() =>
  setTurnstileFetcher(async (_url, init) => {
    const token = new URLSearchParams(String(init?.body ?? "")).get("response");
    return Response.json(token === "good" ? { success: true, action: "swap", hostname: "stomp.test" } : { success: false, "error-codes": ["invalid-input-response"] });
  }),
);
afterEach(() => setTurnstileFetcher(async () => new Response("no network in tests", { status: 503 })));

const decode = (html: string) => html.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const setUsage = (key: string, count: number) => db().insert(usageCounters).values({ key, day: today(), count }).onConflictDoUpdate({ target: [usageCounters.key, usageCounters.day], set: { count } });

describe("swap contacts: the visitor's form", () => {
  it("shows the form for a card with swap on, and says swapping is off otherwise", async () => {
    const on = await cardPage();
    const res = await callWith({ ...env, ...SITE } as Env, `/${on.page.handle}/swap`);
    expect(res.status).toBe(200);
    const html = decode(await res.text());
    expect(html).toContain("Swap contacts with Ana");
    expect(html).toContain('placeholder="Where you met, or what to talk about"');
    expect(html).toContain('name="dial"');
    expect(html).toContain('data-action="swap"');

    const off = await cardPage(false);
    const closed = await call(`/${off.page.handle}/swap`);
    expect(closed.status).toBe(404);
    expect(decode(await closed.text())).toContain("Ana Ruiz isn't swapping contacts right now.");
  });

  it("stores a swap with the day's tag and emails the owner, with Reply-To the visitor", async () => {
    const { page, ownerEmail } = await cardPage();
    await setContactTag(db(), page.id, "SXSW", Date.now() + 3_600_000);
    const { sent, mailer } = fakeMailer();
    const e = liveEnv(mailer, SITE);
    const fields = { name: "Jordan Lee", email: "Jordan@Example.com", phone: "503 555 0123", dial: "+1", company: "Northwind", note: "Booth 12", "cf-turnstile-response": "good" };
    const res = await callWith(e, `/${page.handle}/swap`, form(fields));
    expect(res.status).toBe(200);
    expect(decode(await res.text())).toContain("Sent to Ana. They'll get your details by email.");
    const [contact] = await listContacts(db(), page.id);
    expect(contact).toMatchObject({ name: "Jordan Lee", email: "jordan@example.com", phone: "+15035550123", company: "Northwind", note: "Booth 12", source: "swap", tag: "SXSW" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(ownerEmail);
    expect(sent[0]!.replyTo).toEqual({ email: "jordan@example.com", name: "Jordan Lee" });
    expect(sent[0]!.subject).toBe("Jordan Lee swapped contacts with you");
    expect(sent[0]!.text).toContain("(503) 555-0123");
    expect(sent[0]!.text).toContain(`https://stomp.test/edit/audience?page=${page.handle}&view=contacts`);

    // A turned-down human check keeps what was typed and stores nothing.
    const again = await callWith(e, `/${page.handle}/swap`, form({ ...fields, name: "Second Try", "cf-turnstile-response": "bad" }));
    expect(again.status).toBe(403);
    expect(await again.text()).toContain('value="Second Try"');
    expect(await listContacts(db(), page.id)).toHaveLength(1);
  });

  it("keeps one contact when the same visitor sends the form twice", async () => {
    const { page } = await cardPage();
    const { sent, mailer } = fakeMailer();
    const e = liveEnv(mailer);
    await receiveSwap(e, page, { name: "Jordan Lee", email: "jordan@example.com" }, ORIGIN);
    // Back button, then sent again with a phone number added: the same person, updated.
    const second = await receiveSwap(e, page, { name: "Jordan Lee", email: "JORDAN@example.com", phone: "503 555 0123" }, ORIGIN);
    expect(second.emailed).toBe(false);
    const list = await listContacts(db(), page.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ email: "jordan@example.com", phone: "+15035550123" });
    expect(sent).toHaveLength(1);
    // A day later it's a new contact.
    await receiveSwap(e, page, { name: "Jordan Lee", phone: "(503) 555-0123" }, ORIGIN, { now: Date.now() + 25 * 3_600_000 });
    expect(await listContacts(db(), page.id)).toHaveLength(2);
  });

  it("emails the first 10 swaps a day, saying so on the 10th, then stores the rest without an email", async () => {
    const { page } = await cardPage();
    const { sent, mailer } = fakeMailer();
    const e = liveEnv(mailer);
    await setUsage(`swapmail:${page.id}`, CAPS.swapEmailsPerPage - 1);
    expect((await receiveSwap(e, page, { name: "Tenth Person", email: "ten@example.com" }, ORIGIN)).emailed).toBe(true);
    expect(sent[0]!.text).toContain("More swaps today go straight to your Contacts without an email.");
    const eleventh = await receiveSwap(e, page, { name: "Eleventh Person", email: "eleven@example.com" }, ORIGIN);
    expect(eleventh.emailed).toBe(false);
    expect(sent).toHaveLength(1);
    expect((await listContacts(db(), page.id)).map((c) => c.name)).toContain("Eleventh Person");
  });

  it("stops at the site-wide swap email cap too", async () => {
    const { page } = await cardPage();
    const { sent, mailer } = fakeMailer();
    await setUsage("swapmail", CAPS.swapEmailsTotal);
    try {
      expect((await receiveSwap(liveEnv(mailer), page, { name: "Late Person", email: "late@example.com" }, ORIGIN)).emailed).toBe(false);
      expect(sent).toHaveLength(0);
    } finally {
      await setUsage("swapmail", 0);
    }
  });

  it("turns down the 201st swap of the day", async () => {
    const { page } = await cardPage();
    await setUsage(`swap:${page.id}`, CAPS.swapsPerPage);
    await expect(receiveSwap(liveEnv(fakeMailer().mailer), page, { name: "Too Late", email: "late@example.com" }, ORIGIN)).rejects.toThrow(/try again tomorrow/i);
    const res = await call(`/${page.handle}/swap`, form({ name: "Too Late", email: "late@example.com" }));
    expect(res.status).toBe(429);
    expect(await res.text()).toMatch(/try again tomorrow/i);
    expect(await listContacts(db(), page.id)).toHaveLength(0);
  });

  it("needs an email or phone, and turns away a card with swap off", async () => {
    const { page } = await cardPage();
    const res = await call(`/${page.handle}/swap`, form({ name: "No Reach" }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Add an email address or a phone number.");
    const off = await cardPage(false);
    await expect(receiveSwap(env as Env, off.page, { name: "X", email: "x@example.com" }, ORIGIN)).rejects.toMatchObject({ code: "not_found", message: "Ana Ruiz isn't swapping contacts right now." });
  });

  it("drops a form with the honeypot filled in", async () => {
    const { page } = await cardPage();
    const res = await call(`/${page.handle}/swap`, form({ name: "Bot", email: "bot@example.com", website: "https://spam.example" }));
    expect(res.status).toBe(200);
    expect(await listContacts(db(), page.id)).toHaveLength(0);
  });

  it("counts the week's new contacts in the Monday summary's facts", async () => {
    const { page } = await cardPage();
    const e = liveEnv(fakeMailer().mailer);
    await receiveSwap(e, page, { name: "This Week", email: "a@example.com" }, ORIGIN);
    await receiveSwap(e, page, { name: "Also This Week", email: "b@example.com" }, ORIGIN, { now: Date.now() - 2 * 86_400_000 });
    await receiveSwap(e, page, { name: "Last Month", email: "c@example.com" }, ORIGIN, { now: Date.now() - 30 * 86_400_000 });
    expect((await weekFacts(db(), page)).contacts).toBe(2);
  });

  it("works before migration 0013: the form says it's almost ready, the summary counts none", async () => {
    const { page } = await cardPage();
    await env.DB.exec("DROP TABLE contacts");
    try {
      const res = await call(`/${page.handle}/swap`, form({ name: "Early", email: "early@example.com" }));
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("almost ready");
      expect((await weekFacts(db(), page)).contacts).toBe(0);
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => x.name.startsWith("0013_"))!;
      for (const q of m.queries) await env.DB.prepare(q).run();
    }
  });

  it("never changes a contact the owner scanned or added: a swap with the same email is a new contact", async () => {
    const { page } = await cardPage();
    const scanned = await addContact(db(), page.id, { name: "Priya Shah", email: "priya@northwind.example", company: "Northwind", note: "Met at the expo" }, "scan");
    const e = liveEnv(fakeMailer().mailer);
    await receiveSwap(e, page, { name: "Not Priya", email: "PRIYA@northwind.example", note: "Overwritten?" }, ORIGIN);
    const list = await listContacts(db(), page.id);
    expect(list).toHaveLength(2);
    expect(list.find((c) => c.id === scanned.id)).toMatchObject({ name: "Priya Shah", company: "Northwind", note: "Met at the expo", source: "scan" });
    expect(list.find((c) => c.id !== scanned.id)).toMatchObject({ name: "Not Priya", email: "priya@northwind.example", source: "swap" });
  });

  it("keeps a private page's swap form behind its passcode", async () => {
    const { page: open0 } = await cardPage();
    const page = await svc.updateSettings(db(), open0.id, { passcode: "sunflower" });
    expect(page.settings.private).toBe(true);
    const locked = await call(`/${page.handle}/swap`);
    expect(locked.status).toBe(302);
    expect(locked.headers.get("location")).toBe(`/${page.handle}`);
    const sent = await call(`/${page.handle}/swap`, form({ name: "Sneaky", email: "sneaky@example.com" }));
    expect(sent.status).toBe(404);
    expect(await sent.text()).not.toContain('name="email"');
    await expect(receiveSwap(env as Env, page, { name: "Sneaky", email: "sneaky@example.com" }, ORIGIN)).rejects.toMatchObject({ code: "not_found" });
    expect(await listContacts(db(), page.id)).toHaveLength(0);

    // With the passcode, the form works.
    const right = await call(`/${page.handle}/unlock-page`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: "sunflower" }).toString() });
    const cookie = right.headers.get("set-cookie")!.split(";")[0]!;
    const open = await call(`/${page.handle}/swap`, { cookie });
    expect(open.status).toBe(200);
    expect(decode(await open.text())).toContain("Swap contacts with Ana");
    const ok = await call(`/${page.handle}/swap`, { ...form({ name: "Friend", email: "friend@example.com" }), cookie });
    expect(ok.status).toBe(200);
    expect((await listContacts(db(), page.id)).map((c) => c.name)).toEqual(["Friend"]);
  });

  it("says where the details go, without promising an email that isn't sent", async () => {
    const { page } = await cardPage();
    const html = decode(await (await call(`/${page.handle}/swap`)).text());
    expect(html).not.toContain("Nobody else sees them");
    expect(html).toContain("They go to Ana Ruiz's contacts on stomp.to.");
    await setUsage(`swapmail:${page.id}`, CAPS.swapEmailsPerPage);
    const res = await call(`/${page.handle}/swap`, form({ name: "No Email", email: "no-email@example.com" }));
    const sent = decode(await res.text());
    expect(sent).toContain("Sent to Ana. Your details are in their contacts.");
    expect(sent).not.toContain("by email");
  });
});
