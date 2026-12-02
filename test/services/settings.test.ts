import { describe, expect, it } from "vitest";
import { EMPTY_KIT } from "../../src/shared/kit";
import { settingsPatchSchema } from "../../src/shared/schema";
import { checkPagePasscode, createPage, getPageById, updateSettings } from "../../src/worker/services/pages";
import { liveRedirect, readSettings, toSettingsView, withUtm, writeSettings } from "../../src/worker/services/settings";
import { db, makeUser, uniqueHandle } from "../helpers";

const freshPage = async () => createPage(db(), await makeUser(), uniqueHandle("set"));

describe("page settings", () => {
  it("start empty and ready", async () => {
    const page = await freshPage();
    expect(page.settings).toEqual({ ready: true, redirect: null, private: false, seo: { title: "", description: "", imageUrl: null }, utm: null, affiliates: { amazon: "", bookshop: "" }, kit: EMPTY_KIT, askPhone: false, tracking: { metaPixel: "", ga4: "" }, verified: null });
  });

  it("read as not ready, with defaults, before the settings table exists", async () => {
    const broken = { query: { pageSettings: { findFirst: async () => Promise.reject(new Error("D1_ERROR: no such table: page_settings: SQLITE_ERROR")) } } };
    expect(await readSettings(broken as never, "p")).toEqual({ stored: {}, ready: false });
  });

  it("send everyone to one link, between dates", async () => {
    const page = await freshPage();
    const day = 86_400_000;
    let p = await updateSettings(db(), page.id, { redirect: { url: "https://launch.example.com/" } });
    expect(liveRedirect(p.settings)).toBe("https://launch.example.com/");
    p = await updateSettings(db(), page.id, { redirect: { url: "https://launch.example.com/", startsAt: new Date(Date.now() + day).toISOString() } });
    expect(p.settings.redirect?.startsAt).toBeTruthy();
    expect(liveRedirect(p.settings)).toBeNull();
    p = await updateSettings(db(), page.id, { redirect: null });
    expect(p.settings.redirect).toBeNull();
    await expect(updateSettings(db(), page.id, { redirect: { url: "https://x.malware.test/" } })).rejects.toMatchObject({ code: "content_blocked" });
  });

  it("make a page private with a passcode, change it and make it public", async () => {
    const page = await freshPage();
    let p = await updateSettings(db(), page.id, { passcode: "Garden42" });
    expect(p.settings.private).toBe(true);
    expect(await checkPagePasscode(db(), page.id, "garden42 ")).toBe(true);
    expect(await checkPagePasscode(db(), page.id, "nope")).toBe(false);
    p = await updateSettings(db(), page.id, { passcode: null });
    expect(p.settings.private).toBe(false);
    expect(await checkPagePasscode(db(), page.id, "garden42")).toBe(false);
    expect(settingsPatchSchema.safeParse({ passcode: "abc" }).success).toBe(false);
  });

  it("keeps a search title and description, and clears them with empty text", async () => {
    const page = await freshPage();
    let p = await updateSettings(db(), page.id, { seoTitle: "Maya's pottery", seoDescription: "Mugs and classes in Austin" });
    expect(p.settings.seo).toMatchObject({ title: "Maya's pottery", description: "Mugs and classes in Austin" });
    p = await updateSettings(db(), page.id, { seoTitle: "" });
    expect(p.settings.seo).toMatchObject({ title: "", description: "Mugs and classes in Austin" });
    await expect(updateSettings(db(), page.id, { seoTitle: "Bad slogan" })).rejects.toMatchObject({ code: "content_blocked" });
  });

  it("adds UTM tags to outgoing links, but not over existing ones", async () => {
    const page = await freshPage();
    const p = await updateSettings(db(), page.id, { utm: { source: "stomp.to", medium: "link_in_bio", campaign: "maya" } });
    expect((await getPageById(db(), page.id)).settings.utm).toEqual({ source: "stomp.to", medium: "link_in_bio", campaign: "maya" });
    expect(withUtm("https://shop.example.com/a?x=1", p.settings.utm)).toBe("https://shop.example.com/a?x=1&utm_source=stomp.to&utm_medium=link_in_bio&utm_campaign=maya");
    expect(withUtm("https://shop.example.com/?utm_source=ig", p.settings.utm)).toBe("https://shop.example.com/?utm_source=ig");
    expect(withUtm("mailto:hi@example.com", p.settings.utm)).toBe("mailto:hi@example.com");
    expect(settingsPatchSchema.safeParse({ utm: { source: "has space", medium: "a", campaign: "b" } }).success).toBe(false);
  });
});

describe("the day's contact tag", () => {
  it("is kept in the page's stored settings, and visitors' view of the settings doesn't change", async () => {
    const page = await freshPage();
    const until = Date.UTC(2026, 10, 30, 23, 59, 59);
    await writeSettings(db(), page.id, { contactTag: { tag: "SXSW", until } });
    expect((await readSettings(db(), page.id)).stored.contactTag).toEqual({ tag: "SXSW", until });
    expect((await getPageById(db(), page.id)).settings).toEqual(toSettingsView({}));
  });
});
