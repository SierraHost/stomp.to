import { contentCheckerConfigured, setContentChecker, workersAiChecker } from "./services/guard";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { createApp } from "./app";
import { cleanupExpired } from "./auth/cleanup";
import { runWeeklyDigest, WEEKLY_CRON } from "./services/digest";
import { runStartEmails } from "./services/startEmails";
import { cleanupEmailLog } from "./services/emailLog";
import { pruneMinuteWindows } from "./services/usage";
import { pruneIdempotency } from "./services/idempotency";
import { CONNECTION_IDLE_SECONDS, grantIdOfToken, grantRevoked, pruneRevokedGrants } from "./services/revokedGrants";
import { refreshDueFeeds } from "./services/feeds";
import { refreshDueShops } from "./services/shops";
import { runDueReleases } from "./services/releases";
import { runBackfills } from "./services/backfill";
import { runDueJobs } from "./services/connections";
import { drainDeliveries, pruneDeliveries } from "./services/webhooks";
import { sweepStore } from "./services/downloads";
import { deliverMissed } from "./services/orders";
import { cleanupPurchases } from "./services/purchases";
import { runTaxWatch } from "./services/taxWatch";
import { AGENCY_CRON, runAgencyBilling } from "./services/agency";

/** Every hour: feed blocks (blogs, podcasts, YouTube channels) are read again. */
const FEEDS_CRON = "7 * * * *";
/** Every minute: webhooks that are due (retries, batched page changes, deliveries held for the day) are sent. */
const DELIVERY_CRON = "* * * * *";
import { getDb } from "./db/client";
import type { Env } from "./env";
import { buildOwnerMcpServer } from "./mcp/owner";
import { handleMcp } from "./mcp/transport";
import { setImages, setMediaBase } from "./services/media";
import { setStoreSwitch } from "./services/store";
import { allow } from "./limits";
import { withWaitUntil } from "./later";
import { siteRules, withSiteRules } from "./moderation";
import type { SiteOptions } from "./options";
import { hostOf, setPublicOrigin, siteUrl } from "./origin";
import { serveOnDomain, unknownHost } from "./domainHost";
import { pageForHost, runDomainJobs } from "./services/domains";
import { domainsConfig } from "./services/hostnames";
import { mediaBaseHost } from "./services/mediaBase";

/**
 * The owner MCP server; the OAuth provider has already checked the token and put the grant's props in ctx.props:
 * { userId, passkey, passkeyId } (the person approved the app in a session signed in with that passkey).
 */
const ownerMcp = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const props = (ctx as ExecutionContext & { props?: { userId?: string; passkey?: boolean; passkeyId?: string } }).props;
    if (!props?.userId) return new Response("Unauthorized", { status: 401 });
    // An app disconnected in Settings → Connected apps stops at once, even while the provider's storage catches up.
    const grantId = grantIdOfToken(/^Bearer\s+(\S+)/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "");
    if (grantId && (await grantRevoked(getDb(env.DB), grantId))) {
      return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } });
    }
    const passkeyId = props.passkey === true && typeof props.passkeyId === "string" ? props.passkeyId : undefined;
    return handleMcp(request, buildOwnerMcpServer(env, props.userId, new URL(request.url).origin, { passkeyId }));
  },
};

/**
 * A refresh token or code of a grant disconnected in Settings → Connected apps (services/revokedGrants.ts), refused
 * before the provider sees it: the provider's storage may still hold the grant for a while, and a refresh would write
 * it back with another CONNECTION_IDLE_SECONDS to live. Null lets the request through.
 */
async function disconnectedGrantAtTokenEndpoint(request: Request, env: Env): Promise<Response | null> {
  if ((request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() !== "application/x-www-form-urlencoded") return null;
  if (Number(request.headers.get("content-length") ?? 0) > 100_000) return null;
  const form = new URLSearchParams(await request.clone().text());
  const grantType = form.get("grant_type");
  const token = grantType === "refresh_token" ? form.get("refresh_token") : grantType === "authorization_code" ? form.get("code") : null;
  const grantId = grantIdOfToken(token ?? "");
  if (!grantId || !(await grantRevoked(getDb(env.DB), grantId))) return null;
  return Response.json(
    { error: "invalid_grant", error_description: "This app was disconnected. Connect it again to use it." },
    { status: 400, headers: { "cache-control": "no-store", pragma: "no-cache" } },
  );
}

/** Older MCP clients only try the root metadata URL; answer it with the /mcp resource's metadata. */
const ROOT_RESOURCE_METADATA = "/.well-known/oauth-protected-resource";

/** localhost, 127.0.0.0/8 and ::1: the hosts where the OAuth provider accepts plain http, for local development. */
function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** JSON-RPC methods anyone may send to /mcp without a token (plus notifications, which get no reply). */
const PUBLIC_MCP_METHODS = new Set(["initialize", "ping", "tools/list"]);
const MAX_PUBLIC_MCP_BODY = 100_000;

function isPublicMcpMessage(message: unknown): boolean {
  const method = message && typeof message === "object" ? (message as { method?: unknown }).method : undefined;
  return typeof method === "string" && (PUBLIC_MCP_METHODS.has(method) || method.startsWith("notifications/"));
}

/**
 * Lazy sign-in (the MCP spec allows it, and Claude documents it as "lazy authentication"):
 * initialize, ping and tools/list on /mcp work without a token, so directories and agents choosing
 * a server can see what it does. Anything else, every tools/call included, returns null here and
 * goes to the OAuth provider, which answers a missing token with 401 and a WWW-Authenticate
 * challenge. That 401 is what makes Claude and other clients start sign-in and retry the call.
 * Tool handlers never run on this path, so the empty user id is never used.
 */
async function signedOutMcp(request: Request, env: Env, origin: string): Promise<Response | null> {
  if (request.method !== "POST" || request.headers.has("authorization")) return null;
  if (Number(request.headers.get("content-length") ?? 0) > MAX_PUBLIC_MCP_BODY) return null;
  const body = await request.clone().text();
  if (body.length > MAX_PUBLIC_MCP_BODY) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  if (messages.length === 0 || !messages.every(isPublicMcpMessage)) return null;
  return handleMcp(request, buildOwnerMcpServer(env, "", origin));
}

/**
 * The Worker: the OAuth provider in front of the app (app.ts), the owner MCP server and the cron jobs. src/worker/index.ts
 * exports the core's own; a site passes its options (options.ts), as cloud/worker.ts does for the hosted stomp.to.
 */
export function createWorker(site: SiteOptions = {}) {
  const app = createApp(site);
  // The site's moderation rules, for what runs outside the app too: the owner MCP server and the cron jobs.
  const rules = siteRules(site);
  // The AI checks' prompts are kept per isolate (services/guard.ts builds its checker once): one site runs in each.
  const prompts = site.moderation?.prompts;

  /**
   * The OAuth provider needs one canonical resource URL, which differs between localhost, previews
   * and stomp.to, so one provider is built per origin. Only hostnames routed to this Worker reach it.
   */
  const providers = new Map<string, OAuthProvider<Env>>();

  function providerFor(origin: string): OAuthProvider<Env> {
    let provider = providers.get(origin);
    if (!provider) {
      provider = new OAuthProvider<Env>({
        apiRoute: "/mcp",
        apiHandler: ownerMcp,
        defaultHandler: { fetch: (request, env, ctx) => app.fetch(request, env, ctx) },
        authorizeEndpoint: "/oauth/authorize",
        tokenEndpoint: "/oauth/token",
        clientRegistrationEndpoint: "/oauth/register",
        scopesSupported: ["page"],
        refreshTokenIdleTTL: CONNECTION_IDLE_SECONDS,
        resourceMetadata: {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["page"],
          resource_name: "stomp.to page editor",
        },
      });
      if (providers.size < 20) providers.set(origin, provider);
    }
    return provider;
  }

  const handlers = {
    async fetch(request, env, ctx) {
      // The content checker is built once per isolate (tests set a fake one first).
      if (!contentCheckerConfigured()) setContentChecker(workersAiChecker(env, undefined, prompts));
      setMediaBase(env);
      setImages(env);
      setStoreSwitch(env);
      const url = new URL(request.url);
      const domains = domainsConfig(env);
      const siteAddress = siteUrl(env);
      const mainHost = siteAddress ? hostOf(siteAddress).toLowerCase() : null;
      const host = url.host.toLowerCase();
      if (domains && host !== mainHost && host !== `www.${mainHost}`) {
        // Custom domains route every host on their zone here: photos on MEDIA_URL's own domain go on to the bucket.
        const media = mediaBaseHost(env);
        if (media && host === media) return fetch(request);
        // A page's own domain: never the OAuth provider, the editor or a session (domainHost.ts).
        const match = await pageForHost(env, url.hostname);
        if (match) {
          setPublicOrigin(env, domains.site);
          return serveOnDomain(request, env, ctx, app, match);
        }
        // Any other host (a CNAME target, a hostname at Cloudflare that no page holds, a preview address): nothing of
        // the site, ever. Never the app or the OAuth provider, whose sign-in, editor and cookies would answer at that
        // host's origin.
        return unknownHost(domains.site);
      }
      // Local dev behind an HTTPS tunnel (e.g. testing from a phone) arrives as http://; trust the
      // tunnel's X-Forwarded-Proto so links, cookies and OAuth metadata use https. Never in production.
      if (env.DEV_MODE === "1" && url.protocol === "http:" && request.headers.get("x-forwarded-proto") === "https") {
        url.protocol = "https:";
      }
      // One canonical address keeps sessions, OAuth and page links in one place: the site's own www. goes to it (any
      // www. host without SITE_URL), and plain http goes to https (old links, a typed address), since the OAuth
      // provider refuses http anywhere but localhost. A page's own www. domain never gets here, so it isn't sent away.
      const canonical = new URL(url);
      if (canonical.hostname.startsWith("www.") && (!mainHost || host === `www.${mainHost}`)) canonical.hostname = canonical.hostname.slice(4);
      if (canonical.protocol === "http:" && !isLoopback(canonical.hostname)) canonical.protocol = "https:";
      if (canonical.href !== url.href) {
        // 308 keeps the method and body, so an AI app's POST isn't turned into a GET.
        return Response.redirect(canonical.href, request.method === "GET" || request.method === "HEAD" ? 301 : 308);
      }
      if (url.pathname === ROOT_RESOURCE_METADATA) url.pathname = `${ROOT_RESOURCE_METADATA}/mcp`;
      if (url.href !== request.url) request = new Request(url, request) as typeof request;
      setPublicOrigin(env, url.origin);
      // Any AI app may register itself without signing in (MCP dynamic client registration, how Claude and
      // others connect); nothing is granted until a signed-in owner taps Allow. The limit stops one address
      // from filling storage with registrations.
      if (url.pathname === "/oauth/register" && request.method === "POST" && !(await allow(env.AUTH_LIMITER, request, "register"))) {
        return Response.json(
          { error: "temporarily_unavailable", error_description: "Too many registrations. Wait a minute and try again." },
          { status: 429, headers: { "retry-after": "60" } },
        );
      }
      if (url.pathname === "/oauth/token" && request.method === "POST") {
        const refused = await disconnectedGrantAtTokenEndpoint(request, env);
        if (refused) return refused;
      }
      if (url.pathname === "/mcp") {
        const signedOut = await signedOutMcp(request, env, url.origin);
        if (signedOut) return signedOut;
      }
      return providerFor(url.origin).fetch(request, env, ctx);
    },
    async scheduled(controller, env) {
      if (!contentCheckerConfigured()) setContentChecker(workersAiChecker(env, undefined, prompts));
      setMediaBase(env);
      setImages(env);
      setStoreSwitch(env);
      setPublicOrigin(env, null);
      // Emails sent from here link back to the site, which only SITE_URL can name: without it, those jobs wait.
      const origin = siteUrl(env);
      const linked = (run: (origin: string) => Promise<unknown>) => () => (origin ? run(origin) : Promise.resolve("skipped: SITE_URL isn't set"));
      if (controller.cron === DELIVERY_CRON) {
        // Webhooks only, every minute. Their emails (an endpoint paused, a day's limit reached) wait for SITE_URL alone.
        try {
          // Up to 150 a minute, within 25 seconds: about 750 database queries, of the 1,000 one run may make.
          console.log("Webhooks sent", await drainDeliveries(env, { max: 150 }));
        } catch (e) {
          console.error("Webhooks failed", e);
        }
        return;
      }
      if (controller.cron === FEEDS_CRON) {
        // Release-day emails and delivery retries go first (they're time-sensitive), and each job runs even if
        // another one fails.
        const jobs: [string, () => Promise<unknown>][] = [
          ["Releases", linked((o) => runDueReleases(env, o))],
          ["Subscriber deliveries retried", linked((o) => runDueJobs(env, o))],
          ["Mailchimp sends advanced", linked((o) => runBackfills(env, o))],
          ["Missed delivery emails sent", linked((o) => deliverMissed(env, o))],
          ["Feeds refreshed", () => refreshDueFeeds(env)],
          ["Shops refreshed", () => refreshDueShops(env)],
          ["Getting-started emails", linked((o) => runStartEmails(env, Date.now(), o, site))],
          // Last, so the jobs above keep their share of the run's database queries (up to 100 webhooks here). The minute
          // trigger sends webhooks; this catches up for a copy whose wrangler.jsonc doesn't have it.
          ["Webhooks sent", () => drainDeliveries(env, { max: 100 })],
        ];
        for (const [name, job] of jobs) {
          try {
            console.log(name, await job());
          } catch (e) {
            console.error(`${name} failed`, e);
          }
        }
        return;
      }
      if (controller.cron === AGENCY_CRON) {
        // Agency bills' client counts, alone in the run (services/agency.ts).
        try {
          console.log("Agency client counts", await runAgencyBilling(env));
        } catch (e) {
          console.error("Agency client counts failed", e);
        }
        return;
      }
      if (controller.cron === WEEKLY_CRON) {
        // Owners' Monday summaries, and the site's own sales-tax watch (only while the store is on); each runs even if
        // the other fails.
        const weekly: [string, () => Promise<unknown>][] = [
          ["Weekly summaries", linked((o) => runWeeklyDigest(env, new Date(), o))],
          ["Sales-tax watch", () => runTaxWatch(env)],
        ];
        for (const [name, job] of weekly) {
          try {
            console.log(name, await job());
          } catch (e) {
            console.error(`${name} failed`, e);
          }
        }
        return;
      }
      // The daily housekeeping, each job on its own: expired sign-ins, then the store's old download logs and the files
      // nobody can download any more (runs with the store off too, so its data still goes on time), then custom domains.
      const daily: [string, () => Promise<unknown>][] = [
        ["Expired sessions cleaned up", () => cleanupExpired(getDb(env.DB))],
        ["Store swept", () => sweepStore(env)],
        ["Purchase codes and sessions cleaned up", () => cleanupPurchases(env)],
        ["Old email log entries removed", () => cleanupEmailLog(getDb(env.DB))],
        ["Old API minute counters removed", () => pruneMinuteWindows(getDb(env.DB))],
        ["Old idempotency keys removed", () => pruneIdempotency(getDb(env.DB))],
        ["Old disconnected apps removed", () => pruneRevokedGrants(getDb(env.DB), Date.now(), env.OAUTH_KV)],
        ["Old webhook deliveries removed", () => pruneDeliveries(env)],
        // Last: up to 100 Cloudflare checks, the most a job here makes. Its emails wait for SITE_URL (which it needs).
        ["Custom domains", linked((o) => runDomainJobs(env, Date.now(), o))],
      ];
      for (const [name, job] of daily) {
        try {
          console.log(name, (await job()) ?? "");
        } catch (e) {
          console.error(`${name} failed`, e);
        }
      }
    },
  } satisfies ExportedHandler<Env>;

  /**
   * Each request and cron run goes through withWaitUntil (later.ts), so emails, their log lines and review flags can
   * finish after the answer, in that run's waitUntil. A cron run started without a context (as tests do) awaits them.
   */
  return {
    fetch: (request, env, ctx) => withSiteRules(rules, () => withWaitUntil(ctx, () => handlers.fetch(request, env, ctx))),
    scheduled: (controller, env, ctx?: ExecutionContext) => withSiteRules(rules, () => withWaitUntil(ctx, () => handlers.scheduled(controller, env))),
  } satisfies ExportedHandler<Env>;
}
