import { describe, expect, it } from "vitest";
import { pageMembers } from "../../src/worker/db/schema";
import type { BlockView, PageView } from "../../src/worker/services/pages";
import { json, makeKey, owner, userIdOf, v1, v1With } from "../api";
import { call, db, signIn } from "../helpers";

type Err = { error: string; message: string };
type List = { data: BlockView[]; next: null };

async function withKey() {
  const o = await owner("content");
  return { ...o, key: await makeKey(o.cookie), at: (path = "") => `/pages/@${o.handle}${path}` };
}

describe("a page's profile and design through the REST API", () => {
  it("changes the name and bio, checked as in the editor", async () => {
    const o = await withKey();
    const res = await v1(o.at("/profile"), o.key, { method: "PATCH", json: { displayName: "Maya Makes", bio: "Pots and plates." } });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ displayName: "Maya Makes", bio: "Pots and plates." });
    expect(await json(await call(`/${o.handle}/profile.json`))).toMatchObject({ name: "Maya Makes" });
    const blocked = await v1(o.at("/profile"), o.key, { method: "PATCH", json: { bio: "a badword here" } });
    expect(blocked.status).toBe(422);
    expect((await json<Err>(blocked)).error).toBe("content_blocked");
  });

  it("changes the design from the fields sent", async () => {
    const o = await withKey();
    const res = await v1(o.at("/theme"), o.key, { method: "PATCH", json: { preset: "midnight" } });
    expect(res.status).toBe(200);
    expect((await json<PageView>(res)).theme.preset).toBe("midnight");
  });
});

describe("blocks through the REST API", () => {
  it("adds, finds, edits, orders and removes blocks", async () => {
    const o = await withKey();
    const added = await v1(o.at("/blocks"), o.key, { method: "POST", json: { type: "link", title: "Shop", url: "https://shop.example.com/" } });
    expect(added.status).toBe(201);
    const link = await json<BlockView & { title: string }>(added);
    expect(link).toMatchObject({ id: expect.any(String), type: "link", title: "Shop" });
    const header = await json<BlockView>(await v1(o.at("/blocks"), o.key, { method: "POST", json: { type: "header", text: "Last", position: "bottom" } }));
    let list = await json<List>(await v1(o.at("/blocks"), o.key));
    expect(list.data.map((b) => b.id)).toEqual([link.id, header.id]);
    expect((await json<List>(await v1(`${o.at("/blocks")}?title=sho`, o.key))).data.map((b) => b.id)).toEqual([link.id]);

    const edited = await v1(o.at(`/blocks/${link.id}`), o.key, { method: "PATCH", json: { title: "The shop" } });
    expect(edited.status).toBe(200);
    expect(await json(edited)).toMatchObject({ id: link.id, title: "The shop" });

    const ordered = await v1(o.at("/blocks/order"), o.key, { method: "PUT", json: { ids: [header.id, link.id] } });
    expect((await json<List>(ordered)).data.map((b) => b.id)).toEqual([header.id, link.id]);

    // A script's DELETE: no content type, no Origin.
    const removed = await v1(o.at(`/blocks/${header.id}`), o.key, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(await json(removed)).toEqual({ deleted: true, id: header.id });
    list = await json<List>(await v1(o.at("/blocks"), o.key));
    expect(list.data.map((b) => b.id)).toEqual([link.id]);
    expect((await v1(o.at(`/blocks/${header.id}`), o.key, { method: "DELETE" })).status).toBe(404);
  });

  it("checks links and words as the editor does", async () => {
    const o = await withKey();
    const malware = await v1(o.at("/blocks"), o.key, { method: "POST", json: { type: "link", title: "Free stuff", url: "https://x.malware.test/" } });
    expect(malware.status).toBe(422);
    const words = await v1(o.at("/blocks"), o.key, { method: "POST", json: { type: "header", text: "badword" } });
    expect((await json<Err>(words)).error).toBe("content_blocked");
    const invalid = await v1(o.at("/blocks"), o.key, { method: "POST", json: { type: "link", title: "No address" } });
    expect(invalid.status).toBe(400);
    expect((await json<Err>(invalid)).error).toBe("invalid_input");
  });

  it("lets an editor's key change blocks, and a read-only key only read", async () => {
    const o = await withKey();
    const editorCookie = await signIn();
    await db().insert(pageMembers).values({ pageId: o.page.id, userId: await userIdOf(editorCookie), role: "editor", addedBy: o.userId, addedAt: Date.now() });
    const editorKey = await makeKey(editorCookie);
    expect((await v1(o.at("/blocks"), editorKey, { method: "POST", json: { type: "header", text: "From the editor" } })).status).toBe(201);
    const readKey = await makeKey(o.cookie, { access: "read" });
    const refused = await v1(o.at("/blocks"), readKey, { method: "POST", json: { type: "header", text: "Nope" } });
    expect(refused.status).toBe(403);
    expect((await json<Err>(refused)).message).toBe("This key can only read. Make a key with read and write access in Settings → API keys.");
  });

  it("logs each change in the page's activity, naming the key", async () => {
    const o = await withKey();
    expect((await v1With({}, o.at("/blocks"), o.key, { method: "POST", json: { type: "header", text: "Logged" } })).status).toBe(201);
    const people = await json<{ activity: { action: string }[] }>(await call("/api/page/people", { cookie: o.cookie }));
    expect(people.activity[0]!.action).toBe('added a block via API key "Zap"');
  });
});

describe("social icons through the REST API", () => {
  it("adds and removes them", async () => {
    const o = await withKey();
    const added = await v1(o.at("/socials"), o.key, { method: "POST", json: { url: "https://instagram.com/maya.makes" } });
    expect(added.status).toBe(201);
    const { data } = await json<{ data: { id: string; platform: string }[] }>(added);
    expect(data).toEqual([expect.objectContaining({ platform: "instagram" })]);
    const removed = await v1(o.at(`/socials/${data[0]!.id}`), o.key, { method: "DELETE" });
    expect(await json(removed)).toEqual({ deleted: true, id: data[0]!.id });
    expect(((await json<PageView>(await v1(o.at(), o.key))).socials)).toEqual([]);
  });
});
