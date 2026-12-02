import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { notifyFirstPasskey, notifyRequirePasskeyChanged } from "../../src/worker/auth/passkeyMail";
import { CHANGES_LOCKED, LAST_PASSKEY, PASSKEY_TOO_NEW, REMOVE_NEEDS_PASSKEY } from "../../src/worker/auth/passkeys";
import { buildOwnerMcpServer, MCP_PASSKEY_REQUIRED } from "../../src/worker/mcp/owner";
import { pageMembers, passkeys } from "../../src/worker/db/schema";
import { call, db, ORIGIN, signIn, uniqueHandle } from "../helpers";
import { addPasskey, passkeySignIn, softPasskey, type SoftPasskey } from "../fixtures/passkey";
import { fakeMailer, liveEnv } from "../mail";
import { connect, text } from "../mcp/helpers";

type Page = { id: string; handle: string };
type State = { ready: boolean; on: boolean; passkeySession: boolean; passkeyOldEnough: boolean; canTurnOff: boolean; missing: { email: string; role: string }[] };

/** Makes a passkey look a day old (turning "Require passkeys" on needs one at least 24 hours old). */
const ageDay = (pk: SoftPasskey) => db().update(passkeys).set({ createdAt: Date.now() - 25 * 3_600_000 }).where(eq(passkeys.id, pk.id));

const userIdOf = async (cookie: string) => ((await (await call("/api/me", { cookie })).json()) as { user: { id: string } }).user.id;

/** Someone signed in by email with a passkey (a day old unless `fresh`): their email session and passkey session. */
async function withPasskey(email = `p${crypto.randomUUID()}@example.com`, opts: { fresh?: boolean } = {}) {
  const emailSession = await signIn(email);
  const pk = await softPasskey();
  expect((await addPasskey(emailSession, pk)).status).toBe(200);
  if (!opts.fresh) await ageDay(pk);
  const { cookie: passkeySession } = await passkeySignIn(pk);
  return { email, emailSession, passkeySession, pk, userId: await userIdOf(emailSession) };
}

/** An owner with a page and a day-old passkey. */
async function ownerWithPasskey(opts: { fresh?: boolean } = {}) {
  const who = await withPasskey(undefined, opts);
  const page = (await (await call("/api/page", { method: "POST", cookie: who.emailSession, json: { handle: uniqueHandle("pk") } })).json()) as Page;
  return { ...who, page };
}

const requirePasskeys = (cookie: string, on: boolean) => call("/api/page/settings/passkeys", { method: "PUT", cookie, json: { on } });
const stateOf = async (cookie: string) => (await (await call("/api/page/settings/passkeys", { cookie })).json()) as State;
const addMember = (pageId: string, userId: string, role: "editor" | "admin") => db().insert(pageMembers).values({ pageId, userId, role, addedBy: "owner", addedAt: Date.now() });

async function mcpClient(userId: string, grant: { passkeyId?: string }) {
  const server = buildOwnerMcpServer(env, userId, ORIGIN, grant);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
  return client;
}

describe("Require passkeys for everyone who manages this page", () => {
  it("can only be turned on in a passkey sign-in, and then closes the editor to other sessions", async () => {
    const { emailSession, passkeySession, page } = await ownerWithPasskey();
    const early = await requirePasskeys(emailSession, true);
    expect(early.status).toBe(403);
    expect(((await early.json()) as { message: string }).message).toContain("Sign in with a passkey first");

    const on = await requirePasskeys(passkeySession, true);
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ on: true, passkeySession: true, passkeyOldEnough: true, canTurnOff: true, missing: [] });

    const refused = await call("/api/page", { cookie: emailSession });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "passkey_required", message: "This page requires a passkey. Sign in with a passkey to manage it." });
    expect((await call("/api/page/blocks", { method: "POST", cookie: emailSession, json: { type: "header", text: "Nope" } })).status).toBe(403);
    const me = (await (await call("/api/me", { cookie: emailSession })).json()) as { page: unknown; locked: { handle: string } | null; requirePasskey: boolean };
    expect(me).toMatchObject({ page: null, locked: { handle: page.handle }, requirePasskey: true });

    expect((await call("/api/page", { cookie: passkeySession })).status).toBe(200);
    const meOk = (await (await call("/api/me", { cookie: passkeySession })).json()) as { page: Page | null; locked: unknown };
    expect(meOk.page?.id).toBe(page.id);
    expect(meOk.locked).toBeNull();

    expect((await requirePasskeys(passkeySession, false)).status).toBe(200);
    expect((await call("/api/page", { cookie: emailSession })).status).toBe(200);
  });

  it("needs a passkey at least a day old to turn on", async () => {
    const { passkeySession } = await ownerWithPasskey({ fresh: true });
    expect(await stateOf(passkeySession)).toMatchObject({ passkeySession: true, passkeyOldEnough: false });
    const res = await requirePasskeys(passkeySession, true);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { message: string }).message).toBe(PASSKEY_TOO_NEW);
    expect((await stateOf(passkeySession)).on).toBe(false);
  });

  it("lets admins turn it on but only the owner turn it off; editors can't touch it", async () => {
    const { passkeySession: owner, page } = await ownerWithPasskey();
    const admin = await withPasskey();
    await addMember(page.id, admin.userId, "admin");
    const editor = await withPasskey();
    await addMember(page.id, editor.userId, "editor");
    for (const who of [admin, editor]) await call("/api/pages/active", { method: "POST", cookie: who.passkeySession, json: { pageId: page.id } });

    expect((await requirePasskeys(editor.passkeySession, true)).status).toBe(401);
    expect((await requirePasskeys(admin.passkeySession, true)).status).toBe(200);
    const off = await requirePasskeys(admin.passkeySession, false);
    expect(off.status).toBe(401);
    expect(((await off.json()) as { message: string }).message).toBe("Only the page's owner can turn this off.");
    expect((await stateOf(admin.passkeySession)).canTurnOff).toBe(false);
    expect((await requirePasskeys(owner, false)).status).toBe(200);
  });

  it("asks people who help manage the page for a passkey too, and shows who has none yet", async () => {
    const { passkeySession, page } = await ownerWithPasskey();
    const helperEmail = `helper${crypto.randomUUID()}@example.com`;
    const helper = await signIn(helperEmail);
    await addMember(page.id, await userIdOf(helper), "editor");
    await requirePasskeys(passkeySession, true);
    expect((await stateOf(passkeySession)).missing).toEqual([{ email: helperEmail, role: "editor" }]);

    expect((await call("/api/page", { cookie: helper })).status).toBe(403);
    // A first passkey can be added from any sign-in; it still takes a passkey sign-in to open the page.
    const pk = await softPasskey();
    expect((await addPasskey(helper, pk)).status).toBe(200);
    expect((await call("/api/page", { cookie: helper })).status).toBe(403);
    const { cookie: helperPasskey } = await passkeySignIn(pk);
    expect((await call("/api/page", { cookie: helperPasskey })).status).toBe(200);
    expect((await stateOf(passkeySession)).missing).toEqual([]);
  });

  it("keeps passkeys safe from an email sign-in: removing needs a passkey sign-in, and the last one stays", async () => {
    const { emailSession, passkeySession, pk } = await ownerWithPasskey();
    // Removing needs a passkey sign-in even with no page requiring passkeys.
    const byEmail = await call(`/api/account/passkeys/${encodeURIComponent(pk.id)}`, { method: "DELETE", cookie: emailSession });
    expect(byEmail.status).toBe(403);
    expect(((await byEmail.json()) as { message: string }).message).toBe(REMOVE_NEEDS_PASSKEY);

    await requirePasskeys(passkeySession, true);
    const another = await softPasskey();
    const add = await addPasskey(emailSession, another);
    expect(add.status).toBe(403);
    expect(((await add.json()) as { message: string }).message).toBe(CHANGES_LOCKED);
    expect(((await (await call("/api/account/passkeys", { cookie: emailSession })).json()) as { locked: boolean }).locked).toBe(true);

    const last = await call(`/api/account/passkeys/${encodeURIComponent(pk.id)}`, { method: "DELETE", cookie: passkeySession });
    expect(last.status).toBe(400);
    expect(((await last.json()) as { message: string }).message).toBe(LAST_PASSKEY);
    expect((await addPasskey(passkeySession, another)).status).toBe(200);
    expect((await call(`/api/account/passkeys/${encodeURIComponent(pk.id)}`, { method: "DELETE", cookie: passkeySession })).status).toBe(200);
  });

  it("lives in its own table: a settings save at the same moment can't drop it", async () => {
    const { passkeySession } = await ownerWithPasskey();
    await Promise.all([requirePasskeys(passkeySession, true), call("/api/page/settings", { method: "PATCH", cookie: passkeySession, json: { seoTitle: "Shop" } })]);
    await call("/api/page/settings", { method: "PATCH", cookie: passkeySession, json: { seoTitle: "Shop again" } });
    expect((await stateOf(passkeySession)).on).toBe(true);
  });

  it("refuses AI apps approved without a passkey, or with one that was removed, and lets in those approved with one", async () => {
    const { passkeySession, page, pk, userId } = await ownerWithPasskey();
    await requirePasskeys(passkeySession, true);

    const without = await mcpClient(userId, {});
    const refused = await without.callTool({ name: "get_my_page", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toBe(MCP_PASSKEY_REQUIRED);
    expect((await without.callTool({ name: "add_link", arguments: { title: "x", url: "https://example.com/" } })).isError).toBe(true);
    expect((await without.callTool({ name: "list_subscribers", arguments: {} })).isError).toBe(true);
    expect(text(await without.callTool({ name: "choose_page", arguments: {} }))).toContain(`@${page.handle}`);
    expect(text(await without.callTool({ name: "choose_page", arguments: {} }))).toContain("requires a passkey");

    const ok = await (await mcpClient(userId, { passkeyId: pk.id })).callTool({ name: "get_my_page", arguments: {} });
    expect(ok.isError).toBeFalsy();
    expect(text(ok)).toContain(page.handle);
    // Someone else's passkey id doesn't count.
    const theirs = await ownerWithPasskey();
    expect((await (await mcpClient(userId, { passkeyId: theirs.pk.id })).callTool({ name: "get_my_page", arguments: {} })).isError).toBe(true);

    expect((await addPasskey(passkeySession, await softPasskey())).status).toBe(200);
    expect((await call(`/api/account/passkeys/${encodeURIComponent(pk.id)}`, { method: "DELETE", cookie: passkeySession })).status).toBe(200);
    const removed = await (await mcpClient(userId, { passkeyId: pk.id })).callTool({ name: "get_my_page", arguments: {} });
    expect(removed.isError).toBe(true);
    expect(text(removed)).toBe(MCP_PASSKEY_REQUIRED);
  });

  it("keeps the private page's preview from sessions without a passkey", async () => {
    const { emailSession, passkeySession, page } = await ownerWithPasskey();
    await call("/api/page/blocks", { method: "POST", cookie: emailSession, json: { type: "link", title: "Family album", url: "https://album.example.com/" } });
    await call("/api/page/settings", { method: "PATCH", cookie: emailSession, json: { passcode: "sunflower" } });
    const browser = { "user-agent": "Mozilla/5.0 (iPhone)" };
    const preview = `/${page.handle}?preview=1`;
    expect(await (await call(preview, { headers: browser, cookie: emailSession })).text()).toContain("album.example.com");
    await requirePasskeys(passkeySession, true);
    const closed = await (await call(preview, { headers: browser, cookie: emailSession })).text();
    expect(closed).toContain("This page is private");
    expect(closed).not.toContain("album.example.com");
    expect(await (await call(preview, { headers: browser, cookie: passkeySession })).text()).toContain("album.example.com");
  });
});

describe("emails about passkeys on a page that requires them", () => {
  it("tells the owner and admins (not editors) when it's turned on or off", async () => {
    const { page, email: ownerEmail } = await ownerWithPasskey();
    const admin = await withPasskey();
    await addMember(page.id, admin.userId, "admin");
    const editor = await withPasskey();
    await addMember(page.id, editor.userId, "editor");
    const { sent, mailer } = fakeMailer();
    expect(await notifyRequirePasskeyChanged(liveEnv(mailer), page.id, ownerEmail, true, ORIGIN)).toBe(2);
    expect(sent.map((m) => m.to).sort()).toEqual([ownerEmail, admin.email].sort());
    expect(sent[0]!.subject).toBe(`"Require passkeys" was turned on for stomp.test/${page.handle}`);
    expect(sent[0]!.text).toContain(`${ownerEmail} turned on`);
  });

  it("tells the owner and admins when someone who manages it adds their first passkey", async () => {
    const { page, passkeySession, email: ownerEmail } = await ownerWithPasskey();
    await requirePasskeys(passkeySession, true);
    const helperEmail = `helper${crypto.randomUUID()}@example.com`;
    const helper = await signIn(helperEmail);
    const helperId = await userIdOf(helper);
    await addMember(page.id, helperId, "editor");
    await addPasskey(helper, await softPasskey());
    const { sent, mailer } = fakeMailer();
    expect(await notifyFirstPasskey(liveEnv(mailer), helperId, ORIGIN)).toBe(1);
    expect(sent[0]).toMatchObject({ to: ownerEmail, subject: `${helperEmail} added a passkey to manage stomp.test/${page.handle}` });
    // Nobody to tell when no page they manage requires passkeys.
    expect(await notifyFirstPasskey(liveEnv(fakeMailer().mailer), (await withPasskey()).userId, ORIGIN)).toBe(0);
  });
});

// --- The OAuth grant records the passkey consent happened with ---------------------------------------------

const REDIRECT = "https://client.example/callback";

async function connectApp(session: string) {
  const reg = await call("/oauth/register", { method: "POST", json: { redirect_uris: [REDIRECT], client_name: "Test AI", token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] } });
  const clientId = ((await reg.json()) as { client_id: string }).client_id;
  const verifier = "v".repeat(20) + crypto.randomUUID().replace(/-/g, "") + "x".repeat(20);
  const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s", scope: "page" });
  const consent = await call(`/oauth/authorize?${q}`, { cookie: session });
  const html = await consent.text();
  const consentHandle = html.match(/name="handle" value="([^"]+)"/)![1]!;
  const cookie = [session, ...consent.headers.getSetCookie().map((c) => c.split(";")[0]!)].join("; ");
  const approve = await call("/oauth/authorize", { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle: consentHandle, action: "approve" }).toString() });
  const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
  const token = await call("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }).toString(),
  });
  const { access_token } = (await token.json()) as { access_token: string };
  return { html, client: await connect(`${ORIGIN}/mcp`, { authorization: `Bearer ${access_token}` }) };
}

describe("AI apps on a page that requires passkeys", () => {
  it("work when approved in a passkey sign-in, and say to reconnect otherwise", async () => {
    const { emailSession, passkeySession, page, pk } = await ownerWithPasskey();
    await requirePasskeys(passkeySession, true);

    const viaEmail = await connectApp(emailSession);
    expect(viaEmail.html).toContain(`stomp.test/${page.handle} requires a passkey`);
    expect(viaEmail.html).toContain("/login?passkey=1&amp;next=");
    const refused = await viaEmail.client.callTool({ name: "get_my_page", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toBe(MCP_PASSKEY_REQUIRED);

    const viaPasskey = await connectApp(passkeySession);
    expect(viaPasskey.html).not.toContain("requires a passkey");
    const ok = await viaPasskey.client.callTool({ name: "add_link", arguments: { title: "From Claude", url: "https://example.com/" } });
    expect(ok.isError).toBeFalsy();
    expect(text(ok)).toContain("From Claude");

    // Removing the passkey it was approved with closes the page to it again.
    expect((await addPasskey(passkeySession, await softPasskey())).status).toBe(200);
    expect((await call(`/api/account/passkeys/${encodeURIComponent(pk.id)}`, { method: "DELETE", cookie: passkeySession })).status).toBe(200);
    expect(text(await viaPasskey.client.callTool({ name: "get_my_page", arguments: {} }))).toBe(MCP_PASSKEY_REQUIRED);
  });
});
