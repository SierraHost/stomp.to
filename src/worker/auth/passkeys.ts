/**
 * Passkeys (WebAuthn), with @simplewebauthn/server (it runs in workerd: test/routes/passkeys.test.ts drives it with a
 * software authenticator).
 *
 * - The relying party is the request's own host: stomp.to in production, the test or dev host elsewhere.
 * - Passkeys are discoverable ("resident") and need user verification: Face ID, Touch ID or the device's screen lock.
 * - Each ceremony's challenge is kept here for 5 minutes and used once (deleted as it's read).
 * - A session signed in with a passkey is marked in passkey_sessions; "Require passkeys" on a page asks for that.
 * - Everything is in migration 0010's tables. Until it runs, reads are empty and changes say passkeys are almost ready.
 */
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { and, asc, eq, gt, inArray, lt, ne } from "drizzle-orm";
import { type Db, newId } from "../db/client";
import { pageMembers, pages, pageSecurity, passkeyChallenges, passkeySessions, passkeys, sessions } from "../db/schema";
import { ServiceError } from "../errors";
import { type AccessiblePage, accessiblePages, listPeople, type Role } from "../services/members";
import { staffAccountsOf } from "../services/staff";
import { missingTable, orEmpty } from "./crypto";

const CHALLENGE_MS = 5 * 60_000;
const TIMEOUT_MS = 120_000;
export const MAX_PASSKEYS = 20;
/** ES256 (every platform passkey) and RS256 (some Windows Hello and security keys). */
const ALGORITHMS = [-7, -257];

export const NOT_READY = "Passkeys are almost ready. Try again in a little while.";
const TOO_SLOW = "That took too long. Try again.";
const FAILED = "That passkey didn't work. Try again, or sign in with your email.";
const UNKNOWN = "That passkey isn't saved on stomp.to. Sign in with your email, then add it again in Settings → Account.";
/** Why adding a passkey needs a passkey sign-in (see passkeyChangesLocked). */
export const CHANGES_LOCKED = "A page you manage requires passkeys, so adding one needs a passkey sign-in first.";

export type RelyingParty = { id: string; origin: string };

/** The relying party for a request: its own host and origin. */
export function relyingParty(requestUrl: string): RelyingParty {
  const url = new URL(requestUrl);
  return { id: url.hostname, origin: url.origin };
}

const needsTables = (e: unknown): never => {
  if (missingTable(e)) throw new ServiceError("not_ready", NOT_READY);
  throw e;
};

/** False until migration 0010 has added the passkey tables. */
export async function passkeysReady(db: Db): Promise<boolean> {
  return orEmpty(async () => (await db.select({ id: passkeys.id }).from(passkeys).limit(1), true), false);
}

export type PasskeyView = { id: string; name: string; createdAt: number; lastUsedAt: number | null };

/** A person's passkeys, oldest first. */
export async function listPasskeys(db: Db, userId: string): Promise<PasskeyView[]> {
  return orEmpty(
    () =>
      db
        .select({ id: passkeys.id, name: passkeys.name, createdAt: passkeys.createdAt, lastUsedAt: passkeys.lastUsedAt })
        .from(passkeys)
        .where(eq(passkeys.userId, userId))
        .orderBy(asc(passkeys.createdAt)),
    [],
  );
}

export const countPasskeys = async (db: Db, userId: string) => (await listPasskeys(db, userId)).length;

/** The passkey this session was signed in with, or null. */
export async function sessionPasskey(db: Db, sessionId: string | null | undefined): Promise<string | null> {
  if (!sessionId) return null;
  return orEmpty(async () => (await db.query.passkeySessions.findFirst({ columns: { passkeyId: true }, where: eq(passkeySessions.sessionId, sessionId) }))?.passkeyId ?? null, null);
}

/** True when this session was signed in with a passkey. */
export const isPasskeySession = async (db: Db, sessionId: string | null | undefined) => (await sessionPasskey(db, sessionId)) !== null;

/** True while this person still has this passkey (an AI app approved with a removed passkey loses what it gave). */
export async function passkeyStillSaved(db: Db, userId: string, passkeyId: string | undefined): Promise<boolean> {
  if (!passkeyId) return false;
  return orEmpty(async () => !!(await db.query.passkeys.findFirst({ columns: { id: true }, where: and(eq(passkeys.id, passkeyId), eq(passkeys.userId, userId)) })), false);
}

/** How old the passkey of the sign-in that turns on "Require passkeys" must be. */
export const PASSKEY_AGE_MS = 24 * 60 * 60_000;
export const PASSKEY_TOO_NEW = "For safety, a new passkey can turn this on after 24 hours.";
export const REMOVE_NEEDS_PASSKEY = "Removing a passkey needs a passkey sign-in first.";
export const LAST_PASSKEY = "A page you manage requires passkeys, so this is the one you need. Add another passkey first, or turn off Require passkeys.";

/**
 * What an AI app, or an OAuth app on the REST API, is told on a page that requires passkeys when it was approved without
 * one (or its passkey was removed since).
 */
export const MCP_PASSKEY_REQUIRED = "This page requires a passkey. Reconnect after signing in to stomp.to with a passkey.";

/** True when "Require passkeys for everyone who manages this page" is on. No row, or no table yet, means off. */
export async function pageRequiresPasskey(db: Db, pageId: string): Promise<boolean> {
  return orEmpty(async () => (await db.query.pageSecurity.findFirst({ columns: { requirePasskey: true }, where: eq(pageSecurity.pageId, pageId) }))?.requirePasskey === true, false);
}

/**
 * The ids of the pages this person owns or helps manage that require passkeys. It needs no list of their pages
 * first, so it can be read alongside accessiblePages. Like pageRequiresPasskey, a table that doesn't exist yet
 * reads as none: owned and shared pages are separate reads for that reason.
 */
export async function passkeyPageIds(db: Db, userId: string, links?: { accountId: string }[]): Promise<Set<string>> {
  const on = eq(pageSecurity.requirePasskey, true);
  // Agency staff reach their accounts' pages too, and a page that requires passkeys requires one from them. `links`:
  // the person's staff links, when the caller has already read them.
  const people = [userId, ...(links ?? (await staffAccountsOf(db, userId))).map((a) => a.accountId)];
  const out = new Set<string>();
  for (let i = 0; i < people.length; i += 90) {
    const ids = people.slice(i, i + 90);
    const [owned, shared] = await Promise.all([
      orEmpty(() => db.select({ pageId: pageSecurity.pageId }).from(pageSecurity).innerJoin(pages, eq(pages.id, pageSecurity.pageId)).where(and(on, inArray(pages.userId, ids))), []),
      orEmpty(() => db.select({ pageId: pageSecurity.pageId }).from(pageSecurity).innerJoin(pageMembers, eq(pageMembers.pageId, pageSecurity.pageId)).where(and(on, inArray(pageMembers.userId, ids))), []),
    ]);
    for (const r of [...owned, ...shared]) out.add(r.pageId);
  }
  return out;
}

/** The pages this person manages that require passkeys. */
export async function passkeyPages(db: Db, userId: string): Promise<AccessiblePage[]> {
  const [list, ids] = await Promise.all([accessiblePages(db, userId), passkeyPageIds(db, userId)]);
  return list.filter((p) => ids.has(p.pageId));
}

/**
 * True when this person has a passkey and manages a page that requires passkeys. Then only a passkey sign-in can add a
 * passkey: otherwise someone who got into their email could add one of their own. (Someone with no passkey yet can
 * always add a first one; the page's owner and admins are told.)
 */
export async function passkeyChangesLocked(db: Db, userId: string): Promise<boolean> {
  if ((await countPasskeys(db, userId)) === 0) return false;
  return (await passkeyPages(db, userId)).length > 0;
}

/**
 * Removing a passkey always needs a passkey sign-in, so someone who got into the email can't remove the real owner's
 * passkeys. And while a page they manage requires passkeys, the last one stays.
 */
export async function assertCanRemovePasskey(db: Db, userId: string, sessionId: string): Promise<void> {
  if (!(await isPasskeySession(db, sessionId))) throw new ServiceError("passkey_required", REMOVE_NEEDS_PASSKEY);
  if ((await countPasskeys(db, userId)) <= 1 && (await passkeyPages(db, userId)).length > 0) throw new ServiceError("invalid_input", LAST_PASSKEY);
}

/** "Require passkeys" as its screen shows it to the page's owner and admins. */
export type RequirePasskeyState = {
  ready: boolean;
  on: boolean;
  /** This session was signed in with a passkey. */
  passkeySession: boolean;
  /** ...and that passkey is at least 24 hours old (what turning it on needs). */
  passkeyOldEnough: boolean;
  /** Only the owner turns it off. */
  canTurnOff: boolean;
  /** People who manage the page and have no passkey yet. */
  missing: { email: string; role: Role }[];
};

export async function requirePasskeyState(db: Db, pageId: string, actor: { sessionId: string; role: Role }, now = Date.now()): Promise<RequirePasskeyState> {
  const ready = await passkeysReady(db);
  const passkeyId = ready ? await sessionPasskey(db, actor.sessionId) : null;
  const used = passkeyId ? await db.query.passkeys.findFirst({ columns: { createdAt: true }, where: eq(passkeys.id, passkeyId) }) : undefined;
  const { people } = await listPeople(db, pageId);
  const withPasskeys = new Set(
    ready && people.length
      ? (await db.selectDistinct({ userId: passkeys.userId }).from(passkeys).where(inArray(passkeys.userId, people.map((p) => p.userId)))).map((r) => r.userId)
      : [],
  );
  return {
    ready,
    on: await pageRequiresPasskey(db, pageId),
    passkeySession: !!passkeyId,
    passkeyOldEnough: !!used && now - used.createdAt >= PASSKEY_AGE_MS,
    canTurnOff: actor.role === "owner",
    missing: people.filter((p) => !withPasskeys.has(p.userId)).map((p) => ({ email: p.email, role: p.role })),
  };
}

/**
 * Turns "Require passkeys for everyone who manages this page" on or off, in a passkey sign-in. Turning it on needs a
 * passkey at least 24 hours old (so someone who just got into an email can't lock the real owner out); turning it off
 * is for the owner. Returns true when it changed.
 */
export async function setRequirePasskey(db: Db, pageId: string, on: boolean, actor: { userId: string; sessionId: string; role: Role }, now = Date.now()): Promise<boolean> {
  if (!(await passkeysReady(db))) throw new ServiceError("not_ready", NOT_READY);
  const passkeyId = await sessionPasskey(db, actor.sessionId);
  if (!passkeyId) throw new ServiceError("passkey_required", "Sign in with a passkey first, so you can't lock yourself out.");
  if (on) {
    const used = await db.query.passkeys.findFirst({ columns: { createdAt: true }, where: eq(passkeys.id, passkeyId) });
    if (!used || now - used.createdAt < PASSKEY_AGE_MS) throw new ServiceError("passkey_required", PASSKEY_TOO_NEW);
  } else if (actor.role !== "owner") throw new ServiceError("unauthorized", "Only the page's owner can turn this off.");
  if ((await pageRequiresPasskey(db, pageId)) === on) return false;
  await db
    .insert(pageSecurity)
    .values({ pageId, requirePasskey: on, changedBy: actor.userId, changedAt: now })
    .onConflictDoUpdate({ target: pageSecurity.pageId, set: { requirePasskey: on, changedBy: actor.userId, changedAt: now } })
    .catch(needsTables);
  return true;
}

async function saveChallenge(db: Db, purpose: "register" | "login", challenge: string, userId: string | null): Promise<string> {
  const id = newId();
  await db
    .insert(passkeyChallenges)
    .values({ id, challenge, purpose, userId, expiresAt: Date.now() + CHALLENGE_MS })
    .catch(needsTables);
  return id;
}

/** The challenge, deleted as it's read, so it works once. Null when it's unknown, expired or someone else's. */
async function takeChallenge(db: Db, id: string, purpose: "register" | "login", userId: string | null): Promise<string | null> {
  const owner = userId === null ? undefined : eq(passkeyChallenges.userId, userId);
  const [row] = await db
    .delete(passkeyChallenges)
    .where(and(eq(passkeyChallenges.id, id), eq(passkeyChallenges.purpose, purpose), gt(passkeyChallenges.expiresAt, Date.now()), owner))
    .returning({ challenge: passkeyChallenges.challenge })
    .catch(needsTables);
  return row?.challenge ?? null;
}

const userHandle = (userId: string) => isoBase64URL.fromBuffer(new TextEncoder().encode(userId));

/** What the browser needs to make a passkey for this person. */
export async function registrationOptions(db: Db, rp: RelyingParty, user: { id: string; email: string }): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
  const existing = await db
    .select({ id: passkeys.id, transports: passkeys.transports })
    .from(passkeys)
    .where(eq(passkeys.userId, user.id))
    .catch(needsTables);
  if (existing.length >= MAX_PASSKEYS) throw new ServiceError("limit_reached", `You can have up to ${MAX_PASSKEYS} passkeys. Remove one first.`);
  const options = await generateRegistrationOptions({
    rpName: "stomp.to",
    rpID: rp.id,
    userName: user.email,
    userDisplayName: user.email,
    userID: new TextEncoder().encode(user.id),
    attestationType: "none",
    // A passkey already saved for this person isn't made twice on the same device.
    excludeCredentials: existing.map((p) => ({ id: p.id, transports: transportsOf(p.transports) })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    supportedAlgorithmIDs: ALGORITHMS,
    timeout: TIMEOUT_MS,
  });
  return { challengeId: await saveChallenge(db, "register", options.challenge, user.id), options };
}

const transportsOf = (json: string | null): string[] | undefined => {
  try {
    const list = JSON.parse(json ?? "null") as unknown;
    return Array.isArray(list) ? list.filter((t): t is string => typeof t === "string") : undefined;
  } catch {
    return undefined;
  }
};

/** Checks the browser's new passkey and saves it. Returns the person's passkeys. */
export async function finishRegistration(db: Db, rp: RelyingParty, userId: string, input: { challengeId: string; response: RegistrationResponseJSON }, userAgent = ""): Promise<{ passkeys: PasskeyView[]; added: string }> {
  const challenge = await takeChallenge(db, input.challengeId, "register", userId);
  if (!challenge) throw new ServiceError("invalid_input", TOO_SLOW);
  let info;
  try {
    const result = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    });
    if (!result.verified) throw new Error("not verified");
    info = result.registrationInfo;
  } catch {
    throw new ServiceError("invalid_input", FAILED);
  }
  const { credential, aaguid } = info;
  const saved = await db
    .insert(passkeys)
    .values({
      id: credential.id,
      userId,
      publicKey: isoBase64URL.fromBuffer(credential.publicKey),
      counter: credential.counter,
      transports: JSON.stringify(credential.transports ?? []),
      name: passkeyName(aaguid, userAgent),
      createdAt: Date.now(),
    })
    .onConflictDoNothing()
    .returning({ id: passkeys.id });
  if (!saved.length) throw new ServiceError("invalid_input", "That passkey is already saved.");
  return { passkeys: await listPasskeys(db, userId), added: credential.id };
}

/** What the browser needs to sign in with a passkey: any of this site's passkeys, or only `allow`'s. */
export async function authenticationOptions(db: Db, rp: RelyingParty, allow: string[] = []): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
  const options = await generateAuthenticationOptions({
    rpID: rp.id,
    userVerification: "required",
    timeout: TIMEOUT_MS,
    allowCredentials: allow.slice(0, MAX_PASSKEYS).map((id) => ({ id })),
  });
  return { challengeId: await saveChallenge(db, "login", options.challenge, null), options };
}

/**
 * Checks a passkey sign-in. The signature counter must go up for passkeys that count (a lower one means a cloned
 * authenticator); synced passkeys always send 0. Returns whose passkey it is.
 */
export async function finishAuthentication(db: Db, rp: RelyingParty, input: { challengeId: string; response: AuthenticationResponseJSON }): Promise<{ userId: string; passkeyId: string }> {
  const challenge = await takeChallenge(db, input.challengeId, "login", null);
  if (!challenge) throw new ServiceError("invalid_input", TOO_SLOW);
  const row = await db.query.passkeys.findFirst({ where: eq(passkeys.id, input.response.id) }).catch(needsTables);
  if (!row) throw new ServiceError("unknown_passkey", UNKNOWN);
  // The passkey says whose it is (the user handle); it must be the person it was saved for.
  const handle = input.response.response.userHandle;
  if (handle && handle !== userHandle(row.userId)) throw new ServiceError("invalid_input", FAILED);
  let newCounter: number;
  try {
    const result = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      credential: { id: row.id, publicKey: isoBase64URL.toBuffer(row.publicKey), counter: row.counter, transports: transportsOf(row.transports) },
      requireUserVerification: true,
    });
    if (!result.verified) throw new Error("not verified");
    newCounter = result.authenticationInfo.newCounter;
  } catch {
    throw new ServiceError("invalid_input", FAILED);
  }
  // Only if the counter still goes up (or the passkey doesn't count): of two sign-ins racing with one count, one wins.
  const counted = await db
    .update(passkeys)
    .set({ counter: newCounter, lastUsedAt: Date.now() })
    .where(and(eq(passkeys.id, row.id), newCounter === 0 ? undefined : lt(passkeys.counter, newCounter)))
    .returning({ id: passkeys.id });
  if (!counted.length) throw new ServiceError("invalid_input", FAILED);
  return { userId: row.userId, passkeyId: row.id };
}

/**
 * Removes one of this person's passkeys. Other sessions that signed in with it are signed out; this one stays signed in
 * but no longer counts as a passkey sign-in if it used that passkey.
 */
export async function removePasskey(db: Db, userId: string, id: string, currentSessionId: string): Promise<{ passkeys: PasskeyView[]; removed: string }> {
  const row = await db.query.passkeys.findFirst({ columns: { id: true, name: true }, where: and(eq(passkeys.id, id), eq(passkeys.userId, userId)) }).catch(needsTables);
  if (!row) throw new ServiceError("not_found", "That passkey isn't saved on your account.");
  const signedIn = await db
    .select({ sessionId: passkeySessions.sessionId })
    .from(passkeySessions)
    .where(and(eq(passkeySessions.passkeyId, id), ne(passkeySessions.sessionId, currentSessionId)));
  const ids = signedIn.map((s) => s.sessionId);
  await db.batch([db.delete(sessions).where(inArray(sessions.id, ids.length ? ids : [""])), db.delete(passkeys).where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))]);
  return { passkeys: await listPasskeys(db, userId), removed: row.name };
}

// --- Names -------------------------------------------------------------------------------------------

/** Password managers that say who they are (their AAGUID). Apple's iCloud Keychain usually sends zeros instead. */
const PROVIDERS: Record<string, string> = {
  "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": "Google Password Manager",
  "adce0002-35bc-c60a-648b-0b25f1f05503": "Chrome on Mac",
  "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": "iCloud Keychain",
  "dd4ec289-e01d-41c9-bb89-70fa845d4bf2": "iCloud Keychain",
  "08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
  "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": "Windows Hello",
  "6028b017-b1d4-4c02-b4b3-afcdafc96bb2": "Windows Hello",
  "bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
  "d548826e-79b4-db40-a3d8-11116f7e8349": "Bitwarden",
  "531126d6-e717-415c-9320-3d9aa6981239": "Dashlane",
  "53414d53-554e-4700-0000-000000000000": "Samsung Pass",
  "50726f74-6f6e-5061-7373-50726f746f6e": "Proton Pass",
};

/** The device a browser runs on, from its user agent. */
function deviceName(userAgent: string): string {
  if (/iPhone/.test(userAgent)) return "iPhone";
  if (/iPad/.test(userAgent)) return "iPad";
  if (/Android/.test(userAgent)) return "Android phone";
  if (/CrOS/.test(userAgent)) return "Chromebook";
  if (/Macintosh|Mac OS X/.test(userAgent)) return "Mac";
  if (/Windows/.test(userAgent)) return "Windows PC";
  if (/Linux/.test(userAgent)) return "Linux computer";
  return "Passkey";
}

/** What Account calls a passkey: its password manager when it says, else the device it was made on. */
export const passkeyName = (aaguid: string, userAgent: string) => PROVIDERS[aaguid.toLowerCase()] ?? deviceName(userAgent);
