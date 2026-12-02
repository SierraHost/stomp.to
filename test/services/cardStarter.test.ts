import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { cardStarterSchema } from "../../src/shared/cardStarter";
import { THEME_PRESETS } from "../../src/shared/themes";
import { addBlock, type BlockView, createPage, getPageById, setTheme, updateProfile } from "../../src/worker/services/pages";
import { startCardPage } from "../../src/worker/services/starters";
import { CAPS, takeUsage } from "../../src/worker/services/usage";
import { countRoundTrips, countTextChecks } from "../fixtures/checker";
import { db, makeUser, uniqueHandle } from "../helpers";

const ANA = { name: "Ana Ruiz", jobTitle: "Sales Director", company: "Acme Co", phone: "(407) 555-0100", email: "ana@acme.example", website: "acme.example" };
const contactOf = (blocks: BlockView[]) => blocks.filter((b): b is Extract<BlockView, { type: "contact" }> => b.type === "contact");

async function newPage() {
  const userId = await makeUser();
  const page = await createPage(db(), userId, uniqueHandle("card"));
  return { userId, page };
}

describe("the business card starter", () => {
  it("on an empty page, puts a Full card with swap on first and picks the Paper theme", async () => {
    const { userId, page } = await newPage();
    const { page: after, added, skipped } = await startCardPage(env, db(), userId, page.id, ANA);
    expect(skipped).toEqual([]);
    expect(added).toEqual(["Business card (the Full card, with Swap contacts on)"]);
    expect(after.blocks).toHaveLength(1);
    const [card] = contactOf(after.blocks);
    expect(after.blocks[0]).toBe(card);
    expect(card).toMatchObject({ layout: "card", swap: true });
    expect(card!.card).toMatchObject({ name: "Ana Ruiz", jobTitle: "Sales Director", company: "Acme Co", phone: "+14075550100", email: "ana@acme.example", website: "https://acme.example/" });
    expect(after.theme.preset).toBe("paper");
    // A page still named for its handle takes the card's name, for its title in search and shares.
    expect(after.displayName).toBe("Ana Ruiz");
    expect((await getPageById(db(), page.id)).theme.preset).toBe("paper");
  });

  it("checks the card's words once, the page's new name with them, and writes the page once", async () => {
    const { userId, page } = await newPage();
    const checks = countTextChecks();
    const counted = countRoundTrips(env.DB);
    try {
      const { page: after } = await startCardPage(env, counted.db, userId, page.id, ANA);
      expect(after).toMatchObject({ displayName: "Ana Ruiz", theme: { preset: "paper" } });
      expect(checks.texts).toEqual(["Ana Ruiz\nAcme Co\nSales Director"]);
      // The page read before and after, the lock and the daily count, one read for the checks and one write.
      expect(counted.trips).toBeLessThanOrEqual(11);
    } finally {
      checks.restore();
    }
  });

  it("cuts a long name to fit the page's name, and checks the cut name on its own", async () => {
    const { userId, page } = await newPage();
    const name = "Anastasia Valentina Ruiz de la Cruz y Montenegro Saavedra";
    const checks = countTextChecks();
    try {
      const { page: after } = await startCardPage(env, db(), userId, page.id, { name, email: "ana@acme.example" });
      expect(after.displayName).toBe(name.slice(0, 50).trim());
      expect(contactOf(after.blocks)[0]!.card.name).toBe(name);
      expect(checks.texts).toEqual([name, name.slice(0, 50).trim()]);
    } finally {
      checks.restore();
    }
  });

  it("on a page with blocks, puts the card on top and leaves the rest, theme and name alone", async () => {
    const { userId, page } = await newPage();
    await updateProfile(db(), page.id, { displayName: "Acme Co" });
    await setTheme(db(), page.id, THEME_PRESETS.midnight);
    for (const title of ["One", "Two", "Three"]) await addBlock(db(), page.id, { type: "link", title, url: `https://acme.example/${title.toLowerCase()}` }, "bottom");
    const { page: after } = await startCardPage(env, db(), userId, page.id, { name: "Ana Ruiz", email: "ana@acme.example" });
    expect(after.blocks.map((b) => (b.type === "link" ? b.title : b.type))).toEqual(["contact", "One", "Two", "Three"]);
    expect(after.blocks[0]).toMatchObject({ type: "contact", layout: "card", swap: true });
    expect(after.theme.preset).toBe("midnight");
    expect(after.displayName).toBe("Acme Co");
  });

  it("on a page that has a contact card, updates that card instead of adding a second", async () => {
    const { userId, page } = await newPage();
    await addBlock(db(), page.id, { type: "link", title: "Menu", url: "https://acme.example/menu" }, "bottom");
    await addBlock(db(), page.id, { type: "contact", email: "old@acme.example", address: "Orlando, FL" }, "bottom");
    const { page: after, added } = await startCardPage(env, db(), userId, page.id, { name: "Ana Ruiz", jobTitle: "Sales Director", phone: "4075550100" });
    const cards = contactOf(after.blocks);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ layout: "card", swap: true });
    // The fields given change; the rest of the card stays.
    expect(cards[0]!.card).toMatchObject({ name: "Ana Ruiz", jobTitle: "Sales Director", phone: "+14075550100", email: "old@acme.example", address: "Orlando, FL" });
    expect(after.blocks.map((b) => b.type)).toEqual(["contact", "link"]);
    expect(added).toEqual(["Your contact card, now the Full card with Swap contacts on"]);
  });

  it("needs a name and a way to reach you, in plain words", async () => {
    const { userId, page } = await newPage();
    await expect(startCardPage(env, db(), userId, page.id, { name: "Ana Ruiz", company: "Acme Co" })).rejects.toThrow("Add a phone number, email or website, so people can reach you.");
    await expect(startCardPage(env, db(), userId, page.id, { email: "ana@acme.example" })).rejects.toThrow("Add your name.");
    await expect(startCardPage(env, db(), userId, page.id, { name: "Ana Ruiz", email: "not an email" })).rejects.toThrow("Enter a valid email address.");
    expect((await getPageById(db(), page.id)).blocks).toHaveLength(0);
    expect(cardStarterSchema.safeParse({ name: "  ", phone: "4075550100" }).success).toBe(false);
  });

  it("counts against the daily starter limit", async () => {
    const { userId, page } = await newPage();
    for (let i = 0; i < CAPS.startersPerUser; i++) await takeUsage(db(), `starter:${userId}`, CAPS.startersPerUser);
    await expect(startCardPage(env, db(), userId, page.id, ANA)).rejects.toThrow(/times a day/);
    expect((await getPageById(db(), page.id)).blocks).toHaveLength(0);
  });
});
