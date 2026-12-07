import { eq } from "drizzle-orm";
import { z } from "zod";
import { normalizeHandle } from "../../../shared/handles";
import { handleInputSchema } from "../../../shared/schema";
import { getDb } from "../../db/client";
import { users } from "../../db/schema";
import { ServiceError } from "../../errors";
import { pageUrlOf } from "../../origin";
import { describeCredential, reachablePages } from "../../services/credentials";
import { getPageById, newPage, type PageView } from "../../services/pages";
import { planFor } from "../../services/plans";
import type { Endpoint } from "./endpoint";

/** A page as the API answers with it: the editor's view, and its address. */
export const pageWithUrl = (page: PageView) => ({ ...page, url: pageUrlOf(page.handle) });

/** Who's calling, and the pages they manage: the first endpoints any client calls. */
export const pageEndpoints: Endpoint[] = [
  {
    method: "get",
    path: "/me",
    summary: "Who the key or app acts as, and what it can do. A good first call, and a connection test.",
    access: "read",
    run: async (c) => {
      const cred = c.var.credential;
      const user = await getDb(c.env.DB).query.users.findFirst({ columns: { id: true, email: true }, where: eq(users.id, cred.userId) });
      if (!user) throw new ServiceError("not_found", "That account doesn't exist any more.");
      const pages = cred.pageIds ? (await reachablePages(c.env, cred)).map((p) => p.handle) : ("all" as const);
      return { user, credential: { kind: cred.kind, name: cred.kind === "key" ? cred.name : await describeCredential(c.env, cred), access: cred.access, pages } };
    },
  },
  {
    method: "get",
    path: "/pages",
    summary: "The pages this key or app can see: each one's handle, address, your role and its plan. reachable is false for a page that requires a passkey this key wasn't made with.",
    access: "read",
    query: z.object({ handle: z.string().max(65).optional().describe("Only the page with this handle (or @handle).") }),
    run: async (c, { query }) => {
      const wanted = query.handle ? normalizeHandle(String(query.handle).replace(/^@/, "")) : null;
      const list = (await reachablePages(c.env, c.var.credential)).filter((p) => !wanted || p.handle === wanted);
      const data = await Promise.all(
        list.map(async (p) => ({
          id: p.pageId,
          handle: p.handle,
          name: p.displayName || p.handle,
          url: pageUrlOf(p.handle),
          role: p.role,
          plan: await planFor(c.env, p.pageId),
          reachable: p.reachable,
          requiresPasskey: p.requiresPasskey,
        })),
      );
      return { data, next: null };
    },
  },
  {
    method: "post",
    path: "/pages",
    summary: "Makes a new page, owned by you. Needs an app, or a read and write key for every page you manage.",
    access: "write",
    body: handleInputSchema.describe("The new page's handle."),
    status: 201,
    run: async (c, { body }) => {
      if (c.var.credential.pageIds) throw new ServiceError("unauthorized", "Only a key for every page you manage can make new pages.");
      // The account's room for another page of its own: the free plan's number, or Agency's client cap.
      return pageWithUrl(await newPage(c.env, c.var.credential.userId, body.handle));
    },
  },
  {
    method: "get",
    path: "/pages/:page",
    summary: "A page: its profile, design, social icons, settings and every block with its id.",
    access: "read",
    run: async (c) => pageWithUrl(await getPageById(getDb(c.env.DB), c.var.pageId)),
  },
];
