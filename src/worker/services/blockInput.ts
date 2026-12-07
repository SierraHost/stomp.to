import { z } from "zod";
import { blockInputSchema, LIMITS } from "../../shared/schema";
import { getDb } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { resolveApp } from "./apps";
import { resolveBook } from "./books";
import { buildFeed } from "./feeds";
import type { Role } from "./members";
import { resolveMusic } from "./music";
import * as svc from "./pages";
import { newRelease } from "./releases";
import { buildShop } from "./shops";

/**
 * Adds a block from what a client sent (the editor or the REST API): its fields as blockInputSchema reads them, and
 * `position` ("top" unless "bottom"). Music, apps, feeds, books and shops are looked up first, after the page's block
 * count is checked, so a full page is refused before any slow lookup. Returns the page and the new block's id.
 */
export async function addBlockFromInput(env: Env, pageId: string, body: unknown, role: Role): Promise<{ page: svc.PageView; id: string }> {
  const db = getDb(env.DB);
  const raw = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const position = z.enum(["top", "bottom"], { error: 'Use "top" or "bottom" for position.' }).default("top").parse(raw.position);
  const input = blockInputSchema.parse(raw);
  if (input.type !== "music" && input.type !== "app" && input.type !== "feed" && input.type !== "book" && input.type !== "shop") {
    return svc.addBlockWithId(db, pageId, input, position, env.MEDIA, role);
  }
  // Checked before the slow lookup below (addBlockWithId checks again as it saves).
  if ((await svc.editorBlockCount(db, pageId)) >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);
  if (input.type === "book") {
    const book = await resolveBook(env.MEDIA, pageId, input.url);
    return svc.addBlockWithId(db, pageId, { type: "book", startsAt: input.startsAt, endsAt: input.endsAt, spotlight: input.spotlight, ...book }, position);
  }
  if (input.type === "shop") {
    const shop = await buildShop(env.MEDIA, pageId, input, db);
    return svc.addBlockWithId(db, pageId, { type: "shop", startsAt: input.startsAt, endsAt: input.endsAt, ...shop }, position);
  }
  if (input.type === "feed") {
    const feed = await buildFeed(env.MEDIA, pageId, input);
    return svc.addBlockWithId(db, pageId, { type: "feed", startsAt: input.startsAt, endsAt: input.endsAt, ...feed }, position);
  }
  if (input.type === "app") {
    const app = await resolveApp(env, pageId, input.url, input.otherUrl);
    return svc.addBlockWithId(db, pageId, { type: "app", startsAt: input.startsAt, endsAt: input.endsAt, ...app }, position);
  }
  const music = input.url ? await resolveMusic(env, pageId, input.url) : newRelease(input);
  return svc.addBlockWithId(db, pageId, { ...input, ...music }, position);
}
