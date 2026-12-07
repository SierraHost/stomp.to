/**
 * Cloudflare's custom hostnames API (Cloudflare for SaaS), played in memory for tests: create, find by name, read and
 * delete, in Cloudflare's { success, errors, messages, result } envelope. services/hostnames.ts calls it through
 * setHostnamesFetch, so tests never reach Cloudflare.
 */

/** The settings that turn custom domains on, with made-up values (the tests' site is https://stomp.test). */
export const DOMAIN_VARS = {
  CUSTOM_DOMAINS_ZONE_ID: "zone_test",
  CUSTOM_DOMAINS_API_TOKEN: "cf_test_token",
  CUSTOM_DOMAINS_TARGET: "domains.example.com",
  SITE_URL: "https://stomp.test",
} as const;

type Hostname = {
  id: string;
  hostname: string;
  status: string;
  ssl: { status: string; method: string; type: string; validation_errors?: { message: string }[] };
  verification_errors?: string[];
  created_at: string;
};

export type CloudflareCall = { method: string; path: string; auth: string | null; body: any };

export type FakeCloudflare = {
  fetch: typeof fetch;
  /** Cloudflare has checked the hostname and its certificate is out: active. */
  activate(hostname: string): void;
  /** The hostname's status as Cloudflare words it ("pending", "moved", "blocked"…), with its verification errors. */
  setStatus(hostname: string, status: string, errors?: string[]): void;
  /** The hostname's certificate status as Cloudflare words it ("active", "pending_validation"…). */
  setSsl(hostname: string, status: string): void;
  /** A hostname already in our zone that no page holds (left from an earlier try); returns its id. */
  add(hostname: string): string;
  /** A hostname another Cloudflare account has: creating it here is refused as a duplicate, and we can't find it. */
  claimElsewhere(hostname: string): void;
  /** Creating this hostname is refused with HTTP 400 and this message. */
  refuse(hostname: string, message: string): void;
  /** The hostnames in our zone, by id. */
  hostnames: Map<string, Hostname>;
  /** Every request answers 503 while true. */
  down: boolean;
  /**
   * While set, every request is refused as Cloudflare refuses a wrong API token: this status, error code and message
   * (it answered a wrong token with 400, code 9106, "Authentication failed (status: 400)").
   */
  tokenRefused: { status: number; code?: number; message: string } | null;
  calls: CloudflareCall[];
};

const envelope = (result: unknown, status = 200) => Response.json({ success: true, errors: [], messages: [], result }, { status });
const failure = (status: number, code: number | undefined, message: string) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });
/** Cloudflare down: a 503 without an error code (10000 and the like are its codes for a refused API token). */
const unavailable = (message: string) => failure(503, undefined, message);

export function fakeCloudflare(): FakeCloudflare {
  const hostnames = new Map<string, Hostname>();
  const elsewhere = new Set<string>();
  const refused = new Map<string, string>();
  const calls: CloudflareCall[] = [];
  let n = 0;
  const byName = (hostname: string) => [...hostnames.values()].find((h) => h.hostname === hostname);
  const make = (hostname: string): Hostname => {
    const h: Hostname = {
      id: `cfh_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}${++n}`,
      hostname,
      status: "pending",
      ssl: { status: "initializing", method: "http", type: "dv" },
      verification_errors: [],
      created_at: new Date().toISOString(),
    };
    hostnames.set(h.id, h);
    return h;
  };

  const fake: FakeCloudflare = {
    hostnames,
    calls,
    down: false,
    tokenRefused: null,
    activate(hostname) {
      const h = byName(hostname);
      if (!h) throw new Error(`No hostname ${hostname} in the fake`);
      h.status = "active";
      h.ssl.status = "active";
      h.verification_errors = [];
    },
    setStatus(hostname, status, errors = []) {
      const h = byName(hostname);
      if (!h) throw new Error(`No hostname ${hostname} in the fake`);
      h.status = status;
      h.verification_errors = errors;
    },
    setSsl(hostname, status) {
      const h = byName(hostname);
      if (!h) throw new Error(`No hostname ${hostname} in the fake`);
      h.ssl.status = status;
    },
    add: (hostname) => make(hostname).id,
    claimElsewhere: (hostname) => void elsewhere.add(hostname),
    refuse: (hostname, message) => void refused.set(hostname, message),
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const text = request.method === "GET" || request.method === "DELETE" ? "" : await request.text();
      calls.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.get("authorization"), body: text ? JSON.parse(text) : null });
      if (fake.down) return unavailable("Service unavailable");
      if (fake.tokenRefused) return failure(fake.tokenRefused.status, fake.tokenRefused.code, fake.tokenRefused.message);
      if (url.hostname !== "api.cloudflare.com") return new Response("not here", { status: 404 });
      const m = /^\/client\/v4\/zones\/([^/]+)\/custom_hostnames(?:\/([^/]+))?$/.exec(url.pathname);
      if (!m) return failure(404, 7003, "No route for that URI");
      const id = m[2];
      if (!id && request.method === "POST") {
        const hostname = String(JSON.parse(text).hostname ?? "");
        if (refused.has(hostname)) return failure(400, 1409, refused.get(hostname)!);
        if (byName(hostname) || elsewhere.has(hostname)) return failure(409, 1406, "Duplicate custom hostname found.");
        return envelope(make(hostname), 201);
      }
      if (!id && request.method === "GET") {
        const wanted = url.searchParams.get("hostname");
        return envelope([...hostnames.values()].filter((h) => !wanted || h.hostname === wanted));
      }
      if (id && request.method === "GET") {
        const h = hostnames.get(id);
        return h ? envelope(h) : failure(404, 1436, "The custom hostname was not found.");
      }
      if (id && request.method === "DELETE") {
        if (!hostnames.delete(id)) return failure(404, 1436, "The custom hostname was not found.");
        return envelope({ id });
      }
      return failure(405, undefined, "Method not allowed");
    },
  };
  return fake;
}

/** Cloudflare when tests don't play it: every call fails as if it were down. */
export const offlineCloudflareFetch: typeof fetch = async () => unavailable("No network in tests");
