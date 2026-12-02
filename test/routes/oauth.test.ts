import { describe, expect, it } from "vitest";
import { call, ORIGIN, signIn, uniqueHandle } from "../helpers";
import { connect, text } from "../mcp/helpers";

const REDIRECT = "https://client.example/callback";

async function registerClient() {
  const res = await call("/oauth/register", {
    method: "POST",
    json: { redirect_uris: [REDIRECT], client_name: "Test AI", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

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

async function pkce() {
  const verifier = "v".repeat(20) + crypto.randomUUID().replace(/-/g, "") + "x".repeat(20);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

function authorizeUrl(clientId: string, challenge: string) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st8",
    scope: "page",
  });
  return `/oauth/authorize?${q}`;
}

const cookiesFrom = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]!);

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
