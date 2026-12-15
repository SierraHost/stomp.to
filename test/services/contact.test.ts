import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { contactPhotoBase64 } from "../../src/worker/services/contactCards";
import { setMediaBase, setMediaFetcher } from "../../src/worker/services/media";
import { addBlock, createPage, getPageById, removeBlock, removeBlockImage, setAvatar, setBlockImage, updateBlock, updateProfile } from "../../src/worker/services/pages";
import { blockInputSchema, blockPatchSchema, weeklyTimesSchema } from "../../src/shared/schema";
import { db, makeUser, uniqueHandle } from "../helpers";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

async function freshPage(displayName: string) {
  const page = await createPage(db(), await makeUser(), uniqueHandle("card"));
  return updateProfile(db(), page.id, { displayName });
}

const cardOf = (p: Awaited<ReturnType<typeof freshPage>>) => {
  const b = p.blocks.find((x) => x.type === "contact");
  if (!b || b.type !== "contact") throw new Error("no contact card");
  return b;
};

describe("contact cards", () => {
  it("adds a contact card with the page's name and link as defaults", async () => {
    const page = await freshPage("Maya Lin");
    const b = cardOf(await addBlock(db(), page.id, { type: "contact", phone: "(503) 555-0123" }));
    expect(b.card).toMatchObject({ name: "Maya Lin", phone: "+15035550123", email: null, website: `https://stomp.test/${page.handle}` });
    expect(b.photoUrl).toBeNull();
  });

  it("allows one card per page and needs a way to reach you", async () => {
    const page = await freshPage("Maya");
    // website "" means "no website" (left out, it defaults to the page's link)
    await expect(addBlock(db(), page.id, { type: "contact", website: "" })).rejects.toThrow("Add a phone number, email, website, address or weekly times.");
    await addBlock(db(), page.id, { type: "contact", email: "m@example.com" });
    await expect(addBlock(db(), page.id, { type: "contact", email: "n@example.com" })).rejects.toThrow("Your page already has a contact card.");
  });

  it("checks names and job titles like any other text, and rejects bad phone numbers and emails", async () => {
    const page = await freshPage("Maya");
    await expect(addBlock(db(), page.id, { type: "contact", name: "Bad slogan", email: "m@example.com" })).rejects.toMatchObject({ code: "content_blocked" });
    await expect(addBlock(db(), page.id, { type: "contact", email: "m@example.com", jobTitle: "Bad slogan" })).rejects.toMatchObject({ code: "content_blocked" });
    await expect(addBlock(db(), page.id, { type: "contact", phone: "call me" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(addBlock(db(), page.id, { type: "contact", email: "not an email" })).rejects.toMatchObject({ code: "invalid_input" });
    const uk = cardOf(await addBlock(db(), page.id, { type: "contact", phone: "07700 900123", dialCode: "+44" }));
    expect(uk.card.phone).toBe("+447700900123");
  });

  it("edits and clears fields, but keeps a way to reach you", async () => {
    const page = await freshPage("Maya");
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "m@example.com", phone: "5035550123", website: "" }));
    const edited = cardOf(await updateBlock(db(), page.id, added.id, { title: "Maya L.", phone: null, company: "Lin Studio", jobTitle: "Potter", address: "Austin, TX" }));
    expect(edited.card).toMatchObject({ name: "Maya L.", phone: null, email: "m@example.com", company: "Lin Studio", jobTitle: "Potter", address: "Austin, TX", website: null });
    await expect(updateBlock(db(), page.id, added.id, { email: null, address: "" })).rejects.toThrow("Add a phone number, email, website, address or weekly times.");
    await expect(updateBlock(db(), page.id, added.id, { company: "Bad slogan" })).rejects.toMatchObject({ code: "content_blocked" });
  });

  it("takes a JPEG photo, swaps and removes it, and deletes it with the card", async () => {
    const page = await freshPage("Maya");
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "m@example.com" }));
    await expect(setBlockImage(db(), env.MEDIA, page.id, added.id, "image/png", PNG.buffer)).rejects.toThrow("The contact photo has to be a JPEG.");
    const first = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/jpeg", JPEG.buffer));
    expect(first.photoUrl).toMatch(new RegExp(`^/media/thumbs/${page.id}/.+\\.jpg$`));
    const firstKey = first.photoUrl!.slice("/media/".length);
    const second = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/jpeg", JPEG.buffer));
    expect(await env.MEDIA.head(firstKey)).toBeNull();
    const secondKey = second.photoUrl!.slice("/media/".length);
    expect(cardOf(await removeBlockImage(db(), env.MEDIA, page.id, added.id)).photoUrl).toBeNull();
    expect(await env.MEDIA.head(secondKey)).toBeNull();
    const third = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/jpeg", JPEG.buffer));
    await removeBlock(db(), page.id, added.id, env.MEDIA);
    expect(await env.MEDIA.head(third.photoUrl!.slice("/media/".length))).toBeNull();
  });

  it("remembers that the owner took the photo off, until a new photo goes on", async () => {
    const page = await freshPage("Maya");
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "m@example.com" }));
    expect(added.photoOff).toBe(false);
    expect(cardOf(await removeBlockImage(db(), env.MEDIA, page.id, added.id)).photoOff).toBe(true);
    const back = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/jpeg", JPEG.buffer));
    expect(back.photoOff).toBe(false);
    expect(back.photoUrl).not.toBeNull();
    // A new profile photo takes the copy off, but that isn't the owner turning the photo off.
    await env.MEDIA.put(`avatars/${page.id}/new.jpg`, JPEG);
    const after = cardOf(await setAvatar(db(), env.MEDIA, page.id, `avatars/${page.id}/new.jpg`));
    expect(after.photoUrl).toBeNull();
    expect(after.photoOff).toBe(false);
  });

  it("checks the website like any link", async () => {
    const page = await freshPage("Maya");
    await expect(addBlock(db(), page.id, { type: "contact", website: "https://x.malware.test/" })).rejects.toMatchObject({ code: "content_blocked" });
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "m@example.com" }));
    await expect(updateBlock(db(), page.id, added.id, { website: "https://x.malware.test/" })).rejects.toMatchObject({ code: "content_blocked" });
  });

  it("drops the card's photo when the profile photo changes or goes", async () => {
    const page = await freshPage("Maya");
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "m@example.com" }));
    const key = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/jpeg", JPEG.buffer)).photoUrl!.slice("/media/".length);
    await env.MEDIA.put(`avatars/${page.id}/new.png`, PNG);
    const after = cardOf(await setAvatar(db(), env.MEDIA, page.id, `avatars/${page.id}/new.png`));
    expect(after.photoUrl).toBeNull();
    expect(await env.MEDIA.head(key)).toBeNull();
    const again = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/jpeg", JPEG.buffer));
    expect(cardOf(await setAvatar(db(), env.MEDIA, page.id, null)).photoUrl).toBeNull();
    expect(await env.MEDIA.head(again.photoUrl!.slice("/media/".length))).toBeNull();
  });

  it("reads the photo through the media domain in production, so Cloudflare's scanning applies", async () => {
    const asked: string[] = [];
    setMediaBase({ MEDIA_URL: "https://media.example.com" });
    setMediaFetcher(async (url) => {
      asked.push(String(url));
      return String(url).endsWith("/ok.jpg") ? new Response(JPEG, { headers: { "content-type": "image/jpeg" } }) : new Response("Blocked", { status: 451 });
    });
    try {
      expect(await contactPhotoBase64(env, "https://media.example.com/thumbs/p/ok.jpg")).toBe(btoa(String.fromCharCode(...JPEG)));
      expect(await contactPhotoBase64(env, "https://media.example.com/thumbs/p/blocked.jpg")).toBeNull();
      expect(asked).toEqual(["https://media.example.com/thumbs/p/ok.jpg", "https://media.example.com/thumbs/p/blocked.jpg"]);
    } finally {
      setMediaBase({ DEV_MODE: "1" });
      setMediaFetcher(undefined);
    }
  });
});

describe("weekly times on contact cards", () => {
  // What the editor and the MCP tools send; the service gets it parsed (sorted, with the default title).
  const SERVICES = weeklyTimesSchema.parse({ timeZone: "america/chicago", entries: [{ day: 0, start: "11:00", label: "Contemporary" }, { day: 0, start: "09:00", label: "Traditional" }] });

  it("stores times on a new card, sorted and titled, with only an address beside them", async () => {
    const page = await freshPage("Grace Church");
    const b = cardOf(await addBlock(db(), page.id, { type: "contact", website: "", address: "1 Main St, Austin, TX", times: SERVICES }));
    expect(b.card).toMatchObject({ name: "Grace Church", phone: null, email: null, website: null, address: "1 Main St, Austin, TX" });
    expect(b.card.times).toEqual({
      title: "Service times",
      timeZone: "America/Chicago",
      entries: [{ day: 0, start: "09:00", label: "Traditional" }, { day: 0, start: "11:00", label: "Contemporary" }],
    });
  });

  it("lets times alone keep a card, and replaces or removes them on edit", async () => {
    const page = await freshPage("Grace");
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "hi@grace.example", website: "" }));
    expect(added.card.times).toBeNull();
    const timed = cardOf(await updateBlock(db(), page.id, added.id, { times: { title: "Mass times", timeZone: "Europe/Dublin", entries: [{ day: 6, start: "18:00" }] }, email: null }));
    expect(timed.card).toMatchObject({ email: null, times: { title: "Mass times", timeZone: "Europe/Dublin", entries: [{ day: 6, start: "18:00" }] } });
    // Other edits leave the times alone.
    expect(cardOf(await updateBlock(db(), page.id, added.id, { jobTitle: "Parish office" })).card.times?.title).toBe("Mass times");
    // Removing the times would leave nothing on the card.
    await expect(updateBlock(db(), page.id, added.id, { times: null })).rejects.toThrow("Add a phone number, email, website, address or weekly times.");
    await updateBlock(db(), page.id, added.id, { address: "Main St" });
    expect(cardOf(await updateBlock(db(), page.id, added.id, { times: null })).card.times).toBeNull();
  });

  it("checks the title and labels like any other text", async () => {
    const page = await freshPage("Grace");
    await expect(addBlock(db(), page.id, { type: "contact", times: { title: "Service times", timeZone: "UTC", entries: [{ day: 0, start: "09:00", label: "Bad slogan" }] } })).rejects.toMatchObject({ code: "content_blocked" });
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "m@example.com" }));
    await expect(updateBlock(db(), page.id, added.id, { times: { title: "Bad slogan", timeZone: "UTC", entries: [{ day: 0, start: "09:00" }] } })).rejects.toMatchObject({ code: "content_blocked" });
  });

  it("refuses times on blocks that aren't contact cards", async () => {
    const page = await freshPage("Grace");
    const withLink = await addBlock(db(), page.id, { type: "link", title: "Give", url: "https://give.example/" });
    await expect(updateBlock(db(), page.id, withLink.blocks[0]!.id, { times: { title: "Service times", timeZone: "UTC", entries: [{ day: 0, start: "09:00" }] } })).rejects.toThrow("Only contact cards have phone numbers and contact details.");
  });
});

describe("the Full card look, swap and logo", () => {
  it("reads a card added without them as the Save contact button, no swap and no logo", async () => {
    const page = await freshPage("Ana Ruiz");
    const added = await addBlock(db(), page.id, { type: "contact", email: "ana@acme.example" });
    expect(cardOf(added)).toMatchObject({ layout: "button", swap: false, logoUrl: null });
    expect(cardOf(await getPageById(db(), page.id))).toMatchObject({ layout: "button", swap: false, logoUrl: null });
  });

  it("stores the Full card look and swap from a patch, and turns them back off", async () => {
    const page = await freshPage("Ana Ruiz");
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "ana@acme.example" }));
    await updateBlock(db(), page.id, added.id, blockPatchSchema.parse({ layout: "card", swap: true }));
    expect(cardOf(await getPageById(db(), page.id))).toMatchObject({ layout: "card", swap: true, logoUrl: null });
    // Other edits leave them alone.
    expect(cardOf(await updateBlock(db(), page.id, added.id, { jobTitle: "Sales Director" }))).toMatchObject({ layout: "card", swap: true });
    await updateBlock(db(), page.id, added.id, blockPatchSchema.parse({ layout: "button", swap: false }));
    expect(cardOf(await getPageById(db(), page.id))).toMatchObject({ layout: "button", swap: false });
  });

  it("refuses a look contact cards don't have", async () => {
    const page = await freshPage("Ana Ruiz");
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "ana@acme.example" }));
    await expect(updateBlock(db(), page.id, added.id, blockPatchSchema.parse({ layout: "swipe" }))).rejects.toBeInstanceOf(ZodError);
    expect(cardOf(await getPageById(db(), page.id)).layout).toBe("button");
    expect(() => blockInputSchema.parse({ type: "contact", email: "ana@acme.example", layout: "swipe" })).toThrow(ZodError);
  });

  it("takes the look and swap on a new card (the business card starter's way in)", async () => {
    const page = await freshPage("Ana Ruiz");
    const input = blockInputSchema.parse({ type: "contact", email: "ana@acme.example", layout: "card", swap: true });
    if (input.type !== "contact") throw new Error("not a contact card");
    expect(cardOf(await addBlock(db(), page.id, input))).toMatchObject({ layout: "card", swap: true });
  });

  it("keeps swap and the contact look to contact cards", async () => {
    const page = await freshPage("Ana Ruiz");
    const withLink = await addBlock(db(), page.id, { type: "link", title: "Portfolio", url: "https://anaruiz.design/" });
    await expect(updateBlock(db(), page.id, withLink.blocks[0]!.id, { swap: true })).rejects.toThrow("Only contact cards have phone numbers and contact details.");
  });

  it("takes a logo of any photo type beside the JPEG photo, checks it, swaps it, and deletes it with the card", async () => {
    const page = await freshPage("Ana Ruiz");
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "ana@acme.example" }));
    const withPhoto = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/jpeg", JPEG.buffer));
    const first = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/png", PNG.buffer, "logo"));
    expect(first.logoUrl).toMatch(new RegExp(`^/media/thumbs/${page.id}/.+\\.png$`));
    // The photo stays the photo.
    expect(first.photoUrl).toBe(withPhoto.photoUrl);
    const firstKey = first.logoUrl!.slice("/media/".length);
    expect(await env.MEDIA.head(firstKey)).not.toBeNull();
    const second = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/jpeg", JPEG.buffer, "logo"));
    expect(await env.MEDIA.head(firstKey)).toBeNull();
    const removed = cardOf(await removeBlockImage(db(), env.MEDIA, page.id, added.id, "logo"));
    expect(removed).toMatchObject({ logoUrl: null, photoUrl: withPhoto.photoUrl });
    expect(await env.MEDIA.head(second.logoUrl!.slice("/media/".length))).toBeNull();
    await expect(setBlockImage(db(), env.MEDIA, page.id, added.id, "text/html", new TextEncoder().encode("<b>hi</b>").buffer as ArrayBuffer, "logo")).rejects.toMatchObject({ code: "invalid_input" });
    const third = cardOf(await setBlockImage(db(), env.MEDIA, page.id, added.id, "image/png", PNG.buffer, "logo"));
    await removeBlock(db(), page.id, added.id, env.MEDIA);
    expect(await env.MEDIA.head(third.logoUrl!.slice("/media/".length))).toBeNull();
  });

  it("keeps both when the photo and the logo arrive at the same moment", async () => {
    const page = await freshPage("Ana Ruiz");
    const added = cardOf(await addBlock(db(), page.id, { type: "contact", email: "ana@acme.example" }));
    await Promise.all([setBlockImage(db(), env.MEDIA, page.id, added.id, "image/jpeg", JPEG.buffer), setBlockImage(db(), env.MEDIA, page.id, added.id, "image/png", PNG.buffer, "logo")]);
    const card = cardOf(await getPageById(db(), page.id));
    expect(card.photoUrl).toMatch(/\.jpg$/);
    expect(card.logoUrl).toMatch(/\.png$/);
    // A new profile photo takes the photo off the card, and leaves the logo.
    await env.MEDIA.put(`avatars/${page.id}/new.png`, PNG);
    expect(cardOf(await setAvatar(db(), env.MEDIA, page.id, `avatars/${page.id}/new.png`))).toMatchObject({ photoUrl: null, logoUrl: card.logoUrl });
  });

  it("puts logos only on contact cards", async () => {
    const page = await freshPage("Ana Ruiz");
    const withLink = await addBlock(db(), page.id, { type: "link", title: "Portfolio", url: "https://anaruiz.design/" });
    await expect(setBlockImage(db(), env.MEDIA, page.id, withLink.blocks[0]!.id, "image/png", PNG.buffer, "logo")).rejects.toThrow("Only contact cards have a logo.");
  });
});
