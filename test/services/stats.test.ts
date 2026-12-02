import { describe, expect, it } from "vitest";
import { dailyStats } from "../../src/worker/db/schema";
import { addBlock, createPage } from "../../src/worker/services/pages";
import { checkRange, firstStatsDay, getStatsRange, isoDay, rangeFromQuery, statsCsv } from "../../src/worker/services/stats";
import { db, makeUser, uniqueHandle } from "../helpers";

async function seeded() {
  const page = await createPage(db(), await makeUser(), uniqueHandle("stats"));
  const p = await addBlock(db(), page.id, { type: "link", title: "=Shop, \"best\"", url: "https://maya.shop/" });
  const linkId = p.blocks[0]!.id;
  const rows = [
    { day: "2025-11-20", blockId: "", country: "US", views: 5, clicks: 0 },
    { day: "2026-11-01", blockId: "", country: "US", views: 10, clicks: 0 },
    { day: "2026-11-01", blockId: "", country: "GB", views: 4, clicks: 0 },
    { day: "2026-11-02", blockId: linkId, country: "US", views: 0, clicks: 3 },
    { day: "2026-11-02", blockId: linkId, country: "GB", views: 0, clicks: 1 },
    { day: "2026-11-03", blockId: "qr", country: "US", views: 2, clicks: 0 },
  ];
  await db().insert(dailyStats).values(rows.map((r) => ({ pageId: page.id, ...r })));
  return { pageId: page.id, linkId };
}

describe("stats over any range", () => {
  it("checks ranges", () => {
    expect(checkRange("2026-11-01", "2026-11-30")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(checkRange("2026-11-30", "2026-11-01")).toBeNull();
    expect(checkRange("2020-01-01", "2026-11-01")).toBeNull();
    expect(checkRange("nope", "2026-11-01")).toBeNull();
  });

  it("totals a from–to range, with one link's own days and countries", async () => {
    const { pageId, linkId } = await seeded();
    const s = await getStatsRange(db(), pageId, "2026-11-01", "2026-11-03", linkId);
    expect(s).toMatchObject({ from: "2026-11-01", to: "2026-11-03", days: 3, totals: { views: 14, clicks: 4, qrScans: 2 } });
    expect(s.daily.map((d) => d.day)).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
    expect(s.blocks).toEqual([{ id: linkId, label: '=Shop, "best"', clicks: 4 }]);
    expect(s.block).toMatchObject({ id: linkId, clicks: 4, daily: [{ day: "2026-11-01", clicks: 0 }, { day: "2026-11-02", clicks: 4 }, { day: "2026-11-03", clicks: 0 }] });
    expect(s.block!.countries).toEqual([{ country: "US", clicks: 3 }, { country: "GB", clicks: 1 }]);
  });

  it("all time starts at the first day with numbers", async () => {
    const { pageId } = await seeded();
    expect(await firstStatsDay(db(), pageId)).toBe("2025-11-20");
    const r = await rangeFromQuery(db(), pageId, { range: "all" });
    expect(r).toEqual({ from: "2025-11-20", to: isoDay(Date.now()) });
    expect(await rangeFromQuery(db(), pageId, { days: "0" })).toBeNull();
    expect(await rangeFromQuery(db(), pageId, { from: "2026-11-05", to: "2026-11-01" })).toBeNull();
  });

  it("writes a CSV that spreadsheets open cleanly, with link names quoted", async () => {
    const { pageId } = await seeded();
    const csv = await statsCsv(db(), pageId, "2026-11-01", "2026-11-03");
    expect(csv.startsWith("﻿Date,Page views,Link clicks,QR scans,")).toBe(true);
    const lines = csv.slice(1).split("\r\n");
    expect(lines[0]).toBe(`Date,Page views,Link clicks,QR scans,"Clicks: =Shop, ""best"""`);
    expect(lines[1]).toBe("2026-11-01,14,0,0,0");
    expect(lines[2]).toBe("2026-11-02,0,4,0,4");
    expect(lines[3]).toBe("2026-11-03,0,0,2,0");
  });
});
