import { describe, expect, it } from "vitest";
import { ApiError, type PageView } from "../../src/app/api";
import { CONFLICT, centsInput, discountOff, discountUses, fileProblem, priceInput, refundSentence, removeConfirm, saveOrReload } from "../../src/app/selling";
import { parseDollars } from "../../src/shared/selling";

describe("prices as typed", () => {
  it("shows cents back the way people type them", () => {
    expect([1200, 1250, 50, 999_999, 0].map(centsInput)).toEqual(["12", "12.50", "0.50", "9999.99", "0"]);
    for (const c of [1200, 1250, 50, 999_999]) expect(parseDollars(centsInput(c))).toEqual({ cents: c });
  });
});

describe("the refund policy buyers see", () => {
  it("is the sentence on the product page", () => {
    expect(refundSentence("final", "")).toBe("Refund policy: All sales final.");
    expect(refundSentence("14days", "ignored")).toBe("Refund policy: Refunds within 14 days of purchase. Contact the seller.");
    expect(refundSentence("custom", "  Swaps within 30 days.  ")).toBe("Refund policy: Swaps within 30 days.");
  });

  it("waits for the seller's own words", () => {
    expect(refundSentence("custom", "")).toBeNull();
    expect(refundSentence("custom", "   ")).toBeNull();
  });
});

describe("discount codes", () => {
  it("say what they take off and how often they were used", () => {
    expect(discountOff({ percent: 20, cents: null })).toBe("20% off");
    expect(discountOff({ percent: null, cents: 500 })).toBe("$5.00 off");
    expect(discountUses({ uses: 0, maxUses: null })).toBe("0 uses");
    expect(discountUses({ uses: 1, maxUses: null })).toBe("1 use");
    expect(discountUses({ uses: 3, maxUses: 10 })).toBe("3 of 10 uses");
  });
});

describe("files a product takes", () => {
  const pdf = { name: "Guide.pdf", size: 1_000_000, type: "application/pdf" };
  const ok = { paid: false, canSell: false, count: 0 };

  it("takes PDFs, images, audio and EPUBs up to 25 MB on a free product without Stripe", () => {
    expect(fileProblem(pdf, ok)).toBeNull();
    expect(fileProblem({ name: "song.mp3", size: 5, type: "audio/mpeg" }, ok)).toBeNull();
    expect(fileProblem({ name: "book.epub", size: 5, type: "" }, ok)).toBeNull();
  });

  it("needs Stripe for ZIPs, videos and big files, and for any file on a paid product", () => {
    expect(fileProblem({ name: "pack.zip", size: 5, type: "application/zip" }, ok)).toMatch(/Connect Stripe/);
    expect(fileProblem({ name: "clip.mp4", size: 5, type: "video/mp4" }, ok)).toMatch(/Connect Stripe/);
    expect(fileProblem({ ...pdf, size: 26_000_000 }, ok)).toMatch(/Connect Stripe/);
    expect(fileProblem(pdf, { ...ok, paid: true })).toMatch(/Connect Stripe/);
    expect(fileProblem({ name: "pack.zip", size: 90_000_000, type: "application/zip" }, { paid: true, canSell: true, count: 0 })).toBeNull();
  });

  it("refuses other types, files over 100 MB, and an 11th file", () => {
    expect(fileProblem({ name: "setup.exe", size: 5, type: "application/octet-stream" }, ok)).toBe("Upload a PDF, ZIP, EPUB, image, audio or video file.");
    expect(fileProblem({ name: "noext", size: 5, type: "" }, ok)).toBe("Upload a PDF, ZIP, EPUB, image, audio or video file.");
    expect(fileProblem({ ...pdf, size: 100_000_001 }, { paid: true, canSell: true, count: 0 })).toBe("Files can be at most 100 MB.");
    expect(fileProblem({ ...pdf, size: 0 }, ok)).toBe("The file is empty.");
    expect(fileProblem(pdf, { ...ok, count: 10 })).toBe("A product holds up to 10 files.");
  });
});

describe("one price check for Add → Sell and the product sheet", () => {
  it("makes a product free", () => {
    expect(priceInput("free", {})).toEqual({ patch: { priceCents: null, compareAtCents: null } });
  });

  it("takes a price, with an optional sale price above it", () => {
    expect(priceInput("price", { amount: "12" })).toEqual({ patch: { priceCents: 1200, compareAtCents: null } });
    expect(priceInput("price", { amount: "$12.50", was: "20" })).toEqual({ patch: { priceCents: 1250, compareAtCents: 2000 } });
    expect(priceInput("price", { amount: "12", was: "  " })).toEqual({ patch: { priceCents: 1200, compareAtCents: null } });
  });

  it("says what's wrong with each price field", () => {
    expect(priceInput("price", { amount: "" })).toEqual({ errors: { amount: "Type an amount." } });
    expect(priceInput("price", { amount: "12", was: "12" })).toEqual({ errors: { was: "The price before the sale has to be more than the price." } });
    expect(priceInput("price", { amount: "12", was: "10" })).toEqual({ errors: { was: "The price before the sale has to be more than the price." } });
    expect(priceInput("price", { amount: "abc", was: "12,50" })).toEqual({ errors: { amount: "Type an amount in dollars, like 12 or 12.50.", was: "Use a dot for cents, like 12.50." } });
  });

  it("takes pay what you want: a minimum and up to 3 suggestions, blanks skipped", () => {
    expect(priceInput("pwyw", { min: "1", suggested: ["3", "", "10"] })).toEqual({ patch: { pwyw: { minCents: 100, suggestedCents: [300, 1000] }, compareAtCents: null } });
    expect(priceInput("pwyw", { min: "5" })).toEqual({ patch: { pwyw: { minCents: 500, suggestedCents: [] }, compareAtCents: null } });
  });

  it("says what's wrong with the minimum and each suggestion", () => {
    expect(priceInput("pwyw", { min: "" })).toEqual({ errors: { min: "Type an amount." } });
    expect(priceInput("pwyw", { min: "5", suggested: ["3", "x", "6"] })).toEqual({ errors: { s0: "At least the smallest amount.", s1: "Type an amount in dollars, like 12 or 12.50." } });
    expect(priceInput("pwyw", { min: "0.10", suggested: ["1"] })).toEqual({ errors: { min: "Paid prices start at $0.50." } });
  });
});

describe("a product write that clashes with another change (409)", () => {
  const page = (v: string) => ({ handle: v }) as unknown as PageView;

  it("passes a saved page through", async () => {
    let reloads = 0;
    const r = await saveOrReload(async () => page("saved"), async () => (reloads++, page("fresh")));
    expect(r).toEqual({ page: page("saved"), problem: null });
    expect(reloads).toBe(0);
  });

  it("shows the latest page instead, with a plain message", async () => {
    const r = await saveOrReload(
      async () => {
        throw new ApiError(409, "conflict", "This product just changed. Try again.");
      },
      async () => page("fresh"),
    );
    expect(r).toEqual({ page: page("fresh"), problem: "This product changed somewhere else. Showing the latest." });
    expect(CONFLICT).toBe("This product changed somewhere else. Showing the latest.");
  });

  it("leaves any other error to the caller, without reloading", async () => {
    let reloads = 0;
    const refused = new ApiError(400, "invalid_input", "Paid prices start at $0.50.");
    await expect(
      saveOrReload(
        async () => {
          throw refused;
        },
        async () => (reloads++, page("fresh")),
      ),
    ).rejects.toBe(refused);
    expect(reloads).toBe(0);
  });
});

describe("the remove confirm", () => {
  it("picks its words from what removing the product would do now, as the server says, not from the sold count", async () => {
    const asked: string[] = [];
    const read = (keptFor: "buyers" | "checkout" | null) => async () => (asked.push(String(keptFor)), { keptFor });
    // Only an unpaid checkout points at it (it counts as one sold while Stripe's page is open).
    expect(await removeConfirm("download", read("checkout"))).toEqual({
      action: "Hide it",
      body: "Someone started checking out but hasn't paid, so it's hidden instead of deleted, to keep their order working.",
      done: "Hidden. Someone started checking out but hasn't paid, so it's kept for their order.",
    });
    // Only refunded orders (nothing counts as sold): still kept for those buyers.
    expect((await removeConfirm("physical", read("buyers"))).body).toBe("This product has buyers, so it's hidden instead of deleted. Their orders are kept.");
    expect((await removeConfirm("download", read(null))).action).toBe("Remove");
    expect(asked).toEqual(["checkout", "buyers", "null"]);
  });
});
