import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { SiteOptions } from "./options";
import type { Credential } from "./services/credentials";

export interface Env {
  /** Injected by @cloudflare/workers-oauth-provider. */
  OAUTH_PROVIDER: OAuthHelpers;
  DB: D1Database;
  MEDIA: R2Bucket;
  /**
   * The site's public address, like "https://example.com" (no trailing slash). Emails sent outside a request use it for
   * their links (weekly summaries, release reminders, getting-started emails, delivery retries), and new contact cards
   * link to it. Without it those cron emails aren't sent, and contact cards use the address the editor was opened at.
   */
  SITE_URL?: string;
  /**
   * Where page photos and videos are served from: a custom domain on the MEDIA bucket, like "https://media.example.com"
   * (services/mediaBase.ts). Unset, the Worker serves them itself at /media/.
   */
  MEDIA_URL?: string;
  /**
   * The operator's postal address, printed at the foot of the getting-started emails (US CAN-SPAM requires one in
   * emails like these). Until it's set, those emails aren't sent (services/startEmails.ts).
   */
  MAILING_ADDRESS?: string;
  /** Cloudflare Images: shrinks photos too big, or in a format (HEIC) we don't store, before they go in MEDIA. */
  IMAGES?: ImagesBinding;
  OAUTH_KV: KVNamespace;
  ASSETS: Fetcher;
  /** "1" only in local dev and tests: magic links are returned instead of emailed. */
  DEV_MODE?: string;
  /** 10 sign-in requests per minute per IP. */
  AUTH_LIMITER?: RateLimit;
  /** 60 page views or clicks per minute per IP and page. */
  HIT_LIMITER?: RateLimit;
  /** 5 subscribes, messages or reports per minute per IP. */
  VISITOR_LIMITER?: RateLimit;
  /** Cloudflare Email Sending, from the senders below. Magic links are not sent in DEV_MODE. */
  EMAIL?: SendEmail;
  /**
   * The address the site's own emails come from, where replies reach a person: weekly summaries, abuse reports, buyers'
   * receipts and downloads, getting-started emails (services/mail.ts). Unset: CONTACT_EMAIL.
   */
  EMAIL_FROM?: string;
  /** The address sign-in links, subscription confirmations and relayed messages come from. Unset: EMAIL_FROM. */
  EMAIL_FROM_LOGIN?: string;
  /** Workers AI, for page drafts and weekly summaries. */
  AI?: Ai;
  /** Emails (comma-separated) of the site's staff, who may open the growth and health dashboard at /admin. */
  ADMIN_EMAILS?: string;
  /** Public contact address, also where abuse reports are emailed. */
  CONTACT_EMAIL?: string;
  /** Who gets the weekly sales-tax watch while the store is on (services/taxWatch.ts). Unset: CONTACT_EMAIL. */
  TAX_WATCH_EMAIL?: string;
  /** Spotify app client id (public): lets music buttons find the Spotify version of a song. */
  SPOTIFY_CLIENT_ID?: string;
  /** Spotify app client secret (wrangler secret). Without both, music buttons skip the Spotify match. */
  SPOTIFY_CLIENT_SECRET?: string;
  /** 32 random bytes, base64 (wrangler secret): encrypts the API keys of newsletter connections. Without it, connections stay off. */
  INTEGRATIONS_KEY?: string;
  /** "1" turns the store on: selling routes, editor screens and AI tools. Anything else leaves it off. */
  STORE_ENABLED?: string;
  /**
   * The site's fee on each sale, in percent of what the buyer pays for ("4"; decimals allowed). Unset or "0": no fee,
   * and no Pro (services/fees.ts).
   */
  PLATFORM_FEE_PERCENT?: string;
  /**
   * Which payment provider sellers use (payments/index.ts). Unset or "stripe": any other value is refused until seller
   * accounts and orders record their provider. Pro's billing is Stripe's either way (billing/).
   */
  PAYMENT_PROVIDER?: string;
  /** Stripe restricted key, rk_… (wrangler secret). A test-mode key in DEV_MODE. */
  STRIPE_SECRET_KEY?: string;
  /** Signing secret of the Connect webhook (/stripe/connect: sales, refunds and disputes on sellers' accounts) (wrangler secret). */
  STRIPE_CONNECT_WEBHOOK_SECRET?: string;
  /** Signing secret of the platform webhook (/stripe/platform: Pro billing on the site's own account) (wrangler secret). */
  STRIPE_PLATFORM_WEBHOOK_SECRET?: string;
  /** Price id of Pro (a monthly price, PRO_MONTHLY_USD) on the site's own Stripe account (public). */
  STRIPE_PRO_PRICE_ID?: string;
  /** Pro's own Customer Portal configuration (bpc_…), so Manage never opens the account's default one. */
  STRIPE_PORTAL_CONFIGURATION_ID?: string;
  /**
   * What Pro costs a month, in US dollars ("15"), as pages and the editor say it: the price STRIPE_PRO_PRICE_ID names
   * must match. Pro (no fee on a page's sales) is offered only with a fee, this, the price and the portal set.
   */
  PRO_MONTHLY_USD?: string;
  /**
   * Agency's monthly price on the site's own Stripe account (public): one graduated price, the first
   * AGENCY_INCLUDED_CLIENTS units for a flat AGENCY_MONTHLY_USD, then AGENCY_EXTRA_CLIENT_USD a unit; the
   * subscription's quantity is the account's client pages. Unset: no Agency is sold (billing/stripe/agency.ts).
   */
  STRIPE_AGENCY_PRICE_ID?: string;
  /** What Agency costs a month with up to AGENCY_INCLUDED_CLIENTS client pages, in US dollars ("20"; cents allowed, "9.50"). */
  AGENCY_MONTHLY_USD?: string;
  /** Client pages Agency's monthly price includes ("10"), a whole number from 1 up. */
  AGENCY_INCLUDED_CLIENTS?: string;
  /** What each client page past AGENCY_INCLUDED_CLIENTS adds a month, in US dollars ("2"; cents allowed, "0.75"). */
  AGENCY_EXTRA_CLIENT_USD?: string;
  /**
   * Client pages an Agency account may have without asking ("100"), a whole number no lower than
   * AGENCY_INCLUDED_CLIENTS. Raised for one account by hand (account_plans.max_clients). Agency is sold only with the
   * price id, the portal configuration and all four AGENCY_ numbers set and valid.
   */
  AGENCY_MAX_CLIENTS?: string;
  /**
   * The domain plan's yearly price on the site's own Stripe account (public): it covers a custom domain on one page
   * that has neither Pro nor Agency (services/domains.ts). Unset: no domain plan is sold (billing/stripe/domain.ts).
   */
  STRIPE_DOMAIN_PRICE_ID?: string;
  /**
   * What the domain plan costs a year, in US dollars ("15"; cents allowed), as the editor says it: the price
   * STRIPE_DOMAIN_PRICE_ID names must match. Sold only with this, the price id and STRIPE_PORTAL_CONFIGURATION_ID set.
   */
  DOMAIN_YEARLY_USD?: string;
  /**
   * How much each plan allows (services/plans.ts), as JSON: {"free": {…}, "pro": {…}, "agency": {…}}, each with any of
   * pagesOwned and pagesManaged (pages an account owns, and helps run without owning; per account), helpers (people
   * besides the owner), connections and contacts (per page), apiCallsPerDay (REST API and AI-app calls a day, shared: a
   * Pro page's own, or a person's across their pages without Pro; for Agency, per billed client page, shared by the
   * account and its staff), apiCallsPerMinute (REST API calls a minute, per API key or OAuth app), webhookEndpoints and
   * webhookDeliveriesPerDay (per page; deliveries past the day's number wait for midnight UTC; for Agency, deliveries
   * are per billed client page, shared) and staff (Agency staff, per account). Unset, or for any number it leaves out or
   * gets wrong: the built-in defaults, the same on free and Pro (25 pages, 1,000 managed, 9 helpers, 5 connections,
   * 10,000 contacts, 2,000 calls a day, 60 a minute, 5 webhook endpoints, 500 webhook deliveries a day, no staff), and
   * the spec's numbers for Agency (README.md).
   */
  PLAN_LIMITS?: string;
  /**
   * Custom domains (services/domains.ts): the Cloudflare zone with Cloudflare for SaaS turned on. Each page's own domain
   * becomes a custom hostname there. Off until this, CUSTOM_DOMAINS_TARGET, CUSTOM_DOMAINS_API_TOKEN and SITE_URL are
   * all set. Default: none.
   */
  CUSTOM_DOMAINS_ZONE_ID?: string;
  /**
   * The zone's fallback origin, like "domains.example.com". Each domain is pointed (a CNAME) at its own name under it,
   * like "k7f3q9x2ab.domains.example.com", so "*.domains.example.com" must reach the zone too. Default: none.
   */
  CUSTOM_DOMAINS_TARGET?: string;
  /** An API token with Zone → SSL and Certificates → Edit on that zone alone (wrangler secret). Default: none. */
  CUSTOM_DOMAINS_API_TOKEN?: string;
  /**
   * Cloudflare Turnstile site key (public, a var): the quiet "is this a person?" check on sign-in and visitor forms
   * (services/turnstile.ts). Turnstile is off, no widget and no check, until both keys are set.
   */
  TURNSTILE_SITE_KEY?: string;
  /** Cloudflare Turnstile secret key (wrangler secret), for Siteverify. */
  TURNSTILE_SECRET_KEY?: string;
  /** Private bucket for product files: never public, served only through signed download links. */
  FILES: R2Bucket;
  /** Google OAuth client id (public), for "Continue with Google". The button shows only when this and the secret are set. */
  GOOGLE_CLIENT_ID?: string;
  /** Google OAuth client secret (wrangler secret). Its redirect URI is <your site>/auth/google/callback. */
  GOOGLE_CLIENT_SECRET?: string;
}

export type AppEnv = {
  Bindings: Env;
  /**
   * Set by requireUser (userId, and sessionId: the session's id, which is its token's hash) and the editor API's page
   * lookup (pageId, role, and staffOf: the Agency account whose staff link gives that role, or null); `site`, the
   * site's options (options.ts), by createApp on every request; `credential` (with userId, pageId and role) by the REST
   * API (routes/v1/).
   */
  Variables: { userId: string; sessionId: string; pageId: string; role: "owner" | "admin" | "editor"; staffOf: string | null; site: SiteOptions; credential: Credential };
};

declare global {
  namespace Cloudflare {
    interface Env extends EnvBindings {}
    interface GlobalProps {
      mainModule: typeof import("./index");
    }
  }
}

type EnvBindings = Env;
