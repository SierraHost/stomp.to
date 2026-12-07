<p align="center">
  <img src="public/icon-192.png" width="88" height="88" alt="">
</p>

<h1 align="center">stomp.to</h1>

<p align="center">
  <strong>Link-in-bio pages built for AI.</strong><br>
  Edit your page by asking your AI. Let anyone's AI read it.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <a href="https://github.com/SierraHost/stomp.to/releases/latest"><img src="https://img.shields.io/github/v/release/SierraHost/stomp.to?sort=semver" alt="Latest release"></a>
  <a href="https://github.com/SierraHost/stomp.to/actions/workflows/ci.yml"><img src="https://github.com/SierraHost/stomp.to/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

<p align="center">
  <a href="https://stomp.to/import_demo">Live demo</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#develop-and-test">Develop</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src=".github/assets/editor.png" width="860" alt="The stomp.to editor, with a made-up ceramics studio's page and its live preview">
</p>

## What it is

stomp.to gives everyone a page at `/{handle}` for their links, socials, music, videos, contact card and products. It
runs on Cloudflare Workers, and it was built for AI from the start:

- **An editor at `/edit`** for people who like to tap and type.
- **An owner MCP server at `/mcp`.** Connect Claude, ChatGPT, Cursor or any MCP client over OAuth, and edit your page
  by asking.
- **A public MCP server for every page at `/{handle}/mcp`.** A visitor's AI can read the page, find the right link,
  and, if the owner allows, subscribe, send a message or open a product to buy.

Every page also has `llms.txt`, `profile.json` and schema.org data, so AI apps and search engines read it the way people
do.

**See a live page:** [stomp.to/import_demo](https://stomp.to/import_demo) is a demo for a made-up travel creator, with
trip guides, a podcast, gear picks and a contact card. Its [llms.txt](https://stomp.to/import_demo/llms.txt) and
[profile.json](https://stomp.to/import_demo/profile.json) show what an AI reads.

This repository is the open-source core. [stomp.to](https://stomp.to) is the hosted service run on it by Sierra Host
LLC.

## Features

**Pages and blocks**

- Links with images, big cards, swipeable rows, animations, schedules, a spotlight, code locks and personalized
  destinations (by country, device or language).
- Music buttons with cover art, matched on Spotify, Apple Music and Deezer, and countdowns to a release with a
  "Remind me" email on release day.
- YouTube, Spotify, Instagram and TikTok embeds; post rows; feeds of the newest blog posts, podcast episodes or YouTube
  videos, refreshed hourly.
- FAQs, photo galleries, app buttons, book buttons with affiliate tags, and Shopify products with prices and stock.
- Contact cards visitors save to their phone, with a contact QR code, weekly times (such as service times) and a swap
  contacts button.
- 24 themes, 22 fonts (the web fonts served from your own domain, never Google Fonts), photo and video backgrounds,
  and three header layouts.
- A media kit at `/{handle}/kit`, with a PDF.
- Private pages, redirects, search and sharing titles, UTM tags, a verified badge, and Meta Pixel or Google Analytics
  behind a cookie banner.
- A page at a domain of its own (`www.example.org`), through Cloudflare for SaaS, with steps written for the owner's
  DNS company (optional: [Custom domains](#custom-domains)).

**Editor**

- Page, Design, Audience, Stats, Sales and Settings: a sidebar on computers, tabs on phones.
- One Add button for every block. Paste a link and it suggests the right one.
- Starters: describe yourself and AI drafts the page, or build a church page or a digital business card in one step.
- One-click import from Linktree: links, sections, images, socials and colors.
- Up to 25 pages per account, editors and admins by invite, and handing a page over to someone else.
- Share: QR codes in your colors with scan counts, an email signature and a video-call background.

**AI and MCP**

- The owner MCP server has 36 tools for pages, blocks, themes, stats, subscribers, messages and contacts, plus 4 for
  the store while it's on. OAuth 2.1 with dynamic client registration; `initialize` and `tools/list` work signed out.
  An app stays connected while it's used: each token refresh keeps its grant 30 days more, and one unused for 30 days
  has to reconnect.
- The public MCP server has `get_profile`, `list_links` and `find_link` on every page, and `subscribe`,
  `send_message`, `remind_me` and `buy` where the page allows them.
- A REST API at `/api/v1` for people's own scripts and apps such as Zapier: API keys (read only, or read and write, for
  chosen pages or all of them) made in Settings → API keys, or the same OAuth tokens AI apps use. A reference at
  `/api/docs` and an OpenAPI file at `/api/v1/openapi.json`.
- Site-wide `/llms.txt`, `/.well-known/mcp/server-card.json` and `/sitemap.xml`.
- Workers AI writes page drafts and a Monday summary of the week's stats, checks text and photos, makes AI profile
  photos and reads paper business cards. Daily caps in `src/worker/services/usage.ts` keep its cost down.

**Audience and stats**

- An email sign-up box (double opt-in, optional phone with consent, CSV export) and a message form on every page.
- New subscribers sent on to Mailchimp, Kit, beehiiv, Klaviyo, Flodesk, Google Sheets or a signed webhook. Mailchimp
  can also get contact swaps, contacts and message senders, and send everyone so far.
- Signed webhooks for new subscribers, unsubscribes, messages, contacts, sales, refunds, free claims and page changes,
  with retries and a delivery log.
- Contacts: people who swap with you, scanned QR codes and paper cards, with notes, tags and CSV or vCard export.
- Stats for any date range: views, clicks, click rate, countries, QR scans and each link on its own, as a CSV too.

**Store** (optional, US sellers and buyers)

- Downloads, calls and services, physical products and tip jars, with discount codes, an order bump, pay what you want
  and free products for an email.
- Stripe-hosted checkout as direct charges on each seller's own connected Stripe account. You set your fee per sale,
  and can offer a monthly Pro plan with no fee.
- Product files in a private bucket behind signed links, a purchases library for buyers, reports and takedowns, and
  dispute evidence on request.

**Sign-in and safety**

- Email links with a 6-digit code, passkeys and Google. Owners can require passkeys for everyone on a page.
- Cloudflare Turnstile on sign-in and visitor forms, rate limits, and throwaway email domains turned away.
- PG-13 content rules: word lists, adult-link checks and AI checks on text and photos, plus reports from visitors.
- A growth and health dashboard at `/admin` for the addresses you name.

## Quick start

Run your own copy on Cloudflare. You need:

- A Cloudflare account on **Workers Paid**, which Email Sending needs, and a domain on Cloudflare to send email from.
- **macOS, Linux or WSL** (on Windows).
- **Node.js 22 or 24**, and **pnpm 10**. `corepack enable` picks the pnpm version in `package.json`. If `corepack`
  isn't found (Node 25 and later don't ship it), run `npm install -g corepack` first.

**1. Get the code.** Use a release, not `main`.

```sh
git clone https://github.com/SierraHost/stomp.to.git
cd stomp.to
git checkout v1.0.0          # or the latest release
corepack enable
pnpm install
pnpm wrangler login
```

**2. Create the resources.** Paste each id into `wrangler.jsonc`, where its comment says.

```sh
pnpm wrangler d1 create stomp
pnpm wrangler r2 bucket create stomp-media
pnpm wrangler r2 bucket create stomp-files
pnpm wrangler kv namespace create OAUTH_KV
```

**3. Fill in `wrangler.jsonc`.** It's a template. Give the Worker its `name`, and once your domain is on Cloudflare,
add it under `routes`. Then set at least these `vars` ([Configuration](#configuration) has the rest):

```jsonc
"routes": [{ "pattern": "example.com", "custom_domain": true }],
"vars": {
  "SITE_URL": "https://example.com",          // links in emails sent by the cron jobs
  "CONTACT_EMAIL": "hello@example.com",       // your public contact address
  "EMAIL_FROM": "hello@example.com",          // the site's emails; replies reach you
  "EMAIL_FROM_LOGIN": "login@example.com",    // sign-in links and confirmations
  "ADMIN_EMAILS": "you@example.com",          // who may open /admin
  // …and the rest of the template's vars
}
```

**4. Turn on email.** In the dashboard, onboard your domain under Compute → Email Service → Email Sending; Cloudflare
adds the DNS records. Then replace the `example.com` placeholders in `send_email` → `allowed_sender_addresses` with
your `EMAIL_FROM` and `EMAIL_FROM_LOGIN` addresses. With no sender set, the Worker sends no email at all.

**5. Create the tables.**

```sh
pnpm wrangler d1 migrations apply stomp --remote
```

**6. Deploy.**

```sh
pnpm run deploy              # vite build, then wrangler deploy, with wrangler.jsonc
```

It says which config it deploys before it builds. `pnpm run deploy:core` does the same and always uses
`wrangler.jsonc`, even in a checkout that has a site of its own in `cloud/` ([Sites on the core](#sites-on-the-core)).

**7. Sign in.** Open `https://your-domain/login`, sign in with your email, and claim a handle. To edit by asking your
AI, add `https://your-domain/mcp` to it as a custom connector.

> [!TIP]
> In your zone, turn off Scrape Shield → Email Address Obfuscation. Otherwise Cloudflare adds a script to every page
> that shows an email address.

### Optional features

Each one stays off until its settings are in. Add vars to `wrangler.jsonc` and secrets with
`pnpm wrangler secret put <NAME>`.

| Feature | What to set up |
|---|---|
| Bot checks (Turnstile) | A Managed widget for your domain and `localhost`. Var `TURNSTILE_SITE_KEY`, secret `TURNSTILE_SECRET_KEY`. |
| Continue with Google | An OAuth client (Web application) with the redirect URI `https://your-domain/auth/google/callback`. Var `GOOGLE_CLIENT_ID`, secret `GOOGLE_CLIENT_SECRET`. |
| Passkeys | Nothing: the relying party is your domain. |
| Spotify matching for music buttons | A Spotify app. Var `SPOTIFY_CLIENT_ID`, secret `SPOTIFY_CLIENT_SECRET`. |
| Newsletter connections | Secret `INTEGRATIONS_KEY`: 32 random bytes, base64 (`openssl rand -base64 32`). It encrypts the API keys people save. |
| Webhooks | Secret `INTEGRATIONS_KEY` (as for newsletter connections) and migration 0014. See [Webhooks](#webhooks). |
| Getting-started emails | Vars `MAILING_ADDRESS` (your postal address, which US law asks for in these emails) and `SITE_URL`. Three of them also need a page of your own to point at (`links` in [`SiteOptions`](#sites-on-the-core)). |
| Photos from your own domain | A custom domain on the `MEDIA` bucket, set as var `MEDIA_URL`, so photos come straight from Cloudflare's cache. Without it, the Worker serves them at `/media/`. |
| Large and iPhone photos | The `IMAGES` binding (Cloudflare Images). Without it, photos over 2 MB are turned away. |
| Custom domains | Cloudflare for SaaS on a zone of yours, a fallback origin and a wildcard under it, the `*/*` Workers route on that zone, and `SITE_URL`. Vars `CUSTOM_DOMAINS_ZONE_ID`, `CUSTOM_DOMAINS_TARGET`, secret `CUSTOM_DOMAINS_API_TOKEN`. Where you sell Pro, Agency or a domain plan, only pages they cover get one. See [Custom domains](#custom-domains). |
| Store | See [Selling with Stripe](#selling-with-stripe). |

### Webhooks

Owners and admins add endpoints in Settings → Webhooks: an https address and the events it gets. Each page can send
`subscriber.confirmed`, `subscriber.unsubscribed`, `message.received`, `contact.swapped`, `contact.added`,
`order.paid`, `order.refunded`, `order.free_claimed` and `page.changed` (at most one a minute per page, listing each
change and who made it). Every request is a `POST` of JSON:

```json
{ "id": "evt_…", "event": "order.paid", "createdAt": "2026-12-06T18:00:00.000Z", "page": { "id": "…", "handle": "maya" }, "data": { "order": { … } } }
```

`id` is the same on every endpoint and every retry, so receivers can drop repeats. Times are ISO 8601; money is whole
cents with the order's `currency`. `src/shared/webhooks.ts` has every event's `data`.

Headers: `X-Stomp-Event`, `X-Stomp-Event-Id`, `X-Stomp-Delivery`, `X-Stomp-Format` (the payload's format, 1),
`X-Stomp-Timestamp` (Unix seconds) and `X-Stomp-Signature`: `sha256=` and the hex HMAC-SHA256 of
`${timestamp}.${body}`, keyed with the endpoint's signing secret (`stomp_whsec_…`, shown once when it's added). Check
the signature in constant time and refuse timestamps more than 5 minutes off; the editor shows a Node example.

Only a 2xx answer counts; redirects aren't followed and a request times out after 10 seconds. A failed delivery is
tried again after 1, 5 and 30 minutes, 2 and 6 hours, then every 12 hours, for 3 days. After 50 failures in a row the
endpoint is paused and the page's owner and admins get an email; they turn it back on in Settings → Webhooks. An
endpoint an app added (a REST hook, say a Zap's) that answers `410 Gone` is removed at once: the app has unsubscribed
it. Each
endpoint keeps a log of its last 100 deliveries, for 14 days. `PLAN_LIMITS` sets how many endpoints a page has and how
many deliveries it sends a day (`webhookEndpoints`, `webhookDeliveriesPerDay`). The Webhook and Google Sheets
connections are separate: they keep sending new subscribers with their own payload and signature.

### Selling with Stripe

The store sells through Stripe Connect: each seller connects their own Stripe account, buyers pay on Stripe-hosted
Checkout, and the money goes straight to the seller. Your platform account takes your fee off each charge, if you set
one, and bills Pro and Agency, if you offer them.

1. In Stripe, set up Connect for your platform account and create a **restricted key** (`rk_…`). The Worker refuses
   full secret keys, and with `DEV_MODE` on it takes only test-mode keys (`rk_test_…`).
2. Add two webhook endpoints:
   - `https://your-domain/stripe/connect`, for events on connected accounts: `checkout.session.completed`,
     `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`,
     `charge.refunded`, `charge.refund.updated`, `charge.dispute.created`, `charge.dispute.updated`,
     `charge.dispute.closed`, `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated` and
     `account.application.deauthorized`.
   - `https://your-domain/stripe/platform`, for Pro, Agency and the domain plan on your own account (only if you offer them):
     `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`,
     `customer.subscription.deleted`, `invoice.paid` and `invoice.payment_failed`.
3. Set the secrets `STRIPE_SECRET_KEY` and `STRIPE_CONNECT_WEBHOOK_SECRET`, and the var `STORE_ENABLED` to `"1"`.
4. Set your fee: `PLATFORM_FEE_PERCENT`, in percent of what the buyer pays for (`"4"`, or `"2.5"`; `"0"` for none). It's
   never taken from shipping or sales tax.
5. To offer Pro, which takes the fee away for a page at a monthly price: create a monthly price and a Customer Portal
   configuration for it in Stripe, then set `PRO_MONTHLY_USD` (what the price costs, in dollars), `STRIPE_PRO_PRICE_ID`,
   `STRIPE_PORTAL_CONFIGURATION_ID` and the secret `STRIPE_PLATFORM_WEBHOOK_SECRET`. Pro is offered only with a fee
   above 0 and all of these set.
6. To offer Agency, a plan for one account and the client pages it runs (it raises limits; it doesn't take the selling
   fee away): in Stripe, create a product and a **recurring, monthly, graduated** price on it (tiered, per unit,
   licensed quantity). Tier 1 is units 1 to `AGENCY_INCLUDED_CLIENTS` at $0 a unit with a flat fee of
   `AGENCY_MONTHLY_USD`; tier 2 is every unit after that at `AGENCY_EXTRA_CLIENT_USD` a unit. Check it with Stripe's
   preview: 1 unit costs the flat fee, one unit past the included number adds one extra price. Set
   `STRIPE_AGENCY_PRICE_ID` to it and the four `AGENCY_` numbers to match. Agency uses Pro's Customer Portal
   configuration and the same webhook events; turn subscription updates off in that configuration (or leave the
   Agency product out of them), so customers can't change their quantity there. A daily job sets each account's
   quantity to its client pages, and Stripe prorates; it runs on its own cron trigger, `37 4 * * *`, so keep that
   in your `wrangler.jsonc`. Agency needs the webhook secret above too.
7. To sell a domain plan, which covers a [custom domain](#custom-domains) on one page for a yearly price: create a
   **recurring, yearly** price in Stripe, then set `STRIPE_DOMAIN_PRICE_ID` to it and `DOMAIN_YEARLY_USD` to what it
   costs. It uses Pro's Customer Portal configuration, webhook events and secret. Its checkouts and subscriptions carry
   `metadata.kind = "domain"` next to `page_id`, which is how the webhook tells them from Pro.

Checkout charges your fee from these settings, and the editor, `llms.txt` and the getting-started emails quote it.
You'll also need terms for sellers and buyers: the core has none of its own, so serve them from your site and point
`links.buyerTerms` at the buyers' ([Sites on the core](#sites-on-the-core)).

### REST API

The REST API at `/api/v1` does what the owner MCP tools do, for scripts and apps: pages, blocks, profile and design,
social icons, subscribers, messages, contacts, sales, stats, integrations (with Mailchimp's Send everyone so far) and
webhook endpoints (REST hooks, for apps like Zapier), through the same services and checks as the editor. A change it
makes that visitors can see sends `page.changed` with `"via": "api"`.
Its reference, written from the same list of routes, is at `/api/docs`, and as OpenAPI 3.1 at `/api/v1/openapi.json`.
There's nothing to set up beyond the API keys migration (0015).

- **Signing in.** `Authorization: Bearer <token>`, never a cookie, and no CORS headers: keys don't belong in browsers.
  A token is an API key (`stomp_sk_` and 43 characters), made in Settings → API keys: named, read only or read and
  write, for chosen pages or every page the person manages, now and later. Up to 20 a person; only a SHA-256 of each is
  kept, and it's shown once. Or it's an OAuth access token from your own provider, the kind AI apps get at `/mcp`: those
  read and write every page the person manages, as over MCP. Either acts as its person, with their role on each page
  worked out on every call: editors can't reach subscribers, messages, contacts, sales or webhooks, and see no sales
  numbers. A page that requires passkeys is reached only by keys made, and apps approved, in a passkey sign-in, while
  that passkey is saved.
- **Connected apps.** Settings → Connected apps lists the OAuth apps a person let in. Disconnect revokes the app's
  grants (its tokens stop at once, on `/mcp` and `/api/v1`, and its refresh tokens at `/oauth/token`) and removes the webhook endpoints it added for them, which
  are recorded with the app and shown as "added by <app> for <person>".
- **Answers.** JSON, never cached: `{ "error": "<code>", "message": "<sentence>" }` on errors. `401` only for a missing
  or bad token; anything refused after that is `403`. Lists are `{ data, next }`, with `?cursor=` and `limit` (1-100).
- **Limits.** Each key or app has one count a minute, whichever pages it calls, checked against the
  `apiCallsPerMinute` of the plan in force for each call; a call that runs then counts toward the day's
  `apiCallsPerDay`, which it shares with AI apps (`PLAN_LIMITS`). A call refused after sign-in (read only, a page it
  can't reach, a route that doesn't exist) counts toward the minute only; a missing or bad token isn't counted, and
  the editor never is. Every answer to a key or app that signed in has `X-RateLimit-Limit`, `-Remaining` and `-Reset`
  for the day and `X-RateLimit-Minute-Limit`, `-Minute-Remaining` and `-Minute-Reset` for the minute (resets in Unix
  seconds); a `429` has `Retry-After`.
- **Retries.** A write with `Idempotency-Key` runs once: the answer is kept 24 hours and given again to a repeat, with
  `Idempotent-Replayed: true`. A `5xx` or `429` isn't kept, so a retry runs again.
- **Not in the API.** Photo and file uploads, people and handovers, page settings, Pro, payouts, refunds and Stripe
  connections. No route moves money.
- **Before the migration.** Until the API keys migration is applied, OAuth tokens work, Settings → API keys says keys are
  almost ready, keys are refused (`401`) and a write with `Idempotency-Key` answers `503`.

### Custom domains

A page can live at a domain of its own, like `www.example.org`, through Cloudflare for SaaS custom hostnames. The
page's owner or an admin connects it in Settings → Custom domain and adds one CNAME record at their DNS company; the
page goes live there over HTTPS once Cloudflare and the record agree. To turn it on:

1. Pick a zone on your Cloudflare account (your site's own is fine) and turn on Cloudflare for SaaS: SSL/TLS → Custom
   Hostnames. The first 100 custom hostnames are free; Cloudflare charges for more.
2. Add two DNS records there, both proxied: `domains` and `*.domains` (AAAA `100::` works: the Worker answers, never an
   origin). Set Custom Hostnames → Fallback origin to `domains.<your zone>` and wait for it to be active.
3. Route every hostname on that zone to the Worker: `{ "pattern": "*/*", "zone_name": "<your zone>" }` in `routes`. If
   `MEDIA_URL` is on the same zone, add a route for it with no Worker first, so photos skip the Worker (it passes
   them on, as a safety net).
4. Make an API token with Zone → SSL and Certificates → Edit on that zone alone, and set it as the secret
   `CUSTOM_DOMAINS_API_TOKEN`. Set the vars `CUSTOM_DOMAINS_ZONE_ID` (the zone's id), `CUSTOM_DOMAINS_TARGET`
   (`domains.<your zone>`) and `SITE_URL`.

Who gets one: where you sell Pro, Agency or a domain plan (`STRIPE_DOMAIN_PRICE_ID`), a page with Pro, a page an Agency
account covers (one of its client pages) or a page with its own domain plan; where you sell none of them, any page. Pro
counts where the editor sells it: the store on, with a fee above 0. The domain plan is sold only to pages with neither
Pro nor Agency; one a page bought before stays until it's cancelled. A page that loses what covers it keeps its domain
30 days, and its owner and admins get an email when that starts and a week before it ends. A live domain that stops
working is emailed about and kept 7 days to work again; one that never connects is let go after 14.

Each domain gets its own CNAME target (`<10 letters>.domains.<your zone>`), and goes live only when Cloudflare says
it's active and its CNAME points at that target, so a record left over from someone else's connection can't put
another page on it. Only subdomains connect (`www.` or `links.`): the steps show how to forward the bare domain to them.

While custom domains are on, the Worker answers only your site's host (`SITE_URL`, and its `www.`), `MEDIA_URL`'s host
and pages' live domains. Every other host that reaches it, a `workers.dev` preview included, gets a plain "Page not
found": never the editor, sign-in or OAuth.

### Updating

Read the [changelog](CHANGELOG.md) first, then move to the new release:

```sh
git fetch --tags
git checkout v1.1.0          # the release you want
pnpm install
pnpm wrangler d1 migrations apply stomp --remote
pnpm run deploy
```

Apply the migrations before you deploy: the new code expects its tables.

## Configuration

The Worker reads its settings from bindings, vars and secrets. `src/worker/env.ts` describes every one; the template
`wrangler.jsonc` sets up the bindings.

### Bindings

| Binding | Kind | Needed | What it does |
|---|---|---|---|
| `DB` | D1 database | Yes | Pages, blocks, accounts, sessions, stats, subscribers, contacts and orders. |
| `MEDIA` | R2 bucket | Yes | Photos and videos on pages. Every file in it is public. |
| `FILES` | R2 bucket | Yes | The store's product files. Private: served only through signed download links. |
| `OAUTH_KV` | KV namespace | Yes | OAuth clients, grants and tokens for the owner MCP server. |
| `ASSETS` | Static assets | Yes | The editor's build and the files in `public/`. |
| `EMAIL` | Email Sending | In production | Sign-in links and codes, confirmations, notices and receipts. Without it, nothing is emailed. |
| `AI` | Workers AI | Recommended | Page drafts, Monday summaries, AI photos, card scans, and AI checks on text and photos. |
| `IMAGES` | Cloudflare Images | Optional | Shrinks photos over 2 MB, and iPhone (HEIC) photos, that the device couldn't. |
| `AUTH_LIMITER` | Rate limit | Recommended | 10 sign-in requests a minute per IP. |
| `HIT_LIMITER` | Rate limit | Recommended | 60 page views or clicks a minute per IP and page. |
| `VISITOR_LIMITER` | Rate limit | Recommended | 5 subscribes, messages or reports a minute per IP. |

`OAUTH_PROVIDER` is added by `@cloudflare/workers-oauth-provider`; there's nothing to set. Four cron triggers run the
background jobs: daily clean-ups, Monday's summaries at 15:00 UTC, hourly feeds, shops, release reminders, retries
and Mailchimp's Send everyone so far runs, and every minute, webhooks (up to 150 a minute). Workers Free allows 5 cron triggers per account. Without the
minute trigger, the hourly one sends webhooks: up to an hour late, and at most 100 an hour.

### Vars

Public values, in `vars` in `wrangler.jsonc`. The defaults are the template's.

**Your site**

| Var | Default | What it does |
|---|---|---|
| `SITE_URL` | none | Your public address, like `https://example.com`. Emails the cron jobs send link to it: Monday summaries, release reminders, getting-started emails and delivery retries. Without it, those emails wait. New contact cards link to it too, and scanning recognizes its pages. |
| `MEDIA_URL` | none | A custom `https://` domain on the `MEDIA` bucket, like `https://media.example.com`, for photo and video links. Without it, the Worker serves them at `/media/`. Ignored while `DEV_MODE` is on. |
| `CONTACT_EMAIL` | none | Your public contact address. Visitors' abuse reports are emailed to it, and the report form, the purchases page and the editor show it. Hidden while unset. |
| `ADMIN_EMAILS` | none | Comma-separated emails that may open `/admin`, the growth and health dashboard. |
| `CUSTOM_DOMAINS_ZONE_ID` | none | The Cloudflare zone with Cloudflare for SaaS on. Pages' own domains become custom hostnames there. Custom domains are off until this, `CUSTOM_DOMAINS_TARGET`, the secret `CUSTOM_DOMAINS_API_TOKEN` and `SITE_URL` are all set. |
| `CUSTOM_DOMAINS_TARGET` | none | The zone's fallback origin, like `domains.example.com`. Each domain is pointed at its own name under it (`k7f3q9x2ab.domains.example.com`), so `*.domains.example.com` must reach the zone too. |

**Email**

| Var | Default | What it does |
|---|---|---|
| `EMAIL_FROM` | `CONTACT_EMAIL` | The address the site's own emails come from, where replies reach a person: Monday summaries, abuse reports, buyers' receipts and downloads, getting-started emails, takedown notices and the sales-tax watch. |
| `EMAIL_FROM_LOGIN` | `EMAIL_FROM` | The address for sign-in links and codes, subscription confirmations, relayed messages and swapped contacts, passkey notices, invites and handovers, purchase-library codes, and release reminders. |
| `MAILING_ADDRESS` | none | Your postal address, printed at the foot of getting-started emails. They send only while it's set. |

Both senders must be listed in `send_email` → `allowed_sender_addresses`. With neither sender nor `CONTACT_EMAIL` set,
no email is sent.

**Store**

| Var | Default | What it does |
|---|---|---|
| `STORE_ENABLED` | `"0"` | `"1"` turns on selling: its routes, editor screens and AI tools. Needs the Stripe settings. |
| `PLATFORM_FEE_PERCENT` | `"0"` | Your fee on each sale, in percent of what the buyer pays for, never of shipping or tax. Decimals are fine (`"2.5"`). A value that isn't a number from 0 to below 100 means no fee, and an error in the log. |
| `PRO_MONTHLY_USD` | none | What Pro costs a month, in dollars (`"15"`). Pro takes the fee away for a page, and covers its [custom domain](#custom-domains) where those are on. It's offered only with a fee above 0, this, `STRIPE_PRO_PRICE_ID` and `STRIPE_PORTAL_CONFIGURATION_ID` all set. |
| `STRIPE_PRO_PRICE_ID` | none | Pro's monthly price on your Stripe account. It must cost what `PRO_MONTHLY_USD` says. |
| `STRIPE_PORTAL_CONFIGURATION_ID` | none | The Customer Portal configuration (`bpc_…`) where Pro and Agency subscribers manage their plan. |
| `STRIPE_AGENCY_PRICE_ID` | none | Agency's graduated monthly price on your Stripe account ([Selling with Stripe](#selling-with-stripe), step 6). Agency is sold only with this, the portal configuration and the four `AGENCY_` numbers set and valid. |
| `AGENCY_MONTHLY_USD` | none | What Agency costs a month with up to `AGENCY_INCLUDED_CLIENTS` client pages, in dollars (`"20"`; cents allowed, `"9.50"`). |
| `AGENCY_INCLUDED_CLIENTS` | none | Client pages the monthly price includes (`"10"`). A client page is one the account owns or helps run as an admin or editor. |
| `AGENCY_EXTRA_CLIENT_USD` | none | What each client page past the included ones adds a month, in dollars (`"2"`; cents allowed, `"0.75"`). |
| `AGENCY_MAX_CLIENTS` | none | Client pages an Agency account may have without asking (`"100"`). Past it, the editor says to email `CONTACT_EMAIL`; raise one account's cap by hand in `account_plans.max_clients`. |
| `STRIPE_DOMAIN_PRICE_ID` | none | The domain plan's yearly price on your Stripe account: it covers a [custom domain](#custom-domains) on one page that has neither Pro nor Agency. Sold only with this, `DOMAIN_YEARLY_USD` and the portal configuration set. |
| `DOMAIN_YEARLY_USD` | none | What the domain plan costs a year, in dollars (`"15"`; cents allowed). It must match the price. |
| `TAX_WATCH_EMAIL` | `CONTACT_EMAIL` | Who gets the weekly sales-tax watch while the store is on: sales per US state over 12 months, with states near a threshold flagged. |
| `PAYMENT_PROVIDER` | `stripe` | Which payment provider sellers use. Only `stripe` works today. |

**Plans**

Every feature works on every plan; a plan only changes how much of it a page gets.

| Var | Default | What it does |
|---|---|---|
| `PLAN_LIMITS` | none | How much each plan allows, as JSON: `{"free": {…}, "pro": {…}, "agency": {…}}`, with any of the limits below. Pro's numbers apply to pages with Pro, Agency's to an Agency account's client pages (the pages it owns or helps run) and to the account itself. A limit left out, or that isn't a whole number from 0 up, keeps its default; a value that isn't JSON keeps them all. Either way the log says what was wrong. |

| Limit | Default (free and Pro / Agency) | What it counts |
|---|---|---|
| `pagesOwned` | 25 / 25 | Pages one account owns. Per account, from the free plan's numbers. An Agency account goes by its client cap instead (`AGENCY_MAX_CLIENTS`). |
| `pagesManaged` | 1,000 / 1,000 | Pages one account helps run (admin or editor) without owning them. Per account, from the free plan's numbers. An Agency account goes by its client cap instead. |
| `helpers` | 9 / 25 | People who help run a page besides its owner, pending invites included. Per page. People whose account has Agency never count. |
| `connections` | 5 / 25 | Newsletter, spreadsheet and webhook connections. Per page. |
| `contacts` | 10,000 / 100,000 | Contacts a page keeps. Per page. |
| `apiCallsPerDay` | 2,000 / 25,000 | REST API calls and AI-app calls (owner MCP tool calls) a day, together, starting again at midnight UTC. A Pro page has its own count; any other call counts for the person making it, across all their pages. Calls by an Agency account or its staff use the account's pool: Agency's number times its billed client pages (at least `AGENCY_INCLUDED_CLIENTS`). The editor never counts. |
| `apiCallsPerMinute` | 60 / 1,200 | REST API calls a minute, per API key or OAuth app, from the plan of the day's count the call goes to. AI apps over MCP have only the day's count. |
| `webhookEndpoints` | 5 / 50 | Webhook endpoints. Per page. |
| `webhookDeliveriesPerDay` | 500 / 10,000 | Webhook requests a day, retries and tests included, starting again at midnight UTC. Per page; an endpoint an Agency account or its staff made uses the account's pool instead (per billed client page, shared). Past it, deliveries wait for the next day and go oldest first; one still waiting after 7 days isn't sent. The page's owner and admins get one email a day while that happens. |
| `staff` | 0 / 10 | Agency staff: people with the account's role on every client page, as an admin at most. Per account. |

Agency's built-in numbers matter only where Agency is sold. Limits are checked
when something is added, so a page over a lower limit (its Pro ended, or the number went down) keeps what it has and
can't add more until it's back under.

**Sign-in and integrations**

| Var | Default | What it does |
|---|---|---|
| `TURNSTILE_SITE_KEY` | none | Turnstile's site key. Turnstile is off until this and its secret are set. |
| `GOOGLE_CLIENT_ID` | none | Google OAuth client id. "Continue with Google" shows once this and its secret are set. |
| `SPOTIFY_CLIENT_ID` | none | Spotify client id. With its secret, music buttons find the Spotify version of a song. |

### Secrets

Set with `pnpm wrangler secret put <NAME>`, or in `.dev.vars` locally. Never in `wrangler.jsonc` or code.

| Secret | What it does |
|---|---|
| `STRIPE_SECRET_KEY` | A Stripe restricted key (`rk_…`) for the store and Pro. |
| `STRIPE_CONNECT_WEBHOOK_SECRET` | Signing secret of the `/stripe/connect` webhook. |
| `STRIPE_PLATFORM_WEBHOOK_SECRET` | Signing secret of the `/stripe/platform` webhook. |
| `TURNSTILE_SECRET_KEY` | Turnstile's secret key, for Siteverify. |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret. |
| `SPOTIFY_CLIENT_SECRET` | Spotify client secret. |
| `INTEGRATIONS_KEY` | 32 random bytes, base64. Encrypts newsletter API keys. Without it, connections stay off. |
| `CUSTOM_DOMAINS_API_TOKEN` | A Cloudflare API token with Zone → SSL and Certificates → Edit on the `CUSTOM_DOMAINS_ZONE_ID` zone, and nothing else. It makes and removes pages' custom hostnames. |

### Local only

| Name | What it does |
|---|---|
| `DEV_MODE` | `"1"` in `.dev.vars`: sign-in links show on screen instead of being emailed, nothing is emailed, photos are served from the Worker, and Stripe takes only test keys. |

> [!WARNING]
> Never set `DEV_MODE` in production. It shows every sign-in link on screen, so anyone could sign in as anyone.

### Your own pages

The core has no terms, privacy policy, guidelines or help pages of its own. Serve yours with your site's routes and
name them in `links` ([Sites on the core](#sites-on-the-core)). Each link appears only once it's set:

| Link | Where it shows |
|---|---|
| `terms`, `privacy` | The footer of the core's pages. |
| `guidelines` | The footer and the report form. |
| `buyerTerms` | Every buy sheet, next to the refund policy. |
| `help` | The editor's "Help and guides". |
| `examples`, `selling`, `signups` | Three of the getting-started emails, which are skipped while their link is unset. |

### Still in code

Your domain, senders, fee and pages all come from config. What still names stomp.to is the product itself, which
[TRADEMARKS.md](TRADEMARKS.md) lets you keep:

- The name "stomp.to" in the interface, the email display names ("stomp.to", "Sam via stomp.to"), the MCP servers'
  names, the passkey prompt and the "Made with stomp.to" badge, which owners can turn off.
- The User-Agent of outgoing requests (feeds, shops, books, newsletter connections, scans and badge checks), which
  names `stomp.to` and `https://stomp.to`.
- The icons in `public/`, which are the stomp.to mark. Swap in your own: TRADEMARKS.md says how. The sharing image,
  `public/og.png`, has no logo and no price on it; replace it too if you like, with its alt text in `SiteOptions.pitch`.

## Develop and test

```sh
pnpm install
pnpm wrangler login             # once: Workers AI has no local version, so dev reaches your account for it
echo 'DEV_MODE=1' > .dev.vars   # sign-in links show on screen instead of being emailed
pnpm db:migrate:local           # create the local D1 tables
pnpm dev                        # http://localhost:5173
```

`pnpm dev` connects the `AI` binding to Workers AI on your Cloudflare account as it starts, so it needs the login (or a
`CLOUDFLARE_API_TOKEN`), and AI features you try in dev count toward your account's Workers AI use. Everything else
(D1, R2, KV, email) stays on your machine, and tests need no login at all.

Open `/login`, type any email, and follow the link that shows up. To try Turnstile locally, add Cloudflare's test keys
to `.dev.vars`: `TURNSTILE_SITE_KEY=1x00000000000000000000AA` (`3x00000000000000000000FF` forces the checkbox) and
`TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA`. Tests ignore them.

| Command | What it does |
|---|---|
| `pnpm dev` | The Worker and the editor with hot reload, on local D1, R2 and KV. |
| `pnpm test` | Every test, in the Workers runtime (Vitest with `@cloudflare/vitest-plugin`). |
| `pnpm test:watch` | The same, rerunning as you save. |
| `pnpm typecheck` | TypeScript over `src/`, `test/` and the configs. |
| `pnpm build` | The production build, as `pnpm run deploy` makes it. |
| `pnpm run deploy` | Builds, then deploys with `wrangler.jsonc` to your Cloudflare account. `deploy:core` is the same. |
| `pnpm db:generate` | A new migration in `migrations/` after you change `src/worker/db/schema.ts`. |
| `pnpm db:migrate:local` | Applies migrations to the local database. |
| `pnpm e2e` | Signs in to the owner MCP server over real HTTP, end to end. Run it against `pnpm dev`. |

Tests never call Workers AI, Stripe, Google or real email: they use the fakes in `test/fixtures/`. A few data files
have their own scripts: `node scripts/fonts/copy-fonts.mjs` (fonts and their licenses),
`node scripts/update-disposable-domains.mjs` (throwaway email domains, refreshed monthly by a workflow), and
`node scripts/images/icons.mjs` and `sh scripts/images/render.sh` (icons and the sharing image). The image scripts
are macOS only: they drive Google Chrome from its macOS path and use `sips` and `ffmpeg`.

## Architecture

| Path | What's there |
|---|---|
| `src/shared/` | Rules the Worker and the editor share: handles, URLs, social platforms, themes, fonts, schemas, moderation. |
| `src/worker/worker.ts` | `createWorker(site)`: the OAuth provider in front of the app, the owner MCP server and the cron jobs. |
| `src/worker/app.ts` | `createApp(site)`: the Hono app with sign-in, the editor API, OAuth, the public MCP servers and pages. |
| `src/worker/options.ts` | `SiteOptions`, the plugin API for a site built on the core. |
| `src/worker/services/` | All business logic. The REST API and both MCP servers are thin clients of it. |
| `src/worker/mcp/` | The owner MCP server (`owner.ts`, with the store's tools in `store.ts`) and the public one (`public.ts`). |
| `src/worker/routes/` | Hono routes: auth, editor API, public pages, public MCP, OAuth consent, Stripe webhooks, admin. |
| `src/worker/render/` | Server-rendered pages, the core's home page, `llms.txt`, JSON-LD, the server card and sitemaps. |
| `src/worker/auth/` | Email links and codes, passkeys, Google, sessions. |
| `src/worker/payments/` | Seller payments behind one interface. `payments/stripe/` is the only code that calls Stripe for sellers. |
| `src/worker/billing/` | Platform billing (Pro) behind one interface. `billing/stripe/` is Stripe Billing. |
| `src/worker/db/` | The Drizzle schema and client. |
| `src/app/` | The editor, a React app at `/edit`, `/stats`, `/connect` and `/login`. |
| `migrations/` | D1 migrations, made by `pnpm db:generate`. |
| `public/` | Icons, the sharing image and the fonts, served as static files. |
| `test/` | Tests that run in the Workers runtime. |

### Sites on the core

`src/worker/index.ts` runs the core on its own: `createWorker()` with no options gives a plain home page, a sitemap of
it, small default rules and no links to pages it doesn't have. A site adds its own pages, links and rules through
`SiteOptions`, without changing the core. What differs between deployments of the same site (domain, senders, fee) stays
in wrangler config.

```ts
// worker.ts: your site's entry, set as "main" in its wrangler config
import { Hono } from "hono";
import type { AppEnv } from "./src/worker/env";
import type { SiteOptions } from "./src/worker/options";
import { createWorker } from "./src/worker/worker";

const routes = new Hono<AppEnv>()
  .get("/terms", (c) => c.html("<h1>Terms</h1>"))
  .get("/showcase", (c) => c.html("<h1>Pages we love</h1>"));

const site: SiteOptions = {
  routes, // tried before the core's public pages; a "/" route replaces the home page
  links: { terms: "/terms", buyerTerms: "/terms#buyers", guidelines: "/terms#rules" },
  discovery: { pages: () => [{ path: "/", name: "Home" }, { path: "/showcase", name: "Showcase" }] },
  moderation: { rules: { reservedHandles: ["showcase"] } }, // the core already reserves terms, privacy, pricing…
};

export default createWorker(site);
```

| Option | What it adds |
|---|---|
| `routes` | A Hono app mounted after the API and before the public pages and the `/{handle}` catch-all. |
| `chrome` | The header, footer and CSS of the site's pages, the feeds every page links to, and an "about" link. |
| `discovery` | The site's pages for `/sitemap.xml` and `llms.txt`, its pricing page, extra `llms.txt` lines, and the version its MCP server card gives (the app's, from `package.json`, without it). |
| `links` | The site's own pages the core links to: `terms`, `privacy`, `guidelines`, `buyerTerms`, `help`, `examples`, `selling` and `signups` ([where each shows](#your-own-pages)). |
| `pitch` | How the site describes itself where the core speaks for it: the server card, how `llms.txt` opens, the sign-in screen, the page for an unclaimed handle, one getting-started email and the sharing image's alt text. The core's own words promise nothing about price and name no other service; a site that's free, or compares itself with others, says so here. |
| `moderation` | Word lists, reserved handles and AI check prompts, added to the core's defaults. |

Every top-level route a site adds must be a reserved handle, or someone could claim it as a page. The core already
reserves its own routes and the pages a site is likely to add (`terms`, `privacy`, `guidelines`, `help`, `pricing`,
`blog` and more). A site's moderation rules apply to the requests and cron runs of the app built with them, and
nowhere else; its AI check prompts are read once per isolate, so run one site per Worker.

The core never imports a site: `test/boundary.test.ts` fails if `src/` reaches outside itself. Need a hook the options
don't have? Add a small, generic one to `options.ts`.

### Payments and billing

Two seams keep money code in one place each:

- **Seller payments** (`src/worker/payments/`). The store's business code (`services/checkout.ts`, `orders.ts`,
  `sellers.ts`, the webhook route) only sees the types in `payments/types.ts` and gets a provider from
  `paymentsFor(env)`. The `SellerPayments` interface covers seller accounts, onboarding, checkouts, refunds, disputes,
  the platform fee and webhooks. Stripe is the only adapter.
- **Platform billing** (`src/worker/billing/`). Pro and Agency are reached only through `platformBilling(env)` and the
  `PlatformBilling` interface: whether a page has Pro or an account has Agency, their status, checkout, the billing
  portal, the Agency bill's client count and webhooks. Only `billing/` reads `pro_plans` and `account_plans` (a page's
  handover is the one exception, in `services/members.ts`).

`test/payments/boundaries.test.ts` checks the seams: only the adapters import Stripe's SDK, and nothing outside each
folder reaches past its `index.ts`.

**Adding a payment provider**

1. Record the provider on seller accounts and orders first. Today neither says which provider it belongs to, so
   `paymentsFor` is pinned to Stripe: switching would send every existing seller and order to the wrong provider.
2. Add a folder beside `payments/stripe/` that implements `SellerPayments`, mapping the provider's events to
   `PaymentEvent` and its failures to `PaymentError`.
3. Add a case for it in `paymentsFor` (`payments/index.ts`), named by `PAYMENT_PROVIDER`.
4. Run the store's flows on it. `test/payments/fakeProvider.test.ts` shows how: it runs sales, refunds, disputes,
   failed and expired checkouts on a provider that isn't Stripe, registered with `registerTestPaymentProvider`.

## Releases and versioning

stomp.to follows [Semantic Versioning](https://semver.org). Each release is a tag like `v1.2.0` and a
[GitHub Release](https://github.com/SierraHost/stomp.to/releases) whose notes come from that version's section in
[CHANGELOG.md](CHANGELOG.md).

- **Patch** (`1.0.1`): fixes, nothing to change on your side.
- **Minor** (`1.1.0`): new features and new optional settings. May add migrations.
- **Major** (`2.0.0`): something you run or call changes, such as a setting, a route or an MCP tool. The changelog
  says what to do.

To cut a release, move the **Unreleased** notes under a new `## [x.y.z] - YYYY-MM-DD` heading, set `version` in
`package.json` to match, and push the tag `vx.y.z`. The release workflow checks, tests and builds that tag, then
publishes the release. The hosted stomp.to deploys pinned releases too.

Between releases, the list of throwaway email domains (`src/worker/data/disposable-domains.txt`) refreshes itself:
on the first of each month, a workflow runs `scripts/update-disposable-domains.mjs` and opens a pull request with
whatever changed. `CHECK_FRESHNESS=1 pnpm test` also fails once the list is more than six months old.

## Security

Please report security problems privately. See [SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the steps, and [CLAUDE.md](CLAUDE.md) has
the conventions the code follows, for people and AI agents alike.

## License and trademarks

The code is [MIT licensed](LICENSE). The stomp.to name, logo and icons are trademarks of Sierra Host LLC; see
[TRADEMARKS.md](TRADEMARKS.md) for what that means for your own copy. Fonts and other third-party material keep their
own licenses, listed in [NOTICE.md](NOTICE.md).

## Authors

stomp.to is made by [Sierra Host LLC](https://stomp.to), which holds the copyright to its work; contributors keep the
copyright to theirs and license it under MIT. It's maintained by
[David Sudarma](https://github.com/riceguitar) and [Chris Thompson](https://github.com/ChrisThompsonTLDR), with help
from [everyone who has contributed](https://github.com/SierraHost/stomp.to/graphs/contributors). See
[AUTHORS.md](AUTHORS.md).
