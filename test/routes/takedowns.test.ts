import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { IMAGE_REFUSED, LISTING_REFUSED, setContentChecker, type Verdict } from "../../src/worker/services/guard";
import * as svc from "../../src/worker/services/pages";
import { purchasesOf } from "../../src/worker/services/purchases";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { CAPS, today } from "../../src/worker/services/usage";
import { fileReport } from "../../src/worker/services/visitors";
import { fakeStripe, offlineStripeFetch, type FakeStripe } from "../fixtures/stripe";
import { addProduct, buyFrom, callWith, mailEnv, paidOrder, pdf, type ProductBlock, shop } from "../fixtures/store";
import { call, db, ORIGIN } from "../helpers";

/** The checker test/setup.ts installs (no listing check). */
const BASE_CHECKER = {
  text: async (_p: string, t: string): Promise<Verdict> => (t.includes("unsafe-test") ? "unsafe" : t.includes("unchecked-test") ? "unchecked" : "safe"),
  image: async (_p: string, _t: string, body: ArrayBuffer): Promise<Verdict> => (new TextDecoder().decode(body.slice(0, 6)) === "UNSAFE" ? "unsafe" : "safe"),
};

let fake: FakeStripe;
beforeEach(async () => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
  setStoreEnabledForTests(true);
  // The day's re-checks across every page start from nothing in each test.
  await env.DB.prepare("DELETE FROM usage_counters WHERE key = ?").bind(RECHECKS_TOTAL).run();
});
afterEach(() => {
  setStripeFetch(offlineStripeFetch);
  setStoreEnabledForTests(false);
  setContentChecker(BASE_CHECKER);
  vi.restoreAllMocks();
});

const TAKEN_DOWN = "This product was taken down for breaking stomp.to's rules.";
/** The usage key counting the day's report re-checks across every page (services/takedowns.ts). */
const RECHECKS_TOTAL = "report-rechecks";
type Sent = { from: { email: string }; to: string; subject: string; text: string; html: string };
const mails = (sent: unknown[]) => sent as Sent[];
const text = async (res: Response) => (await res.text()).replace(/&#39;/g, "'");
/** hello@'s copy of each report, sent before any check runs. */
const reportMails = (sent: unknown[]) => mails(sent).filter((m) => m.to === "hello@example.com" && m.subject.startsWith("Report: "));
/** hello@'s second email for a report: what checking its products again found. */
const findings = (sent: unknown[]) => mails(sent).filter((m) => m.to === "hello@example.com" && m.subject.startsWith("Report on @"));

/** A visitor sends the report form (the product's report link fills in `product`). */
function report(e: Env, fields: Record<string, string>) {
  return callWith(e, "/report", {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ reason: "Scam or phishing", details: "", contact: "", ...fields }).toString(),
  });
}
/** What the checks say once the product was on sale: the listing check (or the photo check) now refuses it. */
const refuseListings = (when: (text: string) => boolean) =>
  setContentChecker({ ...BASE_CHECKER, listing: async (_p: string, t: string): Promise<Verdict> => (when(t) ? "unsafe" : "safe") });
const productIn = (page: svc.PageView, id: string) => page.blocks.find((b): b is ProductBlock => b.type === "product" && b.id === id)!;
const dataOf = async (id: string) => JSON.parse((await env.DB.prepare("SELECT data_json FROM blocks WHERE id = ?").bind(id).first<{ data_json: string }>())!.data_json);
const PNG = () => new TextEncoder().encode("hello!\x89PNG").buffer as ArrayBuffer;

describe("a report on a product", () => {
  it("checks the product again; one that passes stays on sale, and the report goes to hello@ as before", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" });
    const { env: e, sent } = mailEnv();
    expect((await call(`/${s.handle}/p/${p.slug}`)).status).toBe(200);
    const res = await report(e, { handle: s.handle, product: p.slug, details: "Looks fake" });
    expect(res.status).toBe(200);
    expect(mails(sent).map((m) => m.to)).toEqual(["hello@example.com", "hello@example.com"]);
    const [mail, found] = mails(sent);
    expect(mail!.subject).toBe(`Report: Scam or phishing on @${s.handle}`);
    expect(mail!.text).toContain(`Product: ${ORIGIN}/${s.handle}/p/${p.slug}`);
    expect(mail!.text).toContain("Details: Looks fake");
    expect(mail!.text).toContain("Checking 1 product again; what that finds follows in a second email.");
    expect(found!.subject).toBe(`Report on @${s.handle}: products checked again`);
    expect(found!.text).toContain("Checked again: Bread guide passed.");
    expect(await dataOf(p.id)).not.toHaveProperty("takenDown");
    expect((await call(`/${s.handle}/p/${p.slug}`)).status).toBe(200);
  });

  it("takes down a product that fails: off the page, not buyable, downloads stopped, the seller emailed how to appeal", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Trading signals pack", description: "Daily picks." }, [pdf("picks.pdf")]);
    const { order } = await paidOrder(fake, s, p, { buyer: { email: "buyer@example.com" } });
    const fileId = p.files[0]!.id;
    expect((await call(`/d/${order.token}/${fileId}`)).status).toBe(200);
    const opened = await call(`/${s.handle}/p/${p.slug}`, { cf: { country: "US" } } as RequestInit);
    expect(opened.status).toBe(200);
    // The product page links to the report form for this product.
    expect(await text(opened)).toContain(`href="/report?handle=${s.handle}&amp;product=${p.slug}"`);

    refuseListings((t) => t.includes("signals"));
    const { env: e, sent } = mailEnv();
    expect((await report(e, { handle: s.handle, product: p.slug })).status).toBe(200);

    // The seller hears why, and how to appeal: by replying, to hello@.
    const toSeller = mails(sent).find((m) => m.to === s.email)!;
    expect(toSeller.from.email).toBe("hello@example.com");
    expect(toSeller.subject).toBe("We took down Trading signals pack on stomp.to");
    expect(toSeller.text).toContain(`Trading signals pack was taken down from your stomp.to page (${ORIGIN}/${s.handle}) because it breaks stomp.to's rules. ${LISTING_REFUSED}`);
    expect(toSeller.text).toContain("Its buyers' downloads have stopped.");
    expect(toSeller.text).toContain("Think we got it wrong? Reply to this email to appeal.");
    // hello@ gets the report, and what was done.
    expect(reportMails(sent)).toHaveLength(1);
    expect(findings(sent)[0]!.text).toContain(`Taken down: Trading signals pack (${LISTING_REFUSED})`);

    // Off the page and its own page, not buyable.
    expect(await dataOf(p.id)).toMatchObject({ takenDown: true });
    expect((await call(`/${s.handle}/p/${p.slug}`)).status).toBe(404);
    expect((await buyFrom(s, p)).status).toBe(404);
    expect(await text(await call(`/${s.handle}`))).not.toContain("Trading signals pack");
    expect(JSON.stringify(await (await call(`/${s.handle}/profile.json`)).json())).not.toContain("Trading signals pack");
    // Its buyers' downloads stop at once, and their purchases say why.
    const dl = await call(`/d/${order.token}/${fileId}`);
    expect(dl.status).toBe(410);
    expect(await text(dl)).toContain(TAKEN_DOWN);
    const [bought] = await purchasesOf(e, "buyer@example.com");
    expect(bought).toMatchObject({ takenDown: true, files: [] });

    // The seller sees it taken down, and can't change it or put it back on sale; they can still remove it.
    const view = productIn(await svc.getPageById(db(), s.pageId), p.id);
    expect(view).toMatchObject({ takenDown: true, ready: false });
    const edit = await call(`/api/page/blocks/${p.id}`, { method: "PATCH", cookie: s.cookie, json: { title: "Bread guide" } });
    expect(edit.status).toBe(400);
    expect(((await edit.json()) as { message: string }).message).toBe("This product was taken down for breaking stomp.to's rules, so it can't be changed. Reply to our email about it to appeal, or remove it.");
    expect((await call(`/api/page/blocks/${p.id}`, { method: "PATCH", cookie: s.cookie, json: { visible: true, spotlight: true } })).status).toBe(400);
    const bytes = new TextEncoder().encode("%PDF-1.7 more");
    const up = await call(`/api/page/blocks/${p.id}/files`, { method: "POST", cookie: s.cookie, headers: { "content-type": "application/pdf", "x-file-name": "more.pdf", "content-length": String(bytes.byteLength) }, body: bytes });
    expect(up.status).toBe(400);
    expect(await dataOf(p.id)).toMatchObject({ takenDown: true, title: "Trading signals pack" });
    expect((await call(`/api/page/blocks/${p.id}`, { method: "DELETE", cookie: s.cookie })).status).toBe(200);
  });

  it("without a product named, checks the page's products on sale: words and photos alike", async () => {
    const s = await shop({ displayName: "Rae Bakes" });
    const signals = await addProduct(s, { title: "Crypto signals" });
    const bread = await addProduct(s, { title: "Bread guide" });
    const mug = (await addProduct(s, { kind: "physical", title: "Mug", priceCents: 1800, shippingCents: 500 }, [])).id;
    await svc.addGalleryImage(db(), env.MEDIA, s.pageId, mug, "image/png", PNG());
    setContentChecker({ ...BASE_CHECKER, listing: async (_p: string, t: string): Promise<Verdict> => (t.includes("signals") ? "unsafe" : "safe"), image: async () => "unsafe" });
    const { env: e, sent } = mailEnv();
    expect((await report(e, { handle: s.handle })).status).toBe(200);
    expect(await dataOf(signals.id)).toMatchObject({ takenDown: true });
    expect(await dataOf(mug)).toMatchObject({ takenDown: true });
    expect(await dataOf(bread.id)).not.toHaveProperty("takenDown");
    const toSeller = mails(sent).filter((m) => m.to === s.email);
    expect(toSeller.map((m) => m.subject).sort()).toEqual(["We took down Crypto signals on stomp.to", "We took down Mug on stomp.to"]);
    expect(toSeller.find((m) => m.subject.includes("Mug"))!.text).toContain(IMAGE_REFUSED);
    // Only a download has downloads to stop.
    expect(toSeller.find((m) => m.subject.includes("Mug"))!.text).not.toContain("downloads");
    const toHello = findings(sent)[0]!;
    expect(reportMails(sent)[0]!.text).toContain("Checking 3 products again");
    expect(toHello.text).toContain("Taken down: Crypto signals");
    expect(toHello.text).toContain("Taken down: Mug");
    expect(toHello.text).toContain("Checked again: Bread guide passed.");
  });

  it("leaves a page without products as reports always were", async () => {
    const s = await shop();
    const { env: e, sent } = mailEnv();
    expect((await report(e, { handle: s.handle, details: "Spammy" })).status).toBe(200);
    expect(mails(sent)).toHaveLength(1);
    expect(mails(sent)[0]!.text).not.toContain("Checked again");
    expect(mails(sent)[0]!.text).not.toContain("Taken down");
  });
});

describe("report re-checks can't be used to spend the AI budget or re-roll a check", () => {
  /** A listing check that passes (or fails, or breaks) and remembers what it was asked. */
  function listingCheck(verdict: (t: string) => Verdict | "throw" = () => "safe") {
    const calls: string[] = [];
    setContentChecker({
      ...BASE_CHECKER,
      listing: async (_p: string, t: string): Promise<Verdict> => {
        calls.push(t);
        const v = verdict(t);
        if (v === "throw") throw new Error("model down");
        return v;
      },
    });
    return calls;
  }
  /** A report filed straight with the service; its checks wait in `later` until the test starts them. */
  const fileWithChecksLater = (e: Env, s: { handle: string }, product: string, later: (() => Promise<unknown>)[]) =>
    fileReport(e, { handle: s.handle, product, reason: "Scam or phishing", details: "", contact: "" }, ORIGIN, (start) => later.push(start));

  it("checks a listing at most once a day while it's unchanged; every report still reaches hello@", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" });
    const calls = listingCheck();
    const { env: e, sent } = mailEnv();
    const named: Record<string, string> = { product: p.slug };
    for (const fields of [named, named, {}]) expect((await report(e, { handle: s.handle, ...fields })).status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(reportMails(sent)).toHaveLength(3);
    expect(findings(sent).map((m) => m.text.split("\n").at(-1))).toEqual(["Checked again: Bread guide passed.", "Already checked today: Bread guide passed.", "Already checked today: Bread guide passed."]);

    // A changed listing is a new version, so the next report checks it again.
    expect((await call(`/api/page/blocks/${p.id}`, { method: "PATCH", cookie: s.cookie, json: { title: "Bread guide, second edition" } })).status).toBe(200);
    calls.length = 0;
    await report(e, { handle: s.handle, product: p.slug });
    expect(calls).toHaveLength(1);
    expect(findings(sent)[3]!.text).toContain("Checked again: Bread guide, second edition passed.");
  });

  it(`re-checks at most ${CAPS.reportRechecksPerPage} of a page's products a day, and says which it left for a person`, async () => {
    const s = await shop();
    for (let i = 1; i <= CAPS.reportRechecksPerPage + 1; i++) await addProduct(s, { title: `Guide ${i}` });
    const calls = listingCheck();
    const { env: e, sent } = mailEnv();
    await report(e, { handle: s.handle });
    expect(calls).toHaveLength(CAPS.reportRechecksPerPage);
    const lines = findings(sent)[0]!.text.split("\n");
    expect(lines.filter((l) => l.startsWith("Checked again: "))).toHaveLength(CAPS.reportRechecksPerPage);
    // The last product on the page is the one left for a person: new products go on top, so it's the first one added.
    expect(lines).toContain("Not checked again: Guide 1 (today's checks are used up; look at it by hand)");
  });

  it(`re-checks at most ${CAPS.reportRechecksTotal} products a day across every page`, async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" });
    await env.DB.prepare("INSERT INTO usage_counters (key, day, count) VALUES (?, ?, ?)").bind(RECHECKS_TOTAL, today(), CAPS.reportRechecksTotal).run();
    const calls = listingCheck(() => "unsafe");
    const { env: e, sent } = mailEnv();
    expect((await report(e, { handle: s.handle, product: p.slug })).status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(await dataOf(p.id)).not.toHaveProperty("takenDown");
    expect(findings(sent)[0]!.text).toContain("Not checked again: Bread guide (today's checks are used up; look at it by hand)");
  });

  it("emails hello@ the report before any check starts; a check that breaks is reported and can run again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" });
    const calls = listingCheck(() => "throw");
    const { env: e, sent } = mailEnv();
    const later: (() => Promise<unknown>)[] = [];
    await fileWithChecksLater(e, s, p.slug, later);
    // The report is kept and hello@ has it; no check has started (they wait in `later`).
    const stored = await env.DB.prepare("SELECT details FROM reports WHERE handle = ?").bind(s.handle).first<{ details: string }>();
    expect(stored!.details).toContain(`${ORIGIN}/${s.handle}/p/${p.slug}`);
    expect(reportMails(sent)).toHaveLength(1);
    expect(calls).toHaveLength(0);
    expect(later).toHaveLength(1);
    await later.shift()!();
    expect(calls).toHaveLength(1);
    expect(findings(sent)[0]!.text).toContain("Couldn't check again: Bread guide (look at it by hand)");
    expect(await dataOf(p.id)).not.toHaveProperty("takenDown");
    // A check that broke doesn't count as today's check of this listing.
    listingCheck();
    await report(e, { handle: s.handle, product: p.slug });
    expect(findings(sent)[1]!.text).toContain("Checked again: Bread guide passed.");
  });

  it("records a pass only once a check finishes: a check still running, or cut off, is never reported as passed", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" });
    const calls: string[] = [];
    let release: (v: Verdict) => void = () => {};
    setContentChecker({
      ...BASE_CHECKER,
      listing: (_p: string, t: string) => {
        calls.push(t);
        return new Promise<Verdict>((r) => (release = r));
      },
    });
    const { env: e, sent } = mailEnv();
    const later: (() => Promise<unknown>)[] = [];
    await fileWithChecksLater(e, s, p.slug, later);
    const first = later.shift()!(); // its listing check hangs, as if the work were cut off
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await fileWithChecksLater(e, s, p.slug, later);
    await later.shift()!();
    expect(findings(sent)).toHaveLength(1);
    expect(findings(sent)[0]!.text).toContain("Not checked again: Bread guide (a check of it today is still running or was cut off; look at it by hand)");
    expect(findings(sent)[0]!.text).not.toContain("passed");
    // Once the first check ends, its pass is recorded, and only then do later reports say so.
    release("safe");
    await first;
    expect(findings(sent)[1]!.text).toContain("Checked again: Bread guide passed.");
    await fileWithChecksLater(e, s, p.slug, later);
    await later.shift()!();
    expect(findings(sent)[2]!.text).toContain("Already checked today: Bread guide passed.");
    expect(calls).toHaveLength(1);
  });

  it("checks a report's products at the same time, and each product's photos at the same time", async () => {
    const s = await shop();
    const a = await addProduct(s, { title: "Guide A" });
    await addProduct(s, { title: "Guide B" });
    for (const _ of [1, 2]) await svc.addGalleryImage(db(), env.MEDIA, s.pageId, a.id, "image/png", PNG());
    /** Lets each caller through once `n` are waiting at once (or after half a second); remembers the most at once. */
    const together = (n: number) => {
      let waiting = 0;
      let most = 0;
      let open: () => void = () => {};
      const all = new Promise<void>((r) => (open = r));
      return {
        async enter() {
          most = Math.max(most, ++waiting);
          if (waiting >= n) open();
          await Promise.race([all, new Promise((r) => setTimeout(r, 500))]);
          waiting--;
        },
        most: () => most,
      };
    };
    const listings = together(2);
    const photos = together(2);
    setContentChecker({
      ...BASE_CHECKER,
      listing: async (): Promise<Verdict> => {
        await listings.enter();
        return "safe";
      },
      image: async (): Promise<Verdict> => {
        await photos.enter();
        return "safe";
      },
    });
    const { env: e, sent } = mailEnv();
    await report(e, { handle: s.handle });
    expect(findings(sent)[0]!.text).toContain("Checked again: Guide A passed.");
    expect(listings.most()).toBe(2);
    expect(photos.most()).toBe(2);
  });
});
