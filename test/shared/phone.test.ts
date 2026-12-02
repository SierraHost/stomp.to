import { describe, expect, it } from "vitest";
import { BAD_PHONE, PHONE_EXTENSION, phoneProblem, toE164 } from "../../src/shared/phone";

describe("toE164", () => {
  it("reads the ways people type a number", () => {
    for (const typed of ["(407) 555-0100", "407-555-0100", "407.555.0100", "407 555 0100", "4075550100", "1-407-555-0100", "+1 407 555 0100"]) {
      expect(toE164("+1", typed), typed).toBe("+14075550100");
    }
    expect(toE164("+44", "07700 900123")).toBe("+447700900123");
  });

  it("reads numbers copied from a phone's contacts, with their invisible marks and typographic dashes", () => {
    // iPhone copies "+1 (407) 555‑0100" wrapped in direction marks, with non-breaking hyphens.
    expect(toE164("+1", "‪+1 (407) 555‑0100‬")).toBe("+14075550100");
    expect(toE164("+1", "407–555–0100")).toBe("+14075550100");
    expect(toE164("+1", "407—555—0100")).toBe("+14075550100");
    expect(toE164("+1", "407−555−0100")).toBe("+14075550100");
    expect(toE164("+1", "407​555​0100")).toBe("+14075550100");
    expect(toE164("+1", "⁨(407) 555-0100⁩")).toBe("+14075550100");
    expect(toE164("+1", "４０７５５５０１００")).toBe("+14075550100");
    expect(toE164("+1", "407/555-0100")).toBe("+14075550100");
    expect(toE164("+1", "tel:+14075550100")).toBe("+14075550100");
  });

  it("drops the (0) written after a country code", () => {
    expect(toE164("+1", "+44 (0)7700 900123")).toBe("+447700900123");
    expect(toE164("+1", "+49 (0) 30 901820")).toBe("+4930901820");
  });

  it("keeps the 0 of Italian numbers, which is dialled from abroad too", () => {
    expect(toE164("+1", "+39 (0)6 6982 1234")).toBe("+390669821234");
    expect(toE164("+39", "06 6982 1234")).toBe("+390669821234");
    expect(toE164("+39", "347 123 4567")).toBe("+393471234567");
  });

  it("needs all ten digits of a US or Canadian number", () => {
    expect(toE164("+1", "555-0100")).toBeNull();
    expect(toE164("+1", "+1 555 0100")).toBeNull();
    expect(toE164("+1", "407-555-01000")).toBeNull();
    expect(toE164("+1", "(107) 555-0100")).toBeNull();
  });

  it("isn't fooled by words or extensions", () => {
    expect(toE164("+1", "call me")).toBeNull();
    expect(toE164("+1", "407-555-0100 ext 2")).toBeNull();
  });
});

describe("phoneProblem", () => {
  it("says to leave out an extension", () => {
    for (const typed of ["407-555-0100 ext 2", "407-555-0100 ext. 12", "(407) 555-0100 x204", "407 555 0100 #3", "407-555-0100 extension 9"]) {
      expect(phoneProblem(typed), typed).toBe(PHONE_EXTENSION);
    }
  });

  it("otherwise asks for the area code", () => {
    expect(phoneProblem("555-0100")).toBe(BAD_PHONE);
    expect(phoneProblem("Fax 4075550100")).toBe(BAD_PHONE);
    expect(phoneProblem("Box 12")).toBe(BAD_PHONE);
    expect(phoneProblem("call me")).toBe(BAD_PHONE);
  });
});
