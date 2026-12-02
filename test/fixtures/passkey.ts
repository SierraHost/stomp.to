/**
 * A software authenticator for tests: an ES256 key pair made with WebCrypto that answers WebAuthn registration
 * ("none" attestation) and authentication the way a phone's passkey would, as the browser's JSON.
 */
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import { call, ORIGIN } from "../helpers";

type Bytes = Uint8Array<ArrayBuffer>;
const enc = new TextEncoder();
/** Copies into a plain ArrayBuffer-backed array (what WebCrypto's and the library's types want). */
const own = (bytes: Uint8Array): Bytes => new Uint8Array(bytes);
const b64 = (bytes: Uint8Array) => isoBase64URL.fromBuffer(own(bytes));
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", own(bytes)));

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

/** WebCrypto signs ECDSA as raw r‖s; WebAuthn sends it DER-encoded. */
function derSignature(raw: Uint8Array): Bytes {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v: Uint8Array = b.slice(i);
    if (v[0]! & 0x80) v = concat(new Uint8Array([0]), v);
    return concat(new Uint8Array([0x02, v.length]), v);
  };
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

const FLAG = { up: 0x01, uv: 0x04, be: 0x08, bs: 0x10, at: 0x40 };

export type SoftPasskey = {
  id: string;
  /** Registration response JSON for the given creation options. */
  register(options: { challenge: string; rp: { id?: string }; user: { id: string } }, origin: string, opts?: { uv?: boolean }): Promise<unknown>;
  /** Authentication response JSON for the given request options. */
  assert(options: { challenge: string; rpId?: string }, origin: string, opts?: { counter?: number; uv?: boolean; userHandle?: string | null; rpId?: string }): Promise<unknown>;
};

/** A new passkey. Its counter goes up by one on every assertion unless a test sets it. */
export async function softPasskey(opts: { aaguid?: Uint8Array; synced?: boolean } = {}): Promise<SoftPasskey> {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
  const credentialId = crypto.getRandomValues(new Uint8Array(16));
  const id = b64(credentialId);
  const aaguid = opts.aaguid ?? new Uint8Array(16);
  const backup = opts.synced === false ? 0 : FLAG.be | FLAG.bs;
  let userHandle = "";
  let counter = 0;
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, isoBase64URL.toBuffer(jwk.x!)],
      [-3, isoBase64URL.toBuffer(jwk.y!)],
    ]),
  );

  return {
    id,
    async register(options, origin, o = {}) {
      userHandle = options.user.id;
      const rpId = options.rp.id ?? new URL(origin).hostname;
      const clientData = enc.encode(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }));
      const flags = FLAG.up | (o.uv === false ? 0 : FLAG.uv) | backup | FLAG.at;
      const authData = concat(await sha256(enc.encode(rpId)), new Uint8Array([flags]), u32(0), aaguid, new Uint8Array([0, credentialId.length]), credentialId, cose);
      const attestationObject = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, never>>([["fmt", "none"], ["attStmt", new Map<string, never>()], ["authData", authData]]));
      return {
        id,
        rawId: id,
        type: "public-key",
        response: { clientDataJSON: b64(clientData), attestationObject: b64(attestationObject), transports: ["internal", "hybrid"] },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
    async assert(options, origin, o = {}) {
      counter = o.counter ?? counter + 1;
      const rpId = o.rpId ?? options.rpId ?? new URL(origin).hostname;
      const clientData = enc.encode(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin: false }));
      const flags = FLAG.up | (o.uv === false ? 0 : FLAG.uv) | backup;
      const authData = concat(await sha256(enc.encode(rpId)), new Uint8Array([flags]), u32(counter));
      const signed = concat(authData, await sha256(clientData));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, own(signed)));
      const handle = o.userHandle === undefined ? userHandle : o.userHandle;
      return {
        id,
        rawId: id,
        type: "public-key",
        response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(derSignature(raw)), ...(handle !== null && { userHandle: handle }) },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
  };
}

// --- Driving the real routes ---------------------------------------------------------------------------

type Options = { challengeId: string; options: { challenge: string; rp: { id?: string }; user: { id: string }; rpId?: string } };

/** Adds `pk` to the signed-in person's account through the API. Returns the response of the final step. */
export async function addPasskey(cookie: string, pk: SoftPasskey, opts: { userAgent?: string } = {}): Promise<Response> {
  const start = await call("/api/account/passkeys/options", { method: "POST", cookie });
  if (start.status !== 200) return start;
  const { challengeId, options } = (await start.json()) as Options;
  return call("/api/account/passkeys", {
    method: "POST",
    cookie,
    headers: opts.userAgent ? { "user-agent": opts.userAgent } : {},
    json: { challengeId, response: await pk.register(options, ORIGIN) },
  });
}

/** Signs in with `pk` through the API. Returns the response and the new session cookie (or ""). */
export async function passkeySignIn(pk: SoftPasskey, opts: { next?: string; cookie?: string; counter?: number } = {}): Promise<{ res: Response; cookie: string }> {
  const start = await call("/api/auth/passkey/options", { method: "POST", json: {} });
  const { challengeId, options } = (await start.json()) as Options;
  const res = await call("/api/auth/passkey", { method: "POST", cookie: opts.cookie, json: { challengeId, next: opts.next, response: await pk.assert(options, ORIGIN, { counter: opts.counter }) } });
  return { res, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0]! };
}
