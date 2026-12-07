import { z } from "zod";
import { blockInputSchema, blockPatchSchema, profileUpdateSchema, reorderSchema, socialInputSchema } from "../../../shared/schema";
import { applyThemePatch } from "../../../shared/themes";
import { getDb } from "../../db/client";
import { ServiceError } from "../../errors";
import { addBlockFromInput } from "../../services/blockInput";
import * as svc from "../../services/pages";
import type { Endpoint } from "./endpoint";
import { pageWithUrl } from "./pages";

const db = (env: { DB: D1Database }) => getDb(env.DB);
const blockIn = (page: svc.PageView, id: string) => {
  const block = page.blocks.find((b) => b.id === id);
  if (!block) throw new ServiceError("not_found", "That block doesn't exist on your page.");
  return block;
};
/** The words a block is found by: a link's title, a header's text, a feed's or shop's name. */
const wordsOf = (b: svc.BlockView) => ["title", "text", "name"].map((k) => (b as Record<string, unknown>)[k]).filter((v): v is string => typeof v === "string");

const position = z.object({ position: z.enum(["top", "bottom"]).optional().describe('Where to add it: "top" (the default) or "bottom".') });

/** What visitors see on a page: its profile, design, blocks and social icons. Any role may change them, as in the editor. */
export const contentEndpoints: Endpoint[] = [
  {
    method: "patch",
    path: "/pages/:page/profile",
    summary: "Changes the page's name and bio.",
    access: "write",
    activity: "edited the name or bio",
    body: profileUpdateSchema,
    run: async (c, { body }) => pageWithUrl(await svc.updateProfile(db(c.env), c.var.pageId, body)),
  },
  {
    method: "patch",
    path: "/pages/:page/theme",
    summary:
      "Changes the page's design: preset (a theme's id, which sets colors, fonts and buttons), bg, text, font, headingFont, button (style, shape, colors) and the rest of the design fields GET /pages/{page} shows. Fields left out stay as they are.",
    access: "write",
    activity: "changed the design",
    body: z.record(z.string(), z.unknown()).describe("The design fields to change, as GET /pages/{page} shows them under theme."),
    run: async (c, { raw }) => {
      const current = await svc.getTheme(db(c.env), c.var.pageId);
      return pageWithUrl(await svc.setTheme(db(c.env), c.var.pageId, applyThemePatch(current, raw)));
    },
  },
  {
    method: "get",
    path: "/pages/:page/blocks",
    summary: "The page's blocks, top to bottom, each with its id. ?title= finds the ones whose title, text or name holds those words (any case).",
    access: "read",
    query: z.object({ title: z.string().max(200).optional().describe("Words to find in a block's title, text or name.") }),
    run: async (c, { query }) => {
      const page = await svc.getPageById(db(c.env), c.var.pageId);
      const words = typeof query.title === "string" ? query.title.trim().toLowerCase() : "";
      return { data: words ? page.blocks.filter((b) => wordsOf(b).some((w) => w.toLowerCase().includes(words))) : page.blocks, next: null };
    },
  },
  {
    method: "post",
    path: "/pages/:page/blocks",
    summary: "Adds a block (a link, header, embed, music, posts, FAQ, gallery, feed, book, app, shop, contact card or product), at the top unless position is \"bottom\". Links and text are checked as in the editor.",
    access: "write",
    activity: "added a block",
    body: blockInputSchema.and(position),
    status: 201,
    run: async (c, { raw }) => {
      const { page, id } = await addBlockFromInput(c.env, c.var.pageId, raw, c.var.role);
      return blockIn(page, id);
    },
  },
  {
    method: "put",
    path: "/pages/:page/blocks/order",
    summary: "Puts the blocks in this order: every block's id, top to bottom.",
    access: "write",
    activity: "reordered blocks",
    body: reorderSchema,
    run: async (c, { body }) => ({ data: (await svc.reorderBlocks(db(c.env), c.var.pageId, body.ids)).blocks, next: null }),
  },
  {
    method: "patch",
    path: "/pages/:page/blocks/:id",
    summary: "Changes a block: only the fields sent change.",
    access: "write",
    activity: "edited a block",
    body: blockPatchSchema,
    run: async (c, { body }) => blockIn(await svc.updateBlock(db(c.env), c.var.pageId, c.req.param("id") ?? "", body, c.env.MEDIA, c.var.role), c.req.param("id") ?? ""),
  },
  {
    method: "delete",
    path: "/pages/:page/blocks/:id",
    summary: "Removes a block.",
    access: "write",
    activity: "deleted a block",
    run: async (c) => {
      const id = c.req.param("id") ?? "";
      await svc.removeBlock(db(c.env), c.var.pageId, id, c.env.MEDIA, { role: c.var.role, files: c.env.FILES });
      return { deleted: true, id };
    },
  },
  {
    method: "post",
    path: "/pages/:page/socials",
    summary: "Adds a social icon from a profile's address; the platform is worked out from it.",
    access: "write",
    activity: "changed social icons",
    body: socialInputSchema,
    status: 201,
    run: async (c, { body }) => ({ data: (await svc.addSocial(db(c.env), c.var.pageId, body.url)).socials }),
  },
  {
    method: "delete",
    path: "/pages/:page/socials/:id",
    summary: "Removes a social icon.",
    access: "write",
    activity: "changed social icons",
    run: async (c) => {
      const id = c.req.param("id") ?? "";
      await svc.removeSocial(db(c.env), c.var.pageId, id);
      return { deleted: true, id };
    },
  },
];
