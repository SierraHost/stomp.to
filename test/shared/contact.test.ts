import { describe, expect, it } from "vitest";
import { IN_APP_UA, vcard } from "../../src/shared/contact";

describe("contact cards", () => {
  it("builds a vCard 3.0 that phones read", () => {
    const v = vcard({ name: "Maya Lin", phone: "+15035550123", email: "maya@example.com", company: "Lin Studio", jobTitle: "Potter", website: "https://maya.example", address: "Austin, TX", times: null });
    expect(v.startsWith("BEGIN:VCARD\r\nVERSION:3.0\r\n")).toBe(true);
    expect(v).toContain("FN:Maya Lin\r\n");
    expect(v).toContain("N:Lin;Maya;;;\r\n");
    expect(v).toContain("TEL;TYPE=CELL:+15035550123\r\n");
    expect(v).toContain("ADR;TYPE=WORK:;;Austin\\, TX;;;;\r\n");
    expect(v.endsWith("END:VCARD\r\n")).toBe(true);
  });

  it("escapes and folds so odd text can't break the file", () => {
    const v = vcard({ name: "A;B, C\nD 🎨", phone: null, email: null, company: "x".repeat(200), jobTitle: "", website: "https://a.example", address: "", times: null });
    expect(v).toContain("FN:A\\;B\\, C\\nD 🎨");
    const lines = v.split("\r\n");
    expect(lines.every((l) => new TextEncoder().encode(l).length <= 75)).toBe(true);
    expect(lines.filter((l) => l.startsWith("ORG:")).length).toBe(1);
  });

  it("never splits a character when folding", () => {
    const v = vcard({ name: "🎨".repeat(40), phone: null, email: "e@example.com", company: "", jobTitle: "", website: null, address: "", times: null });
    const unfolded = v.replace(/\r\n /g, "");
    expect(unfolded).toContain(`FN:${"🎨".repeat(40)}\r\n`);
    expect(v).not.toContain("�");
  });

  it("embeds a JPEG photo and skips empty fields", () => {
    const v = vcard({ name: "Solo", phone: null, email: "s@example.com", company: "", jobTitle: "", website: null, address: "", times: null }, "QUJD");
    expect(v).toContain("PHOTO;ENCODING=b;TYPE=JPEG:QUJD");
    expect(v).toContain("N:;Solo;;;");
    expect(v).not.toContain("ORG:");
  });

  it("spots Instagram and TikTok browsers", () => {
    expect(IN_APP_UA.test("Mozilla/5.0 (iPhone) Instagram 300.0")).toBe(true);
    expect(IN_APP_UA.test("Mozilla/5.0 (Linux; Android 14) musical_ly_2023")).toBe(true);
    expect(IN_APP_UA.test("Mozilla/5.0 (iPhone) Version/17.0 Mobile Safari/604.1")).toBe(false);
  });
});
