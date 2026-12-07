import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/worker/auth/crypto";
import { createSession } from "../../src/worker/auth/session";
import { newId } from "../../src/worker/db/client";
import { pageMembers, pageSecurity, passkeys } from "../../src/worker/db/schema";
import { createApiKey, credentialForKey, listApiKeys, MAX_API_KEYS, revokeApiKey } from "../../src/worker/services/apiKeys";
import { createPage } from "../../src/worker/services/pages";
import { db, makeUser, uniqueHandle } from "../helpers";

/** A person, their session (signed in with a passkey when asked) and a page they own. */
async function owner(opts: { passkey?: boolean } = {}) {
  const userId = await makeUser();
  let passkeyId: string | undefined;
  if (opts.passkey) {
    passkeyId = newId();
    await db().insert(passkeys).values({ id: passkeyId, userId, publicKey: "test", name: "Test key", createdAt: Date.now() });
  }
  const sessionId = await sha256Hex(await createSession(env, userId, passkeyId ? { passkeyId } : {}));
  const page = await createPage(db(), userId, uniqueHandle("key"));
  return { userId, sessionId, page, passkeyId, actor: { userId, sessionId } };
}

const requirePasskeys = (pageId: string) => db().insert(pageSecurity).values({ pageId, requirePasskey: true, changedBy: "test", changedAt: Date.now() });

describe("API keys", () => {
  it("are made once, as stomp_sk_ and 43 characters, and only their hash is kept", async () => {
    const o = await owner();
    const { key, secret } = await createApiKey(env, o.actor, { name: "Zap", access: "write", pages: [o.page.id] });
    expect(secret).toMatch(/^stomp_sk_[A-Za-z0-9_-]{43}$/);
    const row = await env.DB.prepare("SELECT * FROM api_keys WHERE id = ?").bind(key.id).first<Record<string, unknown>>();
    expect(row!.hash).toBe(await sha256Hex(secret));
    for (const value of Object.values(row!)) expect(String(value)).not.toContain(secret);
    expect(key).toEqual({
      id: key.id,
      name: "Zap",
      hint: `stomp_sk_…${secret.slice(-4)}`,
      access: "write",
      pages: [{ id: o.page.id, handle: o.page.handle }],
      passkey: false,
      createdAt: expect.any(Number),
      lastUsedAt: null,
    });
  });

  it("are listed by name and hint, never with the secret", async () => {
    const o = await owner();
    const { secret } = await createApiKey(env, o.actor, { name: "Sheet", access: "read", pages: "all" });
    const list = await listApiKeys(db(), o.userId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: "Sheet", hint: `stomp_sk_…${secret.slice(-4)}`, access: "read", pages: "all", passkey: false, lastUsedAt: null });
    expect(JSON.stringify(list)).not.toContain(secret);
  });

  it(`stop at ${MAX_API_KEYS} a person`, async () => {
    const o = await owner();
    for (let i = 0; i < MAX_API_KEYS; i++) await createApiKey(env, o.actor, { name: `Key ${i}`, access: "read", pages: "all" });
    await expect(createApiKey(env, o.actor, { name: "One more", access: "read", pages: "all" })).rejects.toMatchObject({
      code: "limit_reached",
      message: "You can have up to 20 API keys. Revoke one to make another.",
    });
    // Refused before its name is checked: no AI check is spent on a key that can't be made.
    await expect(createApiKey(env, o.actor, { name: "badword bot", access: "read", pages: "all" })).rejects.toMatchObject({ code: "limit_reached" });
  });

  it("reach only pages the person manages, and are named in plain words", async () => {
    const o = await owner();
    const other = await owner();
    await expect(createApiKey(env, o.actor, { name: "Zap", access: "write", pages: [other.page.id] })).rejects.toMatchObject({ code: "not_found", message: `You don't manage @${other.page.handle}.` });
    await expect(createApiKey(env, o.actor, { name: "Zap", access: "write", pages: ["nosuchpage"] })).rejects.toMatchObject({ code: "not_found", message: "You don't manage that page." });
    await expect(createApiKey(env, o.actor, { name: "badword bot", access: "write", pages: "all" })).rejects.toMatchObject({ code: "content_blocked" });
    await expect(createApiKey(env, o.actor, { name: "  ", access: "write", pages: "all" })).rejects.toMatchObject({ issues: [{ message: 'Name the key, like "Zapier" or "Sales sheet".' }] });
    await expect(createApiKey(env, o.actor, { name: "x".repeat(61), access: "write", pages: "all" })).rejects.toMatchObject({ issues: [{ message: "Keep the name to 60 characters." }] });
    await expect(createApiKey(env, o.actor, { name: "Zap", access: "write", pages: [] })).rejects.toMatchObject({ issues: [{ message: "Pick at least one page." }] });
  });

  it("reach a page that requires passkeys only when made in a passkey sign-in", async () => {
    const plain = await owner();
    await requirePasskeys(plain.page.id);
    await expect(createApiKey(env, plain.actor, { name: "Zap", access: "write", pages: [plain.page.id] })).rejects.toMatchObject({
      code: "passkey_required",
      message: `@${plain.page.handle} requires a passkey. Sign in with a passkey to make a key that reaches it.`,
    });
    const withPasskey = await owner({ passkey: true });
    await requirePasskeys(withPasskey.page.id);
    const { key } = await createApiKey(env, withPasskey.actor, { name: "Zap", access: "write", pages: [withPasskey.page.id] });
    expect(key.passkey).toBe(true);
    const row = await env.DB.prepare("SELECT passkey_id FROM api_keys WHERE id = ?").bind(key.id).first<{ passkey_id: string }>();
    expect(row!.passkey_id).toBe(withPasskey.passkeyId);
  });

  it("let a helper make a key for a page they help with", async () => {
    const o = await owner();
    const helper = await owner();
    await db().insert(pageMembers).values({ pageId: o.page.id, userId: helper.userId, role: "editor", addedBy: o.userId, addedAt: Date.now() });
    const { key } = await createApiKey(env, helper.actor, { name: "Helper", access: "write", pages: [o.page.id] });
    expect(key.pages).toEqual([{ id: o.page.id, handle: o.page.handle }]);
  });
});

describe("a key as a credential", () => {
  it("is the key's person, access and pages, until it's revoked", async () => {
    const o = await owner();
    const { key, secret } = await createApiKey(env, o.actor, { name: "Zap", access: "write", pages: [o.page.id] });
    expect(await credentialForKey(db(), secret)).toEqual({ kind: "key", id: key.id, userId: o.userId, access: "write", pageIds: [o.page.id], passkeyId: null, name: "Zap", clientId: null });
    const last = secret.at(-1) === "A" ? "B" : "A";
    expect(await credentialForKey(db(), secret.slice(0, -1) + last)).toBeNull();
    expect(await credentialForKey(db(), "stomp_sk_short")).toBeNull();
    expect(await credentialForKey(db(), "not a key")).toBeNull();
    await revokeApiKey(db(), o.userId, key.id);
    expect(await credentialForKey(db(), secret)).toBeNull();
    expect(await listApiKeys(db(), o.userId)).toEqual([]);
  });

  it("reaches every page for an every-page key, and notes when it was used", async () => {
    const o = await owner();
    const { key, secret } = await createApiKey(env, o.actor, { name: "All", access: "read", pages: "all" });
    expect(await credentialForKey(db(), secret)).toMatchObject({ access: "read", pageIds: null });
    const used = (await listApiKeys(db(), o.userId)).find((k) => k.id === key.id)!;
    expect(used.lastUsedAt).toEqual(expect.any(Number));
  });

  it("can't be revoked by someone else", async () => {
    const o = await owner();
    const other = await owner();
    const { key, secret } = await createApiKey(env, o.actor, { name: "Zap", access: "write", pages: "all" });
    await expect(revokeApiKey(db(), other.userId, key.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await credentialForKey(db(), secret)).not.toBeNull();
  });
});
