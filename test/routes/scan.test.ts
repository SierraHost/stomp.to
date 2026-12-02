import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ContactDraft } from "../../src/shared/contacts";
import { usageCounters } from "../../src/worker/db/schema";
import { listContacts } from "../../src/worker/services/contacts";
import * as svc from "../../src/worker/services/pages";
import { CAPS, today } from "../../src/worker/services/usage";
import { call, db, makeUser, ORIGIN, signIn, uniqueHandle } from "../helpers";

async function owner(card = true) {
  const cookie = await signIn();
  const res = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("scr") } });
  const page = (await res.json()) as svc.PageView;
  if (card) await call("/api/page/blocks", { method: "POST", cookie, json: { type: "contact", name: "Sam Scanner", email: "sam@scanner.example", company: "Scan Co" } });
  return { cookie, page };
}

/** Someone else's page with a card that takes swaps. */
async function swapPage(name = "Ana Ruiz") {
  let page = await svc.createPage(db(), await makeUser(), uniqueHandle("ana"));
  page = await svc.addBlock(db(), page.id, { type: "contact", name, email: "ana@acme.example" });
  return svc.updateBlock(db(), page.id, page.blocks[0]!.id, { swap: true });
}

/** Saves a scan of `theirs` with "Also send them your card" ticked, as the scan sheet does. */
const saveWithSwapBack = (cookie: string, theirs: svc.PageView) =>
  call("/api/page/contacts", { method: "POST", cookie, json: { name: "Them", source: "scan", sourceDetail: `${ORIGIN}/${theirs.handle}`, swapBack: true } }).then(
    async (r) => (await r.json()) as { swappedBack?: boolean; swapBackNote?: string },
  );

const visitorForm = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

const multipart = (files: Record<string, Blob>) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(files)) form.append(k, v, `${k}.jpg`);
  return form;
};

describe("scan API", () => {
  it("reads a scanned code into a draft, and nothing is saved until the owner saves it", async () => {
    const { cookie, page } = await owner();
    const res = await call("/api/page/contacts/scan", { method: "POST", cookie, json: { qr: "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Jordan Lee\r\nEMAIL:jordan@acme.example\r\nEND:VCARD" } });
    expect(res.status).toBe(200);
    expect((await res.json()) as ContactDraft).toMatchObject({ name: "Jordan Lee", email: "jordan@acme.example", offerSwapBack: false });
    expect(await listContacts(db(), page.id)).toEqual([]);
  });

  it("turns away photos over 2 MB and files that aren't photos", async () => {
    const { cookie } = await owner();
    const big = await call("/api/page/contacts/scan", { method: "POST", cookie, body: multipart({ front: new Blob([new Uint8Array(2_100_000).fill(0xff)], { type: "image/jpeg" }) }) });
    expect(big.status).toBe(413);
    const text = await call("/api/page/contacts/scan", { method: "POST", cookie, body: multipart({ front: new Blob(["not a photo"], { type: "image/jpeg" }) }) });
    expect(text.status).toBe(400);
    expect(((await text.json()) as { message: string }).message).toContain("isn't a photo");
  });

  it("saves a checked scan, and sends the owner's card back to a stomp.to page that takes swaps", async () => {
    const theirs = await swapPage();
    const { cookie } = await owner();
    const draft = (await (await call("/api/page/contacts/scan", { method: "POST", cookie, json: { qr: `${ORIGIN}/${theirs.handle}` } })).json()) as ContactDraft;
    expect(draft).toMatchObject({ name: "Ana Ruiz", offerSwapBack: true });
    const saved = await call("/api/page/contacts", { method: "POST", cookie, json: { name: draft.name, email: draft.email, source: "scan", sourceDetail: draft.sourceDetail, swapBack: true } });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ name: "Ana Ruiz", source: "scan", sourceDetail: `${ORIGIN}/${theirs.handle}`, swappedBack: true });
    const got = await listContacts(db(), theirs.id);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ name: "Sam Scanner", email: "sam@scanner.example", company: "Scan Co", source: "swap" });
    expect(got[0]!.note).toContain("Scanned your card.");
  });

  it("sends a card back once a day per page, and never uses up the other page's swaps", async () => {
    const jess = await swapPage("Jess Moves");
    const { cookie, page } = await owner();
    expect(await saveWithSwapBack(cookie, jess)).toMatchObject({ swappedBack: true });
    expect(await listContacts(db(), jess.id)).toHaveLength(1);

    // The same day, even with new details on the card: kept on this side, not sent again.
    const mine = (await svc.getPageById(db(), page.id))!;
    await svc.updateBlock(db(), page.id, mine.blocks.find((b) => b.type === "contact")!.id, { email: "sam.new@scanner.example" });
    const again = await saveWithSwapBack(cookie, jess);
    expect(again.swappedBack).toBe(false);
    expect(again.swapBackNote).toMatch(/already sent your card/i);
    expect(await listContacts(db(), jess.id)).toHaveLength(1);

    // 200 more tries leave Jess's own visitors able to swap.
    for (let i = 0; i < 200; i++) expect((await saveWithSwapBack(cookie, jess)).swappedBack).toBe(false);
    const visitor = await call(`/${jess.handle}/swap`, visitorForm({ name: "Real Visitor", email: "real@example.com" }));
    expect(visitor.status).toBe(200);
    expect((await listContacts(db(), jess.id)).map((c) => c.name)).toContain("Real Visitor");
    expect((await listContacts(db(), page.id)).filter((c) => c.source === "scan")).toHaveLength(202);
  }, 60_000);

  it("still sends a card back when the card's saved phone no longer passes the phone check", async () => {
    // Cards saved before the ten-digit rule can hold numbers like +15550100.
    const { cookie, page } = await owner();
    await env.DB.prepare("UPDATE blocks SET data_json = json_set(data_json, '$.phone', '+15550100') WHERE page_id = ?").bind(page.id).run();
    const ana = await swapPage();
    const sent = await call("/api/page/contacts", { method: "POST", cookie, json: { name: "Them", source: "scan", sourceDetail: `${ORIGIN}/${ana.handle}`, swapBack: true } });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ swappedBack: true });
    expect((await listContacts(db(), ana.id))[0]).toMatchObject({ name: "Sam Scanner", email: "sam@scanner.example", phone: null });

    // With no email to fall back on, the scan is saved and the card isn't sent.
    await env.DB.prepare("UPDATE blocks SET data_json = json_remove(data_json, '$.email') WHERE page_id = ?").bind(page.id).run();
    const jess = await swapPage("Jess Moves");
    const notSent = await call("/api/page/contacts", { method: "POST", cookie, json: { name: "Them", source: "scan", sourceDetail: `${ORIGIN}/${jess.handle}`, swapBack: true } });
    expect(notSent.status).toBe(200);
    expect(await notSent.json()).toMatchObject({ swappedBack: false });
    expect(await listContacts(db(), jess.id)).toEqual([]);
    expect(await listContacts(db(), page.id)).toHaveLength(2);
  });

  it("sends at most 30 cards back a day from one page, and still saves the scan", async () => {
    const { cookie, page } = await owner();
    await db().insert(usageCounters).values({ key: `swapback:${page.id}`, day: today(), count: CAPS.swapBacksPerPage });
    const theirs = await swapPage();
    const res = await saveWithSwapBack(cookie, theirs);
    expect(res.swappedBack).toBe(false);
    expect(res.swapBackNote).toContain(`${CAPS.swapBacksPerPage} people today`);
    expect(await listContacts(db(), theirs.id)).toEqual([]);
    expect(await listContacts(db(), page.id)).toHaveLength(1);
  });
});
