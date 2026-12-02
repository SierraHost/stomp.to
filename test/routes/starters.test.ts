import { describe, expect, it } from "vitest";
import type { StarterResult } from "../../src/shared/starters";
import type { PageView } from "../../src/worker/services/pages";
import { call, signIn, uniqueHandle } from "../helpers";

async function withPage() {
  const cookie = await signIn();
  const res = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("church") } });
  expect(res.status).toBe(200);
  return cookie;
}

const start = (cookie: string | undefined, json: unknown) => call("/api/page/starter/church", { method: "POST", ...(cookie && { cookie }), json });

describe("church starter API", () => {
  it("needs a session", async () => {
    expect((await start(undefined, { giveUrl: "https://grace.test/give" })).status).toBe(401);
  });

  it("builds the page from what was given, and says what it skipped and why", async () => {
    const cookie = await withPage();
    const res = await start(cookie, {
      giveUrl: "grace.test/give",
      eventsUrl: "https://grace.test/events",
      sermonsUrl: "https://grace.test/podcast",
      appUrl: "https://grace.test/app",
      faqs: [{ question: "What should I wear?", answer: "Come as you are." }],
    });
    expect(res.status).toBe(200);
    const { page, added, skipped } = (await res.json()) as StarterResult<PageView>;
    expect(page.blocks.map((b) => (b.type === "link" ? b.title : b.type))).toEqual(["Give", "Events", "faq"]);
    expect(page.blocks[0]?.spotlight).toBe(true);
    expect(added).toEqual(["Give (in the spotlight)", "Events", "FAQ (1 question)"]);
    expect(skipped).toEqual([
      { what: "Sermons", reason: "That site answered with an error (503). Check the address.", part: "sermons" },
      { what: "App", reason: "Paste a link to the app on the App Store or Google Play.", part: "app" },
    ]);
  });

  it("refuses an empty form and fields that are too long", async () => {
    const cookie = await withPage();
    const empty = await start(cookie, { address: " ", faqs: [] });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ error: "invalid_input", message: "Fill in at least one thing: an address, service times, a phone number, a link, or a question with its answer." });
    expect((await start(cookie, { address: "x".repeat(201) })).status).toBe(400);
  });
});

describe("business card starter API", () => {
  const card = (cookie: string | undefined, json: unknown) => call("/api/page/starter/card", { method: "POST", ...(cookie && { cookie }), json });

  it("needs a session", async () => {
    expect((await card(undefined, { name: "Ana Ruiz", email: "ana@acme.example" })).status).toBe(401);
  });

  it("builds the card on an empty page, and refuses a card nobody can reach", async () => {
    const cookie = await withPage();
    const res = await card(cookie, { name: "Ana Ruiz", jobTitle: "Sales Director", company: "Acme Co", phone: "407 555 0100", dialCode: "+1" });
    expect(res.status).toBe(200);
    const { page, added, skipped } = (await res.json()) as StarterResult<PageView>;
    expect(added).toEqual(["Business card (the Full card, with Swap contacts on)"]);
    expect(skipped).toEqual([]);
    expect(page.theme.preset).toBe("paper");
    expect(page.blocks[0]).toMatchObject({ type: "contact", layout: "card", swap: true, card: { phone: "+14075550100" } });
    const bad = await card(cookie, { name: "Ana Ruiz" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_input", message: "Add a phone number, email or website, so people can reach you." });
  });

  it("takes a number pasted from iPhone Contacts, and says what's wrong with one it can't use", async () => {
    const cookie = await withPage();
    const pasted = await card(cookie, { name: "Ana Ruiz", phone: "‪+1 (407) 555‑0100‬", dialCode: "+1" });
    expect(pasted.status).toBe(200);
    expect(((await pasted.json()) as StarterResult<PageView>).page.blocks[0]).toMatchObject({ type: "contact", card: { phone: "+14075550100" } });
    const ext = await card(cookie, { name: "Ana Ruiz", phone: "407-555-0100 ext 2", dialCode: "+1" });
    expect(await ext.json()).toMatchObject({ error: "invalid_input", message: "Leave out the extension. Only the phone number itself can be saved." });
    const short = await card(cookie, { name: "Ana Ruiz", phone: "555-0100", dialCode: "+1" });
    expect(await short.json()).toMatchObject({ error: "invalid_input", message: "That doesn't look like a phone number. Include the area code." });
  });
});
