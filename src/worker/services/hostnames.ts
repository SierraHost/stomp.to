import type { Env } from "../env";
import { siteUrl } from "../origin";

/**
 * Cloudflare for SaaS custom hostnames: the only code that calls Cloudflare's API. A page's own domain is a custom
 * hostname in the deployment's SaaS zone (CUSTOM_DOMAINS_ZONE_ID), with a certificate Cloudflare checks over HTTP once
 * the domain points at us. services/domains.ts decides when to make or remove one; this file only talks to Cloudflare.
 * The API token (CUSTOM_DOMAINS_API_TOKEN, a wrangler secret) goes in the Authorization header and nowhere else: never
 * in a log line or an answer.
 */

/** Custom domains' settings, or null while any is missing (then the feature is off everywhere). */
export type DomainsConfig = { zoneId: string; token: string; target: string; site: string };

/** Host names as the target may be written: letters, digits and hyphens in two or more labels. */
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** Targets already said to be wrong in the log, so each is said once per isolate. */
const badTargets = new Set<string>();

/**
 * Custom domains' settings: the SaaS zone, the API token, the target domains point under (CUSTOM_DOMAINS_TARGET, its
 * fallback origin: each domain gets its own name under it) and the site's own address (SITE_URL, where everything
 * that isn't the page itself goes). Null unless all four are set; the target is taken lowercase, without dots at its
 * ends, and must be a host name.
 */
export function domainsConfig(env: Pick<Env, "CUSTOM_DOMAINS_ZONE_ID" | "CUSTOM_DOMAINS_API_TOKEN" | "CUSTOM_DOMAINS_TARGET" | "SITE_URL">): DomainsConfig | null {
  const zoneId = env.CUSTOM_DOMAINS_ZONE_ID?.trim();
  const token = env.CUSTOM_DOMAINS_API_TOKEN?.trim();
  const target = env.CUSTOM_DOMAINS_TARGET?.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  const site = siteUrl(env);
  if (!zoneId || !token || !target || !site) return null;
  if (!HOST.test(target)) {
    if (!badTargets.has(target)) {
      badTargets.add(target);
      console.error("Custom domains are off: CUSTOM_DOMAINS_TARGET must be a host name like domains.example.com.");
    }
    return null;
  }
  return { zoneId, token, target, site };
}

/**
 * A custom hostname as Cloudflare has it. `active`: Cloudflare has checked it and its certificate is out (both say
 * active). `errors`: what Cloudflare says is wrong, from its hostname check and its certificate's.
 */
export type HostnameState = { id: string; hostname: string; active: boolean; status: string; sslStatus: string; errors: string[] };

/**
 * Why Cloudflare refused: "taken" (the hostname is already a custom hostname, in our zone or someone else's),
 * "invalid" (Cloudflare won't take it; the message is Cloudflare's), "unavailable" (Cloudflare didn't answer, failed,
 * or refused our API token: try again later). `tokenRefused`: Cloudflare refused CUSTOM_DOMAINS_API_TOKEN, which is
 * the deployment's to fix and never the domain's fault; its message is plain words for the page's owner.
 */
export class HostnameError extends Error {
  constructor(
    public code: "taken" | "invalid" | "unavailable",
    message: string,
    public tokenRefused = false,
  ) {
    super(message);
  }
}

/** What a page's owner is told while Cloudflare refuses our API token. */
const DOMAINS_NOT_WORKING = "Custom domains aren't working right now. Try again later.";

/**
 * Cloudflare's error codes for an API token it won't take (wrong, expired, revoked, or without the zone's custom
 * hostnames permission), whatever the HTTP status: it has answered a wrong token with 400 and code 9106.
 */
const TOKEN_REFUSED_CODES = new Set([6003, 6111, 9103, 9106, 9109, 10000, 10001]);

export type Hostnames = {
  create(hostname: string): Promise<HostnameState>;
  /** The custom hostname by name, in our zone, or null. */
  find(hostname: string): Promise<HostnameState | null>;
  /** The custom hostname by id, or null when Cloudflare has none with it. */
  get(id: string): Promise<HostnameState | null>;
  /** Removes it; one Cloudflare no longer has is already removed. */
  remove(id: string): Promise<void>;
};

let cfFetch: typeof fetch = (input, init) => fetch(input, init);

/** Tests play Cloudflare (test/fixtures/cloudflare.ts); undefined gives back the real fetch. */
export function setHostnamesFetch(f: typeof fetch | undefined) {
  cfFetch = f ?? ((input, init) => fetch(input, init));
}

/** How long one call to Cloudflare may take before it counts as unavailable. */
const TIMEOUT_MS = 10_000;

type CfHostname = {
  id?: string;
  hostname?: string;
  status?: string;
  ssl?: { status?: string; validation_errors?: { message?: string }[] } | null;
  verification_errors?: string[] | null;
};
type Envelope<T> = { success?: boolean; errors?: { code?: number; message?: string }[]; result?: T };

const stateOf = (h: CfHostname): HostnameState => {
  const status = h.status ?? "";
  const sslStatus = h.ssl?.status ?? "";
  const errors = [...(h.verification_errors ?? []), ...(h.ssl?.validation_errors ?? []).map((e) => e.message ?? "")].map((e) => String(e).trim()).filter(Boolean);
  return { id: String(h.id ?? ""), hostname: String(h.hostname ?? ""), active: status === "active" && sslStatus === "active", status, sslStatus, errors };
};

/** Cloudflare's custom hostnames API for the deployment's SaaS zone, or null while custom domains are off. */
export function customHostnames(env: Env): Hostnames | null {
  const config = domainsConfig(env);
  if (!config) return null;
  const base = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(config.zoneId)}/custom_hostnames`;

  /**
   * One call: the result, or null for a 404 when `missingIsNull` (a hostname that's gone). Anything else that isn't
   * success is a HostnameError, logged with the zone and the status, never the token.
   */
  async function call<T>(what: string, method: string, url: string, body?: unknown, missingIsNull = false): Promise<T | null> {
    let res: Response;
    try {
      res = await cfFetch(url, {
        method,
        headers: { authorization: `Bearer ${config!.token}`, ...(body !== undefined && { "content-type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      console.error(`Cloudflare custom hostnames: ${what} on zone ${config!.zoneId} failed: ${e instanceof Error ? e.name : "error"}`);
      throw new HostnameError("unavailable", "Cloudflare didn't answer.");
    }
    if (missingIsNull && res.status === 404) return null;
    let data: Envelope<T> = {};
    try {
      data = (await res.json()) as Envelope<T>;
    } catch {
      // Not JSON: judged by the status alone.
    }
    if (res.ok && data.success !== false) return (data.result ?? null) as T | null;
    const first = data.errors?.[0];
    const refused = data.errors?.find((e) => e.code !== undefined && TOKEN_REFUSED_CODES.has(e.code));
    if (res.status === 401 || res.status === 403 || refused) {
      // Our token, not the domain: the log says so with the zone, the status and the code alone.
      const code = refused?.code ?? first?.code;
      console.error(`Cloudflare custom hostnames: ${what} on zone ${config!.zoneId}: Cloudflare refused the API token (${res.status}${code ? `, code ${code}` : ""}). Check CUSTOM_DOMAINS_API_TOKEN.`);
      throw new HostnameError("unavailable", DOMAINS_NOT_WORKING, true);
    }
    const message = (first?.message ?? "").slice(0, 300);
    console.error(`Cloudflare custom hostnames: ${what} on zone ${config!.zoneId} answered ${res.status}${first?.code ? ` (${first.code})` : ""}: ${message}`);
    if (res.status === 409 || first?.code === 1406 || /duplicate/i.test(message)) throw new HostnameError("taken", message || "That hostname is already in use.");
    if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new HostnameError("invalid", message || "Cloudflare refused that hostname.");
    throw new HostnameError("unavailable", "Cloudflare couldn't do that just now.");
  }

  return {
    async create(hostname) {
      const body = { hostname, ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } } };
      const made = await call<CfHostname>("creating a hostname", "POST", base, body);
      if (!made) throw new HostnameError("unavailable", "Cloudflare didn't say what it made.");
      return stateOf(made);
    },
    async find(hostname) {
      const list = await call<CfHostname[]>("finding a hostname", "GET", `${base}?hostname=${encodeURIComponent(hostname)}`);
      const found = (list ?? []).find((h) => h.hostname === hostname);
      return found ? stateOf(found) : null;
    },
    async get(id) {
      const found = await call<CfHostname>("reading a hostname", "GET", `${base}/${encodeURIComponent(id)}`, undefined, true);
      return found ? stateOf(found) : null;
    },
    async remove(id) {
      await call("removing a hostname", "DELETE", `${base}/${encodeURIComponent(id)}`, undefined, true);
    },
  };
}
