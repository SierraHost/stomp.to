import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { reports, usageCounters } from "../../src/worker/db/schema";
import { assertTextAllowed, setContentChecker, workersAiChecker } from "../../src/worker/services/guard";
import { addBlock, createPage, updateBlock } from "../../src/worker/services/pages";
import { setHostResolver } from "../../src/worker/services/safety";
import { startCardPage } from "../../src/worker/services/starters";
import { today } from "../../src/worker/services/usage";
import { db, makeUser, uniqueHandle } from "../helpers";

/** What the checks were asked about, in order. */
let texts: string[] = [];
let hosts: string[] = [];

function watchChecks() {
  texts = [];
  hosts = [];
  setContentChecker({ text: async (_p, t) => (texts.push(t), t.includes("unsafe-test") ? "unsafe" : "safe"), image: async () => "safe" });
  setHostResolver(async (host) => (hosts.push(host), "ok"));
}

// Back to the fakes in test/setup.ts.
afterEach(() => {
  setContentChecker({
    text: async (_pageId, text) => (text.includes("unsafe-test") ? "unsafe" : text.includes("unchecked-test") ? "unchecked" : "safe"),
    image: async (_pageId, _type, body) => (new TextDecoder().decode(body.slice(0, 6)) === "UNSAFE" ? "unsafe" : "safe"),
  });
  setHostResolver(async (host) => (host.endsWith("malware.test") ? "malicious" : host.endsWith("adult.test") ? "adult" : "ok"));
});

const newPage = async () => createPage(db(), await makeUser(), uniqueHandle("chk"));

describe("checks on saves", () => {
  it("don't send words that already passed to the model again, but always send refused ones", async () => {
    watchChecks();
    await assertTextAllowed("p", "Fresh words 1");
    await assertTextAllowed("p", "Fresh words 1");
    expect(texts).toEqual(["Fresh words 1"]);
    await expect(assertTextAllowed("p", "unsafe-test 1")).rejects.toMatchObject({ code: "content_blocked" });
    await expect(assertTextAllowed("p", "unsafe-test 1")).rejects.toMatchObject({ code: "content_blocked" });
    expect(texts).toHaveLength(3);
  });

  it("let words through and flag them when the model takes too long", async () => {
    const fake = { DB: env.DB, AI: { run: () => new Promise(() => {}) } } as unknown as typeof env;
    const checker = workersAiChecker(fake, { text: 20, image: 20 })!;
    expect(await checker.text("pageSlow", "slow words")).toBe("unchecked");
    const flags = await db().select().from(reports).where(eq(reports.handle, "page:pageSlow"));
    expect(flags.map((f) => f.details)).toEqual(["Text (took too long): slow words"]);
  });

  it("check a contact card edit's changed words only, in one call, and skip an unchanged website", async () => {
    let page = await newPage();
    page = await addBlock(db(), page.id, { type: "contact", name: "Card Name A", company: "Acme A", jobTitle: "Owner A", email: "a@acme.example", website: "https://acme-a.example.com" });
    const id = page.blocks[0]!.id;
    watchChecks();
    await updateBlock(db(), page.id, id, { phone: "407 555 0100", dialCode: "+1" });
    expect(texts).toEqual([]);
    await updateBlock(db(), page.id, id, { title: "Card Name B", company: "Acme A", website: "https://acme-a.example.com" });
    expect(texts).toEqual(["Card Name B"]);
    expect(hosts).toEqual([]);
  });

  it("check only the FAQ answers and rule links an edit adds", async () => {
    let page = await newPage();
    page = await addBlock(db(), page.id, { type: "faq", title: "Questions C", items: [{ q: "Where C?", a: "Here C." }, { q: "When C?", a: "Now C." }] });
    const faq = page.blocks[0]!.id;
    page = await addBlock(db(), page.id, { type: "link", title: "Shop C", url: "https://shop-c.example.com/" });
    const link = page.blocks[0]!.id;
    watchChecks();
    await updateBlock(db(), page.id, faq, { faqs: [{ q: "Where C?", a: "Here C." }, { q: "When C?", a: "Later C." }] });
    expect(texts).toEqual(["Later C."]);
    await updateBlock(db(), page.id, link, { url: "https://shop-c.example.com/", title: "Shop C" });
    expect(hosts).toEqual([]);
    expect(texts).toEqual(["Later C."]);
  });

  it("never let a value checked in one field skip the checks of another", async () => {
    let page = await newPage();
    // A bad link typed as a title passes the word checks; moved into the link, it's still looked up.
    page = await addBlock(db(), page.id, { type: "link", title: "https://x.adult.test/", url: "https://shop-d.example.com/" });
    await expect(updateBlock(db(), page.id, page.blocks[0]!.id, { url: "https://x.adult.test/" })).rejects.toMatchObject({ code: "content_blocked" });
    // Bad words inside a link pass the link lookup; moved into the title, they're still checked.
    page = await addBlock(db(), page.id, { type: "link", title: "Shop E", url: "https://shop-e.example.com/?q=unsafe-test" });
    await expect(updateBlock(db(), page.id, page.blocks[0]!.id, { title: "https://shop-e.example.com/?q=unsafe-test" })).rejects.toMatchObject({ code: "content_blocked" });
  });

  it("refuse a business card's phone number before taking one of the day's starts", async () => {
    const user = await makeUser();
    const page = await createPage(db(), user, uniqueHandle("chk"));
    await expect(startCardPage(env, db(), user, page.id, { name: "Ana", phone: "555-0100", dialCode: "+1" })).rejects.toMatchObject({ code: "invalid_input", message: "That doesn't look like a phone number. Include the area code." });
    const used = await db().select().from(usageCounters).where(and(eq(usageCounters.key, `starter:${user}`), eq(usageCounters.day, today())));
    expect(used).toEqual([]);
  });
});
