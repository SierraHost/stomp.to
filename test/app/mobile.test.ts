import { afterEach, describe, expect, it } from "vitest";
import { isScrollLocked, lockScroll, scrollPageTo } from "../../src/app/scrollLock";

/** Just enough of window and document.body for the scroll lock. */
function fakePage(scrollY: number, style: string | null = null) {
  const attrs = new Map<string, string>();
  if (style !== null) attrs.set("style", style);
  const body = {
    style: {} as Record<string, string>,
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => {
      attrs.set(k, v);
      body.style = {};
    },
    removeAttribute: (k: string) => {
      attrs.delete(k);
      body.style = {};
    },
  };
  const scrolled: number[] = [];
  Object.assign(globalThis, { document: { body }, window: { scrollY, scrollTo: (_x: number, y: number) => scrolled.push(y) } });
  return { body, attrs, scrolled };
}

afterEach(() => {
  delete (globalThis as { document?: unknown }).document;
  delete (globalThis as { window?: unknown }).window;
});

describe("the page under a sheet stays put on phones", () => {
  it("pins the page at its scroll position and puts it back exactly there", () => {
    const page = fakePage(420);
    const unlock = lockScroll();
    expect(isScrollLocked()).toBe(true);
    expect(page.body.style).toMatchObject({ position: "fixed", top: "-420px", width: "100%", overflow: "hidden" });
    unlock();
    expect(isScrollLocked()).toBe(false);
    expect(page.attrs.has("style")).toBe(false);
    expect(page.scrolled).toEqual([420]);
  });

  it("shares one lock between a confirm and the sheet under it", () => {
    const page = fakePage(80, "color: red");
    const sheet = lockScroll();
    const confirm = lockScroll();
    confirm();
    confirm(); // a second release of the same lock changes nothing
    expect(isScrollLocked()).toBe(true);
    expect(page.scrolled).toEqual([]);
    sheet();
    expect(isScrollLocked()).toBe(false);
    expect(page.attrs.get("style")).toBe("color: red");
    expect(page.scrolled).toEqual([80]);
  });
});

describe("a section change that opens a sheet in the same step", () => {
  it("keeps the new section's place for when the sheet closes, since the pinned page can't scroll", () => {
    const page = fakePage(900);
    const unlock = lockScroll(); // the sheet's effect runs first and pins the old section's position
    scrollPageTo(120); // then the new section asks for its own place
    expect(page.scrolled).toEqual([]);
    expect(page.body.style.top).toBe("-120px");
    unlock();
    expect(page.scrolled).toEqual([120]);
  });

  it("just scrolls when nothing is pinned", () => {
    const page = fakePage(0);
    scrollPageTo(300);
    expect(page.scrolled).toEqual([300]);
  });
});

describe("nothing in the editor scrolls sideways on phones", () => {
  const html = Object.values(import.meta.glob("../../index.html", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0]!;
  const overlay = Object.values(import.meta.glob("../../src/app/components/overlay.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0]!;

  it("wraps a long link or word instead of widening a panel past the screen", () => {
    // A link with tracking codes in a block's Personalize note made the edit sheet 604px wide on a 390px phone.
    expect(html).toMatch(/<body class="[^"]*\bwrap-anywhere\b/);
  });

  it("lets sheets and drawers scroll up and down only", () => {
    const scrollers = [...overlay.matchAll(/className="([^"]*overflow-y-auto[^"]*)"/g)].map((m) => m[1]!);
    expect(scrollers.length).toBeGreaterThanOrEqual(3);
    for (const c of scrollers) expect(c, c).toContain("overflow-x-hidden");
  });
});

describe("iPhone doesn't zoom in on editor fields", () => {
  // iPhone Safari zooms the whole page in when a field under 16px gets focus, and leaves it zoomed. Fields keep
  // 16px text on phones; smaller text only from a breakpoint up (sm:text-sm).
  const files = import.meta.glob("../../src/app/**/*.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const SMALL = /(^|\s)text-(xs|sm|\[(?:[0-9]|1[0-5])(?:\.\d+)?px\])(?=\s|$)/;

  it("has editor files to check", () => {
    expect(Object.keys(files).length).toBeGreaterThan(20);
  });

  it.each(Object.entries(files))("%s", (_name, source) => {
    const small: string[] = [];
    for (const tag of source.matchAll(/<(input|select|textarea)\b[\s\S]*?(?<!=)>/g)) {
      if (/type="(checkbox|radio|file|color|range|hidden)"/.test(tag[0])) continue;
      for (const [, text] of tag[0].matchAll(/["`]([^"`]*)["`]/g)) if (SMALL.test(text!)) small.push(text!);
    }
    expect(small).toEqual([]);
  });
});
