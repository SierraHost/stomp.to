# Changelog

Every release of stomp.to's core, newest first: what changed for the people who run it, and what to do about it.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Each release's notes on GitHub come from its section here,
so keep each heading exactly as `## [x.y.z] - YYYY-MM-DD`.

Write new entries under **Unreleased**, in plain words, grouped as **Added**, **Changed**, **Fixed**, **Removed** or
**Security**. Say when a release needs a migration, a new setting or a step on your side.

## [Unreleased]

### Fixed

- A contact card's saved contact now carries the page's profile photo when it's a JPEG and the card has no photo of its
  own, until the owner turns Include my photo off. Before, the photo went on only when the owner turned it on, and
  every new profile photo took it off again, while a Full card at the top of the page kept showing the profile photo:
  the page looked right, but the contact a visitor saved had no picture. A card the owner turned the photo off on
  remembers it (`photoOff` in the block's data); cards from before this release read as on. The email signature and
  the owner tools' page summary use the same photo.
- A plain `http://` address (an old link, or someone typing the site's name) no longer fails with Cloudflare error
  1101. It redirects to `https://`: 301 for GET and HEAD, 308 for other methods so a POST stays a POST. `http://www.`
  goes to `https://` without `www.` in one step. localhost, `127.0.0.0/8` and `::1` keep plain http for local
  development. `@cloudflare/workers-oauth-provider` 1.4.0 refuses an http address anywhere but localhost, so since
  that update every plain-http request the Worker handled threw.

### Removed

- "Send everyone to one link": the page setting, the `redirect` field of the settings API and of the `update_profile`
  MCP tool, and `redirectsTo` in a page's `profile.json`. A phishing page used it to hide its target behind a trusted
  address. A redirect already stored stops working when you update, and visitors see the page again. There's no
  migration, and a `redirect` sent to the API is ignored.

### Security

- The click links in tracked emails (`/mail/c/<id>?u=…`) could send people to another site. The check let a path like
  `/%09/evil.example` through as a path on the site; the Worker's own URL parsing then dropped the tab, read
  `//evil.example` and redirected there. The address is now checked again after parsing, and anything that isn't on the
  site goes to the home page.
- `cross-spawn` (pulled in by `@modelcontextprotocol/sdk`) is now 7.1.2 or later, and `drizzle-kit`'s esbuild is now
  0.25, through `pnpm.overrides` in package.json. This clears GitHub's alerts for cross-spawn below 7.1.1 and esbuild
  0.24.2 and below. Neither runs in the Worker: cross-spawn starts local MCP servers on a computer, and that esbuild
  only loads `drizzle.config.ts` for `pnpm db:generate`.

## [1.1.0] - 2026-12-07

Plans and limits, webhooks, a REST API with API keys, Agency accounts, more Mailchimp choices and custom domains. To
update, apply migrations 0014 to 0018 and add the every-minute cron trigger (`* * * * *`) to your `wrangler.jsonc`.
AI apps now have a daily cap of 2,000 tool calls per person, which `PLAN_LIMITS` changes. The notes below say what each
feature needs.

### Added

- Webhooks: each page can send signed events to its own endpoints (`subscriber.confirmed`, `subscriber.unsubscribed`,
  `message.received`, `contact.swapped`, `contact.added`, `order.paid`, `order.refunded`, `order.free_claimed`,
  `page.changed`), managed by owners and admins in Settings → Webhooks and at `/api/page/webhooks`. Needs migration
  0014 and `INTEGRATIONS_KEY`. Webhook and Google Sheets connections are unchanged. README.md, Webhooks, has the
  payload, the headers and how to check a signature.
- `PLAN_LIMITS`, a new setting: how much each plan allows, as JSON (`{"free": {…}, "pro": {…}}`). It sets the pages
  one account can own, the people besides the owner on a page, a page's connections and contacts, and API and AI-app
  calls a day. Pro's numbers apply to pages with Pro. Left empty, pages, people, connections and contacts keep the
  numbers they had before, on every plan. A wrong value never stops a request: the default stands in, and the log says what
  was wrong. README.md, Configuration, lists each limit.
- A REST API at `/api/v1` for scripts and apps: pages, blocks, profile and design, social icons, subscribers,
  messages, contacts, sales, stats and webhook endpoints, through the same services and checks as the editor. It takes API keys, made in
  the editor's new Settings → API keys (read only or read and write, for chosen pages or every page), and the OAuth
  tokens your provider issues. Its reference is at `/api/docs`, with an OpenAPI file at `/api/v1/openapi.json`, and
  `/llms.txt` links both. Writes take an `Idempotency-Key`, kept 24 hours.
- `apiCallsPerMinute` in `PLAN_LIMITS` now limits REST API calls a minute, per key or app (default 60).
- Migration 0015 adds `api_keys`, `api_key_pages` and `api_idempotency`. Before it's applied, the REST API takes OAuth
  tokens; keys and `Idempotency-Key` need it. The daily job clears idempotency keys older than a day.
- Settings → Usage in the editor, and `GET /api/page/usage` behind it: what a page uses of each limit (people,
  connections, contacts, today's API and AI-app calls), with what Pro allows near a limit where you sell Pro.
- An every-minute cron trigger (`* * * * *`) sends webhooks and their retries, up to 150 a minute; add it to your
  `wrangler.jsonc`. Without it the hourly trigger sends them: up to an hour late, and at most 100 an hour.
- Mailchimp connections choose who they get: new subscribers (as before), contact swaps, contacts you scan or add, and
  people who message you. Each kind has its own tag (`stomp.to`, `stomp.to swap`, `stomp.to contact`,
  `stomp.to message`). Only subscribers go in as subscribed. Everyone else goes in as `transactional`, or as `pending`
  with Mailchimp's opt-in email if the owner picks it. People already in the audience keep their status and fields and
  only gain tags. Only people with an email are sent; phone numbers never are.
- Send everyone so far: sends a Mailchimp connection's existing people through Mailchimp's batch API, one run at a time
  per connection and 3 a day, with progress in the editor, in `list_connections` and at
  `GET /api/v1/pages/{page}/integrations`. Start it in the editor or at
  `POST /api/v1/pages/{page}/integrations/{id}/send-all`. The hourly cron moves runs along.
- A Mailchimp connection can cover every page its maker owns or helps run as an admin, now and later, or chosen ones,
  with each person tagged by their page and kind: `stomp.to/maya` for its subscribers, `stomp.to/maya swap`,
  `stomp.to/maya contact` or `stomp.to/maya message` for the rest (from the site's own address). It counts as one
  connection on each page it covers, and stops on a page at once when its maker can no longer admin it there. Other
  admins can take it off their page, and only that page's admins can add it back (`POST
  /api/page/connections/:id/restore`); only its maker can change it or remove it everywhere.
- Agency, a plan for one account and the client pages it runs: the pages it owns or helps run as an admin or editor.
  Client pages get Agency's limits from `PLAN_LIMITS` (`"agency": {…}`), and an account can have up to its client
  cap. It's billed monthly through Stripe for its client pages, with a graduated price. Agency raises limits only: a
  client page still pays the selling fee unless it has its own Pro. Five new settings sell it, all empty in the
  template (no Agency): `STRIPE_AGENCY_PRICE_ID`, `AGENCY_MONTHLY_USD`, `AGENCY_INCLUDED_CLIENTS`,
  `AGENCY_EXTRA_CLIENT_USD` and `AGENCY_MAX_CLIENTS` (prices may have cents). README.md, Selling with Stripe, step 6,
  says how to make the price. Agency uses Pro's Customer Portal configuration and webhook events.
- Agency staff: an Agency account invites people by email (up to `staff` in `PLAN_LIMITS`, 10 by default) who then
  get its role on every client page, as an admin at most, worked out live: removing someone takes effect everywhere at
  once. Staff can't buy or manage Pro, hand a page over or connect payouts, invite their own address or change their own
  role on a page they reach as staff (a role of their own would outlast the link), need a passkey where a page requires one,
  and show read-only in a client page's People. Staff invites use `/invite` like page invites. `POST /api/page` takes
  `forAccount`, so staff can make a page owned by the account they work for.
- Settings → Plan and Settings → Staff in the editor, for the account itself: Agency's price for the client pages it
  runs now, checkout and Stripe's portal, the cap, today's shared pools; and the account's staff, or the accounts
  someone is on the staff of. Behind them: `GET /api/account/plan`, `POST /api/account/plan/checkout` and `/portal`,
  and `/api/account/staff`. `/api/me` gains `account`. A daily job sets each Agency bill's client count at Stripe, on
  its own cron trigger, `37 4 * * *`: add it to your `wrangler.jsonc` if you sell Agency.
- All my pages (`/edit/pages`, and `GET /api/pages` behind it): every page someone owns or helps run, with its owner,
  their role, its plan, views and clicks over 7 and 30 days, confirmed subscribers (not for editors) and the last
  change. Pages that require a passkey the session doesn't have show no numbers. The page switcher links to it, and
  becomes a button to it past five pages.
- `list_pages`, an owner MCP tool ("List my pages"): every page the person owns or helps run, one line each, with the
  owner, their role, the plan, views and clicks over 7 and 30 days, subscribers and the last change. It counts toward
  the person's own API and AI-app calls, not a page's. 36 owner tools now, 40 with the store on.
- Agency's shared pools: API and AI-app calls by an Agency account or its staff, about any page or none, count
  toward the account's pool (`api:acct:<id>`), and so do webhook deliveries from endpoints they made (`hook:acct:<id>`):
  Agency's `apiCallsPerDay` and `webhookDeliveriesPerDay` times the client pages on its bill. A client's own calls and
  endpoints keep using their own counts. At the end of a pool, the message says to email `CONTACT_EMAIL` for more.
- Two limits in `PLAN_LIMITS`: `pagesManaged` (pages an account helps run without owning them; 1,000 by default, so
  nothing changes) and `staff` (Agency staff; none on free and Pro).
- Migration 0016 (`account_plans`, `agency_staff`, `agency_invites`). The code works before it's applied: no one has
  Agency until then, and buying it says it's almost ready. Apply it with `pnpm wrangler d1 migrations apply stomp
  --remote`.
- Custom domains: a page's owner or an admin connects a domain (`www.example.com`) in Settings → Custom domain, with
  steps for their DNS company, and the page goes live there through Cloudflare for SaaS once its CNAME points at its
  own target. Needs `CUSTOM_DOMAINS_ZONE_ID`, `CUSTOM_DOMAINS_TARGET`, `CUSTOM_DOMAINS_API_TOKEN` and `SITE_URL`, the
  `*/*` route on that zone, and migration 0018 (README.md, Custom domains). Where you sell Pro, Agency or a domain
  plan, only pages they cover can have one (a page with Pro, an Agency client page, or a page with its own domain
  plan), and a domain keeps working 30 days after its page loses that cover. Only the
  page itself lives on the domain; its forms post to your site, which asks for one more tap there while Turnstile is
  on. While custom domains are on, any host that's neither your site's, `MEDIA_URL`'s nor a page's domain (a
  `workers.dev` preview included) gets a plain not-found page. The daily housekeeping checks domains, sends the grace emails and lets go of domains that never connected
  within 14 days. A live domain that stops working (a certificate being renewed doesn't count) goes back to pending,
  its owner and admins are emailed, and it's let go if it doesn't work again within 7 days. `GET`, `PUT` and `DELETE /api/page/domain` behind it; `/api/config` gains `customDomains`.
- A domain plan: a yearly price (`STRIPE_DOMAIN_PRICE_ID`, `DOMAIN_YEARLY_USD`, both empty in the template) that
  covers a custom domain on one page that has neither Pro nor Agency (one bought before either came stays until it's
  cancelled). Owners and admins buy it on Stripe's checkout
  and manage it in Stripe's portal (`POST /api/page/domain/plan/checkout` and `/portal`). It shares Pro's portal
  configuration and webhook, and its subscriptions carry `metadata.kind = "domain"`. `/stripe/platform` is open while
  a domain plan is sold, even with the store off. Like Pro, a page can't change hands while its domain plan bills.
- Migration 0018: `page_domains` (one row per page with a custom domain) and `domain_plans` (a page's yearly domain
  plan). The code works before it's applied: no page has a domain or a domain plan until then, and connecting one
  says it's almost ready.

### Changed

- The monthly refresh of throwaway email domains starts CI on its pull request by itself. You no longer close and
  reopen the pull request to run the tests.
- Migration 0017 adds `account_connections`, `connection_pages`, `connection_job_meta` and `connection_backfills`.
  Until it's applied, existing connections work as before and the new choices say they're almost ready.
- A connection that sends only subscribers sends exactly the request it always did. Kit, beehiiv, Klaviyo, Flodesk,
  Google Sheets and webhook connections don't change.
- People whose account has Agency never count toward a page's people, and can always be invited: so a client on a
  full free page can let their agency in. A full page's message now says "1 helper" or "9 helpers", and what raises
  the number where you sell Pro or Agency.
- Limit messages for pages an account owns now say what Agency allows, where you sell it. A handover to someone who
  owns as many pages as they can says the same as making a new page.
- `/stripe/platform` also exists while the store is off, if you sell Agency.
- With `SITE_URL` set, only your site's own `www.` host is sent to the site; another `www.` host (a page's own
  `www.` domain) is left alone. Without `SITE_URL`, any `www.` host is still sent to the host without it.
- The subscribe and reminder forms on a page post to the site's full address (`https://example.com/<handle>/subscribe`)
  instead of a path, so they work from a page's own domain too.
- A page with a live custom domain gives that domain as its address everywhere: its canonical link, `og:url`,
  JSON-LD, `profile.json`, `llms.txt` and visitor MCP. `/<handle>` on your site still shows it, and
  `/pages_sitemap.xml` leaves it out (its domain has its own `sitemap.xml`). QR codes keep your site's address.
- AI apps connected through the owner MCP server now have a daily cap: 2,000 tool calls a day for each person, across
  their pages, or a Pro page's own count (`apiCallsPerDay` in `PLAN_LIMITS`). Past it, a tool answers with an error
  that says when the count starts again (midnight UTC), and doesn't run. Listing tools isn't counted, and neither is
  the editor. Before, there was no cap; it's there so a runaway script can't run up costs.
- `PLAN_LIMITS` also takes `webhookEndpoints` and `webhookDeliveriesPerDay`, per page (defaults 5 and 500).
- API calls and AI-app calls share one daily allowance (`apiCallsPerDay`), so its label and messages say "API and
  AI-app calls". The daily job also clears the REST API's old per-minute counters.
- OAuth connections (AI apps, and apps on the REST API such as Zapier) now expire after 30 days unused, not 30 days
  after they were approved: each token refresh keeps the grant another 30 days (the provider's `refreshTokenIdleTTL`).
  An automation that runs every day no longer has to be reconnected each month. Disconnect still stops one at once:
  `/oauth/token` now refuses a disconnected grant's refresh tokens and codes too (`revoked_grants`), and the daily job
  keeps a disconnected grant's row 31 days and an hour, or longer while the provider's storage still holds the grant.
- Webhooks: an endpoint an OAuth app added (a REST hook, such as a Zap's) is removed the first time it answers
  `410 Gone`, which is how Zapier says a Zap is off, instead of failing 50 times and being paused. Endpoints people add
  in Settings → Webhooks are unchanged: a 410 is a failure like any other.
- `/llms.txt` now has a Newsletter connections section (the services new subscribers can go to, and what a Mailchimp
  connection can also send), says where Settings → Connected apps lists the apps a person let in, and no longer names
  Zapier as an example API client.

### Fixed

- On narrow phones (320px), a long webhook address no longer widens Settings → Webhooks past the screen, a key that
  reaches many pages no longer widens Settings → API keys, a failing connection's buttons drop below its message
  instead of squeezing it, and All my pages no longer splits a big number across two lines.
- Custom domains: when Cloudflare refuses `CUSTOM_DOMAINS_API_TOKEN` (HTTP 401 or 403, or one of its authentication
  error codes, such as 400 with code 9106), the editor says "Custom domains aren't working right now. Try again
  later." instead of "Cloudflare can't use that domain", which blamed the owner's domain. The log says Cloudflare
  refused the API token, with the zone, the status and the code. A connection that fails this way doesn't count
  toward the 10 a day.
- Buying Pro from Settings → Custom domain comes back to Custom domain, not Settings → Selling.
  `POST /api/page/store/pro/checkout` takes an optional `back`: `"selling"` (the default) or `"domain"`, a screen's
  name, never an address.

### Security

- Emails sent while handling a request (sign-in links and codes, invites, handovers, staff invites, subscription
  confirmations, reminders, relayed messages, swaps, receipts and downloads, passkey and takedown notices) link to
  `SITE_URL` when it's set, never to the host the request came to. Without `SITE_URL`, they use the request's own
  address, as before.
- Settings → Connected apps lists the apps a person let in with OAuth (AI apps, and apps on the REST API), with
  Disconnect: it revokes the app's grants, so its tokens stop at once on `/mcp` and `/api/v1`, and removes the webhook
  endpoints that app added for that person. Endpoints an app adds are recorded with it (`webhook_endpoint_apps`, in
  migration 0015) and show as "added by <app> for <person>". Until that table exists, apps can't add webhooks; keys can.
  A disconnected grant is also recorded in D1 (`revoked_grants`, migration 0015, kept 31 days), so its tokens are
  refused at once even while the provider's KV storage catches up; the daily job clears old rows.

- REST API keys are stored only as SHA-256 hashes and shown once; revoking one stops it at once. `.gitleaks.toml` has a
  rule for them (`stomp_sk_…`).
- OAuth tokens that AI apps hold now also work on `/api/v1`, with the reach they already have over MCP (every page the
  person manages, read and write), and stop working on both when they expire.

## [1.0.0] - 2026-12-02

The first public release. stomp.to is a link-in-bio service built for AI: a page for everyone at `/{handle}`, an editor,
an owner MCP server at `/mcp` and a public MCP server for every page at `/{handle}/mcp`. It runs on Cloudflare
Workers, and it's the code that runs [stomp.to](https://stomp.to).

### Pages and blocks

- Public pages at `/{handle}`: a profile photo (or a short looping video), name, bio and logo, social icons for
  more than 40 platforms, and blocks in any order.
- Blocks: links, section headers, music buttons, embeds, post rows, feeds, FAQs, photo galleries, app buttons, book
  buttons, contact cards, Shopify products and products for sale.
- Links can carry an image or show as a big card, sit in swipeable rows, pulse, wobble, glow or bounce, show only
  between two dates, be the spotlight, open only with a code, and go somewhere else for some visitors (by country,
  device or language).
- Music buttons find a song or album on Spotify, Apple Music and Deezer, with its cover art. A "Coming soon" button
  counts down to a release, and fans who tap Remind me get one email on release day.
- Embeds play YouTube, Spotify, Instagram and TikTok on the page. Post rows show posts as a row, a grid or one big post.
- Feeds show the newest blog posts, podcast episodes or YouTube videos (channels, with Shorts hidden if you like, or
  playlists), newest first, refreshed every hour.
- Contact cards save to visitors' phones as a vCard, with a contact QR code. They can list weekly times, such as
  service times, published as schema.org events with their next date. The Full card look shows photo, title, company
  and logo with one-tap actions, and Swap contacts lets visitors send their details back.
- Church platform links (Church Center, Pushpay, Tithe.ly, Subsplash, Breeze, Realm, YouVersion) are named and given
  an icon. Church Center and Pushpay giving links take a fund, an amount and a recurring option.
- Book buttons from an Amazon, Apple Books or Bookshop.org link, an ISBN or a title, with Amazon Associates and
  Bookshop.org affiliate tags.
- Shopify products show their photo, price, sale price and stock, refreshed every hour.
- Design: 24 themes in a theme browser, 22 fonts (18 of them web fonts served from the Worker, never Google Fonts), a
  separate font for headings, photo and video backgrounds with blur and dimming, three header layouts and three photo
  shapes.
- A media kit for brands at `/{handle}/kit`, with a PDF made on request.
- Page settings: a private page behind a passcode, a redirect for everyone (between dates if you like), search and
  sharing title, description and image, UTM tags on outgoing links, and Meta Pixel or Google Analytics behind a
  cookie banner.
- A verified badge, checked automatically from a code in a TikTok, YouTube, X or Threads bio, or a tag on a website.
- Every page comes with JSON-LD, `profile.json`, `llms.txt` and QR codes (`qr.svg`, `qr.gif`), and its HTML is served
  indented for reading.

### Editor

- The editor at `/edit` has Page, Design, Audience, Stats, Sales and Settings: a sidebar on computers, tabs on phones.
  Tap anything to edit it; a block's sheet saves when it closes.
- One Add catalog with search. Paste a link and it suggests the right block, or starts a Linktree import.
- Starters: describe yourself and AI drafts the page (keeping only links you named), or build a church page or a
  digital business card from a short form.
- Linktree import brings links and their sections, images, featured links, carousels, Spotify players, schedules,
  colors, fonts, button shapes and animations. Importing twice doesn't double the links, and anything that can't come
  over is listed.
- Photos of any size are made small on the device before upload, iPhone (HEIC) photos included. Videos for the profile
  (10 seconds) and the background (15 seconds) are trimmed and shrunk on the device too.
- AI profile photos: restyle your own photo or describe a new one, six a day per page.
- One account can own up to 25 pages. Owners invite editors and admins by email, and can hand a page over to someone
  else. Every change shows who made it.
- Share: the page's QR code in your colors, with your photo in the middle, as PNG or SVG; a contact QR code; an email
  signature; and a video-call background.

### AI and MCP

- An owner MCP server at `/mcp` over streamable HTTP, signed in with OAuth 2.1 (dynamic client registration, PKCE).
  `initialize`, `ping` and `tools/list` work without a token; a tool call without one gets the 401 challenge that
  starts sign-in.
- 35 owner tools: pages (`choose_page`, `get_my_page`, `claim_handle`, `update_profile`, `set_theme`), blocks
  (`add_link`, `add_header`, `add_embed`, `add_posts`, `add_book`, `add_feed`, `add_faq`, `add_gallery`, `add_music`,
  `add_app`, `add_shop`, `add_contact_card`, `update_block`, `remove_block`, `reorder_blocks`), socials (`add_social`,
  `remove_social`), starters (`import_from_linktree`, `start_church_page`, `start_business_card`), the media kit
  (`get_media_kit`, `update_media_kit`), audience (`get_stats`, `list_connections`, `list_subscribers`,
  `list_messages`) and contacts (`list_contacts`, `add_contact`, `update_contact`, `remove_contact`).
- 4 more while the store is on: `add_product`, `list_sales`, `resend_purchase` and `export_dispute_evidence`. No tool
  refunds a sale or changes a seller's payment account.
- Tools carry titles and annotations, and their descriptions say only what each tool does. How to use them together is
  in one set of server instructions.
- On a page that requires passkeys, AI apps need a passkey sign-in too.
- A public MCP server for every page at `/{handle}/mcp`: `get_profile`, `list_links` and `find_link` always;
  `subscribe` and `send_message` when the owner allows them; `remind_me` when a release is coming; `buy` when the page
  sells something (the buyer pays on Stripe themselves).
- Discovery for agents: `/llms.txt`, `/.well-known/mcp/server-card.json` and `/.well-known/mcp.json` (tool lists
  generated from the servers), `/sitemap.xml` and `/pages_sitemap.xml`, and icons for MCP clients.
- Both MCP servers and the server card report the app's version from `package.json`.
- Workers AI drafts pages, writes a Monday summary of each page's week, makes AI photos and reads paper business
  cards. Daily caps keep the cost down (`src/worker/services/usage.ts`).

### Store and payments

- An optional store, off until `STORE_ENABLED` is `"1"`, for US sellers and buyers in US dollars.
- Products: downloads (up to 10 files each), calls and services, physical products with flat-rate shipping, and tip
  jars. Each sits on the page and has its own page at `/{handle}/p/{slug}`.
- Discount codes, an order bump, pay what you want, sale prices, and free products for an email address.
- Sellers connect their own Stripe account. Buyers pay on Stripe-hosted Checkout as a direct charge on the seller's
  account, and sales tax is added when the seller has set it up in Stripe.
- Your fee on each sale (`PLATFORM_FEE_PERCENT`, none by default), never on shipping or tax. Optionally, Pro takes the
  fee away for a page at a monthly price (`PRO_MONTHLY_USD`), billed through Stripe Billing, with the Customer Portal
  and three days of grace for late renewals. The editor, `llms.txt` and the getting-started emails quote both from
  config.
- Product files live in a private R2 bucket and are served only through signed download links. Buyers get their
  purchases again at `/purchases` with an emailed code, and missed delivery emails are retried every hour.
- Refunds, disputes and fee returns are kept in step from Stripe's webhooks. Owners can resend a purchase email and
  export the evidence for a dispute.
- Anyone can report a product. A product that fails the checks is taken down and its downloads stop.
- A weekly email to `TAX_WATCH_EMAIL` (or the contact address) counts the last 12 months of sales per US state, and
  flags states nearing a sales-tax threshold.
- Seller payments sit behind the `SellerPayments` interface and Pro behind `PlatformBilling`, with Stripe as the only
  adapter for each.

### Audience and stats

- An email sign-up box with double opt-in, an optional phone number (saved only with ticked consent, with its exact
  words and time), and CSV export.
- A message form on every page. Both can be turned off.
- New subscribers go on to Mailchimp, Kit, beehiiv, Klaviyo, Flodesk, Google Sheets or a signed webhook. API keys are
  checked before they're saved and stored encrypted, and failed deliveries are retried for a day.
- Contacts: people who swap with you, QR codes and paper cards you scan, people you add, and senders of messages. Search,
  notes, tags, and export as CSV or `.vcf`.
- Stats kept for as long as the page exists: views, clicks, click rate, countries and QR scans, for any date range and
  for each link, with CSV export.
- A Monday summary email with the week's numbers, compared with the same week a year before once a page is old enough.
- Getting-started emails for new owners, sent only once `MAILING_ADDRESS` is set, with an unsubscribe link and open and
  click counts.

### Sign-in and security

- Sign in with an emailed link or 6-digit code, a passkey, or Google. Emailed links open a confirm button first, so
  mail scanners can't use them up.
- Owners and admins can require passkeys for everyone who manages a page.
- Cloudflare Turnstile on sign-in and visitor forms, off until its keys are set.
- Throwaway email domains are turned away at sign-in and invites, from a list refreshed by
  `scripts/update-disposable-domains.mjs`. A workflow runs it once a month and opens a pull request with the change.
- Rate limits per IP on sign-in, page hits and visitor forms, limits on wrong codes, and daily caps on costly work.
- PG-13 content rules: word lists, reserved and official-looking handles, links checked against Cloudflare's malware,
  phishing and adult-site resolvers, no executable downloads, and AI checks on text and photos. Checks skipped at a
  cap are flagged for review.
- Visitors can report a page or a product.
- A read-only growth and health dashboard at `/admin`, for the emails in `ADMIN_EMAILS`, with totals only.
- Outbound requests reach only the public internet, API writes must come from the site's own pages, and payment
  errors are logged with Stripe's ids cut down to their kind.
- Stripe takes only restricted keys (`rk_…`), and only test-mode keys while `DEV_MODE` is on.

### Self-hosting

- Runs on Cloudflare Workers with D1, R2, KV, Workers AI, Email Sending, Cloudflare Images, Rate Limiting and three
  cron triggers. Builds with Node.js 22.12 or later (22 or 24) and pnpm 10, on macOS, Linux or WSL.
- A template `wrangler.jsonc` with placeholder ids and `example.com` senders. Every setting is described in
  `src/worker/env.ts`, and each optional feature stays off until its keys are set.
- Everything that makes a deployment yours is config: `SITE_URL` (links in emails sent by the cron jobs, which wait
  until it's set), `MEDIA_URL` (a custom domain for photos), `EMAIL_FROM` and `EMAIL_FROM_LOGIN` (the two senders),
  `CONTACT_EMAIL`, `TAX_WATCH_EMAIL`, `PLATFORM_FEE_PERCENT` and `PRO_MONTHLY_USD`.
- `pnpm run deploy` builds and deploys with the template config, and says which config it uses first.
- 14 D1 migrations (`0000` to `0013`) create the database.
- `SiteOptions` (`src/worker/options.ts`) lets a site add its own routes, header and footer, sitemap and `llms.txt`
  entries, links to its own terms, privacy, guidelines and help pages, and moderation lists, without changing the core.
  Each link shows only once it's set. A site's moderation rules apply only to the app built with them. Without
  options, the core serves a plain home page of its own.
- The core's own words promise nothing about price and name no other service, so they hold whatever a deployment
  charges. A site that's free, or compares itself with others, says so with `SiteOptions.pitch`: the server card, how
  `llms.txt` opens, the sign-in screen, the page for an unclaimed handle, the getting-started email about themes and the
  sharing image's alt text. The sharing image (`public/og.png`) carries no logo. `SiteOptions.discovery.version` sets
  the server card's version.
- The core reserves the handles of the pages a site is likely to add: `terms`, `privacy`, `guidelines`, `help`,
  `pricing`, `blog` and more.
- Still named stomp.to: the product name in the interface, email display names and the "Made with stomp.to" badge,
  and the User-Agent of outgoing requests. The README's "Still in code" section lists them.
- Released under the MIT license. Bundled fonts, icons and data keep their own licenses (NOTICE.md), the fonts'
  license texts ship in `public/fonts/LICENSES/`, and the build keeps packages' license comments, such as mediabunny's
  MPL 2.0 notice.
- CI scans every commit for secrets and typechecks, tests and builds each change. Pushing a `v*.*.*` tag publishes a
  GitHub Release with that version's notes from this file: one job checks, tests and builds the tag with read-only
  access, and only then does a second publish the release. Every workflow pins its actions to commit SHAs.

[Unreleased]: https://github.com/SierraHost/stomp.to/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/SierraHost/stomp.to/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/SierraHost/stomp.to/releases/tag/v1.0.0
