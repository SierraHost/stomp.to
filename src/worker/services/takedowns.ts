/**
 * Reports on products (the store design's "Reports" call: nobody at stomp.to reviews products by hand). A report on a
 * page that sells checks the reported product again (or, when the report names none, the page's products on sale, up
 * to CHECKED_PER_REPORT): the same checks a listing passes when it's saved (services/guard.ts), on its words (PG-13
 * and Stripe's prohibited categories) and its photos (PG-13). The report still goes to hello@ either way, saying what
 * the checks found.
 *
 * A product that fails is taken down at once: data.takenDown on its block, so it's off the page and out of what AI
 * agents read and can't be bought (it's never ready: services/products.ts), and on every order of it (as itself or as
 * an order bump), so their downloads stop and the buyers' purchases say why (refunds are the seller's). The seller
 * can't change it or put it back on sale, only remove it, and is emailed why and how to appeal: by replying, which
 * reaches a person at hello@. An appeal that's upheld clears takenDown by hand in D1, on the block and its orders: the
 * exact SQL is in docs/store-takedowns.md.
 *
 * Anyone can send reports, so they can't be used to spend the day's AI checks or to ask a check again until it says
 * no: a listing gets at most one check a day while it's unchanged (a slot keyed by a hash of what's checked), and at
 * most CAPS.reportRechecksPerPage products a page and CAPS.reportRechecksTotal in all are checked a day. The rest go to
 * hello@ for a person. A pass is recorded under its own key only once its check has finished, so a check that's still
 * running, or was cut off, is never reported as passed. fileReport (services/visitors.ts) emails hello@ the report
 * first, then runs these checks after the reporter has their answer: the products at once, and each one's photos at
 * once, so they fit in the request's waitUntil.
 */
import { and, eq } from "drizzle-orm";
import { blocksOnPage } from "../../shared/blocks";
import { sha256Hex } from "../auth/crypto";
import { type Db, getDb } from "../db/client";
import { blocks, pages, users } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { assertImageAllowed, assertListingAllowed } from "./guard";
import { emailHtml, oneLine, sendMail } from "./mail";
import { getPageById } from "./pages";
import { isRetired, isTakenDown, readProduct } from "./products";
import { storeEnabled, storeRead } from "./store";
import { CAPS, refundUsage, takeUsage, usageToday } from "./usage";
import { linkOrigin } from "../origin";

/** At most this many products are checked for one report that names none (each check spends the day's AI budget). */
export const CHECKED_PER_REPORT = 10;

/**
 * What a report's checks found for each product: why it failed (it's taken down then), null when it passed, `unchecked`
 * when something broke while checking it, or `skipped`: "checked" when this listing passed a check today, "running"
 * when a check of it today hasn't finished (still running, or cut off), "limit" when the day's re-checks are used up.
 * Only a failure takes it down.
 */
export type Checked = { id: string; title: string; reason: string | null; unchecked?: true; skipped?: "checked" | "running" | "limit" };

/** A product's row, as a report checks it. */
type Row = { id: string; data: Record<string, unknown> };

/** The page a report names and the products it checks again (the one named, or those on sale); null without either. */
export type Reported = { page: { id: string; handle: string; ownerEmail: string }; candidates: Row[] };

type Data = Record<string, unknown>;

/** The usage key counting the day's re-checks in all; per page it's this plus the page's id. */
const RECHECKS = "report-rechecks";

/** What a re-check reads, hashed: a listing that hasn't changed isn't checked again the same day. */
const versionOf = (p: ReturnType<typeof readProduct>, images: { key?: unknown; alt?: unknown }[]) =>
  sha256Hex(JSON.stringify([p.title, p.description, p.question, p.serviceNote, images.map((i) => [i.key, i.alt])]));

/** Set once a check of this version of a listing has finished and it passed: later reports today say so. */
const passedKey = (blockId: string, version: string) => `report-recheck-passed:${blockId}:${version}`;

/**
 * Takes this version's one check of the day: none if it passed a check today ("checked"), if a check of it today
 * hasn't finished ("running"), or if the page's or everyone's re-checks for the day are used up ("limit"). Returns the
 * slot's key, to give back if the check breaks (the page's and the day's stay spent).
 */
async function takeRecheck(db: Db, pageId: string, blockId: string, version: string): Promise<{ skipped: "checked" | "running" | "limit" } | { slot: string }> {
  if ((await usageToday(db, passedKey(blockId, version))) > 0) return { skipped: "checked" };
  const slot = `report-recheck:${blockId}:${version}`;
  if (!(await takeUsage(db, slot, 1))) return { skipped: "running" };
  if (!(await takeUsage(db, `${RECHECKS}:${pageId}`, CAPS.reportRechecksPerPage))) {
    await refundUsage(db, slot);
    return { skipped: "limit" };
  }
  if (!(await takeUsage(db, RECHECKS, CAPS.reportRechecksTotal))) {
    await refundUsage(db, `${RECHECKS}:${pageId}`);
    await refundUsage(db, slot);
    return { skipped: "limit" };
  }
  return { slot };
}

const imagesOf = (data: Data) => (Array.isArray(data.images) ? (data.images as { key?: unknown; alt?: unknown }[]).filter((i) => typeof i?.key === "string" && i.key.startsWith("gallery/")) : []);

/**
 * Why a listing fails the checks it passed when it was saved, or null when it still passes. Its words and each of its
 * photos are checked at the same time; a refusal wins over a check that broke, which is thrown.
 */
async function failure(env: Pick<Env, "MEDIA">, pageId: string, data: Data): Promise<string | null> {
  const p = readProduct(data);
  const images = imagesOf(data);
  const checks = await Promise.allSettled([
    assertListingAllowed(pageId, p.title, p.description, p.question ?? undefined, p.serviceNote ?? undefined, ...images.map((i) => (typeof i.alt === "string" ? i.alt : undefined))),
    ...images.map(async (i) => {
      const object = await env.MEDIA.get(i.key as string);
      if (object) await assertImageAllowed(pageId, object.httpMetadata?.contentType ?? "image/jpeg", await object.arrayBuffer());
    }),
  ]);
  const refused = checks.find((c): c is PromiseRejectedResult => c.status === "rejected" && c.reason instanceof ServiceError && c.reason.code === "content_blocked");
  if (refused) return (refused.reason as ServiceError).message;
  const broke = checks.find((c): c is PromiseRejectedResult => c.status === "rejected");
  if (broke) throw broke.reason;
  return null;
}

/** Takes a product down: off the page and not buyable (its block), and every order of it stops its downloads. */
async function takeDown(env: Pick<Env, "DB">, pageId: string, blockId: string) {
  const db = getDb(env.DB);
  const product = env.DB.prepare("UPDATE blocks SET data_json = json_remove(json_set(data_json, '$.takenDown', json('true')), '$.spotlight') WHERE id = ?").bind(blockId);
  const touch = db.update(pages).set({ updatedAt: Date.now() }).where(eq(pages.id, pageId));
  const orders = [
    env.DB.prepare("UPDATE orders SET product_json = json_set(product_json, '$.takenDown', json('true')) WHERE block_id = ?").bind(blockId),
    env.DB.prepare("UPDATE orders SET product_json = json_set(product_json, '$.bump.takenDown', json('true')) WHERE bump_block_id = ? AND json_type(product_json, '$.bump') = 'object'").bind(blockId),
  ];
  // All of it at once; before migration 0008 there are no orders to stop.
  if ((await storeRead(() => env.DB.batch([product, ...orders]), null)) === null) await env.DB.batch([product]);
  await touch;
}

/** The seller's email: what was taken down and why, what that means, and how to appeal (reply: it reaches hello@). */
function takedownMail(a: { to: string; title: string; reason: string; download: boolean; pageUrl: string }) {
  const title = oneLine(a.title, 120);
  const subject = `We took down ${title} on stomp.to`;
  const lines = [
    `${title} was taken down from your stomp.to page (${a.pageUrl}) because it breaks stomp.to's rules. ${a.reason}`,
    `It's off your page and can't be bought or changed.${a.download ? " Its buyers' downloads have stopped." : ""} Refunds are up to you, in Stripe.`,
    "Think we got it wrong? Reply to this email to appeal.",
  ];
  return { kind: "takedown", from: "team" as const, to: a.to, subject, text: lines.join("\n\n"), html: emailHtml({ title: subject, paragraphs: lines }) };
}

/**
 * The page a report names and the products to check again: the one named by `slug`, or its products on sale. Null
 * while the store is off, or when the page doesn't exist or has nothing to check. Quick (no checks), for the request.
 */
export async function reportedProducts(env: Env, handle: string, slug: string): Promise<Reported | null> {
  if (!storeEnabled(env) || !handle) return null;
  const db = getDb(env.DB);
  const page = await db.select({ id: pages.id, handle: pages.handle, ownerEmail: users.email }).from(pages).innerJoin(users, eq(users.id, pages.userId)).where(eq(pages.handle, handle)).get();
  if (!page) return null;
  const rows = (await db.select({ id: blocks.id, dataJson: blocks.dataJson }).from(blocks).where(and(eq(blocks.pageId, page.id), eq(blocks.type, "product"))).orderBy(blocks.position))
    .map((r) => ({ id: r.id, data: JSON.parse(r.dataJson) as Data }))
    .filter((r) => !isRetired(r.data) && !isTakenDown(r.data));
  let candidates: typeof rows;
  if (slug) candidates = rows.filter((r) => readProduct(r.data).slug === slug).slice(0, 1);
  else {
    // What visitors can see: ready to sell, switched on and inside its dates.
    const onSale = new Set(blocksOnPage((await getPageById(db, page.id)).blocks).filter((b) => b.type === "product").map((b) => b.id));
    candidates = rows.filter((r) => onSale.has(r.id)).slice(0, CHECKED_PER_REPORT);
  }
  return candidates.length ? { page, candidates } : null;
}

/**
 * Checks a report's products again within the day's re-checks, takes down each that fails and emails its seller. The
 * slots are taken in page order (so the ones left for a person are the last on the page), then every product is
 * checked at the same time.
 */
export async function recheckProducts(env: Env, reported: Reported, origin: string): Promise<Checked[]> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const db = getDb(env.DB);
  const { page } = reported;
  const planned = [];
  for (const r of reported.candidates) {
    const p = readProduct(r.data);
    const version = await versionOf(p, imagesOf(r.data));
    planned.push({ r, p, version, slot: await takeRecheck(db, page.id, r.id, version) });
  }
  return Promise.all(
    planned.map(async ({ r, p, version, slot }): Promise<Checked> => {
      if ("skipped" in slot) return { id: r.id, title: p.title, reason: null, skipped: slot.skipped };
      let reason: string | null;
      try {
        reason = await failure(env, page.id, r.data);
        if (reason) await takeDown(env, page.id, r.id);
        // Only a finished check that passed is remembered as one (a failed one is down, and out of later reports).
        else await takeUsage(db, passedKey(r.id, version), 1);
      } catch (e) {
        console.error(`Checking reported product ${r.id} again failed: ${String(e)}`);
        // Nothing was learned, so a later report may check this listing again today.
        await refundUsage(db, slot.slot);
        return { id: r.id, title: p.title, reason: null, unchecked: true };
      }
      if (reason) {
        try {
          await sendMail(env, takedownMail({ to: page.ownerEmail, title: p.title, reason, download: p.kind === "download", pageUrl: `${origin}/${page.handle}` }));
        } catch (e) {
          // It's taken down either way; hello@ hears of it in the findings email.
          console.error(`Emailing the seller of taken-down product ${r.id} failed: ${String(e)}`);
        }
      }
      return { id: r.id, title: p.title, reason };
    }),
  );
}

/** One line per product for hello@'s copy of the report. */
export function checkedLine(c: Checked): string {
  if (c.skipped === "checked") return `Already checked today: ${c.title} passed.`;
  if (c.skipped === "running") return `Not checked again: ${c.title} (a check of it today is still running or was cut off; look at it by hand)`;
  if (c.skipped === "limit") return `Not checked again: ${c.title} (today's checks are used up; look at it by hand)`;
  if (c.unchecked) return `Couldn't check again: ${c.title} (look at it by hand)`;
  return c.reason ? `Taken down: ${c.title} (${c.reason})` : `Checked again: ${c.title} passed.`;
}
