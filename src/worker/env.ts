import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { SiteOptions } from "./options";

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
   * lookup; `site`, the site's options (options.ts), by createApp on every request.
   */
  Variables: { userId: string; sessionId: string; pageId: string; role: "owner" | "admin" | "editor"; site: SiteOptions };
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
