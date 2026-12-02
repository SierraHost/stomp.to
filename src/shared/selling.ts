/**
 * Selling words and amounts the editor and the AI tools share, so both say the same thing: dollars typed in, money
 * shown, an order's status, what a product still needs before it can sell, its link, and what removing it does.
 * They mirror the server's rules (services/products.ts, services/sales.ts).
 */
import type { ProductKind } from "./schema";
import { fileNeedsSeller } from "./store";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
/** US cents as dollars: "$12.00", "$1,200.99". */
export const money = (cents: number) => usd.format(cents / 100);

export type Parsed = { cents: number; error?: undefined } | { cents?: undefined; error: string };

/**
 * An amount typed in dollars ("12", "12.5", "$12.50", "1,200") as cents. Paid prices by default: $0.50 to $9,999.99,
 * like Stripe and the server. A comma is only ever a thousands separator, so "12,50" is refused rather than read as $1,250.
 */
export function parseDollars(raw: string, opts: { min?: number; max?: number; maxError?: string } = {}): Parsed {
  const { min = 50, max = 999_999 } = opts;
  const s = raw.trim().replace(/^\$\s*/, "");
  if (!s) return { error: "Type an amount." };
  if (s.includes(",") && !/^\d{1,3}(?:,\d{3})+(?:\.\d*)?$/.test(s)) return /^[\d,]+(?:\.\d*)?$/.test(s) ? { error: "Use a dot for cents, like 12.50." } : { error: "Type an amount in dollars, like 12 or 12.50." };
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s.replace(/,/g, ""));
  if (!m || (!m[1] && !m[2])) return { error: "Type an amount in dollars, like 12 or 12.50." };
  const fraction = m[2] ?? "";
  if (fraction.length > 2) return { error: "Use dollars and cents, like 12.50." };
  // Too many digits for a price is simply too much (and keeps Number exact).
  const cents = m[1]!.length > 9 ? Infinity : Number(m[1] || "0") * 100 + Number(fraction.padEnd(2, "0"));
  if (cents < min) return { error: min === 50 ? "Paid prices start at $0.50." : `Use at least ${money(min)}.` };
  if (cents > max) return { error: opts.maxError ?? (max === 999_999 ? "Prices go up to $9,999.99." : `Use at most ${money(max)}.`) };
  return { cents };
}

export type SaleStatus = "open" | "paid" | "failed" | "refunded" | "disputed" | "lost";
export type Tone = "green" | "neutral" | "amber" | "red";

const SALE_STATUS: Record<SaleStatus, { label: string; tone: Tone }> = {
  paid: { label: "Paid", tone: "green" },
  refunded: { label: "Refunded", tone: "neutral" },
  disputed: { label: "Under review", tone: "amber" },
  lost: { label: "Dispute lost", tone: "red" },
  // The sales list never has these (services/sales.ts leaves them out); named anyway.
  open: { label: "Not paid yet", tone: "neutral" },
  failed: { label: "Payment failed", tone: "neutral" },
};

/** An order's status in words, with the colour of its chip. */
export const saleStatus = (o: { status: SaleStatus; refundedCents?: number }) =>
  o.status === "paid" && (o.refundedCents ?? 0) > 0 ? { label: `Partly refunded ${money(o.refundedCents!)}`, tone: "amber" as Tone } : SALE_STATUS[o.status];

/** A paid physical order that hasn't been marked shipped. */
export const toShip = (o: { status: SaleStatus; physical: boolean; shippedAt: number | null }) => o.physical && o.status === "paid" && o.shippedAt === null;
/** What a paid physical order waiting to go out is called, next to its status. */
export const TO_SHIP = "To ship";

export type ChecklistItem = { id: "stripe" | "file" | "note"; label: string };

/**
 * What a product needs before it can sell, mirroring productReady on the server. `canSell` is the page's Stripe status;
 * editors don't see it (null), so for them Stripe is what's left when nothing else is missing.
 */
export function productChecklist(
  p: { kind: ProductKind; priceCents: number | null; pwyw: unknown; files: { size: number; type: string }[]; serviceNote: string | null; ready: boolean },
  canSell: boolean | null,
): ChecklistItem[] {
  if (p.ready) return [];
  const needsFile = p.kind === "download" && p.files.length === 0;
  const needsNote = p.kind === "service" && !p.serviceNote?.trim();
  const needsSeller = p.priceCents !== null || !!p.pwyw || p.files.some(fileNeedsSeller);
  const stripe = canSell === null ? !needsFile && !needsNote : needsSeller && !canSell;
  return [
    ...(stripe ? [{ id: "stripe", label: "Connect Stripe to start selling" } as const] : []),
    ...(needsFile ? [{ id: "file", label: "Add a file" } as const] : []),
    ...(needsNote ? [{ id: "note", label: "Add what buyers see after paying" } as const] : []),
  ];
}

/** The product's own page, as shown (stomp.to/<handle>/p/<slug>) and as a link. */
export const productPath = (handle: string, slug: string) => `/${handle}/p/${slug}`;

/** Why removing a product keeps it (hidden): it has buyers, or only an unpaid checkout points at it (services/products.ts keptFor). */
export type KeptFor = "buyers" | "checkout";

/**
 * The remove confirm's words, from what removing the product does (the server's keptFor). A product with buyers is
 * hidden, not deleted; only downloads have downloads to keep. One that only an unpaid checkout points at ("checkout":
 * Stripe's page is open, or the payment failed) is hidden too, so that order still works. Null: it's deleted.
 */
export function removeWords(kind: ProductKind, kept: KeptFor | null): { action: string; body: string; done: string } {
  if (!kept) return { action: "Remove", body: "It comes off your page. This can't be undone.", done: "Removed" };
  if (kept === "checkout")
    return {
      action: "Hide it",
      body: "Someone started checking out but hasn't paid, so it's hidden instead of deleted, to keep their order working.",
      done: "Hidden. Someone started checking out but hasn't paid, so it's kept for their order.",
    };
  return kind === "download"
    ? { action: "Hide it", body: "This product has buyers, so it's hidden instead of deleted. Their downloads keep working.", done: "Hidden. Buyers keep their downloads." }
    : { action: "Hide it", body: "This product has buyers, so it's hidden instead of deleted. Their orders are kept.", done: "Hidden. Past buyers' orders are kept." };
}
