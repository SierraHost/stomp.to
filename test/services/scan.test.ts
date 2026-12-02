import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { usageCounters } from "../../src/worker/db/schema";
import type { AiLike } from "../../src/worker/services/ai";
import { DRAFT_MODEL } from "../../src/worker/services/ai";
import * as svc from "../../src/worker/services/pages";
import { setHostResolver } from "../../src/worker/services/safety";
import { resolveScan, VISION_MODEL } from "../../src/worker/services/scan";
import { CAPS, today, usageToday } from "../../src/worker/services/usage";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

/** The scanner: a page with a contact card (so it can swap back) unless `card` is false. */
async function scanner(card = true) {
  const userId = await makeUser();
  let page = await svc.createPage(db(), userId, uniqueHandle("scn"));
  if (card) page = await svc.addBlock(db(), page.id, { type: "contact", name: "Sam Scanner", email: "sam@scanner.example" });
  return { userId, page };
}

/** A fetcher that answers from a table of URLs and records what was asked. */
function sites(table: Record<string, () => Response | Promise<Response>>) {
  const asked: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(url);
    const answer = table[url];
    return answer ? answer() : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { asked, fetcher };
}
const html = (body: string) => () => new Response(`<!doctype html><html><head><title>Card</title></head><body>${body}</body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
const noNetwork = sites({}).fetcher;

/** An AI that answers with `json` and records its calls. */
function stubAi(json: Record<string, unknown> = {}) {
  const calls: { model: string; input: Record<string, unknown> }[] = [];
  const ai: AiLike = { run: vi.fn(async (model: string, input: Record<string, unknown>) => (calls.push({ model, input }), { response: JSON.stringify(json) })) };
  return { ai, calls };
}

const JORDAN_VCF = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Jordan Lee\r\nORG:Acme Co\r\nEMAIL:jordan@acme.example\r\nEND:VCARD\r\n";

describe("resolveScan", () => {
  it("reads a vCard or MECARD code on the spot, with no AI and no cap", async () => {
    const { userId, page } = await scanner();
    const { ai, calls } = stubAi();
    await db().insert(usageCounters).values({ key: `scan:${userId}`, day: today(), count: CAPS.scansPerUser });
    expect(await resolveScan(env, db(), userId, page, { qr: JORDAN_VCF }, { ai, fetcher: noNetwork })).toMatchObject({ name: "Jordan Lee", company: "Acme Co", email: "jordan@acme.example", warning: null, offerSwapBack: false });
    expect((await resolveScan(env, db(), userId, page, { qr: "MECARD:N:Shah,Priya;TEL:5035550123;;" }, { ai, fetcher: noNetwork })).phone).toBe("+15035550123");
    expect(calls).toHaveLength(0);
  });

  it("reads a stomp.to page's own card, and offers to swap back when theirs takes swaps", async () => {
    const theirs = await scanner(false);
    let their = await svc.updateProfile(db(), theirs.page.id, { displayName: "Ana" });
    their = await svc.addBlock(db(), their.id, { type: "contact", name: "Ana Ruiz", email: "ana@acme.example", company: "Acme Co", jobTitle: "Sales Director" });
    const card = their.blocks.find((b) => b.type === "contact")!;
    await svc.updateBlock(db(), their.id, card.id, { swap: true });
    const me = await scanner();
    const { fetcher, asked } = sites({});
    const draft = await resolveScan(env, db(), me.userId, me.page, { qr: `${ORIGIN}/${their.handle}?src=qr` }, { fetcher, origin: ORIGIN });
    expect(draft).toMatchObject({ name: "Ana Ruiz", email: "ana@acme.example", company: "Acme Co", jobTitle: "Sales Director", sourceDetail: `${ORIGIN}/${their.handle}`, offerSwapBack: true, warning: null });
    // Links to the site's own address (SITE_URL, with or without www.) work from a printed code too, and nothing is fetched.
    const site = { ...env, SITE_URL: "https://links.example.com" };
    for (const qr of [`https://links.example.com/${their.handle}`, `https://www.links.example.com/${their.handle}`]) {
      expect((await resolveScan(site, db(), me.userId, me.page, { qr }, { fetcher, origin: ORIGIN })).name, qr).toBe("Ana Ruiz");
    }
    expect(asked).toEqual([]);
    // No card of your own to send back: no offer.
    const bare = await scanner(false);
    expect((await resolveScan(env, db(), bare.userId, bare.page, { qr: `${ORIGIN}/${their.handle}` }, { fetcher, origin: ORIGIN })).offerSwapBack).toBe(false);
  });

  it("follows a page's link to its .vcf file", async () => {
    const { userId, page } = await scanner();
    const { ai, calls } = stubAi();
    const { fetcher } = sites({
      "https://cards.example/jordan": html('<h1>Jordan</h1><a class="btn" href="/jordan.vcf?dl=1">Save contact</a>'),
      "https://cards.example/jordan.vcf?dl=1": () => new Response(JORDAN_VCF, { headers: { "content-type": "text/vcard" } }),
    });
    const draft = await resolveScan(env, db(), userId, page, { qr: "https://cards.example/jordan" }, { fetcher, ai });
    expect(draft).toMatchObject({ name: "Jordan Lee", email: "jordan@acme.example", website: "https://cards.example/jordan", sourceDetail: "https://cards.example/jordan", warning: null });
    expect(calls).toHaveLength(0);
  });

  it("reads schema.org Person data", async () => {
    const { userId, page } = await scanner();
    const person = { "@context": "https://schema.org", "@graph": [{ "@type": "WebPage" }, { "@type": "Person", name: "Priya Shah", email: "mailto:priya@northwind.example", telephone: "+1 503 555 0123", jobTitle: "CTO", worksFor: { "@type": "Organization", name: "Northwind" } }] };
    const { fetcher } = sites({ "https://card.example/priya": html(`<script type="application/ld+json">${JSON.stringify(person)}</script><p>Hello</p>`) });
    expect(await resolveScan(env, db(), userId, page, { qr: "https://card.example/priya" }, { fetcher })).toMatchObject({
      name: "Priya Shah", email: "priya@northwind.example", phone: "+15035550123", jobTitle: "CTO", company: "Northwind", website: "https://card.example/priya",
    });
  });

  it("asks the AI to read a page that only has text, keeping only details found there", async () => {
    const { userId, page } = await scanner();
    const { ai, calls } = stubAi({ name: "Dana Whitfield", email: "dana@whitfield.example", phone: "212 555 0147", company: "Whitfield Design", website: "https://made-up.example" });
    const { fetcher } = sites({ "https://whitfield.example/": html("<script>var x = 1</script><h1>Dana Whitfield</h1><p>Founder, Whitfield Design. dana@whitfield.example</p>") });
    const draft = await resolveScan(env, db(), userId, page, { qr: "https://whitfield.example/" }, { fetcher, ai });
    expect(calls[0]!.model).toBe(DRAFT_MODEL);
    const prompt = JSON.stringify(calls[0]!.input);
    expect(prompt).toContain("Founder, Whitfield Design");
    expect(prompt).not.toContain("var x");
    // The phone and website aren't on the page, so they're dropped; the page's own link is the website.
    expect(draft).toMatchObject({ name: "Dana Whitfield", email: "dana@whitfield.example", phone: null, company: "Whitfield Design", website: "https://whitfield.example/", warning: null });
  });

  it("never opens profiles on sites that hide them", async () => {
    const { userId, page } = await scanner();
    const { fetcher, asked } = sites({});
    const links = [
      ["https://www.linkedin.com/in/jordanlee", "LinkedIn"], ["https://www.linkedin.com./in/jordanlee", "LinkedIn"], ["https://lnkd.in/abc123", "LinkedIn"],
      ["https://instagram.com/jordan", "Instagram"], ["https://instagr.am/jordan", "Instagram"], ["https://x.com/jordan", "X"], ["https://www.tiktok.com/@jordan", "TikTok"],
      ["https://m.facebook.com/jordan", "Facebook"], ["https://fb.me/jordan", "Facebook"], ["https://fb.com/jordan", "Facebook"],
    ] as const;
    for (const [link, site] of links) {
      const draft = await resolveScan(env, db(), userId, page, { qr: link }, { fetcher });
      expect(draft).toMatchObject({ name: "", website: link, sourceDetail: link, warning: `${site} hides profiles from other sites. Add the name yourself.` });
    }
    expect(asked).toEqual([]);
  });

  it("keeps the link and says why when a page can't be read", async () => {
    const { userId, page } = await scanner();
    const { ai, calls } = stubAi({ name: "Login" });
    const login = sites({
      "https://hihello.example/j": () => new Response(null, { status: 302, headers: { location: "/login?next=%2Fj" } }),
      "https://hihello.example/login?next=%2Fj": html("<form><input name=password></form>"),
    });
    const walled = await resolveScan(env, db(), userId, page, { qr: "https://hihello.example/j" }, { fetcher: login.fetcher, ai });
    expect(walled).toMatchObject({ name: "", website: "https://hihello.example/j", sourceDetail: "https://hihello.example/j" });
    expect(walled.warning).toContain("asks you to sign in");
    expect(calls).toHaveLength(0);

    const slow = (async (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    const late = await resolveScan(env, db(), userId, page, { qr: "https://slow.example/me" }, { fetcher: slow, timeoutMs: 30 });
    expect(late).toMatchObject({ website: "https://slow.example/me" });
    expect(late.warning).toContain("took too long");

    const huge = sites({ "https://huge.example/": () => new Response("x".repeat(1_100_000), { headers: { "content-type": "text/html" } }) });
    const big = await resolveScan(env, db(), userId, page, { qr: "https://huge.example/" }, { fetcher: huge.fetcher, ai });
    expect(big.warning).toContain("too big");
    expect(calls).toHaveLength(0);

    const flagged = sites({});
    const bad = await resolveScan(env, db(), userId, page, { qr: "https://phish.malware.test/card" }, { fetcher: flagged.fetcher });
    expect(flagged.asked).toEqual([]);
    expect(bad).toMatchObject({ website: null, sourceDetail: "https://phish.malware.test/card" });
    expect(bad.warning).toContain("safety check");

    // A redirect onto a site that's flagged stops there too.
    const hop = sites({ "https://short.example/x": () => new Response(null, { status: 301, headers: { location: "https://evil.malware.test/" } }) });
    expect((await resolveScan(env, db(), userId, page, { qr: "https://short.example/x" }, { fetcher: hop.fetcher })).warning).toContain("safety check");
    expect(hop.asked).toEqual(["https://short.example/x"]);
  });

  it("gives a whole link scan one deadline, redirects and safety lookups included", async () => {
    const { userId, page } = await scanner();
    // Each hop answers in time on its own, but together they run past the deadline.
    const hops = (async (input: RequestInfo | URL, init?: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 40);
        init?.signal?.addEventListener("abort", () => (clearTimeout(t), reject(init.signal!.reason)));
      });
      const n = Number(new URL(String(input)).searchParams.get("n"));
      return new Response(null, { status: 302, headers: { location: `https://hops.example/?n=${n + 1}` } });
    }) as typeof fetch;
    const late = await resolveScan(env, db(), userId, page, { qr: "https://hops.example/?n=0" }, { fetcher: hops, deadlineMs: 60 });
    expect(late).toMatchObject({ name: "", website: "https://hops.example/?n=0", sourceDetail: "https://hops.example/?n=0" });
    expect(late.warning).toContain("took too long");

    // A safety lookup that never answers stops at the deadline too, and nothing is opened.
    const quiet = sites({});
    setHostResolver(() => new Promise(() => {}));
    try {
      const stuck = await resolveScan(env, db(), userId, page, { qr: "https://quiet.example/me" }, { fetcher: quiet.fetcher, deadlineMs: 30 });
      expect(stuck.warning).toContain("took too long");
      expect(quiet.asked).toEqual([]);
    } finally {
      setHostResolver(async (host) => (host.endsWith("malware.test") ? "malicious" : host.endsWith("adult.test") ? "adult" : "ok"));
    }
  });

  it("opens at most 200 outside links a day for one person, AI or not", async () => {
    const { userId, page } = await scanner();
    const { fetcher, asked } = sites({ "https://cards.example/jordan": () => new Response(JORDAN_VCF, { headers: { "content-type": "text/vcard" } }) });
    expect((await resolveScan(env, db(), userId, page, { qr: "https://cards.example/jordan" }, { fetcher })).name).toBe("Jordan Lee");
    expect(await usageToday(db(), `scanfetch:${userId}`)).toBe(1);
    await db().insert(usageCounters).values({ key: `scanfetch:${userId}`, day: today(), count: CAPS.scanFetchesPerUser }).onConflictDoUpdate({ target: [usageCounters.key, usageCounters.day], set: { count: CAPS.scanFetchesPerUser } });
    await expect(resolveScan(env, db(), userId, page, { qr: "https://cards.example/jordan" }, { fetcher })).rejects.toThrow("You've scanned a lot today.");
    expect(asked).toEqual(["https://cards.example/jordan"]);
    // Codes that don't open anything still work.
    expect((await resolveScan(env, db(), userId, page, { qr: JORDAN_VCF }, { fetcher })).name).toBe("Jordan Lee");
  });

  it("keeps a badge code the AI can't read as a note", async () => {
    const { userId, page } = await scanner();
    const { ai, calls } = stubAi({ name: "", email: "", phone: "" });
    const draft = await resolveScan(env, db(), userId, page, { qr: "EVT2026-4471-AX9" }, { ai, fetcher: noNetwork });
    expect(calls).toHaveLength(1);
    expect(draft).toMatchObject({ name: "", note: "EVT2026-4471-AX9", sourceDetail: "EVT2026-4471-AX9", warning: "This badge code only works in the event's own app." });
  });

  it("doesn't use AI once today's scans are used up", async () => {
    const { userId, page } = await scanner();
    const { ai, calls } = stubAi({ name: "X" });
    await db().insert(usageCounters).values({ key: `scan:${userId}`, day: today(), count: CAPS.scansPerUser });
    await expect(resolveScan(env, db(), userId, page, { qr: "Some badge text" }, { ai, fetcher: noNetwork })).rejects.toThrow("You've scanned a lot today. Try again tomorrow, or add them by hand.");
    await expect(resolveScan(env, db(), userId, page, { images: [new Uint8Array([0xff, 0xd8, 0xff])] }, { ai, fetcher: noNetwork })).rejects.toThrow("You've scanned a lot today.");
    const other = await scanner();
    await db().insert(usageCounters).values({ key: "scan", day: today(), count: CAPS.scansTotal }).onConflictDoUpdate({ target: [usageCounters.key, usageCounters.day], set: { count: CAPS.scansTotal } });
    try {
      await expect(resolveScan(env, db(), other.userId, other.page, { qr: "Some badge text" }, { ai, fetcher: noNetwork })).rejects.toThrow("You've scanned a lot today.");
    } finally {
      await db().insert(usageCounters).values({ key: "scan", day: today(), count: 0 }).onConflictDoUpdate({ target: [usageCounters.key, usageCounters.day], set: { count: 0 } });
    }
    expect(calls).toHaveLength(0);
  });

  it("sends both photos of a card to the vision model together", async () => {
    const { userId, page } = await scanner();
    const { ai, calls } = stubAi({ name: "Ana Ruiz", email: "ana@acme.example", phone: "(407) 555-0100", company: "Acme Co", jobTitle: "Sales Director", note: "Orlando, FL" });
    const front = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const back = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
    const draft = await resolveScan(env, db(), userId, page, { images: [front, back] }, { ai, fetcher: noNetwork });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe(VISION_MODEL);
    const images = JSON.stringify(calls[0]!.input).match(/data:image\/jpeg;base64,/g);
    expect(images).toHaveLength(2);
    expect(draft).toMatchObject({ name: "Ana Ruiz", email: "ana@acme.example", phone: "+14075550100", company: "Acme Co", jobTitle: "Sales Director", note: "Orlando, FL", sourceDetail: null, warning: null });
  });

  it("counts an AI scan once the model has answered, even when its answer isn't usable", async () => {
    const { userId, page } = await scanner();
    const prose: AiLike = { run: vi.fn(async () => ({ response: "Sorry, I can't find a person in that text." })) };
    const draft = await resolveScan(env, db(), userId, page, { qr: "Some badge text" }, { ai: prose, fetcher: noNetwork });
    expect(draft.warning).toBe("This badge code only works in the event's own app.");
    expect(await usageToday(db(), `scan:${userId}`)).toBe(1);
    // A model that fails to answer gives the scan back.
    const broken: AiLike = { run: vi.fn(async () => Promise.reject(new Error("model down"))) };
    await resolveScan(env, db(), userId, page, { qr: "Other badge text" }, { ai: broken, fetcher: noNetwork });
    expect(await usageToday(db(), `scan:${userId}`)).toBe(1);
  });

  it("doesn't show a stomp.to card that's scheduled for later or has ended: just the page's name and link", async () => {
    const me = await scanner();
    for (const when of [{ startsAt: new Date(Date.now() + 86_400_000).toISOString() }, { endsAt: new Date(Date.now() - 86_400_000).toISOString() }]) {
      const theirs = await scanner(false);
      let their = await svc.updateProfile(db(), theirs.page.id, { displayName: "Ana's Studio" });
      their = await svc.addBlock(db(), their.id, { type: "contact", name: "Ana Ruiz", email: "ana@acme.example", phone: "503 555 0123", company: "Acme Co" });
      const card = their.blocks.find((b) => b.type === "contact")!;
      await svc.updateBlock(db(), their.id, card.id, { swap: true, ...when });
      const draft = await resolveScan(env, db(), me.userId, me.page, { qr: `${ORIGIN}/${their.handle}` }, { fetcher: noNetwork, origin: ORIGIN });
      expect(draft).toMatchObject({ name: "Ana's Studio", email: null, phone: null, company: null, website: `${ORIGIN}/${their.handle}`, offerSwapBack: false });
    }
  });
});
