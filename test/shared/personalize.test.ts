import { describe, expect, it } from "vitest";
import { deviceOf, describeRule, languagesOf, type LinkRule, matchRule } from "../../src/shared/personalize";
import { blockPatchSchema } from "../../src/shared/schema";

describe("personalized links", () => {
  it("reads the device and languages from request headers", () => {
    expect(deviceOf("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBe("ios");
    expect(deviceOf("Mozilla/5.0 (Linux; Android 15; Pixel 9)")).toBe("android");
    expect(deviceOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("desktop");
    expect(languagesOf("fr-CA,fr;q=0.9,en;q=0.8,*;q=0.1")).toEqual(["fr", "en"]);
    expect(languagesOf("en;q=0.2, es")).toEqual(["es", "en"]);
    expect(languagesOf("")).toEqual([]);
  });

  it("uses the first rule that fits, and only the first language", () => {
    const rules: LinkRule[] = [
      { when: "country", is: ["gb", "ie"], url: "https://shop.co.uk/", title: "UK shop" },
      { when: "device", is: ["ios"], url: "https://apps.apple.com/app/id1" },
      { when: "language", is: ["es"], url: "https://shop.es/" },
    ];
    expect(matchRule(rules, { country: "GB", device: "ios", languages: ["en"] })?.url).toBe("https://shop.co.uk/");
    expect(matchRule(rules, { country: "US", device: "ios", languages: ["es"] })?.url).toBe("https://apps.apple.com/app/id1");
    expect(matchRule(rules, { country: "MX", device: "android", languages: ["es"] })?.url).toBe("https://shop.es/");
    expect(matchRule(rules, { country: "MX", device: "android", languages: ["en", "es"] })).toBeNull();
    expect(matchRule(rules, undefined)).toBeNull();
    expect(describeRule(rules[0]!)).toBe('Visitors in GB, IE → shop.co.uk/ ("UK shop")');
  });

  it("checks and tidies rules", () => {
    const ok = blockPatchSchema.parse({ rules: [{ when: "country", is: ["GB", "gb", " IE "], url: "shop.co.uk" }] });
    expect(ok.rules).toEqual([{ when: "country", is: ["gb", "ie"], url: "https://shop.co.uk/" }]);
    expect(blockPatchSchema.safeParse({ rules: [{ when: "country", is: ["United Kingdom"], url: "https://x.com" }] }).success).toBe(false);
    expect(blockPatchSchema.safeParse({ rules: [{ when: "device", is: ["windows"], url: "https://x.com" }] }).success).toBe(false);
    expect(blockPatchSchema.safeParse({ rules: Array(6).fill({ when: "device", is: ["ios"], url: "https://x.com" }) }).success).toBe(false);
  });
});
