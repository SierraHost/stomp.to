import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { getDb } from "../../src/worker/db/client";
import * as svc from "../../src/worker/services/pages";
import { getStats } from "../../src/worker/services/stats";
import { call, makeUser, signIn, uniqueHandle } from "../helpers";

const db = () => getDb(env.DB);
const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" };
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

async function pageWithCard() {
  const page = await svc.createPage(db(), await makeUser(), uniqueHandle("vcf"));
  await svc.updateProfile(db(), page.id, { displayName: "Maya Lin" });
  const withCard = await svc.addBlock(db(), page.id, { type: "contact", phone: "5035550123", email: "maya@example.com", company: "Lin Studio" });
  const card = withCard.blocks.find((b) => b.type === "contact")!;
  return { page: withCard, cardId: card.id };
}

describe("contact file", () => {
  it("serves the contact file for a live card", async () => {
    const { page } = await pageWithCard();
    const res = await call(`/${page.handle}/contact.vcf`, { headers: browser });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/vcard; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${page.handle}.vcf"`);
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const body = await res.text();
    expect(body).toContain("FN:Maya Lin\r\n");
    expect(body).toContain("TEL;TYPE=CELL:+15035550123");
    expect(body).toContain("ORG:Lin Studio");
  });

  it("embeds the JPEG photo from storage", async () => {
    const { page, cardId } = await pageWithCard();
    await svc.setBlockImage(db(), env.MEDIA, page.id, cardId, "image/jpeg", JPEG.buffer);
    const body = await (await call(`/${page.handle}/contact.vcf`, { headers: browser })).text();
    expect(body.replace(/\r\n /g, "")).toContain(`PHOTO;ENCODING=b;TYPE=JPEG:${btoa(String.fromCharCode(...JPEG))}`);
  });

  describe("the profile photo on the saved contact", () => {
    const PROFILE = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 8, 1, 2, 3, 4]);
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const photoLine = (bytes: Uint8Array) => `PHOTO;ENCODING=b;TYPE=JPEG:${btoa(String.fromCharCode(...bytes))}`;
    const contactFile = async (handle: string) => (await (await call(`/${handle}/contact.vcf`, { headers: browser })).text()).replace(/\r\n /g, "");
    async function withProfilePhoto(bytes: Uint8Array, ext: string) {
      const { page, cardId } = await pageWithCard();
      const key = `avatars/${page.id}/me.${ext}`;
      await env.MEDIA.put(key, bytes);
      await svc.setAvatar(db(), env.MEDIA, page.id, key);
      return { page, cardId };
    }

    it("is saved with the contact when the card has no photo of its own", async () => {
      const { page } = await withProfilePhoto(PROFILE, "jpg");
      expect(await contactFile(page.handle)).toContain(photoLine(PROFILE));
    });

    it("is replaced by the card's own photo, and comes back when a new profile photo takes that off", async () => {
      const { page, cardId } = await withProfilePhoto(PROFILE, "jpg");
      await svc.setBlockImage(db(), env.MEDIA, page.id, cardId, "image/jpeg", JPEG.buffer);
      expect(await contactFile(page.handle)).toContain(photoLine(JPEG));
      const NEWER = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 8, 9, 9, 9, 9]);
      await env.MEDIA.put(`avatars/${page.id}/newer.jpg`, NEWER);
      await svc.setAvatar(db(), env.MEDIA, page.id, `avatars/${page.id}/newer.jpg`);
      expect(await contactFile(page.handle)).toContain(photoLine(NEWER));
    });

    it("stays off the contact once the owner turns the photo off, until they turn it back on", async () => {
      const { page, cardId } = await withProfilePhoto(PROFILE, "jpg");
      await svc.removeBlockImage(db(), env.MEDIA, page.id, cardId);
      expect(await contactFile(page.handle)).not.toContain("PHOTO");
      // A new profile photo doesn't turn it back on.
      await env.MEDIA.put(`avatars/${page.id}/newer.jpg`, PROFILE);
      await svc.setAvatar(db(), env.MEDIA, page.id, `avatars/${page.id}/newer.jpg`);
      expect(await contactFile(page.handle)).not.toContain("PHOTO");
      await svc.setBlockImage(db(), env.MEDIA, page.id, cardId, "image/jpeg", JPEG.buffer);
      expect(await contactFile(page.handle)).toContain(photoLine(JPEG));
    });

    it("is left out when it isn't a JPEG, which contact apps don't all read", async () => {
      const { page } = await withProfilePhoto(PNG, "png");
      expect(await contactFile(page.handle)).not.toContain("PHOTO");
    });
  });

  it("404s when the page has no card, or it's hidden or scheduled out", async () => {
    const bare = await svc.createPage(db(), await makeUser(), uniqueHandle("vcf"));
    expect((await call(`/${bare.handle}/contact.vcf`, { headers: browser })).status).toBe(404);
    const hidden = await pageWithCard();
    await svc.updateBlock(db(), hidden.page.id, hidden.cardId, { visible: false });
    expect((await call(`/${hidden.page.handle}/contact.vcf`, { headers: browser })).status).toBe(404);
    const later = await pageWithCard();
    await svc.updateBlock(db(), later.page.id, later.cardId, { startsAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect((await call(`/${later.page.handle}/contact.vcf`, { headers: browser })).status).toBe(404);
    expect((await call(`/nobody-${Date.now()}/contact.vcf`, { headers: browser })).status).toBe(404);
  });

  it("keeps a private page's card private", async () => {
    const { page } = await pageWithCard();
    await svc.updateSettings(db(), page.id, { passcode: "sunflower" });
    const locked = await call(`/${page.handle}/contact.vcf`, { headers: browser, redirect: "manual" });
    expect(locked.status).toBe(302);
    expect(locked.headers.get("location")).toBe(`/${page.handle}`);
    const right = await call(`/${page.handle}/unlock-page`, {
      method: "POST",
      headers: { ...browser, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: "sunflower" }).toString(),
      redirect: "manual",
    });
    const cookie = right.headers.get("set-cookie")!.split(";")[0]!;
    expect((await call(`/${page.handle}/contact.vcf`, { headers: { ...browser, cookie } })).status).toBe(200);
  });

  it("puts the card in profile.json and llms.txt, but not for a private page", async () => {
    const { page } = await pageWithCard();
    const json = (await (await call(`/${page.handle}/profile.json`)).json()) as { blocks: { type: string }[] };
    expect(json.blocks.find((b) => b.type === "contact")).toMatchObject({ type: "contact", name: "Maya Lin", phone: "+15035550123", email: "maya@example.com", company: "Lin Studio", url: `https://stomp.test/${page.handle}/contact.vcf` });
    expect(await (await call(`/${page.handle}/llms.txt`)).text()).toContain(`- Contact card: [Save contact](https://stomp.test/${page.handle}/contact.vcf) · +15035550123 · maya@example.com`);
    await svc.updateSettings(db(), page.id, { passcode: "sunflower" });
    expect(await (await call(`/${page.handle}/profile.json`)).text()).not.toContain("5035550123");
    expect(await (await call(`/${page.handle}/llms.txt`)).text()).not.toContain("5035550123");
  });

  it("counts a scan of the contact QR code as a QR scan and a click on the card", async () => {
    const { page, cardId } = await pageWithCard();
    expect((await call(`/${page.handle}/contact.vcf?src=qr`, { headers: browser })).status).toBe(200);
    // Counted after the response (waitUntil).
    await vi.waitFor(async () => {
      const stats = await getStats(db(), page.id, 1);
      expect(stats.totals.qrScans).toBe(1);
      expect(stats.totals.clicks).toBe(1);
      expect(JSON.stringify(stats)).toContain(cardId);
    });
  });

  it("ships a page script that parses (no regex slashes lost to the template)", async () => {
    const { page } = await pageWithCard();
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    const script = [...html.matchAll(/<script(?![^>]*(?:src=|ld\+json))[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
    expect(script).toContain("data-contact");
    expect(script).not.toContain(":///");
  });

  it("shows Save contact and the hidden sheet on the page", async () => {
    const { page } = await pageWithCard();
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain(`href="/${page.handle}/contact.vcf"`);
    expect(html).toContain("Save contact");
    expect(html).toContain('id="contact-sheet"');
    expect(html).toContain('href="tel:+15035550123"');
    expect(html).toContain('href="mailto:maya@example.com"');
    expect(html).toContain("Open this page in your browser to save the contact");
  });
});

describe("contact cards from the editor", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  type Card = { id: string; type: string; layout?: string; swap?: boolean; logoUrl?: string | null; photoUrl?: string | null };
  const cardIn = async (res: Response) => ((await res.json()) as { blocks: Card[] }).blocks.find((b) => b.type === "contact")!;

  async function editor() {
    const cookie = await signIn();
    await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("ed") } });
    return cookie;
  }

  it("adds a card in the Button look with swap off, and takes the look and swap from a patch", async () => {
    const cookie = await editor();
    const added = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "contact", email: "ana@acme.example" } });
    expect(added.status).toBe(200);
    const card = await cardIn(added);
    expect(card).toMatchObject({ layout: "button", swap: false, logoUrl: null });
    const patched = await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { layout: "card", swap: true } });
    expect(await cardIn(patched)).toMatchObject({ layout: "card", swap: true });
    const bad = await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { layout: "swipe" } });
    expect(bad.status).toBe(400);
  });

  it("uploads and removes the logo through the block image path, apart from the photo", async () => {
    const cookie = await editor();
    const card = await cardIn(await call("/api/page/blocks", { method: "POST", cookie, json: { type: "contact", email: "ana@acme.example" } }));
    const up = await call(`/api/page/blocks/${card.id}/image?slot=logo`, { method: "POST", cookie, headers: { "content-type": "image/png" }, body: PNG });
    expect(up.status).toBe(200);
    const withLogo = await cardIn(up);
    expect(withLogo.logoUrl).toMatch(/^\/media\/thumbs\/.+\.png$/);
    expect(withLogo.photoUrl).toBeNull();
    const down = await call(`/api/page/blocks/${card.id}/image?slot=logo`, { method: "DELETE", cookie });
    expect(await cardIn(down)).toMatchObject({ logoUrl: null });
    const wrong = await call(`/api/page/blocks/${card.id}/image?slot=banner`, { method: "POST", cookie, headers: { "content-type": "image/png" }, body: PNG });
    expect(wrong.status).toBe(400);
  });

  it("shows the Full card with its logo and Swap contacts on the page once the editor turns them on", async () => {
    const cookie = await editor();
    const me = (await (await call("/api/page", { cookie })).json()) as { handle: string };
    const card = await cardIn(await call("/api/page/blocks", { method: "POST", cookie, json: { type: "contact", email: "ana@acme.example", company: "Acme Co", jobTitle: "Sales Director" } }));
    let html = await (await call(`/${me.handle}`, { headers: browser })).text();
    expect(html).not.toMatch(/ccard|swapask/);
    await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { layout: "card", swap: true } });
    const logo = await cardIn(await call(`/api/page/blocks/${card.id}/image?slot=logo`, { method: "POST", cookie, headers: { "content-type": "image/png" }, body: PNG }));
    html = await (await call(`/${me.handle}`, { headers: browser })).text();
    expect(html).toContain("Sales Director · Acme Co");
    expect(html).toContain(`<img class="ccard-logo" src="${logo.logoUrl}"`);
    expect(html).toContain(`href="/${me.handle}/contact.vcf"`);
    expect(html).toContain(`href="/${me.handle}/swap"`);
    expect(html).toMatch(/<dialog class="swapask/);
  });
});
