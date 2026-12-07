import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { pruneRevokedGrants, recordRevokedGrants, REVOKED_KEEP_MS } from "../../src/worker/services/revokedGrants";
import { call, db, ORIGIN, signIn, uniqueHandle } from "../helpers";
import { connect, text } from "../mcp/helpers";
import { authorizeUrl, cookiesFrom, oauthTokens, pkce, REDIRECT, registerClient } from "../oauth";

describe("AI app registration", () => {
  it("is open, but limited to 10 a minute from one address", async () => {
    const register = () =>
      call("/oauth/register", {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.77" },
        json: { redirect_uris: [REDIRECT], client_name: "Busy AI", token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] },
      });
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await register()).status);
    expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
    const last = await register();
    expect(last.status).toBe(429);
    expect(last.headers.get("retry-after")).toBe("60");
  });
});

describe("OAuth for the owner MCP", () => {
  it("publishes authorization server metadata", async () => {
    const res = await call("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ registration_endpoint: `${ORIGIN}/oauth/register`, authorization_endpoint: `${ORIGIN}/oauth/authorize` });
  });

  it("publishes resource metadata at the /mcp path and at the root for older clients", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const res = await call(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    }
  });

  it("rejects /mcp without a token", async () => {
    expect((await call("/mcp", { method: "POST", json: {} })).status).toBe(401);
  });

  describe("lazy sign-in", () => {
    const MCP_HEADERS = { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
    const rpc = (method: string, params: object = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params });
    const INIT = rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "scanner", version: "1" } });

    it("answers initialize and tools/list without a token", async () => {
      const init = await call("/mcp", { method: "POST", json: INIT, headers: MCP_HEADERS });
      expect(init.status).toBe(200);
      // What an AI app sees before sign-in, icons included (MCP 2025-11-25 Implementation.icons and websiteUrl).
      expect(await init.json()).toMatchObject({
        result: { serverInfo: { name: "stomp.to", websiteUrl: ORIGIN, icons: expect.arrayContaining([{ src: `${ORIGIN}/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] }]) } },
      });
      const list = await call("/mcp", { method: "POST", json: rpc("tools/list", {}, 2), headers: MCP_HEADERS });
      expect(list.status).toBe(200);
      const { result } = (await list.json()) as { result: { tools: { name: string }[] } };
      expect(result.tools.map((t) => t.name)).toContain("get_my_page");
      expect(result.tools.length).toBeGreaterThanOrEqual(12);
    });

    it("lets a standard client connect and list tools signed out", async () => {
      const client = await connect(`${ORIGIN}/mcp`);
      expect((await client.listTools()).tools.length).toBeGreaterThanOrEqual(12);
    });

    it("answers a signed-out tool call with a 401 challenge that starts sign-in", async () => {
      for (const json of [rpc("tools/call", { name: "get_my_page", arguments: {} }), [rpc("tools/list"), rpc("tools/call", { name: "get_my_page", arguments: {} }, 2)]]) {
        const res = await call("/mcp", { method: "POST", json, headers: MCP_HEADERS });
        expect(res.status).toBe(401);
        const challenge = res.headers.get("www-authenticate") ?? "";
        expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
        expect(challenge).toContain('scope="page"');
      }
    });

    it("still rejects an invalid token, even for tools/list", async () => {
      const res = await call("/mcp", { method: "POST", json: rpc("tools/list"), headers: { ...MCP_HEADERS, authorization: "Bearer nope" } });
      expect(res.status).toBe(401);
    });
  });

  it("sends signed-out users to login and back", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const url = authorizeUrl(clientId, challenge);
    const res = await call(url);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/login?next=${encodeURIComponent(url)}`);
  });

  it("names every page the AI app will be able to edit", async () => {
    const session = await signIn();
    const handles = [uniqueHandle("one"), uniqueHandle("two")];
    for (const handle of handles) await call("/api/page", { method: "POST", cookie: session, json: { handle } });
    const { challenge } = await pkce();
    const html = await (await call(authorizeUrl(await registerClient(), challenge), { cookie: session })).text();
    expect(html).toContain("manage your stomp.to pages?");
    expect(html).toContain(`stomp.test/${handles[0]} and stomp.test/${handles[1]}`);
  });

  it("runs the full flow: consent, code, token, then MCP edits the page", async () => {
    const session = await signIn();
    const handle = uniqueHandle("oauth");
    await call("/api/page", { method: "POST", cookie: session, json: { handle } });
    const clientId = await registerClient();
    const { verifier, challenge } = await pkce();

    const consent = await call(authorizeUrl(clientId, challenge), { cookie: session });
    expect(consent.status).toBe(200);
    const html = await consent.text();
    expect(html).toContain("Test AI");
    expect(html).toContain(`stomp.test/${handle}`);
    const consentHandle = html.match(/name="handle" value="([^"]+)"/)![1]!;
    const cookie = [session, ...cookiesFrom(consent)].join("; ");

    const approve = await call("/oauth/authorize", {
      method: "POST",
      cookie,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: consentHandle, action: "approve" }).toString(),
    });
    expect(approve.status).toBe(302);
    const redirect = new URL(approve.headers.get("location")!);
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
    expect(redirect.searchParams.get("state")).toBe("st8");
    const code = redirect.searchParams.get("code")!;

    const token = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }).toString(),
    });
    expect(token.status).toBe(200);
    const { access_token } = (await token.json()) as { access_token: string };

    const client = await connect(`${ORIGIN}/mcp`, { authorization: `Bearer ${access_token}` });
    const res = await client.callTool({ name: "add_link", arguments: { title: "From Claude", url: "https://example.com/" } });
    expect(text(res)).toContain("From Claude");
    const pub = await call(`/${handle}/profile.json`);
    expect(((await pub.json()) as { links: { title: string }[] }).links[0]!.title).toBe("From Claude");
  });

  it("deny returns access_denied to the client", async () => {
    const session = await signIn();
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const consent = await call(authorizeUrl(clientId, challenge), { cookie: session });
    const html = await consent.text();
    const consentHandle = html.match(/name="handle" value="([^"]+)"/)![1]!;
    const deny = await call("/oauth/authorize", {
      method: "POST",
      cookie: [session, ...cookiesFrom(consent)].join("; "),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: consentHandle, action: "deny" }).toString(),
    });
    expect(deny.status).toBe(302);
    expect(new URL(deny.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  });
});

describe("how long a connection lasts", () => {
  const DAY = 86_400;
  /** The grant behind a refresh token (userId:grantId:secret), as the provider keeps it. */
  const grantOf = async (refreshToken: string) => {
    const [userId, grantId] = refreshToken.split(":");
    return (await env.OAUTH_KV.get(`grant:${userId}:${grantId}`, "json")) as { expiresAt?: number } | null;
  };

  it("keeps an app connected for 30 days after it last refreshed, not 30 days after it was approved", async () => {
    const session = await signIn();
    const { clientId, refresh_token } = await oauthTokens(session);
    const approvedAt = Math.floor(Date.now() / 1000);
    expect((await grantOf(refresh_token))?.expiresAt).toBeGreaterThanOrEqual(approvedAt + 30 * DAY - 5);

    const later = Date.now() + 20 * DAY * 1000;
    vi.useFakeTimers({ now: later, toFake: ["Date"] });
    try {
      const res = await call("/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token, client_id: clientId }).toString(),
      });
      expect(res.status).toBe(200);
      const fresh = (await res.json()) as { access_token: string; refresh_token: string };
      const expiresAt = (await grantOf(fresh.refresh_token))?.expiresAt ?? 0;
      expect(expiresAt).toBeGreaterThanOrEqual(Math.floor(later / 1000) + 30 * DAY - 5);
      expect(expiresAt).toBeLessThanOrEqual(Math.floor(later / 1000) + 30 * DAY + 5);
      const me = await call("/api/v1/me", { headers: { authorization: `Bearer ${fresh.access_token}` } });
      expect(me.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a disconnected app", () => {
  const DAY_MS = 86_400_000;
  const refresh = (clientId: string, refresh_token: string) =>
    call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token, client_id: clientId }).toString(),
    });

  it("can't refresh, even while the provider still holds its grant, and not after 31 days either", async () => {
    const session = await signIn();
    const { clientId, refresh_token } = await oauthTokens(session);
    const [userId, grantId] = refresh_token.split(":") as [string, string];
    // Disconnect writes the row first; here the provider's copy of the grant lags behind and is still there.
    const revokedAt = Date.now();
    await recordRevokedGrants(db(), userId, [grantId], revokedAt);
    expect(await env.OAUTH_KV.get(`grant:${userId}:${grantId}`)).not.toBeNull();

    const refused = await refresh(clientId, refresh_token);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_grant" });

    // The daily job 31 days on: the row outlasts anything the grant could still do, so the refresh stays refused.
    expect(REVOKED_KEEP_MS).toBeGreaterThan(31 * DAY_MS);
    await pruneRevokedGrants(db(), revokedAt + 31 * DAY_MS, env.OAUTH_KV);
    expect((await refresh(clientId, refresh_token)).status).toBe(400);
    // Past that, the row stays as long as the provider still holds the grant…
    expect(await pruneRevokedGrants(db(), revokedAt + REVOKED_KEEP_MS + DAY_MS, env.OAUTH_KV)).toMatchObject({ kept: 1 });
    expect((await refresh(clientId, refresh_token)).status).toBe(400);
    // …and goes once it doesn't.
    await env.OAUTH_KV.delete(`grant:${userId}:${grantId}`);
    expect(await pruneRevokedGrants(db(), revokedAt + REVOKED_KEEP_MS + DAY_MS, env.OAUTH_KV)).toMatchObject({ removed: 1 });
  });

  it("can't swap a code it got before being disconnected", async () => {
    const session = await signIn();
    const clientId = await registerClient();
    const { verifier, challenge } = await pkce();
    const consent = await call(authorizeUrl(clientId, challenge), { cookie: session });
    const consentHandle = (await consent.text()).match(/name="handle" value="([^"]+)"/)![1]!;
    const approve = await call("/oauth/authorize", {
      method: "POST",
      cookie: [session, ...cookiesFrom(consent)].join("; "),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: consentHandle, action: "approve" }).toString(),
    });
    const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
    const [userId, grantId] = code.split(":") as [string, string];
    await recordRevokedGrants(db(), userId, [grantId]);
    const res = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }).toString(),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
  });
});
