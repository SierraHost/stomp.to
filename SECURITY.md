# Security

We take the security of stomp.to, and of everyone who runs it, seriously.

## Reporting a problem

Please don't open a public issue for a security problem.

- Use **[Report a vulnerability](https://github.com/SierraHost/stomp.to/security/advisories/new)** on GitHub, or
- email **hello@stomp.to** with "Security" in the subject.

Tell us what you found, how to reproduce it, and what someone could do with it. We'll reply within 3 working days,
keep you posted while we fix it, and credit you in the release notes if you'd like.

Problems in this code and in the hosted service at stomp.to are both welcome. Please test only against your own copy
or your own account, and never against other people's pages or data.

## Supported versions

We fix security problems in the latest release. Run the newest release, and update when a new one comes out: the
[changelog](CHANGELOG.md) marks security fixes under **Security**.

## Running your own copy safely

- Never set `DEV_MODE` in production. It shows sign-in links on screen, so anyone could sign in as anyone.
- Give the Worker a Stripe restricted key (`rk_…`), never a full secret key. The Worker refuses full keys.
- Keep secrets in Cloudflare (`wrangler secret put`), never in `wrangler.jsonc`.
- Turn on Turnstile and keep the rate limit bindings in place.

## Keeping secrets out of this repository

- Secrets live in Cloudflare or in your own `.dev.vars`, which git ignores. They never go in code, config or tests.
- CI scans every commit for secrets with [gitleaks](https://github.com/gitleaks/gitleaks), using `.gitleaks.toml`.
- If you think a secret was committed, report it as above. Deleting it in a new commit isn't enough: it stays in the
  history, so it has to be revoked.
