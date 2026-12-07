/**
 * API keys: a person's keys for the REST API (routes/v1/), made in Settings → API keys. A key acts as its person, read-only or
 * read and write, on the pages chosen when it was made or on every page they manage (now and later). The key is shown
 * once; only its SHA-256 is kept, so a database leak doesn't leak keys. Revoking deletes it. The passkey of the sign-in
 * that made it is kept, so the key reaches pages that require passkeys only while that passkey is saved (services/
 * credentials.ts checks it on every call).
 *
 * The tables come with a migration that can be applied after this code ships: until then reads say none and making a
 * key says it's almost ready.
 */
import { and, count, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { pageRequiresPasskey, sessionPasskey } from "../auth/passkeys";
import { missingTable, orEmpty, randomToken, sameString, sha256Hex } from "../auth/crypto";
import { type Db, getDb, newId } from "../db/client";
import { apiKeyPages, apiKeys, pages } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { later } from "../later";
import { assertTextAllowed } from "./guard";
import { accessiblePages } from "./members";

export const API_KEY_PREFIX = "stomp_sk_";
/** Keys one person can have at once. */
export const MAX_API_KEYS = 20;
const NAME_MAX = 60;
/** The prefix and 32 random bytes in base64url (43 characters). */
const KEY_LENGTH = API_KEY_PREFIX.length + 43;
/** How stale lastUsedAt may get before a call writes it again (one write an hour per key, not one a call). */
const LAST_USED_EVERY_MS = 3_600_000;

const NOT_READY = "API keys are almost ready. Try again in a little while.";

export const apiKeyInputSchema = z.object({
  name: z.string().trim().min(1, 'Name the key, like "Zapier" or "Sales sheet".').max(NAME_MAX, `Keep the name to ${NAME_MAX} characters.`),
  access: z.enum(["read", "write"], { error: 'Pick "read" or "write" access.' }),
  pages: z.union([z.literal("all"), z.array(z.string().max(64)).min(1, "Pick at least one page.").max(100, "Pick at most 100 pages, or every page.")], {
    error: 'Pick the pages it reaches: "all", or a list of page ids.',
  }),
});

/** A key as Settings shows it: never the key itself. */
export type ApiKeyView = {
  id: string;
  name: string;
  /** "stomp_sk_…AbCd": the key's last 4 characters. */
  hint: string;
  access: "read" | "write";
  pages: "all" | { id: string; handle: string }[];
  /** Made in a passkey sign-in, so it can reach pages that require passkeys while that passkey is saved. */
  passkey: boolean;
  createdAt: number;
  lastUsedAt: number | null;
};

/**
 * Who is calling the REST API and what they may do: an API key's, or an OAuth app's (services/credentials.ts). `id` is
 * the key's id or the OAuth grant's; `pageIds` null means every page the person manages, now and later.
 */
export type Credential = {
  kind: "key" | "oauth";
  id: string;
  userId: string;
  access: "read" | "write";
  pageIds: string[] | null;
  passkeyId: string | null;
  name: string | null;
  clientId: string | null;
};

/** True once the API keys' tables exist. */
export async function apiKeysReady(db: Db): Promise<boolean> {
  return orEmpty(async () => {
    await db.select({ id: apiKeys.id }).from(apiKeys).limit(1);
    return true;
  }, false);
}

/** A write to the new tables, saying "almost ready" instead of failing before their migration. */
async function ready<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (missingTable(e)) throw new ServiceError("not_ready", NOT_READY);
    throw e;
  }
}

const hintOf = (secret: string) => secret.slice(-4);

/** Each key's chosen pages, by key id (none for every-page keys). */
async function pagesOfKeys(db: Db, keyIds: string[]): Promise<Map<string, { id: string; handle: string }[]>> {
  const out = new Map<string, { id: string; handle: string }[]>();
  if (!keyIds.length) return out;
  const rows = await db
    .select({ keyId: apiKeyPages.keyId, id: pages.id, handle: pages.handle })
    .from(apiKeyPages)
    .innerJoin(pages, eq(pages.id, apiKeyPages.pageId))
    .where(inArray(apiKeyPages.keyId, keyIds));
  for (const r of rows) out.set(r.keyId, [...(out.get(r.keyId) ?? []), { id: r.id, handle: r.handle }]);
  return out;
}

type KeyRow = typeof apiKeys.$inferSelect;
const toView = (k: KeyRow, chosen: Map<string, { id: string; handle: string }[]>): ApiKeyView => ({
  id: k.id,
  name: k.name,
  hint: `${API_KEY_PREFIX}…${k.hint}`,
  access: k.access,
  pages: k.allPages ? "all" : (chosen.get(k.id) ?? []),
  passkey: !!k.passkeyId,
  createdAt: k.createdAt,
  lastUsedAt: k.lastUsedAt,
});

/** This person's keys, newest first. None before the migration. */
export async function listApiKeys(db: Db, userId: string): Promise<ApiKeyView[]> {
  return orEmpty(async () => {
    const rows = await db.select().from(apiKeys).where(eq(apiKeys.userId, userId));
    rows.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
    const chosen = await pagesOfKeys(
      db,
      rows.filter((r) => !r.allPages).map((r) => r.id),
    );
    return rows.map((r) => toView(r, chosen));
  }, []);
}

/**
 * Makes a key for the signed-in person (`actor`: who, and the session they're in). Its pages must be ones they manage;
 * one that requires passkeys needs this session to have been signed in with a passkey. The name shows in page activity,
 * so it's checked like other text. Returns the key once, with its view.
 */
export async function createApiKey(env: Env, actor: { userId: string; sessionId: string }, input: unknown): Promise<{ key: ApiKeyView; secret: string }> {
  const db = getDb(env.DB);
  const { name, access, pages: wanted } = apiKeyInputSchema.parse(input);
  const [managed, passkeyId] = await Promise.all([accessiblePages(db, actor.userId), sessionPasskey(db, actor.sessionId)]);
  const chosen = wanted === "all" ? [] : [...new Set(wanted)];
  for (const id of chosen) {
    if (managed.some((p) => p.pageId === id)) continue;
    const page = await db.query.pages.findFirst({ columns: { handle: true }, where: eq(pages.id, id) });
    throw new ServiceError("not_found", page ? `You don't manage @${page.handle}.` : "You don't manage that page.");
  }
  if (!passkeyId) {
    for (const id of chosen) {
      if (await pageRequiresPasskey(db, id)) {
        const handle = managed.find((p) => p.pageId === id)!.handle;
        throw new ServiceError("passkey_required", `@${handle} requires a passkey. Sign in with a passkey to make a key that reaches it.`);
      }
    }
  }
  // The cheap refusals first, so a key that can't be made never spends an AI check on its name.
  const [{ n } = { n: 0 }] = await ready(() => db.select({ n: count() }).from(apiKeys).where(eq(apiKeys.userId, actor.userId)));
  if (n >= MAX_API_KEYS) throw new ServiceError("limit_reached", `You can have up to ${MAX_API_KEYS} API keys. Revoke one to make another.`);
  await assertTextAllowed(chosen[0] ?? managed[0]?.pageId ?? "", name);

  const secret = API_KEY_PREFIX + randomToken(32);
  const row: KeyRow = {
    id: newId(),
    userId: actor.userId,
    name,
    hint: hintOf(secret),
    hash: await sha256Hex(secret),
    access,
    allPages: wanted === "all",
    passkeyId,
    createdAt: Date.now(),
    lastUsedAt: null,
  };
  await ready(async () => {
    const insertKey = db.insert(apiKeys).values(row);
    if (chosen.length) await db.batch([insertKey, db.insert(apiKeyPages).values(chosen.map((pageId) => ({ keyId: row.id, pageId })))]);
    else await insertKey;
  });
  const handles = new Map(managed.map((p) => [p.pageId, p.handle]));
  return { key: toView(row, new Map([[row.id, chosen.map((id) => ({ id, handle: handles.get(id)! }))]])), secret };
}

/** Deletes one of this person's keys: anything using it stops at once. */
export async function revokeApiKey(db: Db, userId: string, keyId: string): Promise<void> {
  const gone = await ready(() => db.delete(apiKeys).where(and(eq(apiKeys.id, keyId), eq(apiKeys.userId, userId))).returning({ id: apiKeys.id }));
  if (!gone.length) throw new ServiceError("not_found", "That key doesn't exist.");
}

/**
 * The credential an API key stands for, or null for anything that isn't a live key (revoked, mistyped, or before the
 * migration). Keys are found by their hash, so how long the lookup takes says nothing about the key; the stored hash is
 * still compared in constant time before it's trusted. Notes when the key was last used, at most once an hour.
 */
export async function credentialForKey(db: Db, secret: string): Promise<Credential | null> {
  if (secret.length !== KEY_LENGTH || !secret.startsWith(API_KEY_PREFIX)) return null;
  const hash = await sha256Hex(secret);
  const row = await orEmpty(() => db.query.apiKeys.findFirst({ where: eq(apiKeys.hash, hash) }), undefined);
  if (!row || !sameString(row.hash, hash)) return null;
  const pageIds = row.allPages ? null : (await db.select({ pageId: apiKeyPages.pageId }).from(apiKeyPages).where(eq(apiKeyPages.keyId, row.id))).map((r) => r.pageId);
  const now = Date.now();
  if (row.lastUsedAt === null || now - row.lastUsedAt > LAST_USED_EVERY_MS) {
    await later("Noting when an API key was used", () => db.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, row.id)));
  }
  return { kind: "key", id: row.id, userId: row.userId, access: row.access, pageIds, passkeyId: row.passkeyId, name: row.name, clientId: null };
}
