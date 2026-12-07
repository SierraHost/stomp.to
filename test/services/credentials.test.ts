import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/worker/auth/crypto";
import { MCP_PASSKEY_REQUIRED, removePasskey } from "../../src/worker/auth/passkeys";
import { createSession } from "../../src/worker/auth/session";
import { newId } from "../../src/worker/db/client";
import { pageMembers, pageSecurity, passkeys } from "../../src/worker/db/schema";
import type { Env } from "../../src/worker/env";
import { createApiKey, revokeApiKey } from "../../src/worker/services/apiKeys";
import { type Credential, credentialFor, describeCredential, pageForCredential, reachablePages } from "../../src/worker/services/credentials";
import { changeMember, offerHandover, peekInvite, takeOver } from "../../src/worker/services/members";
import { createPage } from "../../src/worker/services/pages";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

/** A person (signed in with a passkey when asked) who owns two pages, A and B. */
async function person(opts: { passkey?: boolean } = {}) {
  const email = `${newId()}@example.com`;
  const userId = await makeUser(email);
  let passkeyId: string | undefined;
  if (opts.passkey) {
    passkeyId = newId();
    await db().insert(passkeys).values({ id: passkeyId, userId, publicKey: "test", name: "Test key", createdAt: Date.now() });
  }
  const sessionId = await sha256Hex(await createSession(env, userId, passkeyId ? { passkeyId } : {}));
  const a = await createPage(db(), userId, uniqueHandle("a"));
  const b = await createPage(db(), userId, uniqueHandle("b"));
  return { email, userId, sessionId, passkeyId, a, b, actor: { userId, sessionId } };
}

const keyFor = async (p: Awaited<ReturnType<typeof person>>, pages: string[] | "all", access: "read" | "write" = "write") =>
  credentialFor(env, (await createApiKey(env, p.actor, { name: "Zap", access, pages })).secret);
const refusal = (run: Promise<unknown>) => run.then(() => null, (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));
const requirePasskeys = (pageId: string) => db().insert(pageSecurity).values({ pageId, requirePasskey: true, changedBy: "test", changedAt: Date.now() });
const handles = (list: { handle: string }[]) => list.map((p) => p.handle).sort();

describe("which pages a key reaches", () => {
  it("is the key's own pages, or every page the person manages, those made later included", async () => {
    const p = await person();
    const one = (await keyFor(p, [p.a.id]))!;
    expect(handles(await reachablePages(env, one))).toEqual([p.a.handle]);
    const every = (await keyFor(p, "all"))!;
    const later = await createPage(db(), p.userId, uniqueHandle("c"));
    expect(handles(await reachablePages(env, every))).toEqual(handles([p.a, p.b, later]));
    expect(await pageForCredential(env, one, `@${p.a.handle}`)).toMatchObject({ pageId: p.a.id, role: "owner" });
    expect(await pageForCredential(env, one, p.a.id)).toMatchObject({ pageId: p.a.id });
    expect(await refusal(pageForCredential(env, one, p.b.handle))).toEqual({
      code: "unauthorized",
      message: `This key can't reach @${p.b.handle}. Make a key that includes it in Settings → API keys.`,
    });
    expect(await refusal(pageForCredential(env, one, "@nobodyhere"))).toEqual({ code: "not_found", message: "You don't manage that page." });
  });

  it("follows the person's access as it changes, with nothing cached", async () => {
    const owner = await person();
    const helper = await person();
    await db().insert(pageMembers).values({ pageId: owner.a.id, userId: helper.userId, role: "editor", addedBy: owner.userId, addedAt: Date.now() });
    const key = (await keyFor(helper, "all"))!;
    expect(await pageForCredential(env, key, owner.a.handle)).toMatchObject({ role: "editor" });
    await changeMember(db(), owner.a.id, { userId: owner.userId, role: "owner" }, helper.userId, "remove");
    expect(handles(await reachablePages(env, key))).toEqual(handles([helper.a, helper.b]));
    expect(await refusal(pageForCredential(env, key, `@${owner.a.handle}`))).toMatchObject({ code: "not_found" });
  });

  it("follows a handover: the old owner's key acts as the admin they become, and stops when they're removed", async () => {
    const from = await person();
    const to = await person();
    const key = (await keyFor(from, [from.a.id]))!;
    const { devLink } = await offerHandover(env, from.a.id, from.userId, { email: to.email }, ORIGIN);
    const invite = (await peekInvite(db(), new URL(devLink!).searchParams.get("t")!))!;
    await takeOver(env, to.userId, invite);
    expect(await pageForCredential(env, key, from.a.handle)).toMatchObject({ role: "admin" });
    await changeMember(db(), from.a.id, { userId: to.userId, role: "owner" }, from.userId, "remove");
    expect(await refusal(pageForCredential(env, key, from.a.handle))).toMatchObject({ code: "not_found" });
  });

  it("leaves out pages that require passkeys unless the key was made with one that's still saved", async () => {
    const plain = await person();
    const plainKey = (await keyFor(plain, "all"))!;
    await requirePasskeys(plain.b.id);
    expect((await reachablePages(env, plainKey)).find((p) => p.pageId === plain.b.id)).toMatchObject({ reachable: false, requiresPasskey: true });
    expect(await refusal(pageForCredential(env, plainKey, plain.b.handle))).toEqual({
      code: "passkey_required",
      message: `@${plain.b.handle} requires a passkey. Make a new key after signing in with a passkey.`,
    });

    const withPasskey = await person({ passkey: true });
    await requirePasskeys(withPasskey.b.id);
    const key = (await keyFor(withPasskey, [withPasskey.b.id]))!;
    expect(await reachablePages(env, key)).toMatchObject([{ pageId: withPasskey.b.id, reachable: true, requiresPasskey: true }]);
    expect(await pageForCredential(env, key, withPasskey.b.handle)).toMatchObject({ pageId: withPasskey.b.id });
    await removePasskey(db(), withPasskey.userId, withPasskey.passkeyId!, withPasskey.sessionId);
    expect(await reachablePages(env, key)).toMatchObject([{ reachable: false }]);
    expect(await refusal(pageForCredential(env, key, withPasskey.b.handle))).toMatchObject({ code: "passkey_required" });
  });

  it("is nothing once the key is revoked", async () => {
    const p = await person();
    const { key, secret } = await createApiKey(env, p.actor, { name: "Zap", access: "read", pages: "all" });
    expect(await credentialFor(env, secret)).not.toBeNull();
    await revokeApiKey(db(), p.userId, key.id);
    expect(await credentialFor(env, secret)).toBeNull();
  });
});

describe("OAuth tokens as credentials", () => {
  const summary = { id: "t1", userId: "u1", grantId: "g1", createdAt: 0, expiresAt: 0, audience: undefined, scope: ["page"], grant: { clientId: "c1", scope: ["page"], props: { userId: "u1", passkey: true, passkeyId: "pk1" } as Record<string, unknown> } };
  const withProvider = (unwrap: () => Promise<unknown>, lookup: () => Promise<unknown> = async () => ({ clientName: "Test AI" })) =>
    ({ ...env, OAUTH_PROVIDER: { unwrapToken: unwrap, lookupClient: lookup } }) as unknown as Env;

  it("read and write every page the person manages, as the app they approved", async () => {
    expect(await credentialFor(withProvider(async () => summary), "u1:g1:secret")).toEqual({
      kind: "oauth",
      id: "g1",
      userId: "u1",
      access: "write",
      pageIds: null,
      passkeyId: "pk1",
      name: null,
      clientId: "c1",
    });
    const noPasskey = { ...summary, grant: { ...summary.grant, props: { userId: "u1" } } };
    expect(await credentialFor(withProvider(async () => noPasskey), "u1:g1:secret")).toMatchObject({ passkeyId: null });
  });

  it("are nothing without a person, a live token or the provider", async () => {
    const noUser = { ...summary, grant: { ...summary.grant, props: {} } };
    expect(await credentialFor(withProvider(async () => noUser), "u1:g1:secret")).toBeNull();
    expect(await credentialFor(withProvider(async () => null), "u1:g1:secret")).toBeNull();
    expect(await credentialFor(withProvider(async () => Promise.reject(new Error("KV down"))), "u1:g1:secret")).toBeNull();
    expect(await credentialFor({ ...env, OAUTH_PROVIDER: undefined } as unknown as Env, "u1:g1:secret")).toBeNull();
    expect(await credentialFor(env, "")).toBeNull();
  });

  it("are named in page activity by the key's name or the app's", async () => {
    const key: Credential = { kind: "key", id: "k1", userId: "u1", access: "write", pageIds: null, passkeyId: null, name: "Zap", clientId: null };
    const app: Credential = { kind: "oauth", id: "g1", userId: "u1", access: "write", pageIds: null, passkeyId: null, name: null, clientId: "c1" };
    expect(await describeCredential(env, key)).toBe('API key "Zap"');
    expect(await describeCredential(withProvider(async () => summary), app)).toBe("Test AI");
    expect(await describeCredential(withProvider(async () => summary, async () => Promise.reject(new Error("gone"))), app)).toBe("an app");
  });

  it("are refused on pages that require passkeys with the AI apps' sentence", async () => {
    const p = await person();
    await requirePasskeys(p.a.id);
    const app: Credential = { kind: "oauth", id: "g1", userId: p.userId, access: "write", pageIds: null, passkeyId: null, name: null, clientId: "c1" };
    expect(await refusal(pageForCredential(env, app, p.a.handle))).toEqual({ code: "passkey_required", message: MCP_PASSKEY_REQUIRED });
  });
});
