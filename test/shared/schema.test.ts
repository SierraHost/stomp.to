import { describe, expect, it } from "vitest";
import { blockInputSchema, profileUpdateSchema } from "../../src/shared/schema";
import { BUTTON_STYLES, mergeTheme, resolveTheme, THEME_PRESETS } from "../../src/shared/themes";
import { profileCss } from "../../src/worker/render/css";

describe("blockInputSchema", () => {
  it("normalizes link urls", () => {
    const r = blockInputSchema.parse({ type: "link", title: " My site ", url: "example.com" });
    expect(r).toEqual({ type: "link", title: "My site", url: "https://example.com/" });
  });
  it("rejects javascript: links", () => {
    expect(blockInputSchema.safeParse({ type: "link", title: "x", url: "javascript:1" }).success).toBe(false);
  });
  it("rejects embeds that are not YouTube or Spotify", () => {
    expect(blockInputSchema.safeParse({ type: "embed", url: "https://example.com" }).success).toBe(false);
  });
  it("enforces title length", () => {
    expect(blockInputSchema.safeParse({ type: "link", title: "x".repeat(101), url: "a.com" }).success).toBe(false);
  });
});

describe("profileUpdateSchema", () => {
  it("enforces bio and name limits", () => {
    expect(profileUpdateSchema.safeParse({ bio: "x".repeat(161) }).success).toBe(false);
    expect(profileUpdateSchema.safeParse({ displayName: "x".repeat(51) }).success).toBe(false);
    expect(profileUpdateSchema.parse({ bio: " hi " })).toEqual({ bio: "hi" });
  });
});

describe("themes", () => {
  it("falls back to the clean preset", () => {
    expect(resolveTheme({}).preset).toBe("clean");
    expect(resolveTheme(null).preset).toBe("clean");
    expect(resolveTheme({ preset: "neon" })).toEqual(THEME_PRESETS.neon);
  });
  it("merges partial overrides onto a preset", () => {
    const t = mergeTheme(THEME_PRESETS.clean, { button: { shape: "pill" }, font: "serif" });
    expect(t.button.shape).toBe("pill");
    expect(t.button.color).toBe(THEME_PRESETS.clean.button.color);
    expect(t.font).toBe("serif");
  });
  it("has a hard-shadow button style, like Linktree's free one", () => {
    expect(BUTTON_STYLES).toEqual(["fill", "outline", "soft", "shadow"]);
    const t = mergeTheme(THEME_PRESETS.clean, { button: { style: "shadow", color: "#ffffff", text: "#70171e" } });
    expect(t.button.style).toBe("shadow");
    const css = profileCss(t);
    expect(css).toContain("box-shadow:4px 4px 0 #0a0a0a");
    expect(css).toContain("border:2px solid #0a0a0a");
  });
  it("ignores invalid colors in overrides", () => {
    const t = mergeTheme(THEME_PRESETS.clean, { text: "red; background:url(x)" } as never);
    expect(t.text).toBe(THEME_PRESETS.clean.text);
  });
});
