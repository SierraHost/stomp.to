import { applyD1Migrations, env } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
      /** "1" to also check that data files fetched from elsewhere are recent (vitest.config.ts). */
      CHECK_FRESHNESS: string;
    }
  }
}

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// Page text is checked against made-up words (test/fixtures/moderation.ts), never a real list.
import { setModerationRules } from "../src/shared/moderation";
import { TEST_RULES } from "./fixtures/moderation";
setModerationRules(TEST_RULES);

// Link safety never touches the network in tests: *.malware.test is malicious, *.adult.test is adult.
import { setHostResolver } from "../src/worker/services/safety";
setHostResolver(async (host) => (host.endsWith("malware.test") ? "malicious" : host.endsWith("adult.test") ? "adult" : "ok"));

// Content checks never call Workers AI in tests: text containing "unsafe-test" and photos whose bytes
// start with "UNSAFE" are refused; "unchecked-test" stands for a check that couldn't run (test/fixtures/checker.ts).
import { setContentChecker } from "../src/worker/services/guard";
import { fakeChecker } from "./fixtures/checker";
setContentChecker(fakeChecker);

// Post thumbnails never touch the network: links with "nothumb" have none; the rest get a tiny PNG.
import { setPostThumbFetcher } from "../src/worker/services/postThumbs";
setPostThumbFetcher(async (url) => (url.toLowerCase().includes("nothumb") ? null : { type: "image/png", body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer }));

// Feeds never touch the network unless a test supplies pages.
import { setFeedFetcher } from "../src/worker/services/feeds";
setFeedFetcher(async () => new Response("no network in tests", { status: 503 }));

// Book lookups never touch the network unless a test supplies answers.
import { setBookFetcher } from "../src/worker/services/books";
setBookFetcher(async () => new Response("no network in tests", { status: 503 }));

// Newsletter connections never touch the network unless a test supplies answers.
import { setConnectionFetcher } from "../src/worker/services/connections";
setConnectionFetcher(async () => new Response("no network in tests", { status: 503 }));

// Webhooks never touch the network unless a test answers them (test/fixtures/webhooks.ts).
import { setWebhookFetcher } from "../src/worker/services/webhooks";
import { noWebhookNetwork } from "./fixtures/webhooks";
setWebhookFetcher(noWebhookNetwork);

// Verified-badge checks never touch the network unless a test supplies pages.
import { setVerifyFetcher } from "../src/worker/services/verify";
setVerifyFetcher(async () => new Response("no network in tests", { status: 503 }));

// Shopify stores never touch the network: tests read the fake store in test/fixtures/shop.ts.
import { setShopFetcher } from "../src/worker/services/shops";
import { shopFetcher } from "./fixtures/shop";
setShopFetcher(shopFetcher());

// Stripe never touches the network: tests that need it plug in the fake from test/fixtures/stripe.ts.
import { setStripeFetch } from "../src/worker/payments/stripe/client";
import { offlineStripeFetch } from "./fixtures/stripe";
setStripeFetch(offlineStripeFetch);

// Turnstile is off in tests (no keys). Tests that turn it on pass keys in env and answer Siteverify themselves.
import { setTurnstileFetcher } from "../src/worker/services/turnstile";
setTurnstileFetcher(async () => new Response("no network in tests", { status: 503 }));

// Google sign-in never touches the network: tests that need it plug in the fake from test/fixtures/google.ts.
import { setGoogleFetcher } from "../src/worker/auth/google";
setGoogleFetcher(async () => new Response("no network in tests", { status: 503 }));

// The throwaway-email check never looks up mail servers on the network (test/fixtures/mx.ts).
import { setMxResolver } from "../src/worker/services/throwaway";
import { offlineMx } from "./fixtures/mx";
setMxResolver(offlineMx);

// Pages are reached at the tests' origin (test/helpers.ts ORIGIN), as every request through the Worker sets it, for
// services called directly too: a new contact card links to https://stomp.test/<handle>.
import { setPublicOrigin } from "../src/worker/origin";
setPublicOrigin({}, "https://stomp.test");

// Scanned links never touch the network unless a test supplies pages (services/scan.ts).
import { setScanFetcher } from "../src/worker/services/scan";
setScanFetcher(async () => new Response("no network in tests", { status: 503 }));

// Custom domains never reach Cloudflare or a DNS resolver: Cloudflare is down unless a test plays it
// (test/fixtures/cloudflare.ts), and DNS answers nothing unless a test gives records (test/fixtures/dns.ts).
import { setHostnamesFetch } from "../src/worker/services/hostnames";
import { offlineCloudflareFetch } from "./fixtures/cloudflare";
setHostnamesFetch(offlineCloudflareFetch);
import { setDnsLookup } from "../src/worker/services/dns";
import { fakeDns } from "./fixtures/dns";
setDnsLookup(fakeDns());
