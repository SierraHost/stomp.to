import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { settingsPatchSchema } from "../../src/shared/schema";
import { getDb } from "../../src/worker/db/client";
import * as svc from "../../src/worker/services/pages";
import { call, makeUser, uniqueHandle } from "../helpers";

const db = () => getDb(env.DB);
const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148" };

async function page() {
  const p = await svc.createPage(db(), await makeUser(), uniqueHandle("trk"));
  await svc.updateProfile(db(), p.id, { displayName: "Maya" });
  return svc.addBlock(db(), p.id, { type: "link", title: "Shop", url: "https://shop.example.com/" });
}

describe("Meta Pixel and Google Analytics", () => {
  it("checks the IDs, and an empty one turns it off", async () => {
    expect(settingsPatchSchema.parse({ gaMeasurementId: " g-ab12cd34 " })).toEqual({ gaMeasurementId: "G-AB12CD34" });
    expect(() => settingsPatchSchema.parse({ metaPixelId: "abc" })).toThrow(/Meta Pixel ID is a number/);
    expect(() => settingsPatchSchema.parse({ gaMeasurementId: "UA-1234-1" })).toThrow(/starts with G-/);
    const p = await page();
    const on = await svc.updateSettings(db(), p.id, { metaPixelId: "1234567890123456", gaMeasurementId: "G-AB12CD34" });
    expect(on.settings.tracking).toEqual({ metaPixel: "1234567890123456", ga4: "G-AB12CD34" });
    const off = await svc.updateSettings(db(), p.id, { metaPixelId: "", gaMeasurementId: "" });
    expect(off.settings.tracking).toEqual({ metaPixel: "", ga4: "" });
  });

  it("keeps pages without them free of the banner and third-party scripts", async () => {
    const p = await page();
    const html = await (await call(`/${p.handle}`, { headers: browser })).text();
    expect(html).not.toContain('id="consent"');
    expect(html).not.toContain("googletagmanager");
    expect(html).not.toContain("fbevents");
  });

  it("asks visitors first, and loads them only from the page script after Accept", async () => {
    const p = await page();
    await svc.updateSettings(db(), p.id, { metaPixelId: "1234567890123456", gaMeasurementId: "G-AB12CD34" });
    const html = await (await call(`/${p.handle}`, { headers: browser })).text();
    // The banner starts hidden; the script shows it, and nothing third-party is in the page's markup.
    expect(html).toMatch(/<div id="consent" class="consent-bar"[^>]*hidden/);
    expect(html).toContain("Maya uses Meta Pixel and Google Analytics");
    expect(html).toContain('data-consent="ask"');
    expect(html).not.toMatch(/<script[^>]+src="https:\/\/(www\.googletagmanager|connect\.facebook)/);
    expect(html).toContain('"pixel":"1234567890123456"');
    expect(html).toContain('"ga":"G-AB12CD34"');

    // The editor's preview never asks and never loads them.
    const preview = await (await call(`/${p.handle}?preview=1`, { headers: browser })).text();
    expect(preview).not.toContain('id="consent"');
  });
});
