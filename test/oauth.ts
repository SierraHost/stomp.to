import { expect } from "vitest";
import { call } from "./helpers";

/**
 * The OAuth flow an AI app (or Zapier) goes through, for tests: register, ask for consent, approve, swap the code for a
 * token. Everything runs through the real Worker.
 */
export const REDIRECT = "https://client.example/callback";

/** Registers an app (dynamic client registration) and returns its client id. */
export async function registerClient(name = "Test AI"): Promise<string> {
  const res = await call("/oauth/register", {
    method: "POST",
    json: { redirect_uris: [REDIRECT], client_name: name, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** A PKCE verifier and its S256 challenge. */
export async function pkce() {
  const verifier = "v".repeat(20) + crypto.randomUUID().replace(/-/g, "") + "x".repeat(20);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

export function authorizeUrl(clientId: string, challenge: string) {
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

export const cookiesFrom = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]!);

/** The tokens an app called `name` gets once the person signed in with `session` approves it, and its client id. */
export async function oauthTokens(session: string, name = "Test AI"): Promise<{ clientId: string; access_token: string; refresh_token: string }> {
  const clientId = await registerClient(name);
  const { verifier, challenge } = await pkce();
  const consent = await call(authorizeUrl(clientId, challenge), { cookie: session });
  expect(consent.status).toBe(200);
  const consentHandle = (await consent.text()).match(/name="handle" value="([^"]+)"/)![1]!;
  const approve = await call("/oauth/authorize", {
    method: "POST",
    cookie: [session, ...cookiesFrom(consent)].join("; "),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle: consentHandle, action: "approve" }).toString(),
  });
  expect(approve.status).toBe(302);
  const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
  const token = await call("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }).toString(),
  });
  expect(token.status).toBe(200);
  return { clientId, ...((await token.json()) as { access_token: string; refresh_token: string }) };
}

/** An access token for the person signed in with `session`, from an app called `name` they approved. */
export async function oauthToken(session: string, name = "Test AI"): Promise<string> {
  return (await oauthTokens(session, name)).access_token;
}
