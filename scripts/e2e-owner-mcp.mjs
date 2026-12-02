// End-to-end check of the owner MCP over real HTTP: discovery, DCR, sign-in, consent, PKCE token, MCP tool calls.
// Usage: pnpm e2e [origin]   (default http://localhost:5173; the server must run with DEV_MODE=1)
import { createHash, randomBytes } from "node:crypto";

const ORIGIN = process.argv[2] ?? "http://localhost:5173";
const REDIRECT = "http://localhost:9999/callback";
const jar = new Map();
const step = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
  if (!ok) process.exit(1);
};
function keep(res) {
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    jar.set(pair.slice(0, i), pair.slice(i + 1));
  }
  return res;
}
const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
const req = (path, init = {}) =>
  fetch(ORIGIN + path, { redirect: "manual", ...init, headers: { cookie: cookie(), ...(init.headers ?? {}) } }).then(keep);

// 1. Discovery
const prm = await (await req("/.well-known/oauth-protected-resource")).json();
step("protected-resource metadata", prm.resource === `${ORIGIN}/mcp`, prm.resource);
const asm = await (await req("/.well-known/oauth-authorization-server")).json();
step("authorization-server metadata", !!asm.authorization_endpoint && !!asm.registration_endpoint, asm.token_endpoint);

// 2. Unauthenticated MCP call is refused with a pointer to the metadata
const anon = await req("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
step("unauthenticated /mcp -> 401", anon.status === 401, anon.headers.get("www-authenticate") ?? "");

// 3. Dynamic client registration
const reg = await (await req(new URL(asm.registration_endpoint).pathname, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "E2E Agent", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
})).json();
step("client registered", !!reg.client_id, reg.client_id);

// 4. Sign in as a fresh user (DEV_MODE returns the link)
const email = `e2e+${Date.now()}@example.com`;
const login = await (await req("/api/auth/request", {
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN },
  body: JSON.stringify({ email }),
})).json();
step("sign-in link issued", !!login.devLink);
const token = new URL(login.devLink).searchParams.get("token");
const confirm = await req(`/auth/verify?token=${token}`);
step("confirm page shown", confirm.status === 200 && (await confirm.text()).includes(email));
const verify = await req("/auth/verify", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, "sec-fetch-site": "same-origin" },
  body: new URLSearchParams({ token }),
});
step("signed in", verify.status === 302 && jar.has("stomp_session"), verify.headers.get("location"));

// 5. Authorize with PKCE
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(8).toString("hex");
const authUrl = new URL(asm.authorization_endpoint);
Object.entries({
  response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, scope: "page",
  state, code_challenge: challenge, code_challenge_method: "S256", resource: prm.resource,
}).forEach(([k, v]) => authUrl.searchParams.set(k, v));
const consent = await req(authUrl.pathname + authUrl.search);
const consentHtml = await consent.text();
step("consent page shown", consent.status === 200 && consentHtml.includes("E2E Agent"));
const handle = consentHtml.match(/name="handle" value="([^"]+)"/)?.[1];
step("consent handle present", !!handle);
const approve = await req("/oauth/authorize", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, "sec-fetch-site": "same-origin" },
  body: new URLSearchParams({ handle, action: "approve" }),
});
const back = new URL(approve.headers.get("location") ?? "http://x/");
step("approved, redirected with code", approve.status === 302 && back.searchParams.get("state") === state && !!back.searchParams.get("code"), back.origin + back.pathname);

// 6. Token exchange
const tok = await (await fetch(ORIGIN + new URL(asm.token_endpoint).pathname, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: REDIRECT,
    client_id: reg.client_id, code_verifier: verifier, resource: prm.resource,
  }),
})).json();
step("access token issued", !!tok.access_token, `expires_in=${tok.expires_in} refresh=${!!tok.refresh_token}`);

// 7. MCP over the token
let id = 0;
async function rpc(method, params) {
  const res = await fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}
const call = async (name, args = {}) => {
  const r = await rpc("tools/call", { name, arguments: args });
  return { isError: !!r.isError, text: r.content?.map((c) => c.text).join("\n") ?? "" };
};
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
step("MCP initialize", !!init.serverInfo, `${init.serverInfo.name} ${init.protocolVersion}`);
const tools = (await rpc("tools/list", {})).tools.map((t) => t.name);
step("tools/list", tools.length >= 14, tools.join(", "));

const myHandle = `e2e${Date.now().toString(36)}`;
const claimed = await call("claim_handle", { handle: myHandle });
step("claim_handle", !claimed.isError, myHandle);
step("update_profile", !(await call("update_profile", { displayName: "E2E Creator", bio: "Made entirely by an AI agent over MCP." })).isError);
step("add_social", !(await call("add_social", { url: "https://instagram.com/e2e" })).isError);
step("add_link", !(await call("add_link", { title: "My newsletter", url: "example.com/newsletter" })).isError);
step("add_header", !(await call("add_header", { text: "Watch" })).isError);
step("add_embed", !(await call("add_embed", { url: "https://youtu.be/dQw4w9WgXcQ" })).isError);
step("set_theme", !(await call("set_theme", { preset: "sunset" })).isError);
const stats = await call("get_stats", {});
step("get_stats", !stats.isError);
const mine = await call("get_my_page", {});
step("get_my_page reflects edits", mine.text.includes("My newsletter") && mine.text.includes("E2E Creator"));
const bad = await call("add_link", { title: "x", url: "javascript:alert(1)" });
step("rejects a javascript: url", bad.isError, bad.text.slice(0, 80));

// 8. The public surfaces see the same page
const pub = await fetch(`${ORIGIN}/${myHandle}`);
const pubHtml = await pub.text();
step("public page renders", pub.status === 200 && pubHtml.includes("E2E Creator") && pubHtml.includes("My newsletter"));
const pj = await (await fetch(`${ORIGIN}/${myHandle}/profile.json`)).json();
step("profile.json", pj.name === "E2E Creator" && pj.links.some((l) => l.title === "My newsletter"));
const llms = await (await fetch(`${ORIGIN}/${myHandle}/llms.txt`)).text();
step("llms.txt", llms.includes("My newsletter"));
const visitor = await fetch(`${ORIGIN}/${myHandle}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "find_link", arguments: { query: "newsletter" } } }),
});
const found = await visitor.json();
step("visitor MCP find_link", JSON.stringify(found).includes("example.com/newsletter"));

// 9. A revoked/invalid token is refused
const forged = await fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" });
step("invalid token -> 401", forged.status === 401);
console.log(`\nAll checks passed. Page: ${ORIGIN}/${myHandle}`);
