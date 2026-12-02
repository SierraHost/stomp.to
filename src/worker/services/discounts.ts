/**
 * Discount codes: a seller's codes for their products, a percent or an amount off, with an optional end and an
 * optional number of uses. Buyers type a code on stomp.to's product sheet, before Stripe's page opens, so the fee
 * is worked out on the discounted price (Stripe's own promotion codes stay off). Codes are A–Z and 0–9, stored in
 * capitals and matched in any case. A use counts when the order is paid (services/checkout.ts), not when checkout starts.
 */
import { and, asc, count, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client";
import { discountCodes } from "../db/schema";
import { ServiceError } from "../errors";
import { assertTextAllowed } from "./guard";

export const MAX_CODES = 50;
const CODE = /^[A-Z0-9]{3,20}$/;
const BAD_CODE = "Use 3 to 20 letters and numbers for the code.";
const ONE_KIND = "Pick a percent off or an amount off, not both.";

export const NO_SUCH_CODE = "That code doesn't work. Check it and try again.";
export const CODE_ENDED = "That code doesn't work anymore.";

export type DiscountView = { code: string; percent: number | null; cents: number | null; endsAt: string | null; maxUses: number | null; uses: number };
type Row = typeof discountCodes.$inferSelect;

const toView = (r: Row): DiscountView => ({ code: r.code, percent: r.percent, cents: r.cents, endsAt: r.endsAt === null ? null : new Date(r.endsAt).toISOString(), maxUses: r.maxUses, uses: r.uses });

/** A code as buyers and sellers type it, in capitals; null when it can't be a code. */
export function normalizeCode(raw: string): string | null {
  const code = raw.trim().toUpperCase();
  return CODE.test(code) ? code : null;
}

export const discountInputSchema = z
  .object({
    code: z.string().max(64).transform((s, ctx) => normalizeCode(s) ?? (ctx.addIssue({ code: "custom", message: BAD_CODE }), z.NEVER)),
    percent: z.number().int("Use a whole percent.").min(1, "Take off at least 1%.").max(100, "Take off at most 100%.").optional(),
    cents: z.number().int("Use whole cents.").min(1, "Take off at least 1 cent.").max(999_999, "Take off at most $9,999.99.").optional(),
    endsAt: z.iso.datetime({ offset: true, error: "Use a date and time with a time zone, like 2026-12-01T18:00:00-08:00." }).nullable().optional(),
    maxUses: z.number().int("Use a whole number.").min(1, "Allow at least 1 use.").max(1_000_000).nullable().optional(),
  })
  .strict()
  .refine((d) => (d.percent === undefined) !== (d.cents === undefined), { message: ONE_KIND });
export type DiscountInput = z.infer<typeof discountInputSchema>;

export async function listDiscounts(db: Db, pageId: string): Promise<DiscountView[]> {
  const rows = await db.select().from(discountCodes).where(eq(discountCodes.pageId, pageId)).orderBy(asc(discountCodes.code));
  return rows.map(toView);
}

export async function addDiscount(db: Db, pageId: string, input: DiscountInput): Promise<DiscountView[]> {
  const endsAt = input.endsAt ? Date.parse(input.endsAt) : null;
  if (endsAt !== null && endsAt <= Date.now()) throw new ServiceError("invalid_input", "Pick an end date in the future.");
  // Buyers type and share codes, so they're checked like any words on the page.
  await assertTextAllowed(pageId, input.code);
  const [{ n }] = (await db.select({ n: count() }).from(discountCodes).where(eq(discountCodes.pageId, pageId))) as [{ n: number }];
  if (n >= MAX_CODES) throw new ServiceError("limit_reached", `A store has up to ${MAX_CODES} codes. Remove one first.`);
  const added = await db
    .insert(discountCodes)
    .values({ pageId, code: input.code, percent: input.percent ?? null, cents: input.cents ?? null, endsAt, maxUses: input.maxUses ?? null })
    .onConflictDoNothing()
    .returning({ code: discountCodes.code });
  if (!added.length) throw new ServiceError("conflict", "You already have that code.");
  return listDiscounts(db, pageId);
}

export async function removeDiscount(db: Db, pageId: string, raw: string): Promise<DiscountView[]> {
  const code = normalizeCode(raw);
  const gone = code ? await db.delete(discountCodes).where(and(eq(discountCodes.pageId, pageId), eq(discountCodes.code, code))).returning({ code: discountCodes.code }) : [];
  if (!gone.length) throw new ServiceError("not_found", "There's no code like that.");
  return listDiscounts(db, pageId);
}

/** A code a buyer typed, if it can be used now: known, not past its end, not used up. Otherwise the reason. */
export async function usableDiscount(db: Db, pageId: string, raw: string, now = Date.now()): Promise<Row> {
  const code = normalizeCode(raw);
  const row = code ? await db.select().from(discountCodes).where(and(eq(discountCodes.pageId, pageId), eq(discountCodes.code, code))).get() : undefined;
  if (!row) throw new ServiceError("invalid_input", NO_SUCH_CODE);
  if ((row.endsAt !== null && row.endsAt <= now) || (row.maxUses !== null && row.uses >= row.maxUses)) throw new ServiceError("invalid_input", CODE_ENDED);
  return row;
}

/** How many cents a code takes off a price (never more than the price). */
export function centsOff(row: Pick<Row, "percent" | "cents">, priceCents: number): number {
  if (row.percent !== null) return Math.min(priceCents, Math.round((priceCents * row.percent) / 100));
  return Math.min(priceCents, row.cents ?? 0);
}
