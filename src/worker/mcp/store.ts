/**
 * The store's owner tools, registered by owner.ts only while STORE_ENABLED is on: add_product, list_sales,
 * resend_purchase and export_dispute_evidence, and the product fields update_block takes. AI apps send amounts in US
 * dollars, read by the editor's own parser (shared/selling.ts), and replies use the editor's words for money, order
 * status and what a product still needs. The services check roles, words and prices as they do for the editor.
 *
 * No tool connects, replaces or disconnects Stripe, refunds, or adds a product's files: refunds stay in Stripe, Stripe
 * is the owner's in the editor, and files are uploaded in the editor (an AI app can't send their bytes).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { scheduleState } from "../../shared/blocks";
import { blockInputSchema, type BlockPatch, LIMITS, PRODUCT_KINDS, type ProductKind } from "../../shared/schema";
import { type ChecklistItem, money, parseDollars, productChecklist, productPath, saleStatus, TO_SHIP, toShip } from "../../shared/selling";
import type { Db } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { paymentsFor } from "../payments";
import { fetchImage } from "../services/media";
import type { Role } from "../services/members";
import * as svc from "../services/pages";
import { listSales, resendSale, saleEvidence, type SaleView } from "../services/sales";
import { NOT_CONNECTED, sellerStatus } from "../services/sellers";
import { requireStoreReady, storeRead } from "../services/store";
import type { ToolResult } from "./owner";
import { hostOf } from "../origin";

type ProductView = Extract<svc.BlockView, { type: "product" }>;
type Annotations = { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };

/** What owner.ts lends the store tools: its page lookups, error handling, reply format and shared inputs. */
export type StoreToolKit = {
  env: Env;
  db: Db;
  origin: string;
  /** The page and the caller's role, refusing editors with owner.ts's words. */
  adminPageAs: () => Promise<{ page: svc.PageView; role: Role }>;
  run: <A>(fn: (args: A) => Promise<string>) => (args: A) => Promise<ToolResult>;
  /** A reply followed by the page's summary. */
  done: (page: svc.PageView, what: string) => string;
  position: z.ZodType<svc.Position>;
  schedule: { startsAt: z.ZodType<string | null | undefined>; endsAt: z.ZodType<string | null | undefined> };
  READ: Annotations;
  WRITE: Annotations;
};

const SHIPPING = { min: 0, maxError: "Shipping goes up to $9,999.99." };

/**
 * Dollars from an AI app (12, 12.5, 12.50) as cents. The number is read as the editor reads what a seller types, so both
 * take the same amounts: at most two decimals, paid prices from $0.50 to $9,999.99 (shipping from $0).
 */
export function centsOf(field: string, dollars: number, opts?: Parameters<typeof parseDollars>[1]): number {
  const parsed = parseDollars(String(dollars), opts);
  if (parsed.error !== undefined) throw new ServiceError("invalid_input", `${field}: ${parsed.error}`);
  return parsed.cents;
}

const dollars = (what: string) => z.number().describe(`${what}, in US dollars, like 12 or 12.50.`);
const pwywInput = z.object({
  min: dollars("The smallest amount a buyer can pay (at least 0.50)"),
  suggested: z.array(z.number()).max(3).optional().describe("Up to 3 amounts to suggest, in dollars, none below the smallest."),
});
type PwywInput = z.infer<typeof pwywInput>;
const pwywCents = (p: PwywInput) => ({ minCents: centsOf("pwyw.min", p.min), suggestedCents: (p.suggested ?? []).map((d) => centsOf("pwyw.suggested", d)) });

/** Add → Sell's tip jar: "Buy me a coffee", from $1, suggesting $3, $5 and $10. */
const TIP_TITLE = "Buy me a coffee";
const TIP_PWYW = { minCents: 100, suggestedCents: [300, 500, 1000] };

/** update_block's product fields: the editor's product patch, in dollars instead of cents. `host` writes page addresses. */
export const productPatchShape = (host: string) => ({
  description: z.string().max(LIMITS.productDescription).optional().describe("Products only: the description on the product's page."),
  price: z.number().nullable().optional().describe(`Products only: the price in US dollars, like 12 or 12.50; 0 or null makes it free (not for physical products, which need a price). Tip jars use pwyw instead.`),
  pwyw: pwywInput.nullable().optional().describe("Products only: pay what you want instead of a fixed price; null ends it (then it's free unless price is set)."),
  compareAt: z.number().nullable().optional().describe("Products only: the price before a sale, in dollars, shown struck through (more than the price); null removes it."),
  quantity: z.number().int().nullable().optional().describe("Products only: how many can be sold in all; null for no limit."),
  question: z.string().max(LIMITS.productQuestion).nullable().optional().describe('Products only: a question buyers answer at checkout; "" or null removes it.'),
  serviceNote: z.string().max(LIMITS.serviceNote).nullable().optional().describe("Calls, services and tips: what buyers read after paying, like a booking link; null removes it."),
  shipping: z.number().nullable().optional().describe("Physical products: the flat shipping price in dollars; 0 is free shipping."),
  slug: z.string().max(LIMITS.productSlug).optional().describe(`Products only: the end of its link, ${host}/<handle>/p/<slug> (letters, numbers and dashes). Changing it changes the link.`),
  bump: z.string().max(64).nullable().optional().describe("Products only: another product's block id, offered at checkout as an add-on; null removes it."),
});
export type ProductPatchArgs = z.infer<z.ZodObject<ReturnType<typeof productPatchShape>>>;

/** The product fields as the editor's patch (cents, the API's names), for blockPatchSchema. */
export function productPatch(a: ProductPatchArgs): Partial<BlockPatch> {
  return {
    ...(a.description !== undefined && { description: a.description }),
    ...(a.price !== undefined && { priceCents: a.price === null || a.price === 0 ? null : centsOf("price", a.price) }),
    ...(a.pwyw !== undefined && { pwyw: a.pwyw && pwywCents(a.pwyw) }),
    ...(a.compareAt !== undefined && { compareAtCents: a.compareAt === null ? null : centsOf("compareAt", a.compareAt) }),
    ...(a.quantity !== undefined && { quantity: a.quantity }),
    ...(a.question !== undefined && { question: a.question }),
    ...(a.serviceNote !== undefined && { serviceNote: a.serviceNote }),
    ...(a.shipping !== undefined && { shippingCents: a.shipping === null ? null : centsOf("shipping", a.shipping, SHIPPING) }),
    ...(a.slug !== undefined && { slug: a.slug }),
    ...(a.bump !== undefined && { bumpBlockId: a.bump }),
  };
}

/** The clause update_block's description gains while the store is on. */
export const UPDATE_BLOCK_PRODUCTS =
  " For products: title, description, price, pwyw (pay what you want), compareAt (the price before a sale), quantity, question, serviceNote, shipping, slug, bump (another product offered at checkout), " +
  `and images and addImageUrls as for galleries (up to ${LIMITS.productImages}). Amounts are in US dollars. Editors change only a product's words, images and placement.`;

const KIND_WORDS: Record<ProductKind, string> = { download: "a download", service: "a call or service", physical: "something you ship", tip: "a tip jar" };

/** "$30.00 (was $36.50), plus $6.50 shipping". */
function priceLine(p: ProductView): string {
  const shipping = p.shipping === null ? "" : p.shippingCents === 0 ? ", free shipping" : `, plus ${p.shipping} shipping`;
  return `${p.price}${p.compareAt ? ` (was ${p.compareAt})` : ""}${shipping}`;
}

/** Where each of the editor's checklist items gets done. */
const FIX: Record<ChecklistItem["id"], (origin: string, id: string) => string> = {
  stripe: (origin) => `the page's owner does this in the editor, under Settings → Selling: ${origin}/edit/settings/selling`,
  file: (origin, id) => `upload it in the editor, on the product: ${origin}/edit/block/${id} (files can't be sent from here)`,
  note: () => "send it with update_block serviceNote, or type it in the editor",
};

/**
 * add_product's reply: what was made and its price, then its page if that answers now (ready to sell and showing),
 * else the link it will have and what it still needs, or when it goes on the page.
 */
function addedText(origin: string, page: svc.PageView, p: ProductView, canSell: boolean, refused: string[], position: string): string {
  const link = `${origin}${productPath(page.handle, p.slug)}`;
  const lines = [`Added "${p.title}" (${KIND_WORDS[p.kind]}) to the ${position} of the page: ${priceLine(p)}.`];
  if (refused.length) lines.push(`${refused.length === 1 ? "1 photo wasn't" : `${refused.length} photos weren't`} added: ${refused.join(" ")}`);
  const when = scheduleState(p);
  if (!p.ready) {
    const todo = productChecklist(p, canSell);
    lines.push(`Not on sale yet. Once it's ready to sell, its page will be ${link}`, ...(todo.length ? ["Still to do:", ...todo.map((i) => `- ${i.label}: ${FIX[i.id](origin, p.id)}`)] : []));
  } else if (when === "upcoming") lines.push(`Ready to sell. It goes on the page ${p.startsAt}, and its page will be ${link}`);
  else if (when === "ended") lines.push("Ready to sell, but its end date has passed, so it's off the page.");
  else lines.push(`Its page: ${link}`, "On sale now.");
  return lines.join("\n");
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const bought = (o: Pick<SaleView, "productTitle" | "bumpTitle">) => (o.bumpTitle ? `${o.productTitle} with ${o.bumpTitle}` : o.productTitle);

/** One order in list_sales: date · id · product · amount · status · buyer, and for physical orders where and whether it shipped. */
function saleLine(o: SaleView): string {
  const status = [saleStatus(o).label, ...(toShip(o) ? [TO_SHIP] : [])].join(", ");
  const parts = [day(o.createdAt), `order ${o.id}`, bought(o), money(o.amountCents), status, o.buyerEmail || "no email"];
  if (o.physical) {
    const state = o.shippingAddress?.address.state;
    parts.push(`${state ? `ships to ${state}` : "no shipping address"}, ${o.shippedAt ? `shipped ${day(o.shippedAt)}` : "not shipped yet"}`);
  }
  return `- ${parts.join(" · ")}`;
}

export function registerStoreTools(server: McpServer, kit: StoreToolKit) {
  const { env, db, origin, run, done, READ, WRITE } = kit;
  const orderId = z.string().max(64).describe("The order's id.");

  server.registerTool(
    "add_product",
    {
      title: "Sell something",
      description:
        `Add something to sell on the page: a download, a call or service, something shipped (physical), or a tip jar. Buyers open its page (${hostOf(origin)}/<handle>/p/<link>), ` +
        `choose any options and pay on Stripe; nobody pays through an AI app. Prices are in US dollars. ` +
        "A download's file is uploaded in the editor; it can't be sent from here. " +
        "Paid products can be added before Stripe is connected: the reply says what's still missing before it sells. Only the page's owner and admins add products.",
      inputSchema: {
        kind: z.enum(PRODUCT_KINDS).describe("download (a file), service (a call or service), physical (something shipped) or tip (a tip jar)."),
        title: z.string().max(LIMITS.title).optional().describe(`Its name on the page. Needed, except for a tip jar ("${TIP_TITLE}").`),
        description: z.string().max(LIMITS.productDescription).optional().describe("What buyers get, shown on the product's page."),
        price: z.number().optional().describe(`The price in US dollars, like 12 or 12.50; 0 (or leaving it out) makes it free, except a physical product, which needs a price. Use pwyw instead for pay what you want; tip jars use pwyw and ignore price.`),
        pwyw: pwywInput.optional().describe("Pay what you want instead of a fixed price. A tip jar defaults to from $1, suggesting $3, $5 and $10."),
        compareAt: dollars("The price before a sale, shown struck through (more than the price)").optional(),
        quantity: z.number().int().optional().describe("How many can be sold in all. Leave out for no limit."),
        question: z.string().max(LIMITS.productQuestion).optional().describe("A question buyers answer at checkout, like what name to sign it to."),
        serviceNote: z.string().max(LIMITS.serviceNote).optional().describe("Calls, services and tips: what buyers read after paying, like a booking link. A call or service needs it before it sells."),
        shipping: dollars("Physical products: a flat shipping price; 0 is free shipping").optional(),
        imageUrls: z.array(z.string().max(2048)).max(LIMITS.productImages).optional().describe(`Up to ${LIMITS.productImages} https links to PNG, JPEG, WebP, GIF or HEIC photos (up to 20 MB each; big ones are made smaller).`),
        position: kit.position,
        ...kit.schedule,
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    run(
      async (a: {
        kind: ProductKind;
        title?: string;
        description?: string;
        price?: number;
        pwyw?: PwywInput;
        compareAt?: number;
        quantity?: number;
        question?: string;
        serviceNote?: string;
        shipping?: number;
        imageUrls?: string[];
        position: svc.Position;
        startsAt?: string | null;
        endsAt?: string | null;
      }) => {
        const { page, role } = await kit.adminPageAs();
        const tip = a.kind === "tip";
        // A tip jar is pay what you want: a price is ignored, and Add → Sell's amounts apply unless pwyw is given.
        const price = tip ? undefined : a.price;
        const pwyw = a.pwyw ? pwywCents(a.pwyw) : tip ? TIP_PWYW : undefined;
        // Built as the editor's Publish builds it: a free product has no price.
        const input = blockInputSchema.parse({
          type: "product",
          kind: a.kind,
          title: a.title?.trim() || (tip ? TIP_TITLE : ""),
          description: a.description ?? "",
          ...(price !== undefined && price !== 0 && { priceCents: centsOf("price", price) }),
          ...(pwyw && { pwyw }),
          ...(a.compareAt !== undefined && { compareAtCents: centsOf("compareAt", a.compareAt) }),
          ...(a.quantity !== undefined && { quantity: a.quantity }),
          ...(a.question?.trim() && { question: a.question }),
          ...(a.serviceNote?.trim() && { serviceNote: a.serviceNote }),
          ...(a.shipping !== undefined && { shippingCents: centsOf("shipping", a.shipping, SHIPPING) }),
          startsAt: a.startsAt,
          endsAt: a.endsAt,
        });
        if (input.type !== "product") throw new ServiceError("invalid_input");
        // Photos are downloaded first, so a bad link fails the call before anything is added.
        const photos = await Promise.all((a.imageUrls ?? []).map((u) => fetchImage(u)));
        // The editor's Stripe status, read before the product, so its checklist and readiness agree.
        const { canSell } = await storeRead(() => sellerStatus(env, page.id), NOT_CONNECTED);
        const added = await svc.addBlockWithId(db, page.id, input, a.position, env.MEDIA, role);
        let after = added.page;
        const refused: string[] = [];
        for (const photo of photos) {
          try {
            after = await svc.addGalleryImage(db, env.MEDIA, page.id, added.id, photo.type, photo.body);
          } catch (e) {
            if (!(e instanceof ServiceError)) throw e;
            refused.push(e.message);
          }
        }
        const product = after.blocks.find((b): b is ProductView => b.type === "product" && b.id === added.id)!;
        return done(after, addedText(origin, after, product, canSell, refused, a.position));
      },
    ),
  );

  server.registerTool(
    "list_sales",
    {
      title: "List sales",
      description:
        "The page's orders, newest first, after the last 30 days' totals (paid sales: gross, stomp.to's fee and what the seller keeps). Each order has its date, id, product, amount, " +
        "status (Paid, Refunded, Under review, Dispute lost, and To ship for physical orders waiting to go out), the buyer's email and, for physical orders, the state it ships to and whether it shipped. " +
        "Pass the cursor it gives for the next page. Refunds are made in Stripe. Only the page's owner and admins see sales.",
      inputSchema: {
        cursor: z.string().max(100).optional().describe("From the end of the last page, for the next one."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, up to 50."),
      },
      annotations: READ,
    },
    run(async ({ cursor, limit }: { cursor?: string; limit: number }) => {
      const { page } = await kit.adminPageAs();
      await requireStoreReady(db);
      const { orders, next, totals: t } = await listSales(env, page.id, { cursor, limit });
      const lines = [
        `Last ${t.days} days, paid sales: ${t.count} ${t.count === 1 ? "sale" : "sales"} · Gross ${money(t.grossCents)} · stomp.to fee ${money(t.feeCents)} · You keep ${money(t.netCents)}`,
        "Gross includes shipping and any sales tax. You keep is before Stripe's fees and any sales tax you owe. Stripe's processing fees come out in Stripe.",
        "",
      ];
      if (!orders.length && !cursor) lines.push("No sales yet.");
      else lines.push(cursor ? "More orders:" : "Orders, newest first:", ...orders.map(saleLine));
      if (next) lines.push("", `There are more: call list_sales with cursor "${next}".`);
      return lines.join("\n");
    }),
  );

  server.registerTool(
    "resend_purchase",
    {
      title: "Resend a purchase email",
      description:
        "Send a buyer their purchase email again (what they bought, with their downloads or the seller's note), for a paid order. " +
        "Up to 5 times an order a day. Only the page's owner and admins.",
      inputSchema: { orderId },
      annotations: { ...WRITE, openWorldHint: true },
    },
    run(async ({ orderId: id }: { orderId: string }) => {
      const { page } = await kit.adminPageAs();
      await requireStoreReady(db);
      const { sent, order } = await resendSale(env, page.id, id, origin);
      return sent ? `Sent the purchase email again to ${order.buyerEmail} (${bought(order)}).` : `Email is off on this server, so nothing went to ${order.buyerEmail} (${bought(order)}).`;
    }),
  );

  server.registerTool(
    "export_dispute_evidence",
    {
      title: "Get dispute evidence",
      description:
        "Evidence for a buyer's dispute of an order, as JSON to paste into the dispute in Stripe: the order, what was bought, the refund policy the buyer accepted, " +
        "the buyer's email and addresses, when the purchase email went and when it shipped, and every download. Disputes are answered in Stripe. Only the page's owner and admins.",
      inputSchema: { orderId },
      annotations: READ,
    },
    run(async ({ orderId: id }: { orderId: string }) => {
      const { page } = await kit.adminPageAs();
      await requireStoreReady(db);
      const evidence = await saleEvidence(env, page.id, id);
      return `Paste this into the dispute's evidence in Stripe: ${paymentsFor(env).dashboardUrl}/payments\n\n${JSON.stringify(evidence, null, 2)}`;
    }),
  );
}
