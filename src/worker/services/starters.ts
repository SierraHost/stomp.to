import { z } from "zod";
import { isYouTubeChannel, youtubePlaylistId } from "../../shared/feeds";
import { cardStarterSchema } from "../../shared/cardStarter";
import { blockInputSchema, blockPatchSchema, LIMITS, urlSchema } from "../../shared/schema";
import { type ChurchPart, type ChurchStarterRequest, churchStarterSchema, type StarterResult } from "../../shared/starters";
import { applyThemePatch } from "../../shared/themes";
import { timesSummary } from "../../shared/times";
import type { Db } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { resolveApp } from "./apps";
import { buildFeed, feedImageKeys } from "./feeds";
import * as svc from "./pages";
import { CAPS, refundUsage, takeLock, takeUsage } from "./usage";

/**
 * The church starter page: the blocks churches put in a link-in-bio, built only from what the church gives. Each block
 * gets the same checks as adding it by hand (in one bulk add, pages.ts), so links, text and photos are checked the same way. A block that fails is skipped with the reason;
 * the rest still go on.
 */

export type ChurchResult = StarterResult<svc.PageView>;
type Skipped = ChurchResult["skipped"][number];

/** One block the starter will add: its name, its part of the form, and how to make it (feeds and app stores are read here). */
type Planned = { what: string; part: ChurchPart; make: () => Promise<{ block: svc.BulkBlock; label: string }> };

/** How long one run may hold its page's lock; a run that dies mid-way frees the page after this. */
const LOCK_MS = 3 * 60_000;

const parse = (raw: unknown) => blockInputSchema.parse(raw);

/** Why a block couldn't be added, in words for the owner; null for errors that aren't about the input. */
function reasonOf(e: unknown): string | null {
  if (e instanceof ServiceError) return e.message;
  if (e instanceof z.ZodError) return e.issues.map((i) => i.message).join(" ");
  return null;
}

/** Files a made block already stored (feed thumbnails, an app icon), deleted when it isn't added after all. */
const filesOf = (b: svc.NewBlock): string[] => (b.type === "feed" ? feedImageKeys(b) : b.type === "app" && b.iconKey ? [b.iconKey] : []);

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const nothingAdded = (skipped: Skipped[]) => `Nothing was added. ${skipped.map((s) => `${s.what}: ${s.reason}`).join(" ")}`;

/**
 * Builds a church's page: Give (in the spotlight, unless another block has it), the contact card, Plan a visit,
 * Watch live, the sermons feed, Events, Groups, Prayer requests, the app and the FAQ, in that order and only for
 * what was given. On a page that already has blocks they go on top, and the blocks that were there stay below in
 * their order. One run at a time per page.
 */
export async function startChurchPage(env: Env, db: Db, userId: string, pageId: string, raw: ChurchStarterRequest, opts: { appFetcher?: typeof fetch } = {}): Promise<ChurchResult> {
  const input = churchStarterSchema.parse(raw);
  const page = await svc.getPageById(db, pageId);
  const skipped: Skipped[] = [];
  const plan: Planned[] = [];

  const link = (what: string, part: ChurchPart, url: string | undefined, label = what, spotlight = false) => {
    if (!url) return;
    plan.push({
      what,
      part,
      make: async () => {
        const block = parse({ type: "link", title: what, url, ...(spotlight && { spotlight: true }) });
        if (block.type !== "link") throw new ServiceError("invalid_input");
        return { block, label };
      },
    });
  };

  // Give takes the spotlight only when no other block has it; the owner chose that one.
  const spotlit = page.blocks.find((b) => b.spotlight);
  const spotlitName = spotlit && "title" in spotlit ? spotlit.title : "";
  link("Give", "give", input.giveUrl, spotlit ? `Give (the spotlight stays on ${spotlitName ? `"${spotlitName}"` : "the block that has it"})` : "Give (in the spotlight)", !spotlit);

  // Service times go on the contact card, which checks them (and can rest on them alone). No entries means none.
  const times = input.times?.entries.length ? input.times : undefined;
  const facts = { address: input.address, phone: input.phone, email: input.email, website: input.website, times };
  if (Object.values(facts).some(Boolean)) {
    plan.push({
      what: "Contact card",
      part: "contact",
      make: async () => {
        // Blank fields are left out: the card's name is the page's name. An omitted website links the page itself;
        // "" means no website.
        const given = Object.fromEntries(Object.entries(facts).filter(([k, v]) => v || (k === "website" && v === "")));
        const block = parse({ type: "contact", ...given, ...(input.phone && input.dialCode && { dialCode: input.dialCode }) });
        if (block.type !== "contact") throw new ServiceError("invalid_input");
        return { block, label: block.times ? `Contact card (${block.times.title}: ${timesSummary(block.times)})` : "Contact card" };
      },
    });
  }

  link("Plan a visit", "planVisit", input.planVisitUrl);
  link("Watch live", "live", input.liveUrl);

  if (input.sermonsUrl) {
    const source = input.sermonsUrl;
    plan.push({
      what: "Sermons",
      part: "sermons",
      make: async () => {
        const url = urlSchema.parse(source);
        // A YouTube channel or playlist shows its newest video in a big player (channels without Shorts); a podcast its newest three.
        const channel = isYouTubeChannel(url);
        const youtube = channel || youtubePlaylistId(url) !== null;
        const title = youtube ? "Latest sermon" : "Sermons";
        const feedInput = parse({ type: "feed", url, count: youtube ? 1 : 3, title, ...(channel && { hideShorts: true }) });
        if (feedInput.type !== "feed") throw new ServiceError("invalid_input");
        const feed = await buildFeed(env.MEDIA, pageId, feedInput);
        return { block: { type: "feed", ...feed }, label: feed.name ? `${title} (${feed.name})` : title };
      },
    });
  }

  link("Events", "events", input.eventsUrl);
  link("Groups", "groups", input.groupsUrl);
  link("Prayer requests", "prayer", input.prayerUrl);

  if (input.appUrl) {
    const source = input.appUrl;
    plan.push({
      what: "App",
      part: "app",
      make: async () => {
        const appInput = parse({ type: "app", url: source });
        if (appInput.type !== "app") throw new ServiceError("invalid_input");
        const app = await resolveApp(env, pageId, appInput.url, undefined, { fetcher: opts.appFetcher });
        return { block: { type: "app", ...app }, label: `App: ${app.title}` };
      },
    });
  }

  const pairs = (input.faqs ?? []).filter((f) => f.question || f.answer);
  for (const f of pairs.filter((p) => !p.question || !p.answer)) skipped.push({ what: `FAQ: "${f.question || f.answer}"`, reason: "It needs both a question and an answer.", part: "faq" });
  const answered = pairs.filter((p) => p.question && p.answer);
  if (answered.length) {
    plan.push({
      what: "FAQ",
      part: "faq",
      make: async () => {
        const block = parse({ type: "faq", title: "FAQ", items: answered.map((p) => ({ q: p.question, a: p.answer })) });
        if (block.type !== "faq") throw new ServiceError("invalid_input");
        return { block, label: `FAQ (${plural(block.items.length, "question", "questions")})` };
      },
    });
  }

  if (!plan.length) throw new ServiceError("invalid_input", skipped.length ? nothingAdded(skipped) : "Fill in at least one thing: an address, service times, a phone number, a link, or a question with its answer.");
  if (page.blocks.length >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);

  // Two runs at once (two tabs, an AI app retrying) would build the page twice, so a page runs one at a time.
  const release = await takeLock(db, `starter-lock:${pageId}`, LOCK_MS);
  if (!release) throw new ServiceError("rate_limited", "This page is already being built. Wait for that to finish, then check the page before trying again.");
  try {
    // Each run reads feeds and app stores and checks every link and line of text, so it has a daily cap like AI drafts.
    if (!(await takeUsage(db, `starter:${userId}`, CAPS.startersPerUser))) {
      throw new ServiceError("rate_limited", `You can start a page this way ${CAPS.startersPerUser} times a day. Try again tomorrow, or add blocks by hand.`);
    }
    const added: string[] = [];
    try {
      return await build(env, db, pageId, plan, skipped, added);
    } catch (e) {
      // The day's use comes back only when nothing went on the page.
      if (!added.length) await refundUsage(db, `starter:${userId}`);
      throw e;
    }
  } finally {
    await release();
  }
}

/**
 * Makes the planned blocks (side by side), checks them all together (one AI check for their words, their links looked
 * up side by side), then writes the ones that passed above the blocks already there, in page order. They're written
 * one at a time, so if something breaks partway it can say exactly what went on.
 */
async function build(env: Env, db: Db, pageId: string, plan: Planned[], skipped: Skipped[], added: string[]): Promise<ChurchResult> {
  const made = await Promise.allSettled(plan.map((p) => p.make()));
  const filesOfMade = (indexes: Iterable<number>) => [...indexes].flatMap((i) => (made[i]!.status === "fulfilled" ? filesOf(made[i]!.value.block) : []));
  const unexpected = made.find((m) => m.status === "rejected" && reasonOf(m.reason) === null);
  if (unexpected?.status === "rejected") {
    const stored = filesOfMade(made.keys());
    if (stored.length) await env.MEDIA.delete(stored);
    throw unexpected.reason;
  }

  // The blocks that were made, and of those, the ones not on the page yet: their stored files go if they don't make it.
  const tried = made.flatMap((m, i) => (m.status === "fulfilled" ? [{ i, ...m.value }] : []));
  const unplaced = new Set(tried.map((t) => t.i));
  try {
    const bulk = await svc.prepareBulk(db, pageId, { blocks: tried.map((t) => t.block), position: "top" });
    const outcomes = new Map(tried.map((t, n) => [t.i, bulk.blocks[n]!]));
    for (let i = 0; i < made.length; i++) {
      const result = made[i]!;
      const { what, part } = plan[i]!;
      if (result.status === "rejected") {
        skipped.push({ what, reason: reasonOf(result.reason)!, part });
        continue;
      }
      const outcome = outcomes.get(i)!;
      if (outcome.ok) continue;
      const files = filesOf(result.value.block);
      if (files.length) await env.MEDIA.delete(files);
      unplaced.delete(i);
      skipped.push({ what, reason: outcome.error.message, part });
    }
    if (!unplaced.size) throw new ServiceError("invalid_input", nothingAdded(skipped));

    const page = await bulk.writeOneAtATime((n) => {
      unplaced.delete(tried[n]!.i);
      added.push(tried[n]!.label);
    });
    return { page, added, skipped };
  } catch (e) {
    // Nothing added, or something broke that isn't about the input: blocks not added don't keep their stored files.
    const stored = filesOfMade(unplaced);
    if (stored.length) await env.MEDIA.delete(stored);
    if (!added.length) throw e;
    console.error("Church starter stopped partway", e);
    throw new ServiceError("stopped", `Something went wrong partway through, after adding ${added.join(", ")}. Check your page before trying again: running it again adds those a second time.`);
  }
}

/**
 * The business card starter: makes the page a digital business card. The contact card goes first in the Full card look
 * with Swap contacts on, filled in from the form. On an empty page it also picks the Paper theme, and a page still
 * named for its handle takes the card's name. On a page with blocks nothing else changes: they stay below in their order and the theme
 * stays. A page that already has a contact card keeps it: the fields given change, it turns into the Full card with
 * swap on, shows, and moves to the top. Photos and logos upload after, through the card's own image routes. Shares
 * the church starter's daily limit and its one-run-at-a-time lock.
 */
export async function startCardPage(env: Env, db: Db, userId: string, pageId: string, raw: unknown): Promise<StarterResult<svc.PageView>> {
  const parsed = cardStarterSchema.safeParse(raw);
  if (!parsed.success) throw new ServiceError("invalid_input", parsed.error.issues[0]?.message ?? "Check the form.");
  const input = parsed.data;
  const before = await svc.getPageById(db, pageId);
  const existing = before.blocks.find((b) => b.type === "contact");
  if (!existing && before.blocks.length >= LIMITS.blocks) throw new ServiceError("limit_reached", `A page can have at most ${LIMITS.blocks} blocks.`);
  // Only what was typed: a left-out website links the page itself, as on every new contact card.
  const given = Object.fromEntries((["jobTitle", "company", "phone", "email", "website"] as const).flatMap((k) => (input[k] ? [[k, input[k]]] : [])));
  const dial = input.phone && input.dialCode ? { dialCode: input.dialCode } : {};
  // A new page is named for its handle until its owner names it: then it takes the card's name, for its title in
  // search and shares. A name the owner chose stays.
  const fresh = !before.blocks.length;
  const named = before.displayName.trim();
  const rename = fresh && (!named || named === before.handle);
  const displayName = input.name.slice(0, LIMITS.displayName).trim();

  const release = await takeLock(db, `starter-lock:${pageId}`, LOCK_MS);
  if (!release) throw new ServiceError("rate_limited", "This page is already being built. Wait for that to finish, then check the page before trying again.");
  try {
    if (!(await takeUsage(db, `starter:${userId}`, CAPS.startersPerUser))) {
      throw new ServiceError("rate_limited", `You can start a page this way ${CAPS.startersPerUser} times a day. Try again tomorrow, or add blocks by hand.`);
    }
    let page: svc.PageView;
    let added: string;
    try {
      if (existing) {
        const patch = blockPatchSchema.parse({ title: input.name, ...given, ...dial, layout: "card", swap: true, visible: true });
        page = await svc.updateBlock(db, pageId, existing.id, patch, env.MEDIA);
        added = "Your contact card, now the Full card with Swap contacts on";
      } else {
        const block = blockInputSchema.parse({ type: "contact", name: input.name, ...given, ...dial, layout: "card", swap: true });
        if (block.type !== "contact") throw new ServiceError("invalid_input");
        // On an empty page, the Paper theme and the page's new name go in the same write as the card. That name is the
        // card's own, which the card's check covers, so it isn't checked twice. One cut short to fit is checked below.
        const bulk = await svc.prepareBulk(db, pageId, {
          blocks: [block],
          position: "top",
          ...(fresh && { theme: applyThemePatch(before.theme, { preset: "paper" }) }),
          ...(rename && displayName === input.name && { profile: { displayName } }),
        });
        const [outcome] = bulk.blocks;
        if (!outcome?.ok) throw outcome?.error ?? new ServiceError("invalid_input");
        page = await bulk.write();
        added = "Business card (the Full card, with Swap contacts on)";
      }
    } catch (e) {
      // Nothing went on the page, so the day's use comes back.
      await refundUsage(db, `starter:${userId}`);
      if (e instanceof z.ZodError) throw new ServiceError("invalid_input", e.issues.map((i) => i.message).join(" "));
      throw e;
    }
    const card = page.blocks.find((b) => b.type === "contact");
    if (card && page.blocks[0]?.id !== card.id) {
      try {
        page = await svc.reorderBlocks(db, pageId, [card.id, ...page.blocks.filter((b) => b.id !== card.id).map((b) => b.id)]);
      } catch (e) {
        // A block added or removed at the same moment: the card stays where it is.
        if (!(e instanceof ServiceError && e.code === "invalid_order")) throw e;
      }
    }
    // A name longer than a page's name is cut to fit, and those words haven't been checked yet.
    if (rename && displayName !== input.name) page = await svc.updateProfile(db, pageId, { displayName });
    return { page, added: [added], skipped: [] };
  } finally {
    await release();
  }
}
