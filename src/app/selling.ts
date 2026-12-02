/**
 * The editor's store helpers that don't touch the screen: prices as typed, the refund sentence buyers see, discount
 * codes, and which files a product takes. They mirror the server's rules (services/products.ts, services/sales.ts) so
 * sellers rarely meet an error. What the AI tools say too (dollars, money, status words, what a product still needs)
 * is in shared/selling.ts.
 */
import { ApiError, type PageView } from "./api";
import { type KeptFor, money, parseDollars, removeWords } from "../shared/selling";
import type { ProductKind } from "../shared/schema";
import { extensionOf, FILE_TYPES, fileNeedsSeller, MAX_FILE_BYTES, MAX_FILES, policyText, type RefundPolicy } from "../shared/store";

/** Cents as someone would type them: "12", "12.50". */
export const centsInput = (cents: number) => (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2));

/** The sentence on every product page, or null while a policy of the seller's own has no words yet. */
export function refundSentence(policy: RefundPolicy, text: string): string | null {
  if (policy === "custom" && !text.trim()) return null;
  return `Refund policy: ${policyText({ refundPolicy: policy, refundText: text })}`;
}

export const discountOff = (d: { percent: number | null; cents: number | null }) => (d.percent !== null ? `${d.percent}% off` : `${money(d.cents ?? 0)} off`);
export const discountUses = (d: { uses: number; maxUses: number | null }) => (d.maxUses ? `${d.uses} of ${d.maxUses} uses` : `${d.uses} ${d.uses === 1 ? "use" : "uses"}`);

const FILE_KINDS = "Upload a PDF, ZIP, EPUB, image, audio or video file.";

/** The type the server stores for a file, from its extension (browsers leave some blank or name them differently). */
export function uploadType(file: { name: string; type: string }): string | null {
  const known = FILE_TYPES[extensionOf(file.name)];
  if (!known) return null;
  return known.types.includes(file.type) ? file.type : known.types[0]!;
}

/** Why a file can't go on a product, in the server's words, or null when it can. */
export function fileProblem(file: { name: string; size: number; type: string }, p: { paid: boolean; canSell: boolean; count: number; replacing?: boolean }): string | null {
  const type = uploadType(file);
  if (!type) return FILE_KINDS;
  if (file.size <= 0) return "The file is empty.";
  if (file.size > MAX_FILE_BYTES) return "Files can be at most 100 MB.";
  if (!p.canSell && p.paid) return "Files on a paid product need a Stripe account that can take payments. Connect Stripe in Settings → Selling first.";
  if (!p.canSell && fileNeedsSeller({ size: file.size, type })) return "ZIPs, videos and files over 25 MB need a Stripe account that can take payments, even on a free product. Connect Stripe in Settings → Selling first.";
  if (!p.replacing && p.count >= MAX_FILES) return `A product holds up to ${MAX_FILES} files.`;
  return null;
}

/** What a file input offers: everything, or only what a free product takes without Stripe. */
export const fileAccept = (canSell: boolean) =>
  Object.entries(FILE_TYPES)
    .filter(([, t]) => canSell || (t.kind !== "zip" && t.kind !== "video"))
    .map(([ext]) => `.${ext}`)
    .join(",");

export const fileSize = (bytes: number) => (bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(bytes >= 10_000_000 ? 0 : 1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`);

export type PriceMode = "free" | "price" | "pwyw";
export type PriceFields = { amount?: string; was?: string; min?: string; suggested?: string[] };
export type PricePatch = { priceCents: number | null; compareAtCents: number | null } | { pwyw: { minCents: number; suggestedCents: number[] }; compareAtCents: null };

/**
 * The price a seller typed, checked the way the server will (services/products.ts): what to send, or what's wrong with
 * each field (amount, was, min, s0–s2). Free clears the price and sale price; pay what you want clears them too.
 */
export function priceInput(mode: PriceMode, f: PriceFields): { patch: PricePatch } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (mode === "free") return { patch: { priceCents: null, compareAtCents: null } };
  if (mode === "price") {
    const price = parseDollars(f.amount ?? "");
    if (price.error !== undefined) errors.amount = price.error;
    let was: number | null = null;
    if (f.was?.trim()) {
      const w = parseDollars(f.was);
      if (w.error !== undefined) errors.was = w.error;
      else was = w.cents;
    }
    if (price.cents !== undefined && was !== null && was <= price.cents) errors.was = "The price before the sale has to be more than the price.";
    return Object.keys(errors).length ? { errors } : { patch: { priceCents: price.cents!, compareAtCents: was } };
  }
  const min = parseDollars(f.min ?? "");
  if (min.error !== undefined) errors.min = min.error;
  const suggestedCents: number[] = [];
  (f.suggested ?? []).forEach((s, i) => {
    if (!s.trim()) return;
    const p = parseDollars(s);
    if (p.error !== undefined) errors[`s${i}`] = p.error;
    else if (min.cents !== undefined && p.cents < min.cents) errors[`s${i}`] = "At least the smallest amount.";
    else suggestedCents.push(p.cents);
  });
  return Object.keys(errors).length ? { errors } : { patch: { pwyw: { minCents: min.cents!, suggestedCents }, compareAtCents: null } };
}

export const CONFLICT = "This product changed somewhere else. Showing the latest.";

/**
 * Runs a product write. Every product write is compare-and-swap on the server; one that loses twice answers 409
 * conflict, and then the latest page is read and shown instead, with a plain message. Other errors are the caller's.
 */
export async function saveOrReload(write: () => Promise<PageView>, reload: () => Promise<PageView>): Promise<{ page: PageView; problem: string | null }> {
  try {
    return { page: await write(), problem: null };
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "conflict")) throw e;
    return { page: await reload(), problem: CONFLICT };
  }
}

/**
 * The remove confirm's words for a product, from what removing it would do right now (`read`: the server's keptFor),
 * never guessed from its sold count: a refunded-only product has buyers to keep, and one held only by an unpaid
 * checkout has none.
 */
export async function removeConfirm(kind: ProductKind, read: () => Promise<{ keptFor: KeptFor | null }>) {
  return removeWords(kind, (await read()).keptFor);
}
