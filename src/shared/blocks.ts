/** Fields every block has that decide whether, and where, visitors see it. */
export type Showable = { visible: boolean; startsAt: string | null; endsAt: string | null; spotlight: boolean };

export type ScheduleState = "always" | "upcoming" | "live" | "ended";

/** Where a block is in its schedule: no dates, not started yet, showing now, or over. */
export function scheduleState(b: Pick<Showable, "startsAt" | "endsAt">, now = Date.now()): ScheduleState {
  if (!b.startsAt && !b.endsAt) return "always";
  if (b.startsAt && now < Date.parse(b.startsAt)) return "upcoming";
  if (b.endsAt && now >= Date.parse(b.endsAt)) return "ended";
  return "live";
}

/** Visitors see a block when it's switched on and its dates (if any) include now. */
export function isLive(b: Pick<Showable, "visible" | "startsAt" | "endsAt">, now = Date.now()): boolean {
  if (!b.visible) return false;
  const state = scheduleState(b, now);
  return state === "always" || state === "live";
}

/** Live blocks, with the live spotlight block (if there is one) moved to the top. */
function liveFirst<T extends Showable>(blocks: T[], now: number): T[] {
  const live = blocks.filter((b) => isLive(b, now));
  const spot = live.find((b) => b.spotlight);
  return spot ? [spot, ...live.filter((b) => b !== spot)] : live;
}

/**
 * The blocks visitors see right now, without products, with the spotlight block (if it's live) moved to the top. Search
 * descriptions, whether a page is indexed, and the contact card's and music buttons' extras read these. The page
 * itself, and what AI agents read (profile.json, llms.txt, the visitor MCP), show products too: see blocksOnPage.
 */
export function blocksForVisitors<T extends Showable & { type?: string }>(blocks: T[], now = Date.now()): Exclude<T, { type: "product" }>[] {
  return liveFirst(blocks.filter((b): b is Exclude<T, { type: "product" }> => b.type !== "product"), now);
}

/**
 * The blocks the public page shows: blocksForVisitors' blocks, plus products that can be bought now (`ready`). AI agents
 * read the same (render/machine.ts), so they never see a product the page doesn't.
 */
export function blocksOnPage<T extends Showable & { type?: string; ready?: boolean }>(blocks: T[], now = Date.now()): T[] {
  return liveFirst(blocks.filter((b) => b.type !== "product" || b.ready === true), now);
}
