import { z } from "zod";
import { getDb } from "../../db/client";
import { ServiceError } from "../../errors";
import { connectionsWithProgress, sendEveryoneSoFar } from "../../services/backfill";
import { addContact, contactInputSchema, contactPatchSchema, pageContacts, removeContact, updateContact } from "../../services/contacts";
import { pageQuerySchema } from "../../services/paging";
import { listSales, resendSale } from "../../services/sales";
import { getStatsRange, rangeFromQuery } from "../../services/stats";
import { requireStoreReady, storeEnabled } from "../../services/store";
import { pageMessages, pageSubscribers } from "../../services/visitors";
import type { Endpoint } from "./endpoint";

const db = (env: { DB: D1Database }) => getDb(env.DB);
const paging = pageQuerySchema.extend({
  cursor: z.string().max(100).optional().describe("The next cursor from the page before."),
  limit: z.coerce.number().int().min(1).max(100).default(50).describe("How many to answer with, 1 to 100 (50 if left out)."),
});

/** Orders exist only where selling is on, and once the store's tables do (as in the editor). */
async function requireStore(env: Parameters<typeof storeEnabled>[0] & { DB: D1Database }) {
  if (!storeEnabled(env)) throw new ServiceError("not_found", "There's no such API route. See /api/docs.");
  await requireStoreReady(db(env));
}

/**
 * The people a page reaches and what it earns: subscribers, messages, contacts and sales, for its owner and admins
 * only (they carry emails and phone numbers), and its stats, for anyone who manages it. No route refunds a sale or
 * changes where payouts go: those stay with the payment provider.
 */
export const audienceEndpoints: Endpoint[] = [
  {
    method: "get",
    path: "/pages/:page/subscribers",
    summary: "The page's email subscribers, newest first, a page at a time. status keeps only pending or confirmed ones.",
    access: "read",
    admin: true,
    query: paging.extend({ status: z.enum(["pending", "confirmed"]).optional().describe("Only pending or only confirmed subscribers.") }),
    run: async (c, { query }) => pageSubscribers(db(c.env), c.var.pageId, query),
  },
  {
    method: "get",
    path: "/pages/:page/messages",
    summary: "Messages visitors sent the page's owner, newest first, a page at a time.",
    access: "read",
    admin: true,
    query: paging,
    run: async (c, { query }) => pageMessages(db(c.env), c.var.pageId, query),
  },
  {
    method: "get",
    path: "/pages/:page/contacts",
    summary: "The people the owner met (swaps, scans, added by hand or by AI), newest first, a page at a time. search matches name, company, email or tag; tag is one exact tag.",
    access: "read",
    admin: true,
    query: paging.extend({
      search: z.string().max(100).optional().describe("Words to find in a name, company, email or tag."),
      tag: z.string().max(100).optional().describe("Only contacts with this tag (any case)."),
    }),
    run: async (c, { query }) => pageContacts(db(c.env), c.var.pageId, query),
  },
  {
    method: "post",
    path: "/pages/:page/contacts",
    summary: "Adds a contact by hand: a name, and an email, phone, company, job title, website, note or tag. A phone without a country code is read as +1 unless dialCode says otherwise.",
    access: "write",
    admin: true,
    activity: "added a contact",
    body: contactInputSchema,
    status: 201,
    run: async (c, { raw }) => addContact(c.env, c.var.pageId, raw, "manual"),
  },
  {
    method: "patch",
    path: "/pages/:page/contacts/:id",
    summary: 'Changes a contact: only the fields sent change, and "" clears one (but not the name).',
    access: "write",
    admin: true,
    activity: "edited a contact",
    body: contactPatchSchema,
    run: async (c, { raw }) => updateContact(db(c.env), c.var.pageId, c.req.param("id") ?? "", raw),
  },
  {
    method: "delete",
    path: "/pages/:page/contacts/:id",
    summary: "Deletes a contact.",
    access: "write",
    admin: true,
    activity: "deleted a contact",
    run: async (c) => {
      const id = c.req.param("id") ?? "";
      await removeContact(db(c.env), c.var.pageId, id);
      return { deleted: true, id };
    },
  },
  {
    method: "get",
    path: "/pages/:page/integrations",
    summary: "Where the page's people are sent (Mailchimp, Kit, beehiiv, Klaviyo, Flodesk, Google Sheets or a webhook): who each one gets, whether the last delivery worked, and how sending everyone so far is going. Keys are never shown.",
    access: "read",
    admin: true,
    run: async (c) => ({ data: await connectionsWithProgress(c.env, c.var.pageId, c.var.credential.userId, new URL(c.req.url).origin) }),
  },
  {
    method: "post",
    path: "/pages/:page/integrations/:id/send-all",
    summary: "Sends everyone the page already has, of the kinds a Mailchimp integration gets, through Mailchimp's batch API: one run at a time, 3 a day. People already in the audience keep their status and only gain tags.",
    access: "write",
    admin: true,
    activity: "sent everyone so far to Mailchimp",
    run: async (c) => sendEveryoneSoFar(c.env, c.var.pageId, c.req.param("id") ?? "", { userId: c.var.credential.userId, passkey: !!c.var.credential.passkeyId }, new URL(c.req.url).origin),
  },
  {
    method: "get",
    path: "/pages/:page/orders",
    summary: "The page's sales, newest first, a page at a time, with the last 30 days' totals. Where selling is on.",
    access: "read",
    admin: true,
    query: paging,
    run: async (c, { query }) => {
      await requireStore(c.env);
      const { orders, next, totals } = await listSales(c.env, c.var.pageId, query);
      return { data: orders, next, totals };
    },
  },
  {
    method: "post",
    path: "/pages/:page/orders/:id/resend",
    summary: "Sends a paid order's purchase email to its buyer again (a few times an order a day).",
    access: "write",
    admin: true,
    activity: "sent an order's email again",
    run: async (c) => {
      await requireStore(c.env);
      return resendSale(c.env, c.var.pageId, c.req.param("id") ?? "", new URL(c.req.url).origin);
    },
  },
  {
    method: "get",
    path: "/pages/:page/stats",
    summary: "Views, clicks, QR scans, top links and countries, each day from from to to (UTC days, YYYY-MM-DD), or for the last days days (7 if neither is given).",
    access: "read",
    query: z.object({
      from: z.string().max(10).optional().describe("The first day, YYYY-MM-DD."),
      to: z.string().max(10).optional().describe("The last day, YYYY-MM-DD (today if left out)."),
      days: z.string().max(4).optional().describe("Instead of from and to: the last this many days."),
    }),
    run: async (c, { query }) => {
      const range = await rangeFromQuery(db(c.env), c.var.pageId, query);
      if (!range) throw new ServiceError("invalid_input", "Pick a start date before the end date, within three years.");
      return getStatsRange(db(c.env), c.var.pageId, range.from, range.to);
    },
  },
];
