import { describe, expect, it } from "vitest";
import { money, parseDollars, productChecklist, removeWords, saleStatus, toShip } from "../../src/shared/selling";

describe("dollars to cents", () => {
  it.each([
    ["12", 1200],
    ["12.5", 1250],
    ["12.50", 1250],
    ["$12.50", 1250],
    ["$ 12.50", 1250],
    ["  9 ", 900],
    ["0.50", 50],
    [".75", 75],
    ["12.", 1200],
    ["1,200", 120_000],
    ["$1,200.99", 120_099],
    ["9999.99", 999_999],
  ])("%s is %i cents", (typed, cents) => expect(parseDollars(typed)).toEqual({ cents }));

  it.each([
    ["", "Type an amount."],
    ["   ", "Type an amount."],
    ["$", "Type an amount."],
    ["abc", "Type an amount in dollars, like 12 or 12.50."],
    ["12abc", "Type an amount in dollars, like 12 or 12.50."],
    ["-5", "Type an amount in dollars, like 12 or 12.50."],
    ["1.2.3", "Type an amount in dollars, like 12 or 12.50."],
    [".", "Type an amount in dollars, like 12 or 12.50."],
    ["12.555", "Use dollars and cents, like 12.50."],
    ["12,50", "Use a dot for cents, like 12.50."],
    ["1,20", "Use a dot for cents, like 12.50."],
    ["0.49", "Paid prices start at $0.50."],
    ["0", "Paid prices start at $0.50."],
    ["10000", "Prices go up to $9,999.99."],
    ["99999999999999999999", "Prices go up to $9,999.99."],
  ])("%j is refused: %s", (typed, error) => expect(parseDollars(typed)).toEqual({ error }));

  it("takes its own limits and words (shipping can be free, a discount can be a cent)", () => {
    expect(parseDollars("0", { min: 0, maxError: "Shipping goes up to $9,999.99." })).toEqual({ cents: 0 });
    expect(parseDollars("10000", { min: 0, maxError: "Shipping goes up to $9,999.99." })).toEqual({ error: "Shipping goes up to $9,999.99." });
    expect(parseDollars("0.01", { min: 1 })).toEqual({ cents: 1 });
    expect(parseDollars("0", { min: 1 })).toEqual({ error: "Use at least $0.01." });
  });

  it("formats US dollars", () => {
    expect([1200, 1250, 0, 120_099].map(money)).toEqual(["$12.00", "$12.50", "$0.00", "$1,200.99"]);
  });
});

describe("sale status words", () => {
  it.each([
    ["paid", "Paid", "green"],
    ["refunded", "Refunded", "neutral"],
    ["disputed", "Under review", "amber"],
    ["lost", "Dispute lost", "red"],
  ] as const)("%s → %s", (status, label, tone) => expect(saleStatus({ status })).toEqual({ label, tone }));

  it("says when a paid order is partly refunded, and how much", () => {
    expect(saleStatus({ status: "paid", refundedCents: 450 })).toEqual({ label: "Partly refunded $4.50", tone: "amber" });
    expect(saleStatus({ status: "paid", refundedCents: 0 })).toEqual({ label: "Paid", tone: "green" });
    expect(saleStatus({ status: "refunded", refundedCents: 1200 })).toEqual({ label: "Refunded", tone: "neutral" });
  });

  it("marks paid physical orders that haven't shipped as to ship", () => {
    expect(toShip({ status: "paid", physical: true, shippedAt: null })).toBe(true);
    expect(toShip({ status: "paid", physical: true, shippedAt: 1 })).toBe(false);
    expect(toShip({ status: "paid", physical: false, shippedAt: null })).toBe(false);
    expect(toShip({ status: "refunded", physical: true, shippedAt: null })).toBe(false);
    expect(toShip({ status: "disputed", physical: true, shippedAt: null })).toBe(false);
  });
});

describe("what a product still needs", () => {
  const download = { kind: "download" as const, priceCents: 1200, pwyw: null, files: [], serviceNote: null, ready: false };

  it("names nothing once it's ready", () => {
    expect(productChecklist({ ...download, ready: true }, false)).toEqual([]);
  });

  it("names Stripe for paid products when the page can't sell, and the missing file", () => {
    expect(productChecklist(download, false).map((i) => i.id)).toEqual(["stripe", "file"]);
    expect(productChecklist(download, true).map((i) => i.id)).toEqual(["file"]);
    expect(productChecklist({ ...download, priceCents: null }, false).map((i) => i.id)).toEqual(["file"]);
    expect(productChecklist({ ...download, priceCents: null, pwyw: { minCents: 100, suggestedCents: [] } }, false).map((i) => i.id)).toEqual(["stripe", "file"]);
  });

  it("names Stripe for free files that need it (ZIPs, video, over 25 MB)", () => {
    const zip = { ...download, priceCents: null, files: [{ size: 1000, type: "application/zip" }] };
    expect(productChecklist(zip, false).map((i) => i.id)).toEqual(["stripe"]);
    const big = { ...download, priceCents: null, files: [{ size: 30_000_000, type: "application/pdf" }] };
    expect(productChecklist(big, false).map((i) => i.id)).toEqual(["stripe"]);
  });

  it("names the note for buyers on a call or service", () => {
    const service = { ...download, kind: "service" as const, priceCents: null };
    expect(productChecklist(service, false)).toEqual([{ id: "note", label: "Add what buyers see after paying" }]);
    expect(productChecklist({ ...service, serviceNote: "  " }, true).map((i) => i.id)).toEqual(["note"]);
  });

  it("works out Stripe for editors, who can't see the page's Stripe status", () => {
    expect(productChecklist({ ...download, files: [{ size: 1, type: "application/pdf" }] }, null)).toEqual([{ id: "stripe", label: "Connect Stripe to start selling" }]);
    expect(productChecklist(download, null).map((i) => i.id)).toEqual(["file"]);
  });
});

describe("removing a product", () => {
  it("hides one with buyers, in words that fit what was bought", () => {
    expect(removeWords("download", "buyers")).toEqual({
      action: "Hide it",
      body: "This product has buyers, so it's hidden instead of deleted. Their downloads keep working.",
      done: "Hidden. Buyers keep their downloads.",
    });
    for (const kind of ["physical", "service", "tip"] as const) {
      expect(removeWords(kind, "buyers")).toEqual({ action: "Hide it", body: "This product has buyers, so it's hidden instead of deleted. Their orders are kept.", done: "Hidden. Past buyers' orders are kept." });
    }
  });

  it("hides one an unpaid checkout points at, saying why", () => {
    for (const kind of ["download", "physical", "service", "tip"] as const) {
      expect(removeWords(kind, "checkout")).toEqual({
        action: "Hide it",
        body: "Someone started checking out but hasn't paid, so it's hidden instead of deleted, to keep their order working.",
        done: "Hidden. Someone started checking out but hasn't paid, so it's kept for their order.",
      });
    }
  });

  it("removes one without buyers", () => {
    for (const kind of ["download", "physical", "service", "tip"] as const) {
      expect(removeWords(kind, null)).toEqual({ action: "Remove", body: "It comes off your page. This can't be undone.", done: "Removed" });
    }
  });
});
