import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { randomToken, sha256Hex } from "../auth/crypto";
import { AGENCY_ALMOST_READY, platformBilling } from "../billing";
import { type Db, getDb, newId } from "../db/client";
import { agencyInvites, agencyStaff, users } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { emailHtml, sendMail } from "./mail";
import { agencyForSale, limitsFor } from "./plans";
import { assertNotThrowaway, THROWAWAY_INVITE } from "./throwaway";
import { linkOrigin } from "../origin";

/**
 * Agency staff: people an account lets help run every page it runs (its client pages), with the account's role on
 * each as an admin at most. The account itself (its own login) invites them by email, and removes them; they can
 * leave. Access is worked out live from agency_staff (members.ts, accessiblePages), never copied onto pages, so a
 * removal takes effect everywhere at once. Staff are never a page's people and never count as its helpers. How many an
 * account may have is its plan's `staff` (none on free and Pro). Before migration 0016 there are none, and adding
 * one says Agency is almost ready.
 */
const INVITE_DAYS = 7;

const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));
async function orEmpty<T>(run: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (missingTable(e)) return empty;
    throw e;
  }
}
const needsTables = (e: unknown): never => {
  if (missingTable(e)) throw new ServiceError("not_ready", AGENCY_ALMOST_READY);
  throw e;
};

/** Whether migration 0016 has made Agency's tables (agency_staff is one). */
export async function staffReady(db: Db): Promise<boolean> {
  try {
    await db.select({ accountId: agencyStaff.accountId }).from(agencyStaff).limit(1);
    return true;
  } catch (e) {
    if (missingTable(e)) return false;
    throw e;
  }
}

/** The accounts this person is staff for, oldest link first. */
export async function staffAccountsOf(db: Db, userId: string): Promise<{ accountId: string; email: string; since: number }[]> {
  return orEmpty(
    () =>
      db
        .select({ accountId: agencyStaff.accountId, email: users.email, since: agencyStaff.addedAt })
        .from(agencyStaff)
        .innerJoin(users, eq(users.id, agencyStaff.accountId))
        .where(eq(agencyStaff.staffUserId, userId))
        .orderBy(asc(agencyStaff.addedAt), asc(agencyStaff.accountId)),
    [],
  );
}

/** The staff of any of these accounts, with the account each comes through (for a page's People). */
export async function staffOfAccounts(db: Db, accountIds: string[]): Promise<{ accountId: string; staffUserId: string; email: string }[]> {
  const ids = [...new Set(accountIds)];
  if (!ids.length) return [];
  const out: { accountId: string; staffUserId: string; email: string }[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    out.push(
      ...(await orEmpty(
        () =>
          db
            .select({ accountId: agencyStaff.accountId, staffUserId: agencyStaff.staffUserId, email: users.email })
            .from(agencyStaff)
            .innerJoin(users, eq(users.id, agencyStaff.staffUserId))
            .where(inArray(agencyStaff.accountId, ids.slice(i, i + 90))),
        [],
      )),
    );
  }
  return out;
}

export type StaffList = { staff: { userId: string; email: string; since: number }[]; invites: { id: string; email: string; expiresAt: number }[] };

/** The account's staff and its pending staff invites. */
export async function listStaff(db: Db, accountId: string): Promise<StaffList> {
  const [staff, invites] = await Promise.all([
    orEmpty(
      () =>
        db
          .select({ userId: agencyStaff.staffUserId, email: users.email, since: agencyStaff.addedAt })
          .from(agencyStaff)
          .innerJoin(users, eq(users.id, agencyStaff.staffUserId))
          .where(eq(agencyStaff.accountId, accountId))
          .orderBy(asc(agencyStaff.addedAt)),
      [],
    ),
    orEmpty(
      () =>
        db
          .select({ id: agencyInvites.id, email: agencyInvites.email, expiresAt: agencyInvites.expiresAt })
          .from(agencyInvites)
          .where(and(eq(agencyInvites.accountId, accountId), gt(agencyInvites.expiresAt, Date.now())))
          .orderBy(asc(agencyInvites.createdAt)),
      [],
    ),
  ]);
  return { staff, invites };
}

/** How many staff the account may have now: its plan's number (Agency's while it's on, else the free plan's). */
export async function staffLimit(env: Env, accountId: string): Promise<number> {
  return limitsFor(env, (await platformBilling(env).isAgency(accountId)) ? "agency" : "free").staff;
}

/** What adding staff past the account's number says. */
function staffFull(env: Env, limit: number): string {
  if (limit === 0) return agencyForSale(env) ? "Staff come with Agency." : "This account can't add staff.";
  return `An Agency account can have up to ${limit.toLocaleString("en-US")} staff.`;
}

/**
 * Invites someone by email to the account's staff. Refused for the account itself, someone already on it, a throwaway
 * address, and past the account's number (staff and pending invites together; a new invite to the same address
 * replaces the old one). In DEV_MODE, returns the link instead of emailing it.
 */
export async function inviteStaff(env: Env, accountId: string, rawEmail: string, origin: string): Promise<{ devLink?: string }> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const db = getDb(env.DB);
  if (!(await staffReady(db))) throw new ServiceError("not_ready", AGENCY_ALMOST_READY);
  const email = rawEmail.trim().toLowerCase();
  const account = await db.query.users.findFirst({ columns: { email: true }, where: eq(users.id, accountId) });
  if (!account) throw new ServiceError("unauthorized");
  if (account.email.toLowerCase() === email) throw new ServiceError("invalid_input", "You can't add yourself as staff.");
  const limit = await staffLimit(env, accountId);
  const { staff, invites } = await listStaff(db, accountId);
  if (staff.some((s) => s.email.toLowerCase() === email)) throw new ServiceError("invalid_input", "That person is already on your staff.");
  if (staff.length + invites.filter((i) => i.email.toLowerCase() !== email).length >= limit) throw new ServiceError("limit_reached", staffFull(env, limit));
  await assertNotThrowaway(email, THROWAWAY_INVITE);
  const token = randomToken();
  const now = Date.now();
  await db
    .batch([
      db.delete(agencyInvites).where(and(eq(agencyInvites.accountId, accountId), eq(agencyInvites.email, email))),
      db.insert(agencyInvites).values({ id: newId(), accountId, email, tokenHash: await sha256Hex(token), createdAt: now, expiresAt: now + INVITE_DAYS * 86_400_000 }),
    ])
    .catch(needsTables);
  const link = `${origin}/invite?t=${token}`;
  if (env.DEV_MODE === "1") return { devLink: link };
  const who = account.email;
  const body = `${who} invited you to help run their pages on stomp.to. You'll have their role on every page they run, as an admin at most. They can remove you at any time.`;
  const footer = `The link works for ${INVITE_DAYS} days. If you weren't expecting this, ignore it.`;
  await sendMail(env, {
    kind: "agency-staff-invite",
    from: "login",
    to: email,
    subject: `Join ${who}'s team on stomp.to`,
    text: `${body}\n\nAccept: ${link}\n\n${footer}`,
    html: emailHtml({ title: `Join ${who}'s team?`, paragraphs: [`${body} Sign in with this email address to accept.`], button: { label: "Join the team", url: link }, footer }),
  });
  return {};
}

export type StaffInviteView = { id: string; accountId: string; accountEmail: string; email: string };

/** What a staff invite link is for, without using it; null when it's unknown or has expired. */
export async function peekStaffInvite(db: Db, token: string): Promise<StaffInviteView | null> {
  if (!token || token.length > 200) return null;
  const hash = await sha256Hex(token);
  const rows = await orEmpty(
    () =>
      db
        .select({ id: agencyInvites.id, accountId: agencyInvites.accountId, email: agencyInvites.email, expiresAt: agencyInvites.expiresAt, accountEmail: users.email })
        .from(agencyInvites)
        .innerJoin(users, eq(users.id, agencyInvites.accountId))
        .where(eq(agencyInvites.tokenHash, hash)),
    [],
  );
  const r = rows[0];
  if (!r || r.expiresAt < Date.now()) return null;
  return { id: r.id, accountId: r.accountId, accountEmail: r.accountEmail, email: r.email };
}

/**
 * Accepts a staff invite for the signed-in person, who must have signed in with the invited address. The account's
 * number is checked again (its Agency may have ended since).
 */
export async function acceptStaffInvite(env: Env, userId: string, token: string): Promise<{ accountId: string }> {
  const db = getDb(env.DB);
  const invite = await peekStaffInvite(db, token);
  if (!invite) throw new ServiceError("invalid_token", "That invite has expired or was already used. Ask for a new one.");
  const user = await db.query.users.findFirst({ columns: { email: true }, where: eq(users.id, userId) });
  if (!user || user.email.toLowerCase() !== invite.email.toLowerCase()) throw new ServiceError("unauthorized", `This invite is for ${invite.email}. Sign in with that address to accept it.`);
  if (userId === invite.accountId) throw new ServiceError("invalid_input", "You can't add yourself as staff.");
  const { staff } = await listStaff(db, invite.accountId);
  if (!staff.some((s) => s.userId === userId)) {
    const limit = await staffLimit(env, invite.accountId);
    if (staff.length >= limit) throw new ServiceError("limit_reached", staffFull(env, limit));
  }
  await db
    .batch([
      db.insert(agencyStaff).values({ accountId: invite.accountId, staffUserId: userId, addedAt: Date.now() }).onConflictDoNothing(),
      db.delete(agencyInvites).where(eq(agencyInvites.id, invite.id)),
    ])
    .catch(needsTables);
  return { accountId: invite.accountId };
}

/** The account removes someone from its staff: they lose every client page at once. */
export async function removeStaff(db: Db, accountId: string, staffUserId: string): Promise<void> {
  await db
    .delete(agencyStaff)
    .where(and(eq(agencyStaff.accountId, accountId), eq(agencyStaff.staffUserId, staffUserId)))
    .catch(needsTables);
}

/** The account takes back a pending staff invite. */
export async function revokeStaffInvite(db: Db, accountId: string, inviteId: string): Promise<void> {
  await db
    .delete(agencyInvites)
    .where(and(eq(agencyInvites.accountId, accountId), eq(agencyInvites.id, inviteId)))
    .catch(needsTables);
}

/** A staff member leaves an account's staff. */
export async function leaveAgency(db: Db, staffUserId: string, accountId: string): Promise<void> {
  await db
    .delete(agencyStaff)
    .where(and(eq(agencyStaff.accountId, accountId), eq(agencyStaff.staffUserId, staffUserId)))
    .catch(needsTables);
}
