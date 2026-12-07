import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/worker/app";
import type { Env } from "../../src/worker/env";
import { pageUrlOf, setPublicOrigin, siteUrl } from "../../src/worker/origin";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { buy, productAt } from "../../src/worker/services/checkout";
import { feeClause, platformFeePercent, sellingTerms } from "../../src/worker/services/fees";
import { senders } from "../../src/worker/services/mail";
import { mediaUrl, setMediaBase } from "../../src/worker/services/media";
import { getPageById } from "../../src/worker/services/pages";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { taxWatchTo } from "../../src/worker/services/taxWatch";
import { siteLlmsTxt } from "../../src/worker/render/discovery";
import template from "../../wrangler.jsonc?raw";
import { addProduct, shop } from "../fixtures/store";
import { fakeStripe, offlineStripeFetch } from "../fixtures/stripe";
import { call, db, ORIGIN } from "../helpers";

/**
 * Anyone can run the core on their own account and domain: what ties a deployment to a domain, mailboxes, prices or
 * pages is config (env.ts, the template wrangler.jsonc) or site options (options.ts), and the core says nothing about
 * what isn't set. The core's test env is a deployment that sells (vitest.config.ts); these tests also take it back to
 * the template's own defaults.
 */

/** The template's vars, as a fresh deployment has them. */
const TEMPLATE_VARS = JSON.parse(/"vars": (\{[^}]*\})/.exec(template)![1]!) as Record<string, string>;
/** The test env with the template's vars for selling and the site (no fee, no Pro, no addresses). */
const plain = (extra: Partial<Env> = {}) => ({ ...env, ...TEMPLATE_VARS, STORE_ENABLED: "1", ...extra }) as Env;

describe("the template wrangler.jsonc", () => {
  it("names no stomp.to address, mailbox or id, and documents every setting a deployment fills in", () => {
    expect(template).not.toMatch(/@stomp\.to|"stomp\.to"|https:\/\/stomp\.to|media\.stomp\.to/);
    expect(template).toContain('"allowed_sender_addresses": ["hello@example.com", "login@example.com"]');
    for (const name of ["SITE_URL", "ADMIN_EMAILS", "CONTACT_EMAIL", "EMAIL_FROM", "EMAIL_FROM_LOGIN", "TAX_WATCH_EMAIL", "MEDIA_URL", "STORE_ENABLED", "PLATFORM_FEE_PERCENT", "PRO_MONTHLY_USD", "PLAN_LIMITS", "STRIPE_AGENCY_PRICE_ID", "AGENCY_MONTHLY_USD", "AGENCY_INCLUDED_CLIENTS", "AGENCY_EXTRA_CLIENT_USD", "AGENCY_MAX_CLIENTS", "STRIPE_DOMAIN_PRICE_ID", "DOMAIN_YEARLY_USD", "CUSTOM_DOMAINS_ZONE_ID", "CUSTOM_DOMAINS_TARGET"]) {
      expect(TEMPLATE_VARS, name).toHaveProperty(name);
      expect(template, `${name} is explained in a comment`).toMatch(new RegExp(`//.*\\b${name}\\b`));
    }
    expect(TEMPLATE_VARS).toMatchObject({ SITE_URL: "", STORE_ENABLED: "0", PLATFORM_FEE_PERCENT: "0", PRO_MONTHLY_USD: "", MEDIA_URL: "" });
    // Agency is off in the template: no price, no numbers.
    expect(TEMPLATE_VARS).toMatchObject({ STRIPE_AGENCY_PRICE_ID: "", AGENCY_MONTHLY_USD: "", AGENCY_INCLUDED_CLIENTS: "", AGENCY_EXTRA_CLIENT_USD: "", AGENCY_MAX_CLIENTS: "" });
    // Custom domains are off in the template, and their API token is a secret, never a var.
    expect(TEMPLATE_VARS).toMatchObject({ CUSTOM_DOMAINS_ZONE_ID: "", CUSTOM_DOMAINS_TARGET: "", STRIPE_DOMAIN_PRICE_ID: "", DOMAIN_YEARLY_USD: "" });
    expect(TEMPLATE_VARS).not.toHaveProperty("CUSTOM_DOMAINS_API_TOKEN");
  });
});

describe("selling's price on a deployment", () => {
  it("has no fee and no Pro unless the deployment sets them", () => {
    expect(sellingTerms(plain())).toEqual({ feePercent: 0, pro: null });
    expect(feeClause(sellingTerms(plain()))).toBe("stomp.to keeps nothing from a sale");
    // Pro needs a fee to take away, its price, its Stripe price and its portal.
    expect(sellingTerms(plain({ PLATFORM_FEE_PERCENT: "2.5" }))).toEqual({ feePercent: 2.5, pro: null });
    expect(sellingTerms(plain({ PLATFORM_FEE_PERCENT: "2.5", PRO_MONTHLY_USD: "9" }))).toEqual({ feePercent: 2.5, pro: { monthlyUsd: 9 } });
    expect(sellingTerms(plain({ PLATFORM_FEE_PERCENT: "2.5", PRO_MONTHLY_USD: "9", STRIPE_PRO_PRICE_ID: "" }))).toEqual({ feePercent: 2.5, pro: null });
    expect(sellingTerms(plain({ PLATFORM_FEE_PERCENT: "0", PRO_MONTHLY_USD: "9" }))).toEqual({ feePercent: 0, pro: null });
    expect(feeClause({ feePercent: 2.5, pro: { monthlyUsd: 9 } })).toBe("stomp.to keeps 2.5% of a sale, or nothing with Pro at $9 a month");
    expect(feeClause({ feePercent: 2.5, pro: null })).toBe("stomp.to keeps 2.5% of a sale");
  });

  it("treats a fee that isn't a percent below 100 as none", () => {
    const quiet = console.error;
    console.error = () => {};
    try {
      for (const v of ["abc", "-1", "100", "250"]) expect(platformFeePercent({ PLATFORM_FEE_PERCENT: v }), v).toBe(0);
    } finally {
      console.error = quiet;
    }
  });

  it("says what the deployment charges in llms.txt, and makes no promise about the rest", () => {
    expect(siteLlmsTxt(ORIGIN, null)).toContain("> Link-in-bio pages built for AI. Owners");
    expect(siteLlmsTxt(ORIGIN, { feePercent: 0, pro: null })).toContain("> Link-in-bio pages built for AI. Selling from a page has no fee. Owners");
    expect(siteLlmsTxt(ORIGIN, { feePercent: 3, pro: null })).toContain("Selling from a page costs 3% a sale.");
    expect(siteLlmsTxt(ORIGIN, { feePercent: 3, pro: null })).toContain("\n- Stomp.to keeps 3% of each sale. Stripe's processing fee is separate.");
    for (const selling of [null, { feePercent: 0, pro: null }, { feePercent: 3, pro: { monthlyUsd: 9 } }]) {
      expect(siteLlmsTxt(ORIGIN, selling)).not.toMatch(/every feature is free|free link-in-bio|like Linktree/i);
    }
  });

  describe("at checkout and in the editor", () => {
    let fake: ReturnType<typeof fakeStripe>;
    beforeEach(() => {
      fake = fakeStripe();
      setStripeFetch(fake.fetch);
      setStoreEnabledForTests(true);
    });
    afterEach(() => {
      setStripeFetch(offlineStripeFetch);
      setStoreEnabledForTests(null);
    });

    it("charges the deployment's fee, and none without one", async () => {
      const s = await shop();
      const p = await addProduct(s, { priceCents: 1000 });
      const page = (await getPageById(db(), s.pageId))!;
      const product = (await productAt(db(), page, p.slug))!;
      const args = { page, product, fields: { policy: "1" }, country: "US", origin: ORIGIN };
      const sessions = () => fake.requests.filter((r) => r.path === "/v1/checkout/sessions" && r.method === "POST");

      await buy(plain(), args);
      expect(sessions().at(-1)!.body.payment_intent_data).toBeUndefined();
      expect(sessions().at(-1)!.body.metadata.fee_cents).toBe("0");

      await buy(plain({ PLATFORM_FEE_PERCENT: "2.5" }), args);
      expect(sessions().at(-1)!.body.payment_intent_data).toEqual({ application_fee_amount: "25" });
    });

    it("tells the editor what selling costs, and sells Pro only where the deployment does", async () => {
      const s = await shop();
      const store = (await (await call("/api/page/store", { cookie: s.cookie })).json()) as { pricing: unknown };
      expect(store.pricing).toEqual({ feePercent: 4, pro: { monthlyUsd: 15 } });
      const app = createApp();
      const asPlain = (path: string, init: RequestInit = {}) =>
        app.request(path, { ...init, headers: { cookie: s.cookie, origin: ORIGIN, ...(init.headers ?? {}) } }, plain());
      expect(((await (await asPlain(`${ORIGIN}/api/page/store`)).json()) as { pricing: unknown }).pricing).toEqual({ feePercent: 0, pro: null });
      const refused = await asPlain(`${ORIGIN}/api/page/store/pro/checkout`, { method: "POST" });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ message: "Pro isn't available yet." });
    });
  });
});

describe("the deployment's addresses", () => {
  it("reads SITE_URL as an origin, or none", () => {
    expect(siteUrl({ SITE_URL: "https://links.example.com/" })).toBe("https://links.example.com");
    for (const v of [undefined, "", "links.example.com", "ftp://links.example.com"]) expect(siteUrl({ SITE_URL: v }), String(v)).toBeNull();
  });

  it("links new contact cards to SITE_URL, else to the address the request came to", () => {
    setPublicOrigin({ SITE_URL: "https://links.example.com" }, ORIGIN);
    expect(pageUrlOf("maya")).toBe("https://links.example.com/maya");
    setPublicOrigin({}, ORIGIN);
    expect(pageUrlOf("maya")).toBe(`${ORIGIN}/maya`);
  });

  it("sends from EMAIL_FROM and EMAIL_FROM_LOGIN, else the contact address, else not at all", () => {
    expect(senders({ EMAIL_FROM: "team@example.org", EMAIL_FROM_LOGIN: "signin@example.org", CONTACT_EMAIL: "hi@example.org" })).toEqual({
      team: { name: "stomp.to", email: "team@example.org" },
      login: { name: "stomp.to", email: "signin@example.org" },
    });
    expect(senders({ EMAIL_FROM: "team@example.org" }).login.email).toBe("team@example.org");
    expect(senders({ CONTACT_EMAIL: "hi@example.org" })).toMatchObject({ team: { email: "hi@example.org" }, login: { email: "hi@example.org" } });
    expect(senders({})).toMatchObject({ team: { email: "" }, login: { email: "" } });
  });

  it("sends the sales-tax watch to TAX_WATCH_EMAIL, else the contact address", () => {
    expect(taxWatchTo({ TAX_WATCH_EMAIL: "tax@example.org", CONTACT_EMAIL: "hi@example.org" })).toBe("tax@example.org");
    expect(taxWatchTo({ CONTACT_EMAIL: "hi@example.org" })).toBe("hi@example.org");
    expect(taxWatchTo({})).toBeNull();
  });

  it("serves photos from MEDIA_URL when it's set, and from the Worker's /media/ otherwise", () => {
    try {
      setMediaBase({ MEDIA_URL: "https://media.example.com/" });
      expect(mediaUrl("avatars/p/a.webp")).toBe("https://media.example.com/avatars/p/a.webp");
      setMediaBase({});
      expect(mediaUrl("avatars/p/a.webp")).toBe("/media/avatars/p/a.webp");
      setMediaBase({ MEDIA_URL: "https://media.example.com", DEV_MODE: "1" });
      expect(mediaUrl("avatars/p/a.webp")).toBe("/media/avatars/p/a.webp");
    } finally {
      setMediaBase(env);
    }
  });

  it("names pages with the host the request came to", async () => {
    const res = await createApp().request("https://links.example.com/freename123", {}, env);
    const html = await res.text();
    expect(html).toContain("<title>links.example.com/freename123 is available</title>");
    expect(html).not.toContain("stomp.to/");
  });
});
