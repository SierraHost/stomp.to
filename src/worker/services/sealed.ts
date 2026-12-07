import type { Env } from "../env";
import { ServiceError } from "../errors";

/**
 * Secrets kept in D1 (newsletter tools' API keys, webhook signing secrets) are sealed with AES-GCM, keyed by the
 * INTEGRATIONS_KEY secret (32 random bytes, base64), so a copy of the database alone can't read them.
 */
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function key(env: Env): Promise<CryptoKey> {
  const raw = env.INTEGRATIONS_KEY ? unb64(env.INTEGRATIONS_KEY) : null;
  if (!raw || raw.length !== 32) throw new ServiceError("not_ready", "Connections are almost ready. Try again in a little while.");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function seal(env: Env, value: Record<string, string>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(env), new TextEncoder().encode(JSON.stringify(value))));
  return `${b64(iv)}.${b64(box)}`;
}
export async function open(env: Env, sealed: string): Promise<Record<string, string>> {
  const [iv, box] = sealed.split(".");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv!) }, await key(env), unb64(box!));
  return JSON.parse(new TextDecoder().decode(plain)) as Record<string, string>;
}
