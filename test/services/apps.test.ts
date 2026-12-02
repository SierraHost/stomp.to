import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { detectAppStore } from "../../src/shared/apps";
import { resolveApp } from "../../src/worker/services/apps";
import { addBlock, createPage, updateBlock } from "../../src/worker/services/pages";
import { db, makeUser, uniqueHandle } from "../helpers";

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const PLAY_HTML = '<html><head><meta property="og:title" content="Notion: Notes, Tasks, AI - Apps on Google Play"><meta property="og:image" content="https://play-lh.googleusercontent.test/icon.png"></head></html>';

function fakeFetch(): typeof fetch {
  return async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://itunes.apple.com/lookup?id=1232780281")) return Response.json({ results: [{ trackName: "Notion: Notes, Tasks, AI", artworkUrl512: "https://is1-ssl.mzstatic.test/icon.png" }] });
    if (url.startsWith("https://itunes.apple.com/lookup")) return Response.json({ results: [] });
    if (url.startsWith("https://play.google.com/store/apps/details?id=notion.id")) return new Response(PLAY_HTML, { headers: { "content-type": "text/html" } });
    if (url.includes("mzstatic.test") || url.includes("googleusercontent.test")) return new Response(PNG, { headers: { "content-type": "image/png" } });
    return new Response("not found", { status: 404 });
  };
}

describe("app store links", () => {
  it.each([
    ["https://apps.apple.com/us/app/notion-notes-tasks-ai/id1232780281", { store: "appStore", id: "1232780281" }],
    ["apps.apple.com/app/id1232780281", { store: "appStore", id: "1232780281" }],
    ["https://play.google.com/store/apps/details?id=notion.id&hl=en", { store: "googlePlay", id: "notion.id" }],
  ])("%s", (url, found) => expect(detectAppStore(url)).toEqual(found));

  it.each(["https://apps.apple.com/us/app/notion", "https://play.google.com/store/apps/dev?id=123", "https://example.com/id1232780281", "notion"])("%s isn't an app link", (url) => {
    expect(detectAppStore(url)).toBeNull();
  });
});

describe("app buttons", () => {
  it("reads the name and icon from the App Store, with an optional Google Play link", async () => {
    const app = await resolveApp(env, "page1", "https://apps.apple.com/us/app/notion/id1232780281", "play.google.com/store/apps/details?id=notion.id", { fetcher: fakeFetch() });
    expect(app).toMatchObject({ title: "Notion: Notes, Tasks, AI", appStore: "https://apps.apple.com/app/id1232780281", googlePlay: "https://play.google.com/store/apps/details?id=notion.id" });
    expect(app.iconKey).toMatch(/^covers\/page1\/.+\.png$/);
    expect(await env.MEDIA.get(app.iconKey!)).not.toBeNull();
  });

  it("reads Google Play's page when the app starts there", async () => {
    const app = await resolveApp(env, "page1", "https://play.google.com/store/apps/details?id=notion.id", undefined, { fetcher: fakeFetch() });
    expect(app).toMatchObject({ title: "Notion: Notes, Tasks, AI", appStore: null, googlePlay: "https://play.google.com/store/apps/details?id=notion.id" });
  });

  it("explains links it can't use", async () => {
    await expect(resolveApp(env, "p", "https://example.com/app", undefined, { fetcher: fakeFetch() })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(resolveApp(env, "p", "https://apps.apple.com/app/id1232780281", "https://apps.apple.com/app/id999999", { fetcher: fakeFetch() })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(resolveApp(env, "p", "https://apps.apple.com/app/id55555555", undefined, { fetcher: fakeFetch() })).rejects.toMatchObject({ code: "app_not_found" });
  });

  it("edits store links and keeps at least one", async () => {
    const page = await createPage(db(), await makeUser(), uniqueHandle("app"));
    let p = await addBlock(db(), page.id, { type: "app", title: "Notion", iconKey: null, appStore: "https://apps.apple.com/app/id1232780281", googlePlay: null });
    const id = p.blocks[0]!.id;
    p = await updateBlock(db(), page.id, id, { googlePlay: "https://play.google.com/store/apps/details?id=notion.id&hl=de" });
    expect(p.blocks[0]).toMatchObject({ type: "app", googlePlay: "https://play.google.com/store/apps/details?id=notion.id" });
    p = await updateBlock(db(), page.id, id, { appStore: null });
    expect(p.blocks[0]).toMatchObject({ appStore: null });
    await expect(updateBlock(db(), page.id, id, { googlePlay: null })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(updateBlock(db(), page.id, id, { appStore: "https://play.google.com/store/apps/details?id=notion.id" })).rejects.toMatchObject({ code: "invalid_input" });
  });
});
