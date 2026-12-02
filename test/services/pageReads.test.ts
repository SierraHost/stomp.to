import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { passkeyPageIds } from "../../src/worker/auth/passkeys";
import { pageMembers, pageSecurity } from "../../src/worker/db/schema";
import { ServiceError } from "../../src/worker/errors";
import { ACTIVE_PAGE_COOKIE, pickPage } from "../../src/worker/services/members";
import * as svc from "../../src/worker/services/pages";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { blockInputSchema, type BlockInput, type BlockInputRequest } from "../../src/shared/schema";
import { THEME_PRESETS } from "../../src/shared/themes";
import { call, db, makeUser, signIn, uniqueHandle } from "../helpers";

/**
 * The editor's reads were cut down to fewer trips to the database (requirePage, getPageById and the narrow reads
 * some changes start from). These check the narrow reads say what the whole page says.
 */

const freshPage = async () => svc.createPage(db(), await makeUser(), uniqueHandle("reads"));
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
  return "no error";
};
const lock = (pageId: string) => db().insert(pageSecurity).values({ pageId, requirePasskey: true, changedBy: "test", changedAt: Date.now() });

afterEach(() => setStoreEnabledForTests(false));

describe("the page in one read", () => {
  it("reads the same page by id as by handle, and says not_found for no page", async () => {
    const page = await freshPage();
    await svc.addSocial(db(), page.id, "https://instagram.com/maya");
    await svc.addBlock(db(), page.id, { type: "header", text: "Hello" });
    expect(await svc.getPageById(db(), page.id)).toEqual(await svc.getPageByHandle(db(), page.handle));
    expect(await code(svc.getPageById(db(), "nope"))).toBe("not_found");
  });

  it("saves a profile or theme and returns the page as it is after the save", async () => {
    const page = await freshPage();
    const named = await svc.updateProfile(db(), page.id, { displayName: "Maya", bio: "Bakes bread" });
    expect(named).toEqual(await svc.getPageById(db(), page.id));
    expect(named).toMatchObject({ displayName: "Maya", bio: "Bakes bread" });
    const themed = await svc.setTheme(db(), page.id, THEME_PRESETS.neon);
    expect(themed.theme).toEqual(THEME_PRESETS.neon);
    expect(themed).toEqual(await svc.getPageById(db(), page.id));
    expect(await code(svc.setTheme(db(), "nope", THEME_PRESETS.neon))).toBe("not_found");
  });
});

describe("narrow reads", () => {
  it("give the theme and social icons the whole page shows", async () => {
    const page = await freshPage();
    await svc.setTheme(db(), page.id, THEME_PRESETS.neon);
    // A website link saved before its platform was known shows that platform's icon in both.
    await svc.addSocial(db(), page.id, "https://tiktok.com/@maya");
    await env.DB.prepare("INSERT INTO socials (id, page_id, platform, url, position) VALUES (?, ?, 'website', 'https://apps.apple.com/us/app/x/id123', 9)").bind(crypto.randomUUID(), page.id).run();
    const full = await svc.getPageById(db(), page.id);
    expect(await svc.getTheme(db(), page.id)).toEqual(full.theme);
    expect(await svc.getPageSocials(db(), page.id)).toEqual({ id: page.id, socials: full.socials });
    expect(await code(svc.getTheme(db(), "nope"))).toBe("not_found");
    expect(await code(svc.getPageSocials(db(), "nope"))).toBe("not_found");
  });

  it("count the blocks the editor lists, leaving out retired products and, while selling is off, all products", async () => {
    setStoreEnabledForTests(true);
    const page = await freshPage();
    await svc.addBlock(db(), page.id, { type: "header", text: "Shop" });
    const product = (title: string) => blockInputSchema.parse({ type: "product", kind: "download", title, priceCents: 500 } as BlockInputRequest) as Extract<BlockInput, { type: "product" }>;
    await svc.addBlock(db(), page.id, product("Guide"), "bottom", env.MEDIA, "owner");
    const { id: retired } = await svc.addBlockWithId(db(), page.id, product("Old guide"), "bottom", env.MEDIA, "owner");
    await env.DB.prepare("UPDATE blocks SET data_json = json_set(data_json, '$.retired', json('true')) WHERE id = ?").bind(retired).run();
    expect(await svc.editorBlockCount(db(), page.id)).toBe(2);
    expect((await svc.getPageById(db(), page.id)).blocks).toHaveLength(2);
    setStoreEnabledForTests(false);
    expect(await svc.editorBlockCount(db(), page.id)).toBe(1);
    expect((await svc.getPageById(db(), page.id)).blocks).toHaveLength(1);
    expect(await code(svc.editorBlockCount(db(), "nope"))).toBe("not_found");
  });

  it("save a profile, badge or theme without reading the page back, and mark the page changed even with nothing in it", async () => {
    const page = await freshPage();
    await svc.saveProfile(db(), page.id, { displayName: "Maya", showBadge: false });
    await svc.saveTheme(db(), page.id, THEME_PRESETS.neon);
    const saved = await svc.getPageById(db(), page.id);
    expect(saved).toMatchObject({ displayName: "Maya", showBadge: false, theme: THEME_PRESETS.neon });
    await env.DB.prepare("UPDATE pages SET updated_at = 1 WHERE id = ?").bind(page.id).run();
    await svc.saveProfile(db(), page.id, {});
    expect((await svc.getPageById(db(), page.id)).updatedAt).toBeGreaterThan(1);
  });
});

describe("pages that require passkeys", () => {
  it("lists the ones this person owns or helps manage, and no one else's", async () => {
    const me = await makeUser();
    const [lockedOwn, openOwn] = [await svc.createPage(db(), me, uniqueHandle("own")), await svc.createPage(db(), me, uniqueHandle("own"))];
    const [lockedShared, openShared, notMine] = [await freshPage(), await freshPage(), await freshPage()];
    for (const p of [lockedShared, openShared]) await db().insert(pageMembers).values({ pageId: p.id, userId: me, role: "editor", addedBy: "owner", addedAt: Date.now() });
    for (const p of [lockedOwn, lockedShared, notMine]) await lock(p.id);
    await db().insert(pageSecurity).values({ pageId: openOwn.id, requirePasskey: false, changedBy: "test", changedAt: Date.now() });
    expect([...(await passkeyPageIds(db(), me))].sort()).toEqual([lockedOwn.id, lockedShared.id].sort());
    expect(await passkeyPageIds(db(), await makeUser())).toEqual(new Set());
  });

  it("close only the page being worked on in the editor, not every page the person manages", async () => {
    const cookie = await signIn();
    const open = (await (await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("open") } })).json()) as { id: string };
    const locked = (await (await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("locked") } })).json()) as { id: string };
    await lock(locked.id);
    const editing = (pageId: string) => call("/api/page", { cookie: `${cookie}; ${ACTIVE_PAGE_COOKIE}=${pageId}` });
    expect((await editing(open.id)).status).toBe(200);
    expect((await editing(locked.id)).status).toBe(403);
  });

  it("pick the page asked for when it's among a person's pages, else the first", () => {
    const list = [
      { pageId: "a", handle: "a", displayName: "A", role: "owner" as const },
      { pageId: "b", handle: "b", displayName: "B", role: "editor" as const },
    ];
    expect(pickPage(list, "b")?.pageId).toBe("b");
    expect(pickPage(list, "zzz")?.pageId).toBe("a");
    expect(pickPage(list, null)?.pageId).toBe("a");
    expect(pickPage([], "a")).toBeNull();
  });
});
