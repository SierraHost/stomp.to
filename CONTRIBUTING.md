# Contributing

Thanks for helping make stomp.to better. Bug reports, fixes, docs and new ideas are all welcome.

## Before you start

- **Bugs:** open an issue with the steps to reproduce, what you expected, and what happened.
- **Features:** open an issue first, so we can agree on the shape before you build it.
- **Security problems:** see [SECURITY.md](SECURITY.md). Please don't open a public issue.

## Set up

You need macOS, Linux or WSL, Node.js 22 or 24, and pnpm 10. `corepack enable` picks the pnpm version in
`package.json`; if `corepack` isn't found (Node 25 and later don't ship it), run `npm install -g corepack` first.

```sh
corepack enable
pnpm install
pnpm wrangler login             # once: dev reaches Workers AI on your Cloudflare account (tests don't)
echo 'DEV_MODE=1' > .dev.vars   # sign-in links show on screen instead of being emailed
pnpm db:migrate:local           # create the local D1 tables
pnpm dev                        # http://localhost:5173
```

The [README](README.md#develop-and-test) lists every command, and its [Architecture](README.md#architecture) section
shows where things live.

## Make a change

1. Fork the repository and create a branch from `main`.
2. Keep the change focused: one fix or one feature per pull request.
3. Add or update tests for what you changed. They run in the Workers runtime, with fakes for AI, email, Stripe and
   Google in `test/fixtures/`.
4. Changed the database schema in `src/worker/db/schema.ts`? Run `pnpm db:generate` and commit the new migration.
5. Before you push, run:

   ```sh
   pnpm typecheck
   pnpm test
   pnpm build
   ```

6. Open a pull request. Say what changed and why, and add a line under **Unreleased** in
   [CHANGELOG.md](CHANGELOG.md) if people will notice the change.

## Review

Nothing reaches `main` without a pull request, and a pull request merges only when:

- **CI passes:** the secret scan and the typecheck, tests and build.
- **A maintainer approves it.** `.github/CODEOWNERS` asks [the maintainers](AUTHORS.md#maintainers) for every change, and
  only their approval counts. An approval from a bot, GitHub Actions included, doesn't.
- **The approval is for the latest push.** A new push dismisses earlier approvals, and someone other than the person who
  pushed last has to approve it.
- **Every review comment is resolved.**

Bots open pull requests too: Dependabot for security updates, and a monthly job that refreshes the list of throwaway
email domains. They go through the same review.

## Conventions

[CLAUDE.md](CLAUDE.md) has the conventions the code follows. It's written for AI coding agents, and it works just as
well for people. In short:

- Plain words in the interface and in comments: short sentences, no jargon, no claims the code doesn't back up.
- Business logic lives in `src/worker/services/`. The REST API and the MCP servers stay thin.
- Every new top-level route is a reserved handle in `src/shared/moderation.ts`, or a page could take its address.
- New text goes through the content checks, and new photos through `storeImage`.
- Money goes through the payments and billing seams only.
- No secrets anywhere in the repository. Use `.dev.vars` locally and `wrangler secret put` in production.

## License

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE), like the rest of the
code.
