/**
 * A fake Google for "Continue with Google": its token endpoint and its published keys (JWKS), with an RSA key made by
 * WebCrypto. The token endpoint checks what a real one would (code, client secret, redirect URI, PKCE verifier) and
 * answers with an ID token for the nonce the sign-in started with.
 */
import { env } from "cloudflare:test";
import { GOOGLE_JWKS_URL, GOOGLE_TOKEN_URL, setGoogleFetcher } from "../../src/worker/auth/google";

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const json64 = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));

async function rsaKey() {
  return (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
}

async function sign(privateKey: CryptoKey, kid: string, claims: object): Promise<string> {
  const head = `${json64({ alg: "RS256", kid, typ: "JWT" })}.${json64(claims)}`;
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(head)));
  return `${head}.${b64url(sig)}`;
}

export type GoogleAccount = { sub: string; email: string; email_verified?: boolean; hd?: string };
export type FakeGoogle = {
  /** The code the next callback carries; the token endpoint answers it with an ID token for `account`. */
  code: string;
  /** Changes the ID token before it's signed (to break it). */
  tamper?: (claims: Record<string, unknown>) => Record<string, unknown>;
  /** Sign with a key Google never published, under the published key's id. */
  forge?: boolean;
  tokenRequests: URLSearchParams[];
};

/** Installs a fake Google for `account`. The nonce comes from the authorization URL the sign-in made (`start`). */
export async function fakeGoogle(account: GoogleAccount): Promise<FakeGoogle & { start: (authorizeUrl: string) => void }> {
  const published = await rsaKey();
  const impostor = await rsaKey();
  const kid = `kid-${crypto.randomUUID()}`;
  const jwk = (await crypto.subtle.exportKey("jwk", published.publicKey)) as JsonWebKey;
  let nonce = "";
  let challenge = "";
  const fake: FakeGoogle & { start: (authorizeUrl: string) => void } = {
    code: `code-${crypto.randomUUID()}`,
    tokenRequests: [],
    start(authorizeUrl) {
      const q = new URL(authorizeUrl).searchParams;
      nonce = q.get("nonce")!;
      challenge = q.get("code_challenge")!;
    },
  };
  setGoogleFetcher(async (url, init) => {
    if (url === GOOGLE_JWKS_URL) return Response.json({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] }, { headers: { "cache-control": "public, max-age=3600" } });
    if (url !== GOOGLE_TOKEN_URL) return new Response("unknown", { status: 404 });
    const form = new URLSearchParams(String(init?.body ?? ""));
    fake.tokenRequests.push(form);
    const verifierHash = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(form.get("code_verifier") ?? ""))));
    const good =
      form.get("code") === fake.code &&
      form.get("client_id") === env.GOOGLE_CLIENT_ID &&
      form.get("client_secret") === env.GOOGLE_CLIENT_SECRET &&
      form.get("grant_type") === "authorization_code" &&
      form.get("redirect_uri") === "https://stomp.test/auth/google/callback" &&
      verifierHash === challenge;
    if (!good) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const now = Math.floor(Date.now() / 1000);
    let claims: Record<string, unknown> = { iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, azp: env.GOOGLE_CLIENT_ID, iat: now, exp: now + 3600, nonce, email_verified: true, ...account };
    if (fake.tamper) claims = fake.tamper(claims);
    return Response.json({ id_token: await sign(fake.forge ? impostor.privateKey : published.privateKey, kid, claims), access_token: "ya29.fake", token_type: "Bearer", expires_in: 3599 });
  });
  return fake;
}
