import { and, asc, count, desc, eq, gt, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { MAX_OWNED_PAGES } from "../../shared/handles";
import { randomToken, sha256Hex } from "../auth/crypto";
import { PRO_ENDED_STATUSES } from "../billing";
import { type Db, getDb, newId } from "../db/client";
import { orders, pageActivity, pageInvites, pageMembers, pages, proPlans, stripeAccounts, users } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { emailHtml, sendMail } from "./mail";
import { assertNotThrowaway, THROWAWAY_INVITE } from "./throwaway";

/**
 * People who help manage a page. The owner can do everything; admins can also change settings, see
 * subscribers and messages, and manage people; editors change content and look. Invites go by email
 * and are accepted by signing in with that address. Until migration 0006 runs, a page has only its owner.
 *
 * One account can own up to MAX_OWNED_PAGES pages (until migration 0009 runs, one). The owner can hand a page
 * over: an invite with role "owner" that, once accepted, makes its recipient the owner and keeps the old owner
 * on as an admin. Not while the page's payouts (a Stripe account) or Pro billing are set up: both are the owner's.
 */
export type Role = "owner" | "admin" | "editor";
export const ROLE_NAMES: Record<Role, string> = { owner: "Owner", admin: "Admin", editor: "Editor" };
export const MAX_PEOPLE = 10;
export { MAX_OWNED_PAGES };
const INVITE_DAYS = 7;

const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email("Enter a valid email address."));
export const inviteInputSchema = z.object({ email: emailSchema, role: z.enum(["editor", "admin"]) });
export const handoverInputSchema = z.object({ email: emailSchema });

export const HANDOVER_BLOCKED = "Disconnect payouts and cancel Pro before handing this page over.";
export const HANDOVER_SALES = "This page has sales records, so it can't be handed over yet.";
/** Creating a second page before migration 0009 (pages.user_id is still unique) answers this. */
export const MORE_PAGES_SOON = "More pages per account is almost ready. Try again in a little while.";

const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));
async function orEmpty<T>(run: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (missingTable(e)) return empty;
    throw e;
  }
}
const needsTables = (e: unknown) => {
  if (missingTable(e)) throw new ServiceError("not_ready", "Sharing a page is almost ready. Try again in a little while.");
  throw e;
};

export type AccessiblePage = { pageId: string; handle: string; displayName: string; role: Role };

/** Every page this person can manage: their own first (oldest first), then the ones they were invited to. */
export async function accessiblePages(db: Db, userId: string): Promise<AccessiblePage[]> {
  // The two reads don't depend on each other, so they run side by side.
  const [own, shared] = await Promise.all([
    db.select({ pageId: pages.id, handle: pages.handle, displayName: pages.displayName }).from(pages).where(eq(pages.userId, userId)).orderBy(asc(pages.createdAt), sql`${pages}.rowid`),
    orEmpty(
      () =>
        db
          .select({ pageId: pages.id, handle: pages.handle, displayName: pages.displayName, role: pageMembers.role })
          .from(pageMembers)
          .innerJoin(pages, eq(pages.id, pageMembers.pageId))
          .where(eq(pageMembers.userId, userId))
          .orderBy(asc(pageMembers.addedAt), sql`${pageMembers}.rowid`),
      [] as { pageId: string; handle: string; displayName: string; role: "editor" | "admin" }[],
    ),
  ]);
  const owned = new Set(own.map((p) => p.pageId));
  // Only pages.user_id makes an owner: a member row is an admin or, whatever else it says, an editor.
  return [...own.map((p) => ({ ...p, role: "owner" as const })), ...shared.filter((p) => !owned.has(p.pageId)).map((p) => ({ ...p, role: memberRole(p.role) }))];
}

/** A stored member role as it counts: "admin", or else "editor" (never "owner", even from a stray row). */
const memberRole = (role: string): "admin" | "editor" => (role === "admin" ? "admin" : "editor");

/** How many pages this person owns (at most MAX_OWNED_PAGES). */
export async function ownedPageCount(db: Db, userId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(pages).where(eq(pages.userId, userId));
  return row?.n ?? 0;
}

/** Pro plan statuses that are over: nothing more is billed (billing/types.ts). */
const PRO_ENDED = new Set(PRO_ENDED_STATUSES);
const longDate = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/**
 * Why the page can't change hands now, or null. A page with orders can't (its sales records and buyers belong to the
 * seller). Its Stripe account (payouts) and its Pro subscription are the owner's, so both must be gone first: a Pro
 * subscription counts until it has ended (one canceled in Stripe's portal still runs to the end of its period, and
 * could be renewed there). Before migration 0008 there are none of these.
 */
export async function handoverBlock(db: Db, pageId: string): Promise<string | null> {
  const sold = await orEmpty(async () => !!(await db.select({ id: orders.id }).from(orders).where(eq(orders.pageId, pageId)).limit(1).get()), false);
  if (sold) return HANDOVER_SALES;
  const account = await orEmpty(() => db.select({ pageId: stripeAccounts.pageId }).from(stripeAccounts).where(eq(stripeAccounts.pageId, pageId)).get(), undefined);
  const plan = await orEmpty(
    () =>
      db
        .select({ subscriptionId: proPlans.subscriptionId, status: proPlans.status, cancelAtPeriodEnd: proPlans.cancelAtPeriodEnd, currentPeriodEnd: proPlans.currentPeriodEnd })
        .from(proPlans)
        .where(eq(proPlans.pageId, pageId))
        .get(),
    undefined,
  );
  // A plan given by hand has no subscription: nothing is billed.
  const billing = !!plan?.subscriptionId && !PRO_ENDED.has(plan.status);
  if (!account && !billing) return null;
  if (!account && plan?.cancelAtPeriodEnd && plan.currentPeriodEnd) return `Pro is canceled and ends on ${longDate(plan.currentPeriodEnd)}. You can hand this page over after that.`;
  return HANDOVER_BLOCKED;
}

/** The page to work on: the one asked for if this person may, else their own, else the first shared one. */
export async function activePage(db: Db, userId: string, wanted?: string | null): Promise<AccessiblePage | null> {
  return pickPage(await accessiblePages(db, userId), wanted);
}

/** activePage, from a list accessiblePages already read: the one asked for if it's in the list, else the first. */
export const pickPage = (list: AccessiblePage[], wanted?: string | null): AccessiblePage | null => list.find((p) => p.pageId === wanted) ?? list[0] ?? null;

export const canAdmin = (role: Role) => role === "owner" || role === "admin";

/** The cookie that remembers which page the editor is working on, for people who manage several. */
export const ACTIVE_PAGE_COOKIE = "stomp_page";

export type Person = { userId: string; email: string; role: Role; since: number };
export type PendingInvite = { id: string; email: string; role: "editor" | "admin"; expiresAt: number };
/** The owner's offer to hand the page over, until it's accepted, canceled or expired. */
export type PendingHandover = { id: string; email: string; expiresAt: number };

export async function listPeople(db: Db, pageId: string): Promise<{ people: Person[]; invites: PendingInvite[]; handover: PendingHandover | null }> {
  const owner = await db.select({ userId: users.id, email: users.email, since: pages.createdAt }).from(pages).innerJoin(users, eq(users.id, pages.userId)).where(eq(pages.id, pageId));
  const members = await orEmpty(
    () =>
      db
        .select({ userId: users.id, email: users.email, role: pageMembers.role, since: pageMembers.addedAt })
        .from(pageMembers)
        .innerJoin(users, eq(users.id, pageMembers.userId))
        .where(eq(pageMembers.pageId, pageId)),
    [] as { userId: string; email: string; role: "editor" | "admin"; since: number }[],
  );
  const pending = await orEmpty(
    () =>
      db
        .select({ id: pageInvites.id, email: pageInvites.email, role: pageInvites.role, expiresAt: pageInvites.expiresAt })
        .from(pageInvites)
        .where(and(eq(pageInvites.pageId, pageId), gt(pageInvites.expiresAt, Date.now()))),
    [] as { id: string; email: string; role: "editor" | "admin" | "owner"; expiresAt: number }[],
  );
  const invites = pending.filter((i): i is PendingInvite => i.role !== "owner");
  const offer = pending.find((i) => i.role === "owner");
  return {
    people: [...owner.map((o) => ({ ...o, role: "owner" as const })), ...members.filter((m) => !owner.some((o) => o.userId === m.userId)).map((m) => ({ ...m, role: memberRole(m.role) }))],
    invites,
    handover: offer ? { id: offer.id, email: offer.email, expiresAt: offer.expiresAt } : null,
  };
}

/**
 * Room for one more person: everyone on the page plus every pending invite, counting an address only once (a handover
 * to someone already on the page adds nobody).
 */
function assertRoom(people: Person[], pending: { email: string }[], email: string) {
  if (people.some((p) => p.email.toLowerCase() === email)) return;
  const others = new Set(pending.map((i) => i.email.toLowerCase()).filter((e) => e !== email && !people.some((p) => p.email.toLowerCase() === e)));
  if (people.length + others.size >= MAX_PEOPLE) throw new ServiceError("limit_reached", `A page can have up to ${MAX_PEOPLE} people.`);
}

/** Invites someone by email. A new invite to the same address replaces the old one. */
export async function invitePerson(env: Env, pageId: string, inviterId: string, input: z.infer<typeof inviteInputSchema>, origin: string): Promise<{ devLink?: string }> {
  const db = getDb(env.DB);
  const { people, invites, handover } = await listPeople(db, pageId);
  if (people.some((p) => p.email.toLowerCase() === input.email)) throw new ServiceError("invalid_input", "That person can already manage this page.");
  assertRoom(people, [...invites, ...(handover ? [handover] : [])], input.email);
  return sendInvite(env, pageId, inviterId, input.email, input.role, origin);
}

/**
 * The owner offers the page to someone by email. When they accept (signed in with that address) they own it, and the
 * owner stays on as an admin. One offer at a time: a new one replaces the last. Refused while payouts or Pro are set up.
 */
export async function offerHandover(env: Env, pageId: string, ownerId: string, input: z.infer<typeof handoverInputSchema>, origin: string): Promise<{ devLink?: string }> {
  const db = getDb(env.DB);
  const page = await db.query.pages.findFirst({ columns: { userId: true }, where: eq(pages.id, pageId) });
  if (page?.userId !== ownerId) throw new ServiceError("unauthorized", "Only the page's owner can hand it over.");
  const { people, invites } = await listPeople(db, pageId);
  if (people.find((p) => p.role === "owner")?.email.toLowerCase() === input.email) throw new ServiceError("invalid_input", "You already own this page. Enter the new owner's email address.");
  const blocked = await handoverBlock(db, pageId);
  if (blocked) throw new ServiceError("invalid_input", blocked);
  assertRoom(people, invites, input.email);
  return sendInvite(env, pageId, ownerId, input.email, "owner", origin);
}

/** Takes back the owner's offer to hand the page over. */
export async function cancelHandover(db: Db, pageId: string) {
  await db
    .delete(pageInvites)
    .where(and(eq(pageInvites.pageId, pageId), eq(pageInvites.role, "owner")))
    .catch(needsTables);
}

/**
 * Stores an invite and emails its link (in DEV_MODE, returns the link instead), in one batch with what it replaces: any
 * other invite to the same address and, for a handover, any earlier offer. An invite to help never replaces an offer.
 */
async function sendInvite(env: Env, pageId: string, inviterId: string, email: string, role: "editor" | "admin" | "owner", origin: string): Promise<{ devLink?: string }> {
  // They couldn't sign in to accept it (auth/login.ts), so say so now.
  await assertNotThrowaway(email, THROWAWAY_INVITE);
  const db = getDb(env.DB);
  const page = await db.query.pages.findFirst({ columns: { handle: true, displayName: true }, where: eq(pages.id, pageId) });
  const inviter = await db.query.users.findFirst({ columns: { email: true }, where: eq(users.id, inviterId) });
  const token = randomToken();
  const replaced =
    role === "owner"
      ? and(eq(pageInvites.pageId, pageId), or(eq(pageInvites.email, email), eq(pageInvites.role, "owner")))
      : and(eq(pageInvites.pageId, pageId), eq(pageInvites.email, email), ne(pageInvites.role, "owner"));
  const now = Date.now();
  await db
    .batch([
      db.delete(pageInvites).where(replaced),
      db.insert(pageInvites).values({ id: newId(), pageId, email, role, tokenHash: await sha256Hex(token), invitedBy: inviterId, createdAt: now, expiresAt: now + INVITE_DAYS * 86_400_000 }),
    ])
    .catch(needsTables);
  const link = `${origin}/invite?t=${token}`;
  if (env.DEV_MODE === "1") return { devLink: link };
  const name = page?.displayName || page?.handle || "a page";
  const who = inviter?.email ?? "Someone";
  const footer = `The link works for ${INVITE_DAYS} days. If you weren't expecting this, ignore it.`;
  if (role === "owner") {
    const offer = `${who} wants to hand ${name} (${origin}/${page?.handle}) over to you on stomp.to. If you accept, you'll own the page with its stats, subscribers and messages. ${who} stays on as an admin, and can leave any time.`;
    await sendMail(env, {
      kind: "member-handover",
      from: "login",
      to: email,
      subject: `Take over ${name} on stomp.to`,
      text: `${offer}\n\nAccept: ${link}\n\n${footer}`,
      html: emailHtml({ title: `Take over ${name}?`, paragraphs: [`${offer} Sign in with this email address to accept.`], button: { label: "Accept the page", url: link }, footer }),
    });
    return {};
  }
  const what = role === "admin" ? "change its content, look and settings, and see its subscribers" : "change its content and look";
  await sendMail(env, {
    kind: "member-invite",
    from: "login",
    to: email,
    subject: `Help manage ${name} on stomp.to`,
    text: `${who} invited you to help manage ${name} (${origin}/${page?.handle}) on stomp.to. You'll be able to ${what}.\n\nAccept: ${link}\n\n${footer}`,
    html: emailHtml({
      title: `Help manage ${name}?`,
      paragraphs: [`${who} invited you to help manage ${name} on stomp.to. You'll be able to ${what}. Sign in with this email address to accept.`],
      button: { label: "Accept the invite", url: link },
      footer,
    }),
  });
  return {};
}

export type InviteView = { id: string; pageId: string; email: string; role: "editor" | "admin" | "owner"; invitedBy: string; pageName: string; handle: string };

/** What an invite link is for, without using it. */
export async function peekInvite(db: Db, token: string): Promise<InviteView | null> {
  if (!token || token.length > 200) return null;
  const rows = await orEmpty(
    async () =>
      db
        .select({
          id: pageInvites.id,
          pageId: pageInvites.pageId,
          email: pageInvites.email,
          role: pageInvites.role,
          invitedBy: pageInvites.invitedBy,
          expiresAt: pageInvites.expiresAt,
          handle: pages.handle,
          displayName: pages.displayName,
        })
        .from(pageInvites)
        .innerJoin(pages, eq(pages.id, pageInvites.pageId))
        .where(eq(pageInvites.tokenHash, await sha256Hex(token))),
    [],
  );
  const r = rows[0];
  if (!r || r.expiresAt < Date.now()) return null;
  return { id: r.id, pageId: r.pageId, email: r.email, role: r.role, invitedBy: r.invitedBy, pageName: r.displayName || r.handle, handle: r.handle };
}

/** Accepts an invite for the signed-in person, who must have signed in with the invited address. */
export async function acceptInvite(db: Db, userId: string, token: string): Promise<{ pageId: string; handle: string }> {
  const invite = await peekInvite(db, token);
  if (!invite) throw new ServiceError("invalid_token", "That invite has expired or was already used. Ask for a new one.");
  const user = await db.query.users.findFirst({ columns: { email: true }, where: eq(users.id, userId) });
  if (!user || user.email.toLowerCase() !== invite.email.toLowerCase()) throw new ServiceError("unauthorized", `This invite is for ${invite.email}. Sign in with that address to accept it.`);
  if (invite.role === "owner") return takeOver(db, userId, invite);
  const owner = await db.query.pages.findFirst({ columns: { userId: true }, where: eq(pages.id, invite.pageId) });
  if (owner?.userId !== userId) {
    await db
      .insert(pageMembers)
      .values({ pageId: invite.pageId, userId, role: invite.role, addedBy: userId, addedAt: Date.now() })
      .onConflictDoUpdate({ target: [pageMembers.pageId, pageMembers.userId], set: { role: invite.role } });
  }
  await db.delete(pageInvites).where(eq(pageInvites.id, invite.id));
  await logActivity(db, invite.pageId, userId, `joined as ${ROLE_NAMES[invite.role].toLowerCase()}`);
  return { pageId: invite.pageId, handle: invite.handle };
}

/**
 * A handover's last step, in one batch: the recipient becomes the owner, leaves the page's people if they were on it,
 * and the old owner joins them as an admin; every offer for the page goes, and so does an ended Pro plan (it holds
 * the old owner's Stripe customer, whose invoices and card the billing portal would show and a new Pro checkout would
 * reuse). Checked again first: the offer must come from the page's owner now, nothing may block it (handoverBlock),
 * and the recipient must have room for another page.
 *
 * Every statement after the first runs only while this offer is still there and the page is the recipient's, so an
 * accept that loses a race (the offer was replaced, or used a moment ago) changes nothing and says so. acceptInvite
 * calls it; tests also call it with an offer read before such a race.
 */
export async function takeOver(db: Db, userId: string, invite: InviteView): Promise<{ pageId: string; handle: string }> {
  const page = await db.query.pages.findFirst({ columns: { userId: true }, where: eq(pages.id, invite.pageId) });
  const done = { pageId: invite.pageId, handle: invite.handle };
  if (page?.userId === userId) {
    await db.delete(pageInvites).where(eq(pageInvites.id, invite.id));
    return done;
  }
  if (!page || page.userId !== invite.invitedBy) throw new ServiceError("invalid_token", "That offer is out of date. Ask the page's owner for a new one.");
  const blocked = await handoverBlock(db, invite.pageId);
  if (blocked) throw new ServiceError("invalid_input", blocked === HANDOVER_SALES ? blocked : "This page can't change hands while its payouts or Pro are set up. Ask its owner to turn them off first.");
  if ((await ownedPageCount(db, userId)) >= MAX_OWNED_PAGES) throw new ServiceError("limit_reached", `You already own ${MAX_OWNED_PAGES} pages, the most one account can have.`);
  const [p, previous, now] = [invite.pageId, page.userId, Date.now()];
  // Before migration 0008 there's no pro_plans table, so no plan to drop.
  const proTable = await orEmpty(async () => (await db.select({ pageId: proPlans.pageId }).from(proPlans).limit(1), true), false);
  const d1 = db.$client;
  const live = "EXISTS (SELECT 1 FROM page_invites WHERE id = ?)";
  const theirs = `EXISTS (SELECT 1 FROM pages WHERE id = ? AND user_id = ?) AND ${live}`;
  const guard = [p, userId, invite.id];
  let results: D1Result[];
  try {
    results = await d1.batch([
      d1.prepare(`UPDATE pages SET user_id = ? WHERE id = ? AND user_id = ? AND ${live}`).bind(userId, p, previous, invite.id),
      d1.prepare(`DELETE FROM page_members WHERE page_id = ? AND user_id = ? AND ${theirs}`).bind(p, userId, ...guard),
      d1
        .prepare(`INSERT INTO page_members (page_id, user_id, role, added_by, added_at) SELECT ?, ?, 'admin', ?, ? WHERE ${theirs} ON CONFLICT (page_id, user_id) DO UPDATE SET role = 'admin'`)
        .bind(p, previous, userId, now, ...guard),
      d1.prepare(`INSERT INTO page_activity (id, page_id, user_id, action, at) SELECT ?, ?, ?, 'took over as owner', ? WHERE ${theirs}`).bind(newId(), p, userId, now, ...guard),
      ...(proTable ? [d1.prepare(`DELETE FROM pro_plans WHERE page_id = ? AND status IN (${[...PRO_ENDED].map(() => "?").join(", ")}) AND ${theirs}`).bind(p, ...PRO_ENDED, ...guard)] : []),
      d1.prepare(`DELETE FROM page_invites WHERE page_id = ? AND role = 'owner' AND ${theirs}`).bind(p, ...guard),
    ]);
  } catch (e) {
    // Before migration 0009 an account owns one page at most.
    if (ownsOneOnly(e)) throw new ServiceError("not_ready", MORE_PAGES_SOON);
    throw e;
  }
  if (!results[0]!.meta.changes) {
    // Lost a race: fine if this person's own accept won it a moment ago, otherwise the offer is gone.
    const after = await db.query.pages.findFirst({ columns: { userId: true }, where: eq(pages.id, p) });
    if (after?.userId === userId) return done;
    throw new ServiceError("invalid_token", "That offer was just replaced or used. Ask the page's owner for a new one.");
  }
  return done;
}

/** The database still allows one page per account (pages.user_id is unique until migration 0009). */
export const ownsOneOnly = (e: unknown) => /UNIQUE constraint failed: pages\.user_id/i.test(`${String(e)} ${String((e as { cause?: unknown })?.cause ?? "")}`);

/** Cancels an invite to help. A handover is canceled with cancelHandover, by the owner. */
export async function revokeInvite(db: Db, pageId: string, inviteId: string) {
  await db
    .delete(pageInvites)
    .where(and(eq(pageInvites.id, inviteId), eq(pageInvites.pageId, pageId), ne(pageInvites.role, "owner")))
    .catch(needsTables);
}

/** Changes someone's role or removes them. The owner can't be changed; people can remove themselves. */
export async function changeMember(db: Db, pageId: string, actor: { userId: string; role: Role }, targetUserId: string, change: { role: "editor" | "admin" } | "remove") {
  const member = await orEmpty(() => db.query.pageMembers.findFirst({ where: and(eq(pageMembers.pageId, pageId), eq(pageMembers.userId, targetUserId)) }), undefined);
  if (!member) throw new ServiceError("not_found", "That person doesn't manage this page.");
  const self = actor.userId === targetUserId;
  if (!canAdmin(actor.role) && !(self && change === "remove")) throw new ServiceError("unauthorized", "Only the owner or an admin can change who manages this page.");
  if (change === "remove") await db.delete(pageMembers).where(and(eq(pageMembers.pageId, pageId), eq(pageMembers.userId, targetUserId)));
  else await db.update(pageMembers).set({ role: change.role }).where(and(eq(pageMembers.pageId, pageId), eq(pageMembers.userId, targetUserId)));
}

// --- Activity ------------------------------------------------------------------------------------

const KEEP_MS = 90 * 86_400_000;

export async function logActivity(db: Db, pageId: string, userId: string, action: string) {
  await orEmpty(async () => {
    await db.insert(pageActivity).values({ id: newId(), pageId, userId, action: action.slice(0, 120), at: Date.now() });
    // Now and then, drop entries past 90 days.
    if (Math.random() < 0.05) await db.delete(pageActivity).where(and(eq(pageActivity.pageId, pageId), lt(pageActivity.at, Date.now() - KEEP_MS)));
  }, undefined);
}

export async function recentActivity(db: Db, pageId: string, limit = 30): Promise<{ email: string; action: string; at: number }[]> {
  return orEmpty(
    () =>
      db
        .select({ email: users.email, action: pageActivity.action, at: pageActivity.at })
        .from(pageActivity)
        .innerJoin(users, eq(users.id, pageActivity.userId))
        .where(eq(pageActivity.pageId, pageId))
        .orderBy(desc(pageActivity.at))
        .limit(limit),
    [],
  );
}

/** A change in words, from the editor route that made it: "PATCH /blocks/:id" → "edited a block". */
export function describeChange(method: string, path: string): string {
  const p = path.replace(/^\/api\/page/, "");
  const table: [RegExp, string][] = [
    [/^\/blocks\/order/, "reordered blocks"],
    [/^\/blocks\/[^/]+\/(image|gallery)/, "changed a block's images"],
    [/^\/blocks\/[^/]+\/files/, "changed a product's files"],
    [/^\/blocks\/[^/]+$/, method === "DELETE" ? "deleted a block" : "edited a block"],
    [/^\/blocks$/, "added a block"],
    [/^\/socials/, "changed social icons"],
    [/^\/profile/, "edited the name or bio"],
    [/^\/(theme|badge|header|backdrop)/, "changed the design"],
    [/^\/avatar/, "changed the profile photo"],
    [/^\/(settings|share-image)/, "changed settings"],
    [/^\/kit/, "edited the media kit"],
    [/^\/visitors/, "changed sign-ups or messages"],
    [/^\/connections/, "changed newsletter connections"],
    [/^\/contacts\/tag/, "set the tag for new contacts"],
    [/^\/contacts\/scan/, "scanned a contact"],
    [/^\/contacts\/[^/]+$/, method === "DELETE" ? "deleted a contact" : "edited a contact"],
    [/^\/contacts$/, "added a contact"],
    [/^\/store\/connect/, "started Stripe setup"],
    [/^\/store\/disconnect/, "disconnected Stripe"],
    [/^\/store\/settings/, "changed the refund policy or sales tax"],
    [/^\/store\/discounts/, "changed discount codes"],
    [/^\/store\/pro\/checkout/, "started buying Pro"],
    [/^\/store\/pro\/portal/, "opened Pro's billing"],
    [/^\/store\/orders\/[^/]+\/resend/, "sent an order's email again"],
    [/^\/store\/orders\/[^/]+\/shipped/, "marked an order shipped"],
    [/^\/handover/, method === "DELETE" ? "canceled the handover" : "offered the page to a new owner"],
    [/^\/people|^\/invites/, "changed who manages the page"],
    [/^\/import/, "imported from Linktree"],
    [/^\/ai\/draft/, "built with AI"],
    [/^\/starter\/church/, "started a church page"],
  ];
  return table.find(([re]) => re.test(p))?.[1] ?? "made a change";
}
