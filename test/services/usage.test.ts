import { describe, expect, it } from "vitest";
import { aiPhotosLeft } from "../../src/worker/services/aiPhoto";
import { createPage } from "../../src/worker/services/pages";
import { CAPS, takePageUsage, usageToday } from "../../src/worker/services/usage";
import { db, makeUser, uniqueHandle } from "../helpers";

describe("per-page caps, counted for the owner too", () => {
  it("stops at the page's cap, and at the owner's across every page they own", async () => {
    const owner = await makeUser();
    const one = await createPage(db(), owner, uniqueHandle("cap"));
    const two = await createPage(db(), owner, uniqueHandle("cap"));
    const take = (pageId: string) => takePageUsage(db(), "test-cap", pageId, 2, 3);
    expect(await take(one.id)).toEqual({ keys: [`test-cap:${one.id}`, `test-cap:owner:${owner}`] });
    expect(await take(one.id)).toHaveProperty("keys");
    expect(await take(one.id)).toEqual({ full: "page" });
    expect(await take(two.id)).toHaveProperty("keys");
    expect(await take(two.id)).toEqual({ full: "owner" });
    // The page's use is given back when the owner's cap is full.
    expect(await usageToday(db(), `test-cap:${two.id}`)).toBe(1);
    expect(await usageToday(db(), `test-cap:owner:${owner}`)).toBe(3);
  });

  it("caps AI photos for each page and for its owner's pages together", async () => {
    expect(CAPS.aiPhotosPerUser).toBe(2 * CAPS.aiPhotosPerPage);
    expect(CAPS.productUploadsPerUser).toBe(2 * CAPS.productUploadsPerPage);
    expect(CAPS.freeClaimsPerUser).toBe(2 * CAPS.freeClaimsPerPage);
    const owner = await makeUser();
    const pages = [await createPage(db(), owner, uniqueHandle("ph")), await createPage(db(), owner, uniqueHandle("ph")), await createPage(db(), owner, uniqueHandle("ph"))];
    for (const p of pages.slice(0, 2)) for (let i = 0; i < CAPS.aiPhotosPerPage; i++) expect(await takePageUsage(db(), "ai:photo", p.id, CAPS.aiPhotosPerPage, CAPS.aiPhotosPerUser)).toHaveProperty("keys");
    expect(await aiPhotosLeft(db(), pages[2]!.id)).toBe(0);
    expect(await takePageUsage(db(), "ai:photo", pages[2]!.id, CAPS.aiPhotosPerPage, CAPS.aiPhotosPerUser)).toEqual({ full: "owner" });
  });
});

describe("business card caps", () => {
  it("has the daily caps for swaps, swap emails, scans and contacts", () => {
    expect(CAPS).toMatchObject({ swapsPerPage: 200, swapEmailsPerPage: 10, swapEmailsTotal: 300, scansPerUser: 40, scansTotal: 300, contactsPerPage: 10_000 });
  });
});
