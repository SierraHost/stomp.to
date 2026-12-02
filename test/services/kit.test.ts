import { describe, expect, it } from "vitest";
import { applyKitPatch, EMPTY_KIT, fullKit, kitPatchSchema } from "../../src/shared/kit";
import { ServiceError } from "../../src/worker/errors";
import { PdfDoc, textWidth, winAnsi } from "../../src/worker/render/pdf";
import { createPage, updateKit } from "../../src/worker/services/pages";
import { db, makeUser, uniqueHandle } from "../helpers";

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
  return "no error";
};

describe("media kit settings", () => {
  it("fills in missing fields and keeps every section once in the order", () => {
    expect(fullKit(undefined)).toEqual(EMPTY_KIT);
    expect(fullKit({ order: ["rates", "bogus" as never] }).order).toEqual(["rates", "stats", "partners", "contact"]);
    const next = applyKitPatch(EMPTY_KIT, { on: true, partners: ["Etsy"] });
    expect(next).toMatchObject({ on: true, partners: ["Etsy"], rates: [] });
  });

  it("checks contacts, orders and lists", () => {
    expect(kitPatchSchema.safeParse({ contact: "hi@maya.example" }).success).toBe(true);
    expect(kitPatchSchema.safeParse({ contact: "https://maya.example/brands" }).success).toBe(true);
    expect(kitPatchSchema.safeParse({ contact: "call me" }).success).toBe(false);
    expect(kitPatchSchema.safeParse({ order: ["stats", "stats", "rates", "contact"] }).success).toBe(false);
    expect(kitPatchSchema.safeParse({ stats: [{ label: "", value: "4K" }] }).success).toBe(false);
  });

  it("saves through the page settings, checking words and links", async () => {
    const page = await createPage(db(), await makeUser(), uniqueHandle("kit"));
    const p = await updateKit(db(), page.id, { on: true, headline: "Potter", stats: [{ value: "48K", label: "Instagram followers" }], rates: [{ item: "Reel", price: "$800" }] });
    expect(p.settings.kit).toMatchObject({ on: true, headline: "Potter", stats: [{ value: "48K", label: "Instagram followers" }] });
    expect(await code(updateKit(db(), page.id, { partners: ["unsafe-test"] }))).toBe("content_blocked");
    expect(await code(updateKit(db(), page.id, { contact: "https://www.malware.test/x" }))).toBe("content_blocked");
  });
});

describe("pdf writer", () => {
  it("keeps Latin text, maps curly quotes and dashes, and drops the rest", () => {
    expect(String.fromCharCode(...winAnsi("Café “ok” — 5€ 🎉"))).toBe("Café \u0093ok\u0094 \u0097 5\u0080 ");
    expect(winAnsi("Łódź")).toEqual([76, 243, 100, 122]);
    expect(textWidth("Hello", 10)).toBeCloseTo((722 + 556 + 222 + 222 + 556) / 100, 5);
  });

  it("writes a valid file: header, objects, a cross-reference table that points at them", () => {
    const doc = new PdfDoc();
    doc.rect(0, 0, 612, 100, "#ffd60a");
    doc.text("Maya (Studio) \\\\ é", 54, 60, 24, { bold: true });
    doc.link(54, 40, 100, 20, "https://stomp.to/maya");
    expect(doc.wrap("one two three four five six", 12, 60).length).toBeGreaterThan(1);
    const bytes = doc.toBytes({ title: "Maya media kit" });
    const text = String.fromCharCode(...bytes);
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text).toContain("(Maya \\(Studio\\) \\\\\\\\ \\351) Tj");
    expect(text).toContain("/URI (https://stomp.to/maya)");
    const start = Number(text.match(/startxref\n(\d+)/)![1]);
    expect(text.slice(start, start + 4)).toBe("xref");
    const offsets = [...text.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    offsets.forEach((o, i) => expect(text.slice(o).startsWith(`${i + 1} 0 obj`)).toBe(true));
  });
});
