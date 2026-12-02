import { describe, expect, it } from "vitest";
import { normalizeHandle, validateHandle } from "../../src/shared/handles";

describe("normalizeHandle", () => {
  it("trims, lowercases and strips a leading @", () => {
    expect(normalizeHandle("  @David.K ")).toBe("david.k");
  });
});

describe("validateHandle", () => {
  it.each(["dave_k.99", "abc", "a".repeat(30), "x.y_z"])("accepts %s", (h) => {
    expect(validateHandle(h).ok).toBe(true);
  });
  it.each([
    ["ab", "too short"],
    ["a".repeat(31), "too long"],
    ["edit", "reserved"],
    ["mcp", "reserved"],
    ["a..b", "double dot"],
    [".abc", "leading dot"],
    ["abc.", "trailing dot"],
    ["_abc", "leading underscore"],
    ["ab-c", "dash"],
    ["Abc", "uppercase"],
  ])("rejects %s (%s)", (h) => {
    const r = validateHandle(h);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.length).toBeGreaterThan(0);
  });
});

describe("reserved handles", () => {
  it.each(["src", "node_modules", "api", "mcp", "edit"])("reserves %s", (h) => {
    expect(validateHandle(h).ok).toBe(false);
  });
});
