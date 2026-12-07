import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** A path next to this file, so the config works from any working directory. */
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * Bindings every test suite gets on top of its wrangler config. Tests never call Workers AI or send real email; they
 * pass fakes instead. Stripe calls go to the fake in test/fixtures/stripe.ts; tests that need the store on or off say
 * so with setStoreEnabledForTests(true | false), and null gives it back.
 */
export const TEST_BINDINGS = {
  DEV_MODE: "1",
  STRIPE_SECRET_KEY: "rk_test_stomp",
  STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_test_connect",
  STRIPE_PLATFORM_WEBHOOK_SECRET: "whsec_test_platform",
  STRIPE_PRO_PRICE_ID: "price_test_pro",
  STRIPE_PORTAL_CONFIGURATION_ID: "bpc_test_pro",
  // Turnstile stays off, even with keys in .dev.vars; its tests turn it on with keys of their own.
  // Getting-started emails stay off unless a test sets an address.
  MAILING_ADDRESS: "",
  TURNSTILE_SITE_KEY: "",
  TURNSTILE_SECRET_KEY: "",
  // A fake Google client: Google's endpoints are played by test/fixtures/google.ts.
  GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "test-google-secret",
  // A made-up key (bytes 1 to 32) that seals connection and webhook secrets, so route tests can reach both.
  INTEGRATIONS_KEY: btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i + 1))),
};

/**
 * The core's tests (test/), run against the template wrangler.jsonc and src/worker/index.ts: the core with no site
 * options. Its vars are the template's (no fee, no Pro, no site address); on top of them, a deployment that sells: the
 * store on with a 4% fee, Pro at $15 a month, Agency ($20 a month with 10 client pages, $2 each after, up to 100) and a
 * domain plan at $15 a year,
 * so tests that count MCP tools see every tool, and example.com addresses for staff, contact and senders. Tests that
 * need the template's own defaults pass env without these. Agency's vars stay out of TEST_BINDINGS, so the hosted
 * suite keeps production's dark Agency.
 */
async function coreProject() {
  const migrations = await readD1Migrations(here("./migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: here("./wrangler.jsonc") },
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            ...TEST_BINDINGS,
            STORE_ENABLED: "1",
            PLATFORM_FEE_PERCENT: "4",
            PRO_MONTHLY_USD: "15",
            STRIPE_AGENCY_PRICE_ID: "price_test_agency",
            AGENCY_MONTHLY_USD: "20",
            AGENCY_INCLUDED_CLIENTS: "10",
            AGENCY_EXTRA_CLIENT_USD: "2",
            AGENCY_MAX_CLIENTS: "100",
            // A domain plan at $15 a year (test/fixtures/stripe.ts DOMAIN_PRICE).
            STRIPE_DOMAIN_PRICE_ID: "price_test_domain",
            DOMAIN_YEARLY_USD: "15",
            ADMIN_EMAILS: "staff@example.com",
            CONTACT_EMAIL: "hello@example.com",
            EMAIL_FROM: "hello@example.com",
            EMAIL_FROM_LOGIN: "login@example.com",
            // CHECK_FRESHNESS=1 pnpm test also checks that data files fetched from elsewhere are recent.
            CHECK_FRESHNESS: process.env.CHECK_FRESHNESS ?? "",
          },
        },
      }),
    ],
    test: { name: "core", root: here("."), setupFiles: ["./test/setup.ts"], include: ["test/**/*.test.ts", "test/**/*.test.tsx"] },
  };
}

/** With the hosted layer (cloud/) next to this file, `pnpm test` runs its suite too; STOMP_CORE=1 runs the core's alone. */
const hosted = !process.env.STOMP_CORE && existsSync(here("./cloud/vitest.config.ts"));

export default defineConfig(async () => {
  const core = await coreProject();
  return hosted ? { test: { projects: [core, here("./cloud/vitest.config.ts")] } } : core;
});
