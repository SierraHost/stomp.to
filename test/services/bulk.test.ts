import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { blockedTextReason } from "../../src/shared/moderation";
import { checkWordsTogether } from "../../src/worker/services/bulkChecks";
import { TEXT_REFUSED } from "../../src/worker/services/guard";
import { addBlock, appendContent, type BlockView, type BulkBlock, createPage, getPageById, type NewBlock, prepareBulk } from "../../src/worker/services/pages";
import { MALICIOUS_LINK } from "../../src/worker/services/safety";
import { countRoundTrips, countTextChecks } from "../fixtures/checker";
import { db, makeUser, uniqueHandle } from "../helpers";

let checks: ReturnType<typeof countTextChecks> | undefined;
afterEach(() => checks?.restore());
/** The words sent to the AI text check from here on, one entry per check. */
const counting = () => (checks = countTextChecks()).texts;

async function newPage() {
  return createPage(db(), await makeUser(), uniqueHandle("bulk"));
}

const shape = (b: BlockView) => (b.type === "link" ? `${b.title}${b.spotlight ? "*" : ""}` : b.type === "header" ? `# ${b.text}` : b.type);

describe("checking many things' words at once", () => {
  it("sends every group's words in one AI check, each word once", async () => {
    const texts = counting();
    const results = await checkWordsTogether("page", [["Shop"], ["Read", "Shop"], [undefined, " "], ["Watch"]]);
    expect(results).toEqual([null, null, null, null]);
    expect(texts).toEqual(["Shop\nRead\nWatch"]);
  });

  it("finds which group was refused, and lets the rest through", async () => {
    const texts = counting();
    const results = await checkWordsTogether("page", [["Shop"], ["unsafe-test merch"], ["Watch", "Listen"], ["Shop"]]);
    expect(results).toEqual([null, expect.objectContaining({ code: "content_blocked", message: TEXT_REFUSED }), null, null]);
    // One check for all of them, then each group on its own (the same words only once).
    expect(texts[0]).toBe("Shop\nunsafe-test merch\nWatch\nListen");
    expect(texts.slice(1).sort()).toEqual(["Shop", "Watch\nListen", "unsafe-test merch"]);
  });

  it("refuses words on the word list without asking the AI, with the list's reason", async () => {
    const texts = counting();
    const results = await checkWordsTogether("page", [["Shop"], ["Join the zzz rally"]]);
    expect(results[0]).toBeNull();
    expect(results[1]).toMatchObject({ code: "content_blocked", message: blockedTextReason("Join the zzz rally") });
    expect(texts).toEqual(["Shop"]);
  });

  it("splits words longer than one AI check can read, keeping each group whole", async () => {
    const texts = counting();
    const long = (c: string) => c.repeat(1500);
    const results = await checkWordsTogether("page", [[long("a")], [long("b")], [long("c")], [long("d").repeat(3)]]);
    expect(results).toEqual([null, null, null, null]);
    // Two groups fit in 4,000 characters; the third starts another call; one longer than a call goes alone.
    expect(texts.map((t) => t.length)).toEqual([3001, 1500, 4500]);
  });

  it("asks nothing when there are no words", async () => {
    const texts = counting();
    expect(await checkWordsTogether("page", [[], [undefined, ""]])).toEqual([null, null]);
    expect(texts).toEqual([]);
  });
});

describe("adding many blocks and socials at once", () => {
  it("checks them all in one AI check, writes them once, and reads the page once", async () => {
    const page = await newPage();
    const texts = counting();
    const counted = countRoundTrips(env.DB);
    const blocks = Array.from({ length: 25 }, (_, i): BulkBlock => (i % 5 ? { type: "link", title: `Link ${i}`, url: `https://site${i}.test/` } : { type: "header", text: `Part ${i}` }));
    const bulk = await prepareBulk(counted.db, page.id, { blocks, socials: ["https://instagram.com/maya", "https://tiktok.com/@maya"], profile: { displayName: "Maya", bio: "I make pots." } });
    expect(bulk.blocks.every((o) => o.ok)).toBe(true);
    const after = await bulk.write();
    expect(texts).toHaveLength(1);
    // One read before, one write, and one read of the page after (three trips).
    expect(counted.trips).toBeLessThanOrEqual(5);
    expect(after.blocks).toHaveLength(25);
    expect(after.blocks.map(shape).slice(0, 3)).toEqual(["# Part 0", "Link 1", "Link 2"]);
    expect(after.socials.map((s) => s.platform)).toEqual(["instagram", "tiktok"]);
    expect(after).toMatchObject({ displayName: "Maya", bio: "I make pots." });
  });

  it("leaves out what fails, with addBlock's reasons, and nothing is written until asked", async () => {
    const page = await newPage();
    const bulk = await prepareBulk(db(), page.id, {
      blocks: [
        { type: "link", title: "Shop", url: "https://maya.test/shop" },
        { type: "link", title: "unsafe-test", url: "https://maya.test/bad" },
        { type: "link", title: "Free stuff", url: "https://free.malware.test/" },
        { type: "header", text: "Later", startsAt: "2026-12-02T00:00:00Z", endsAt: "2026-12-01T00:00:00Z" },
        { type: "faq", title: "FAQ", items: [{ q: "Is it safe?", a: "Yes" }] },
      ],
    });
    expect(bulk.blocks.map((o) => (o.ok ? "ok" : o.error.message))).toEqual(["ok", TEXT_REFUSED, MALICIOUS_LINK, "The end has to be after the start.", "ok"]);
    expect((await getPageById(db(), page.id)).blocks).toEqual([]);
    expect((await bulk.write()).blocks.map(shape)).toEqual(["Shop", "faq"]);
  });

  it("refuses the whole add when the page's name or bio is refused", async () => {
    const page = await newPage();
    await expect(prepareBulk(db(), page.id, { blocks: [{ type: "header", text: "Hi" }], profile: { bio: "unsafe-test" } })).rejects.toMatchObject({ code: "content_blocked", message: TEXT_REFUSED });
  });

  it("puts blocks on top in the order given, and gives the spotlight to the last one that asks", async () => {
    const page = await newPage();
    await addBlock(db(), page.id, { type: "link", title: "Old", url: "https://maya.test/old", spotlight: true });
    const bulk = await prepareBulk(db(), page.id, {
      position: "top",
      blocks: [
        { type: "link", title: "One", url: "https://maya.test/1", spotlight: true },
        { type: "link", title: "Two", url: "https://maya.test/2", spotlight: true },
        { type: "header", text: "Three" },
      ],
    });
    expect((await bulk.write()).blocks.map(shape)).toEqual(["One", "Two*", "# Three", "Old"]);
  });

  it("fills the room left, checking the next block when one is refused", async () => {
    const page = await newPage();
    await appendContent(db(), page.id, { blocks: Array.from({ length: 98 }, (_, i): NewBlock => ({ type: "header", text: `Section ${i}` })), socials: [] }, false);
    const texts = counting();
    const bulk = await prepareBulk(db(), page.id, {
      blocks: [
        { type: "header", text: "unsafe-test" },
        { type: "header", text: "Fits" },
        { type: "header", text: "Fits too" },
        { type: "header", text: "No room" },
      ],
    });
    expect(bulk.blocks.map((o) => (o.ok ? "ok" : o.error.message))).toEqual([TEXT_REFUSED, "ok", "ok", "A page can have at most 100 blocks."]);
    // The first two were checked together (then alone, to find the refused one), then the one that took its place.
    expect(texts[0]).toBe("unsafe-test\nFits");
    expect(texts.slice(1, 3).sort()).toEqual(["Fits", "unsafe-test"]);
    expect(texts.slice(3)).toEqual(["Fits too"]);
    expect((await bulk.write()).blocks).toHaveLength(100);
  });

  it("adds social links as addSocial does: a second one for a platform replaces the first", async () => {
    const page = await newPage();
    const bulk = await prepareBulk(db(), page.id, { socials: ["https://instagram.com/old", "https://maya.test/", "https://bad.malware.test/", "https://instagram.com/new", "https://other.test/"] });
    expect(bulk.socials.map((o) => (o.ok ? "ok" : o.error.message))).toEqual(["ok", "ok", MALICIOUS_LINK, "ok", "ok"]);
    const after = await bulk.write();
    expect(after.socials.map((s) => s.url)).toEqual(["https://instagram.com/new", "https://maya.test/", "https://other.test/"]);
  });

  it("keeps one contact card per page", async () => {
    const page = await newPage();
    const bulk = await prepareBulk(db(), page.id, {
      blocks: [
        { type: "contact", email: "a@maya.test" },
        { type: "contact", email: "b@maya.test" },
      ],
    });
    expect(bulk.blocks.map((o) => (o.ok ? "ok" : o.error.message))).toEqual(["ok", "Your page already has a contact card."]);
    await bulk.write();
    const again = await prepareBulk(db(), page.id, { blocks: [{ type: "contact", email: "c@maya.test" }] });
    expect(again.blocks).toEqual([{ ok: false, error: expect.objectContaining({ message: "Your page already has a contact card." }) }]);
  });

  it("doesn't check the page's name twice when it's the name of the contact card being added", async () => {
    const page = await newPage();
    const texts = counting();
    const bulk = await prepareBulk(db(), page.id, { blocks: [{ type: "contact", name: "Ana Ruiz", company: "Acme Co", email: "ana@acme.test" }], profile: { displayName: "Ana Ruiz" } });
    expect(texts).toEqual(["Ana Ruiz\nAcme Co"]);
    expect(await bulk.write()).toMatchObject({ displayName: "Ana Ruiz" });

    // When the card doesn't go on, the name is checked on its own, and refused on its own.
    const other = await newPage();
    const left = await prepareBulk(db(), other.id, { blocks: [{ type: "contact", name: "Ana Ruiz", phone: "12" }], profile: { displayName: "Ana Ruiz" } });
    expect(left.blocks).toEqual([{ ok: false, error: expect.objectContaining({ code: "invalid_input" }) }]);
    expect(texts.slice(1)).toEqual(["Ana Ruiz"]);
    await expect(prepareBulk(db(), other.id, { blocks: [{ type: "contact", name: "unsafe-test", phone: "12" }], profile: { displayName: "unsafe-test" } })).rejects.toMatchObject({ message: TEXT_REFUSED });
  });
});
