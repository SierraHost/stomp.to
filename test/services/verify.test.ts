import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { publicProfile } from "../../src/worker/render/machine";
import * as svc from "../../src/worker/services/pages";
import { checkVerification, removeVerification, setVerifyFetcher, startVerification, verifyOptions, verifyState } from "../../src/worker/services/verify";
import { profileCheckUrl, shownVerification, verifiedLabel } from "../../src/shared/verify";
import { call, makeUser, signIn, uniqueHandle } from "../helpers";

const db = () => getDb(env.DB);
const ORIGIN = "https://stomp.test";

afterEach(() => setVerifyFetcher(async () => new Response("no network in tests", { status: 503 })));

/** Answers one URL with HTML; everything else is a 404. */
function serve(url: string, html: string) {
  const seen: { url: string; ua: string }[] = [];
  setVerifyFetcher(async (input, init) => {
    const u = String(input instanceof Request ? input.url : input);
    seen.push({ url: u, ua: new Headers(init?.headers).get("user-agent") ?? "" });
    return u === url ? new Response(html, { headers: { "content-type": "text/html" } }) : new Response("nope", { status: 404 });
  });
  return seen;
}

async function page() {
  const p = await svc.createPage(db(), await makeUser(), uniqueHandle("ver"));
  await svc.addSocial(db(), p.id, "https://www.tiktok.com/@Maya.Makes?lang=en");
  await svc.addSocial(db(), p.id, "https://instagram.com/maya");
  return svc.addSocial(db(), p.id, "https://twitter.com/mayamakes");
}

describe("what can be verified", () => {
  it("reads profile links the way each site serves bios", () => {
    expect(profileCheckUrl("https://www.tiktok.com/@Maya.Makes?lang=en")).toEqual({ kind: "tiktok", url: "https://www.tiktok.com/@maya.makes" });
    expect(profileCheckUrl("https://youtube.com/@mayamakes/videos")).toEqual({ kind: "youtube", url: "https://www.youtube.com/@mayamakes/about" });
    expect(profileCheckUrl("https://www.youtube.com/channel/UC123")).toEqual({ kind: "youtube", url: "https://www.youtube.com/channel/UC123/about" });
    expect(profileCheckUrl("https://twitter.com/MayaMakes")).toEqual({ kind: "x", url: "https://x.com/mayamakes" });
    expect(profileCheckUrl("https://www.threads.com/@maya")).toEqual({ kind: "threads", url: "https://www.threads.net/@maya" });
    expect(profileCheckUrl("https://instagram.com/maya")).toBeNull();
    expect(profileCheckUrl("https://x.com/home")).toBeNull();
    expect(verifiedLabel({ kind: "tiktok", url: "https://www.tiktok.com/@maya" })).toBe("@maya on TikTok");
    expect(verifiedLabel({ kind: "x", url: "https://x.com/maya" })).toBe("@maya on X");
    expect(verifiedLabel({ kind: "youtube", url: "https://www.youtube.com/@maya/about" })).toBe("@maya on YouTube");
    expect(verifiedLabel({ kind: "website", url: "https://www.maya.example/" })).toBe("maya.example");
  });

  it("offers the page's TikTok, YouTube, X and Threads icons, not Instagram", async () => {
    const p = await page();
    expect(verifyOptions(p)).toEqual([
      { kind: "tiktok", url: "https://www.tiktok.com/@maya.makes" },
      { kind: "x", url: "https://x.com/mayamakes" },
    ]);
  });
});

describe("checking a code", () => {
  it("verifies a TikTok bio that has the code, and shows the badge", async () => {
    const p = await page();
    await expect(startVerification(db(), p, { kind: "youtube", url: "https://www.youtube.com/@maya/about" })).rejects.toThrow(/social icon first/);
    const pending = await startVerification(db(), p, { kind: "tiktok", url: "https://www.tiktok.com/@maya.makes" });
    expect(pending.code).toMatch(/^stomp-[a-z2-9]{6}$/);
    // Asking again for the same profile keeps the code, so a code already in the bio still works.
    expect((await startVerification(db(), p, { kind: "tiktok", url: "https://www.tiktok.com/@maya.makes" })).code).toBe(pending.code);

    // The code in a video caption isn't the bio: it doesn't count.
    serve("https://www.tiktok.com/@maya.makes", `<script>{"signature":"Pottery and slow living","desc":"${pending.code}"}</script>`);
    expect(await checkVerification(db(), p)).toMatchObject({ verified: null, reason: expect.stringContaining(pending.code) });

    const seen = serve("https://www.tiktok.com/@maya.makes", `<script>{"user":{"signature":"Pottery \\n ${pending.code.toUpperCase()}"}}</script>`);
    const result = await checkVerification(db(), p);
    expect(result.verified).toMatchObject({ kind: "tiktok", url: "https://www.tiktok.com/@maya.makes" });
    expect(seen[0]!.ua).toContain("stomp.to-verify");

    const after = await svc.getPageById(db(), p.id);
    expect(shownVerification(after.settings.verified, after.socials)).not.toBeNull();
    expect((await verifyState(db(), after)).pending).toBeNull();
    expect(publicProfile(after, ORIGIN).verified).toMatchObject({ what: "@maya.makes on TikTok", url: "https://www.tiktok.com/@maya.makes" });
    const html = await (await call(`/${p.handle}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } })).text();
    expect(html).toContain('popovertarget="verified"');
    expect(html).toContain("Verified: @maya.makes on TikTok");

    // Removing the TikTok icon hides the badge; removing the badge clears it.
    const tiktok = after.socials.find((s) => s.url.includes("tiktok"))!;
    const without = await svc.removeSocial(db(), p.id, tiktok.id);
    expect(shownVerification(without.settings.verified, without.socials)).toBeNull();
    await removeVerification(db(), p.id);
    expect((await svc.getPageById(db(), p.id)).settings.verified).toBeNull();
  });

  it("verifies a website by its meta tag, but not by the code in page text", async () => {
    const p = await page();
    await expect(startVerification(db(), p, { kind: "website", url: "stomp.to" })).rejects.toThrow(/your own website/);
    const pending = await startVerification(db(), p, { kind: "website", url: "Maya.Example/about?x=1" });
    expect(pending.url).toBe("https://maya.example/");
    serve("https://maya.example/", `<html><body>Comment: ${pending.code}</body></html>`);
    expect((await checkVerification(db(), p)).verified).toBeNull();
    serve("https://maya.example/", `<html><head><meta content='${pending.code}' name="stomp-verify"></head></html>`);
    expect((await checkVerification(db(), p)).verified).toMatchObject({ kind: "website", url: "https://maya.example/" });
    expect(verifiedLabel((await svc.getPageById(db(), p.id)).settings.verified!)).toBe("maya.example");
  });

  it("reads an X bio from its description", async () => {
    const p = await page();
    const pending = await startVerification(db(), p, { kind: "x", url: "https://x.com/mayamakes" });
    serve("https://x.com/mayamakes", `<meta property="og:description" content="Clay things. ${pending.code}"/>`);
    expect((await checkVerification(db(), p)).verified).toMatchObject({ kind: "x" });
  });
});

describe("the badge can't be faked", () => {
  it("ignores verified in a settings change, and keeps the screens for owners and admins", async () => {
    const cookie = await signIn();
    const handle = uniqueHandle("fake");
    await call("/api/page", { method: "POST", cookie, json: { handle } });
    const res = await call("/api/page/settings", { method: "PATCH", cookie, json: { verified: { kind: "website", url: "https://example.com/", at: 1 } } });
    expect(((await res.json()) as { settings: { verified: unknown } }).settings.verified).toBeNull();
    const state = await call("/api/page/settings/verify", { cookie });
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ verified: null, pending: null, options: [] });
  });
});
