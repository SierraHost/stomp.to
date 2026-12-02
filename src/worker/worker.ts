import { contentCheckerConfigured, setContentChecker, workersAiChecker } from "./services/guard";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { createApp } from "./app";
import { cleanupExpired } from "./auth/cleanup";
import { runWeeklyDigest, WEEKLY_CRON } from "./services/digest";
import { runStartEmails } from "./services/startEmails";
import { cleanupEmailLog } from "./services/emailLog";
import { refreshDueFeeds } from "./services/feeds";
import { refreshDueShops } from "./services/shops";
import { runDueReleases } from "./services/releases";
import { runDueJobs } from "./services/connections";
import { sweepStore } from "./services/downloads";
import { deliverMissed } from "./services/orders";
import { cleanupPurchases } from "./services/purchases";
import { runTaxWatch } from "./services/taxWatch";

/** Every hour: feed blocks (blogs, podcasts, YouTube channels) are read again. */
const FEEDS_CRON = "7 * * * *";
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
import { setPublicOrigin, siteUrl } from "./origin";

/**
 * The owner MCP server; the OAuth provider has already checked the token and put the grant's props in ctx.props:
 * { userId, passkey, passkeyId } (the person approved the app in a session signed in with that passkey).
 */
const ownerMcp = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const props = (ctx as ExecutionContext & { props?: { userId?: string; passkey?: boolean; passkeyId?: string } }).props;
    if (!props?.userId) return new Response("Unauthorized", { status: 401 });
    const passkeyId = props.passkey === true && typeof props.passkeyId === "string" ? props.passkeyId : undefined;
    return handleMcp(request, buildOwnerMcpServer(env, props.userId, new URL(request.url).origin, { passkeyId }));
  },
};

/** Older MCP clients only try the root metadata URL; answer it with the /mcp resource's metadata. */
const ROOT_RESOURCE_METADATA = "/.well-known/oauth-protected-resource";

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
      // One canonical host keeps sessions, OAuth and page links in one place.
      if (url.hostname.startsWith("www.")) {
        url.hostname = url.hostname.slice(4);
        return Response.redirect(url.href, 301);
      }
      if (url.pathname === ROOT_RESOURCE_METADATA) url.pathname = `${ROOT_RESOURCE_METADATA}/mcp`;
      // Local dev behind an HTTPS tunnel (e.g. testing from a phone) arrives as http://; trust the
      // tunnel's X-Forwarded-Proto so links, cookies and OAuth metadata use https. Never in production.
      if (env.DEV_MODE === "1" && url.protocol === "http:" && request.headers.get("x-forwarded-proto") === "https") {
        url.protocol = "https:";
      }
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
      if (controller.cron === FEEDS_CRON) {
        // Release-day emails and delivery retries go first (they're time-sensitive), and each job runs even if
        // another one fails.
        const jobs: [string, () => Promise<unknown>][] = [
          ["Releases", linked((o) => runDueReleases(env, o))],
          ["Subscriber deliveries retried", linked((o) => runDueJobs(env, o))],
          ["Missed delivery emails sent", linked((o) => deliverMissed(env, o))],
          ["Feeds refreshed", () => refreshDueFeeds(env)],
          ["Shops refreshed", () => refreshDueShops(env)],
          ["Getting-started emails", linked((o) => runStartEmails(env, Date.now(), o, site))],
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
      // nobody can download any more (runs with the store off too, so its data still goes on time).
      const daily: [string, () => Promise<unknown>][] = [
        ["Expired sessions cleaned up", () => cleanupExpired(getDb(env.DB))],
        ["Store swept", () => sweepStore(env)],
        ["Purchase codes and sessions cleaned up", () => cleanupPurchases(env)],
        ["Old email log entries removed", () => cleanupEmailLog(getDb(env.DB))],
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
