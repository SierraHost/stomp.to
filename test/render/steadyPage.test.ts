import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { mergeTheme, THEME_PRESETS, withBackdrop } from "../../src/shared/themes";
import { cardCss, profileCss } from "../../src/worker/render/css";
import { fontPreloads } from "../../src/worker/render/profile";
import * as svc from "../../src/worker/services/pages";
import { call, db, makeUser, uniqueHandle } from "../helpers";
import { JPEG_EXIF_TURNED_3x5, PNG_3x2, WEBP_LOSSY_7x5 } from "../fixtures/images";

/**
 * A page must not jump or shift on phones, while it loads or while someone scrolls (iPhone Safari's toolbar grows and
 * shrinks as the page scrolls).
 */
const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" };
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const unreadable = () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]).buffer;
const rule = (css: string, selector: string) => css.match(new RegExp(`(?:^|\\n|\\})${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\{[^}]*\\}`))?.[0] ?? "";
const html = async (handle: string) => (await call(`/${handle}`, { headers: browser })).text();

describe("backgrounds hold still while the page scrolls", () => {
  const sunset = THEME_PRESETS.sunset;
  const photo = withBackdrop(THEME_PRESETS.midnight, { kind: "image", imageKey: "covers/p/bg.jpg" });

  it("never sizes anything by the changing screen height, or uses fixed attachment (iPhone ignores it)", () => {
    for (const theme of [THEME_PRESETS.clean, sunset, photo, withBackdrop(sunset, { kind: "video", imageKey: "covers/p/f.jpg", videoKey: "motion/p/v.mp4" })]) {
      const css = profileCss(theme);
      expect(css).not.toContain("dvh");
      expect(css).not.toContain("background-attachment");
      expect(rule(css, "body")).not.toContain("background");
      expect(rule(css, "body")).not.toContain("min-height");
    }
  });

  it("paints a gradient on a fixed layer anchored to the top, as tall as the screen with the toolbar hidden", () => {
    const css = profileCss(sunset);
    expect(rule(css, "html")).toContain("background:#ff7a59");
    const layer = rule(css, "body::before");
    expect(layer).toContain("position:fixed;top:0;left:0;right:0;height:100vh;height:100lvh;z-index:-1;pointer-events:none");
    expect(layer).toContain("background:linear-gradient(160deg, #ff7a59, #ff3d77, #7b2ff7)");
    expect(layer).not.toMatch(/bottom|inset/);
  });

  it("gives a solid color to the whole canvas and adds no layer, so solid themes look the same", () => {
    const css = profileCss(THEME_PRESETS.clean);
    expect(rule(css, "html")).toContain("background:#ffffff");
    expect(css).not.toContain("body::before");
    expect(profileCss(mergeTheme(THEME_PRESETS.forest, {}))).toContain("background:#13281f}");
  });

  it("anchors a photo or video background to the top at a steady height, keeping its blur bleed, focus and darkening", () => {
    const tuned = { ...photo, backdrop: { ...photo.backdrop!, blur: 6, dim: 40, focusX: 20, focusY: 70 } };
    const css = profileCss(tuned);
    const backdrop = rule(css, ".backdrop");
    expect(backdrop).toContain("position:fixed;top:0;left:0;right:0;height:100vh;height:100lvh;z-index:-1;overflow:hidden;background:#0b0b10");
    expect(backdrop).not.toMatch(/inset|bottom/);
    expect(css).toContain(".backdrop img,.backdrop video{position:absolute;top:-12px;left:-12px;width:calc(100% + 24px);height:calc(100% + 24px);object-fit:cover;object-position:20% 70%;filter:blur(6px);}");
    expect(css).toContain(".backdrop::after{content:\"\";position:absolute;inset:0;background:rgb(0 0 0 / 0.4)}");
    expect(rule(css, "html")).toContain("background:#0b0b10");
    // The photo is its own layer: the gradient layer isn't drawn under it.
    expect(profileCss(withBackdrop(sunset, { kind: "image", imageKey: "covers/p/bg.jpg" }))).not.toContain("body::before");
  });
});

describe("photos keep their space before they load", () => {
  it("lets photos with width and height attributes take their box's shape, not their pixel height", () => {
    // A height attribute counts as a CSS height unless the stylesheet sets one, which would beat aspect-ratio.
    const css = profileCss(THEME_PRESETS.sunset);
    for (const rule of [".gallery img{", ".hero-img{", ".cover{"]) {
      const body = css.slice(css.indexOf(rule), css.indexOf("}", css.indexOf(rule)));
      expect(body, rule).toContain("height:auto");
      expect(body, rule).toContain("aspect-ratio:");
    }
  });

  it("gives a logo with a known size the box it will have, within the same limits", async () => {
    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("logo"));
    await svc.updateProfile(db(), page.id, { displayName: "Kate's Studio" });
    const p = await svc.setHeaderImage(db(), env.MEDIA, page.id, "logoKey", "image/png", buf(PNG_3x2));
    const out = await html(page.handle);
    expect(out).toContain(`<img class="logo" src="/media/${p.theme.header!.logoKey}" alt="Kate`);
    expect(out).toMatch(/<img class="logo" [^>]*width="3" height="2" style="width:min\(3px,280px,80%,calc\(96px \* 3 \/ 2\)\)"/);
    // The heading spans the column, so 80% means 80% of the column even before the logo arrives. (In the centered
    // column the heading would otherwise shrink to the not-yet-loaded logo: 80% of nothing, a 0-pixel box.)
    expect(profileCss(p.theme)).toContain("h1.has-logo{width:100%;");
  });

  it("keeps a logo uploaded before sizes were kept exactly as it was", async () => {
    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("oldlogo"));
    await svc.updateProfile(db(), page.id, { displayName: "Kate" });
    const p = await svc.setHeaderImage(db(), env.MEDIA, page.id, "logoKey", "image/png", unreadable());
    expect(await html(page.handle)).toMatch(new RegExp(`<img class="logo" src="/media/${p.theme.header!.logoKey}" alt="Kate"/>`));
  });

  it("keeps a single gallery photo's shape before it loads; older photos load as they always did", async () => {
    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("one"));
    const id = (await svc.addBlock(db(), page.id, { type: "gallery", title: "" })).blocks[0]!.id;
    const p = await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/jpeg", buf(JPEG_EXIF_TURNED_3x5), "Kiln");
    const url = (p.blocks[0] as Extract<svc.BlockView, { type: "gallery" }>).images[0]!.url;
    let out = await html(page.handle);
    expect(out).toContain('class="gallery single"');
    expect(out).toContain(`<img src="${url}" alt="Kiln" loading="lazy" decoding="async" width="3" height="5" style="aspect-ratio:3/5"/>`);
    // The 560-pixel cap and cover cropping stay.
    expect(profileCss(THEME_PRESETS.clean)).toContain(".gallery.single img{aspect-ratio:auto;max-height:560px}");

    const old = await svc.createPage(db(), await makeUser(), uniqueHandle("old"));
    const oldId = (await svc.addBlock(db(), old.id, { type: "gallery", title: "" })).blocks[0]!.id;
    const q = await svc.addGalleryImage(db(), env.MEDIA, old.id, oldId, "image/png", unreadable(), "Old");
    const oldUrl = (q.blocks[0] as Extract<svc.BlockView, { type: "gallery" }>).images[0]!.url;
    out = await html(old.handle);
    expect(out).toContain(`<img src="${oldUrl}" alt="Old" loading="lazy" decoding="async"/>`);
  });

  it("puts sizes on photos in a row too, whose 4:5 boxes are already fixed", async () => {
    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("row"));
    const id = (await svc.addBlock(db(), page.id, { type: "gallery", title: "" })).blocks[0]!.id;
    await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/png", buf(PNG_3x2));
    await svc.addGalleryImage(db(), env.MEDIA, page.id, id, "image/webp", buf(WEBP_LOSSY_7x5));
    const out = await html(page.handle);
    expect(out).toMatch(/<img src="[^"]+" alt="" loading="lazy" decoding="async" width="3" height="2"\/>/);
    expect(out).toMatch(/<img src="[^"]+" alt="" loading="lazy" decoding="async" width="7" height="5"\/>/);
    expect(out).not.toContain("aspect-ratio:3/2");
  });
});

describe("nothing else moves after the page shows", () => {
  it("a YouTube feed's player keeps the thumbnail's 16:9 box when it's tapped", async () => {
    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("ytf"));
    await svc.addBlock(db(), page.id, {
      type: "feed", kind: "youtube", source: "https://www.youtube.com/@maya", feedUrl: "https://maya.blog/feed", name: "Maya Makes", title: "", count: 1,
      items: [{ title: "Big bowl", url: "https://www.youtube.com/watch?v=vid111", date: null, videoId: "vid111" }], fetchedAt: Date.now(), failures: 0,
    });
    const out = await html(page.handle);
    expect(out).toMatch(/<div class="embed youtube">\s*<a class="yt"/);
    expect(profileCss(THEME_PRESETS.clean)).toContain(".embed.youtube iframe{aspect-ratio:16/9;height:auto}");
  });

  it("loads the bold body font early too, so buttons don't change font after the page shows", () => {
    // Linen's buttons are Lora bold; its name is Playfair Display.
    expect(fontPreloads(THEME_PRESETS.linen)).toEqual(["/fonts/lora-400.woff2", "/fonts/lora-700.woff2", "/fonts/playfair-display-700.woff2"]);
    expect(fontPreloads(THEME_PRESETS.electric)).toEqual(["/fonts/inter-400.woff2", "/fonts/inter-700.woff2", "/fonts/archivo-black-400.woff2"]);
    expect(fontPreloads(THEME_PRESETS.clean)).toEqual([]);
  });

  it("keeps Share fixed at the top left, and opens the stomp.to mark at the top right without resizing it", () => {
    const css = profileCss(THEME_PRESETS.clean);
    expect(rule(css, ".share")).toMatch(/position:fixed;top:14px;left:max\(14px, env\(safe-area-inset-left\)\)/);
    const rest = rule(css, ".getown");
    // It scrolls away with the page, and its icon sits at the right end with the label to its left.
    expect(rest).toContain("position:absolute;top:10px;right:max(14px, env(safe-area-inset-right))");
    expect(rest).toContain("flex-direction:row-reverse");
    expect(rest).toContain("clip-path:inset(0px 0px 0px calc(100% - 32px) round 16px)");
    expect(rest).not.toContain("translate");
    // Every frame of the opening counted as a layout shift when it grew its label, so nothing about its size changes.
    const rules = css.match(/[^}]*\.getown[^{]*\{[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThanOrEqual(5);
    for (const r of rules.map((x) => x.trim()).filter((x) => !x.startsWith("@media"))) {
      const body = r.slice(r.indexOf("{"));
      expect(body, r).not.toMatch(/transition:[^;}]*\b(max-width|width|height|margin|padding)\b/);
      if (/:hover|:focus-visible|\.peek/.test(r.slice(0, r.indexOf("{")))) expect(body, r).not.toMatch(/[;{](max-width|width|height|margin[\w-]*|padding[\w-]*|gap|font-size):/);
    }
    expect(css).toContain(".getown:hover,.getown:focus-visible,.getown.peek{clip-path:inset(-24px -24px -24px -24px round 40px);");
  });

  it("the Full card and Swap contacts never animate a size, and the card's logo keeps its box before it loads", () => {
    const photo = withBackdrop(THEME_PRESETS.noir, { kind: "image", imageKey: "covers/p/bg.jpg" });
    for (const theme of [THEME_PRESETS.clean, THEME_PRESETS.paper, THEME_PRESETS.midnight, THEME_PRESETS.monochrome, photo]) {
      const css = cardCss(theme);
      expect(css).not.toMatch(/transition:[^;}]*\b(all|max-width|width|height|margin[\w-]*|padding[\w-]*|gap|font-size|inset|top|left|right|bottom)\b/);
      expect(css).not.toMatch(/animation/);
      expect(css).not.toContain("dvh");
      expect(css).not.toContain("background-attachment");
      expect(rule(css, ".ccard-logo")).toMatch(/width:\d+px;height:\d+px;object-fit:contain/);
    }
  });
});
