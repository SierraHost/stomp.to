import { describe, expect, it } from "vitest";
import { mergeTheme, THEME_PRESETS } from "../../src/shared/themes";
import { profileCss, readableOn } from "../../src/worker/render/css";

const subButton = (css: string) => css.match(/\.sub button\{[^}]*\}/)![0];

describe("solid buttons stay readable", () => {
  it("picks black or white text when the button text color doesn't read on the button color", () => {
    expect(readableOn("#ffffff", "#ffffff")).toBe("#0a0a0a");
    expect(readableOn("#c6ff3d", "#c6ff3d")).toBe("#0a0a0a");
    expect(readableOn("#2b2722", "#2b2722")).toBe("#ffffff");
    expect(readableOn("#ffffff", "#2a0a3a")).toBe("#2a0a3a");
    expect(readableOn("#111111", "#ffffff")).toBe("#ffffff");
  });

  it("the subscribe button and photo initial are readable in outline themes", () => {
    expect(subButton(profileCss(THEME_PRESETS.ocean))).toContain("background:#ffffff;color:#0a0a0a");
    expect(subButton(profileCss(THEME_PRESETS.neon))).toContain("background:#c6ff3d;color:#0a0a0a");
    expect(subButton(profileCss(THEME_PRESETS.paper))).toContain("background:#2b2722;color:#ffffff");
    expect(profileCss(THEME_PRESETS.neon)).toContain(".avatar.initial{display:grid;place-items:center;background:#c6ff3d;color:#0a0a0a");
  });

  it("keeps the owner's colors when they already read well", () => {
    expect(subButton(profileCss(THEME_PRESETS.clean))).toContain("background:#111111;color:#ffffff");
    const custom = mergeTheme(THEME_PRESETS.clean, { button: { color: "#ffffff", text: "#70171e" } });
    expect(subButton(profileCss(custom))).toContain("background:#ffffff;color:#70171e");
  });
});
