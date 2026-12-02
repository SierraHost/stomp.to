# stomp.to

Link-in-bio pages built for AI, on Cloudflare Workers. MIT licensed, by Sierra Host LLC. README.md has the setup,
every setting and the architecture. This file has the rules the code follows.

A site built on this core keeps its own code, and any CLAUDE.md of its own, outside `src/`: in a `cloud/` folder, which
`vite.config.ts` and `vitest.config.ts` pick up when it's there. If this checkout has `cloud/CLAUDE.md`, read it as
well, and follow both.

## The core stands alone

- `src/`, `test/`, `migrations/`, `public/` and the root configs are the core. It builds, runs and passes its tests
  on its own.
- A site plugs in through `SiteOptions` (`src/worker/options.ts`), passed to `createWorker` and `createApp`. Code in
  `src/` never imports a site's code (`test/boundary.test.ts` fails if it does). Need a hook the options don't have?
  Add a small, generic one to `options.ts`.
- `wrangler.jsonc` is a template for people running their own copy: placeholder ids, `example.com` senders, no real
  addresses or domains.

## No hard-coded instance

The same code runs stomp.to and everyone's own copy, so nothing in `src/` names a deployment:

- Addresses: `siteUrl(env)` (`SITE_URL`) for links in emails sent outside a request, else the request's own origin or
  host. `pageUrlOf` and `hostOf` (`src/worker/origin.ts`) for a page's address. Photo links come from `mediaUrl`
  (`MEDIA_URL`, else `/media/`).
- Email: send through `sendMail` with a sender, `"login"` or `"team"`, and let `senders(env)`
  (`src/worker/services/mail.ts`) pick the address from `EMAIL_FROM_LOGIN`, `EMAIL_FROM` or `CONTACT_EMAIL`. Never write
  an address into code. Show the contact address with `contactEmail(env)`, and only when it's set.
- The site's own pages (terms, privacy, guidelines, help…): link them through `SiteOptions.links`, and leave the link
  and its sentence out while it's unset.
- How the site sells itself (free, cheaper than X): the core's copy says what the software does and promises nothing
  about price or other services. A site's own claims come in through `SiteOptions.pitch`.
- Money: the fee and Pro come from config through `sellingTerms(env)` (`src/worker/services/fees.ts`:
  `PLATFORM_FEE_PERCENT`, `PRO_MONTHLY_USD` and the Stripe ids). Never write a fee or a price into code or copy.
- A new per-deployment setting goes in `src/worker/env.ts` with what it does and its default, in the template
  `wrangler.jsonc` with a comment, and in README.md's Configuration tables. Keep the template's default safe: off, or
  empty.
- The product name "stomp.to" in the interface, email display names and the badge is fine (TRADEMARKS.md).

## Where code goes

- Business logic lives in `src/worker/services/`. The editor API (`src/worker/routes/api.ts`) and both MCP servers
  (`src/worker/mcp/`) are thin clients of it, so a feature works the same from the editor and from an AI.
- `src/shared/` holds rules the Worker and the editor share. Nothing there imports server-only code, or it ends up in
  the editor's bundle.
- Server-rendered pages go out through `prettyHtml` (`renderDocument` in `src/worker/render/chrome.tsx`), so
  view-source stays readable.
- Schema changes: edit `src/worker/db/schema.ts`, run `pnpm db:generate`, and commit the new migration. Never change a
  migration that's already in a release.

## Reserved handles

Every top-level route must be a reserved handle, or someone could claim its address as a page. Add each new route to
`CORE_HANDLES` in `src/shared/moderation.ts`; `test/shared/moderation.test.ts` fails if a route isn't there. The list
also holds generic pages a site is likely to add (terms, privacy, guides, pricing…). A site's own rules come in through
`SiteOptions.moderation` and apply only to the app built with them (`src/worker/moderation.ts`).

## Safety checks

Pages stay PG-13, whoever writes them: the editor, an AI app or an import. Use the existing services, never a check of
your own:

- New text fields go through `assertTextAllowed` (`src/worker/services/guard.ts`), which runs the word lists and the AI
  text check.
- New images go through `storeImage` (`src/worker/services/media.ts`), which shrinks them and runs the photo check.
- New links go through `assertLinkAllowed` (`src/worker/services/safety.ts`): malware, phishing and adult sites.
- Visitor forms get a rate limit (`allow` in `src/worker/limits.ts`) and Turnstile (`assertHuman` in
  `src/worker/services/turnstile.ts`). Work that costs money gets a daily cap in `src/worker/services/usage.ts`.
- The core's word lists are small and generic. Tests use the made-up words in `test/fixtures/moderation.ts`, never
  real slurs.

## Payments and billing

Money code sits behind two seams. `test/payments/boundaries.test.ts` fails if anything goes around them.

- Seller payments: business code uses `paymentsFor(env)` and the types from `src/worker/payments/index.ts`, nothing
  else. Only `src/worker/payments/stripe/` calls Stripe for sellers.
- Platform billing (Pro): only through `platformBilling(env)` from `src/worker/billing/index.ts`.
- A provider's failure is a `PaymentError`. Log payment errors with `logged()`, which cuts the provider's ids down.
- No MCP tool refunds a sale or changes a seller's payment account. Those stay with the provider.

## MCP tools

- A tool's description says only what the tool does: no other tool's name and no instructions to the AI
  (`test/mcp/owner.test.ts` checks). How tools work together goes in the server's instructions.
- Every tool has a title, also in its annotations.
- Adding, renaming or removing a tool? Update the tool lists and counts in README.md and CHANGELOG.md, and the Connect
  page (`src/app/routes/Connect.tsx`).

## No secrets, no personal data

- No keys, tokens, real account ids or personal data in code, config, tests or docs. Secrets go in with
  `wrangler secret put`, or in `.dev.vars` locally, which git ignores.
- Tests and examples use made-up people, `example.com` addresses and 555 phone numbers.
- Before you push: `gitleaks git . --config .gitleaks.toml --redact`. CI runs it on every commit.

## Plain language

- Copy in the interface, emails, errors and docs: plain words, short sentences, no claims the code doesn't back up.
- Use example data only in mockups that say so.
- Code comments say why, briefly.

## Changelog

- Every change people can see or use, and every change to how someone runs the software (a setting, a route, an MCP
  tool, a migration), gets a line under `## [Unreleased]` in CHANGELOG.md. Group lines as Added, Changed, Fixed,
  Removed or Security, and write them for the people who run stomp.to.
- A new setting also goes in README.md's Configuration tables, with what it does and its default.

## Tests

- Before you call a change done: `pnpm typecheck`, `pnpm test` and `pnpm build`.
- Add or update tests for what you change. They run in the Workers runtime, with fakes for Workers AI, email, Stripe
  and Google in `test/fixtures/`. Tests never call the real services.
- Never weaken a test to make it pass: fix the code, or the copy. Update a snapshot only when the change is meant.

## Commits

If an AI agent wrote part of a commit, end the message with a `Co-Authored-By:` trailer that names the agent and its
model.
