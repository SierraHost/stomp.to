import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PRO_GRACE_MS } from "../../src/worker/billing";
import { createPage } from "../../src/worker/services/pages";
import { pageMembers } from "../../src/worker/db/schema";
import { agencyPoolFor, callBucket, dayQuotaMessage, DEFAULT_LIMITS, deliveryBucket, limitsFor, minuteBucket, pageLimits, planFor, plansOfPages, raisedBy, takeMinuteQuota, takeQuota } from "../../src/worker/services/plans";
import { giveAgency } from "../fixtures/plans";
import { usageToday } from "../../src/worker/services/usage";
import { db, makeUser, uniqueHandle } from "../helpers";

afterEach(() => vi.restoreAllMocks());

describe("plan limits from PLAN_LIMITS", () => {
  it("are today's numbers with nothing set, on both plans", () => {
    expect(limitsFor({}, "free")).toEqual(DEFAULT_LIMITS.free);
    expect(limitsFor({ PLAN_LIMITS: "" }, "pro")).toEqual(DEFAULT_LIMITS.pro);
    expect(DEFAULT_LIMITS.free).toEqual({
      pagesOwned: 25,
      pagesManaged: 1000,
      helpers: 9,
      connections: 5,
      contacts: 10_000,
      apiCallsPerDay: 2_000,
      apiCallsPerMinute: 60,
      webhookEndpoints: 5,
      webhookDeliveriesPerDay: 500,
      staff: 0,
    });
    expect(DEFAULT_LIMITS.pro).toEqual(DEFAULT_LIMITS.free);
  });

  it("give Agency the spec's numbers with nothing set; its two daily numbers are per billed client page", () => {
    expect(limitsFor({}, "agency")).toEqual({
      pagesOwned: 25,
      pagesManaged: 1000,
      helpers: 25,
      connections: 25,
      contacts: 100_000,
      apiCallsPerDay: 25_000,
      apiCallsPerMinute: 1_200,
      webhookEndpoints: 50,
      webhookDeliveriesPerDay: 10_000,
      staff: 10,
    });
    const set = { PLAN_LIMITS: '{"agency":{"staff":3}}' };
    expect(limitsFor(set, "agency").staff).toBe(3);
    expect(limitsFor(set, "agency").helpers).toBe(25);
  });

  it("read pagesManaged and staff like every other number", () => {
    expect(limitsFor({}, "free")).toMatchObject({ staff: 0, pagesManaged: 1000 });
    expect(limitsFor({ PLAN_LIMITS: '{"free":{"pagesManaged":25}}' }, "free").pagesManaged).toBe(25);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // A string no other test uses, so it's read (and logged) here for the first time.
    expect(limitsFor({ PLAN_LIMITS: '{"agency":{"staff":-2}, "free":{}}' }, "agency").staff).toBe(10);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("take each number set for a plan, and the default for the rest", () => {
    const env = { PLAN_LIMITS: '{"pro":{"helpers":25}}' };
    expect(limitsFor(env, "pro").helpers).toBe(25);
    expect(limitsFor(env, "pro").connections).toBe(5);
    expect(limitsFor(env, "free").helpers).toBe(9);
  });

  it("read a setting given as a JSON object, unquoted in wrangler.jsonc, the same as its text", () => {
    const env = { PLAN_LIMITS: { pro: { helpers: 26 } } as unknown as string };
    expect(limitsFor(env, "pro").helpers).toBe(26);
    expect(limitsFor(env, "free").helpers).toBe(DEFAULT_LIMITS.free.helpers);
  });

  it("fall back to the defaults, with one error in the log, when the setting isn't JSON", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // A string no other test uses, so it's read (and logged) here for the first time.
    expect(limitsFor({ PLAN_LIMITS: "not json (plans test)" }, "free")).toEqual(DEFAULT_LIMITS.free);
    expect(limitsFor({ PLAN_LIMITS: "not json (plans test)" }, "pro")).toEqual(DEFAULT_LIMITS.pro);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("keep the default for a number that isn't a whole number from 0 up, key by key", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = { PLAN_LIMITS: '{"free":{"helpers":-1,"contacts":"lots","connections":7.5,"pagesOwned":30}}' };
    expect(limitsFor(env, "free")).toMatchObject({ helpers: 9, contacts: 10_000, connections: 5, pagesOwned: 30 });
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("ignore plans and limits they don't know", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const env = { PLAN_LIMITS: '{"enterprise":{"helpers":99},"free":{"widgets":3,"helpers":0}}' };
    expect(limitsFor(env, "free")).toEqual({ ...DEFAULT_LIMITS.free, helpers: 0 });
    expect(limitsFor(env, "pro")).toEqual(DEFAULT_LIMITS.pro);
    expect(limitsFor({ PLAN_LIMITS: "[1,2]" }, "free")).toEqual(DEFAULT_LIMITS.free);
    expect(limitsFor({ PLAN_LIMITS: '{"free":5}' }, "free")).toEqual(DEFAULT_LIMITS.free);
  });
});

const DAY = 86_400_000;
const newPage = async () => (await createPage(db(), await makeUser(), uniqueHandle("plan"))).id;
/** A Pro plan as the billing webhook leaves it. */
const givePro = (pageId: string, status: string, periodEnd: number) =>
  env.DB.prepare("INSERT OR REPLACE INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, 'cus_plan', 'sub_plan', ?, ?)").bind(pageId, status, periodEnd).run();

describe("which plan a page is on", () => {
  it("is Pro while Pro is on, grace days included, and free otherwise", async () => {
    const [active, grace, ended, none] = [await newPage(), await newPage(), await newPage(), await newPage()];
    await givePro(active, "active", Date.now() + 10 * DAY);
    await givePro(grace, "active", Date.now() - PRO_GRACE_MS + DAY);
    await givePro(ended, "canceled", Date.now() + 10 * DAY);
    expect(await planFor(env, active)).toBe("pro");
    expect(await planFor(env, grace)).toBe("pro");
    expect(await planFor(env, ended)).toBe("free");
    expect(await planFor(env, none)).toBe("free");
  });

  it("is free, with the error logged, when the plans can't be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { ...env, DB: { prepare: () => { throw new Error("D1 is down"); } } as unknown as D1Database };
    expect(await planFor(broken, "page-x")).toBe("free");
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0])).toContain("D1 is down");
  });

  it("is free, quietly, before the store's tables exist", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = { ...env, DB: { prepare: () => { throw new Error("D1_ERROR: no such table: pro_plans: SQLITE_ERROR"); } } as unknown as D1Database };
    expect(await planFor(before, "page-x")).toBe("free");
    expect(error).not.toHaveBeenCalled();
  });

  it("comes with its limits", async () => {
    const pro = await newPage();
    await givePro(pro, "active", Date.now() + DAY);
    const raised = { ...env, PLAN_LIMITS: '{"pro":{"helpers":25}}' };
    expect(await pageLimits(raised, pro)).toEqual({ plan: "pro", plans: ["free", "pro"], limits: { ...DEFAULT_LIMITS.pro, helpers: 25 } });
    expect(await pageLimits(raised, await newPage())).toEqual({ plan: "free", plans: ["free"], limits: DEFAULT_LIMITS.free });
  });
});

describe("what raises a limit", () => {
  const raised = { ...env, PLAN_LIMITS: '{"pro":{"helpers":25,"contacts":100000}}' };

  it("names Pro's higher number on the free plan, where this deployment sells Pro", () => {
    expect(raisedBy(raised, "free", "helpers")).toBe(" Pro allows 25.");
    expect(raisedBy(raised, "free", "contacts")).toBe(" Pro allows 100,000.");
  });

  it("says nothing when Pro doesn't raise it, the page has Pro, or Pro isn't for sale here", () => {
    expect(raisedBy(raised, "free", "connections")).toBe("");
    expect(raisedBy(raised, "pro", "helpers")).toBe("");
    expect(raisedBy({ ...raised, PRO_MONTHLY_USD: "" }, "free", "helpers")).toBe("");
    expect(raisedBy({ ...raised, PLATFORM_FEE_PERCENT: "0" }, "free", "helpers")).toBe("");
    expect(raisedBy({ ...raised, STORE_ENABLED: "0" }, "free", "helpers")).toBe("");
  });
});

describe("API and AI-app calls a day", () => {
  const raised = { ...env, PLAN_LIMITS: '{"pro":{"apiCallsPerDay":50000}}' };

  it("count for the person, or for a Pro page on its own", async () => {
    const userId = await makeUser();
    const [free, pro] = [await newPage(), await newPage()];
    await givePro(pro, "active", Date.now() + DAY);
    expect(await callBucket(raised, { userId, pageId: free })).toEqual({ key: `api:user:${userId}`, limit: 2_000, plan: "free", scope: "account" });
    expect(await callBucket(raised, { userId, pageId: pro })).toEqual({ key: `api:page:${pro}`, limit: 50_000, plan: "pro", scope: "page" });
    // Before any page is chosen (choosing one, claiming one): the person's own.
    expect(await callBucket(raised, { userId, pageId: null })).toEqual({ key: `api:user:${userId}`, limit: 2_000, plan: "free", scope: "account" });
  });

  it("stop at the limit until midnight UTC, saying how many are used", async () => {
    const bucket = { key: `api:user:${await makeUser()}`, limit: 2, plan: "free" as const, scope: "account" as const };
    const midnight = new Date();
    midnight.setUTCHours(24, 0, 0, 0);
    expect(await takeQuota(env, bucket)).toEqual({ ok: true, used: 1, limit: 2, resetAt: midnight.getTime() });
    expect(await takeQuota(env, bucket)).toEqual({ ok: true, used: 2, limit: 2, resetAt: midnight.getTime() });
    expect(await takeQuota(env, bucket)).toEqual({ ok: false, limit: 2, resetAt: midnight.getTime() });
    expect(await usageToday(db(), bucket.key)).toBe(2);
  });

  it("let only one of two calls at once take the last one", async () => {
    const bucket = { key: `api:user:${await makeUser()}`, limit: 2, plan: "free" as const, scope: "account" as const };
    await takeQuota(env, bucket);
    const both = await Promise.all([takeQuota(env, bucket), takeQuota(env, bucket)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(await usageToday(db(), bucket.key)).toBe(2);
  });

  it("say whose calls are used up, when they start again, and what raises them", () => {
    const sells = { ...env, PLAN_LIMITS: '{"pro":{"apiCallsPerDay":50000}}' };
    expect(dayQuotaMessage(sells, { key: "api:user:u1", limit: 2_000, plan: "free", scope: "account" })).toBe(
      "This account has used its 2,000 API and AI-app calls for today. They start again at midnight UTC. Pro allows 50,000.",
    );
    expect(dayQuotaMessage(sells, { key: "api:page:p1", limit: 50_000, plan: "pro", scope: "page" })).toBe(
      "This page has used its 50,000 API and AI-app calls for today. They start again at midnight UTC.",
    );
    expect(dayQuotaMessage({ ...sells, STORE_ENABLED: "0" }, { key: "api:user:u1", limit: 1, plan: "free", scope: "account" })).toBe(
      "This account has used its 1 API and AI-app call for today. They start again at midnight UTC.",
    );
  });
});

describe("API calls a minute", () => {
  const day = { key: "api:user:u1", limit: 2_000, plan: "free" as const, scope: "account" as const };

  it("count once per key or app, at the number of the plan in force for the call", () => {
    expect(minuteBucket(env, day, "key:k1")).toEqual({ key: "rpm:key:k1", limit: 60, plan: "free", scope: "account" });
    // One count per key or app, whichever page it calls; the limit is the plan in force for the call.
    const raised = { ...env, PLAN_LIMITS: '{"pro":{"apiCallsPerMinute":300}}' };
    expect(minuteBucket(raised, { key: "api:page:p1", limit: 50_000, plan: "pro", scope: "page" }, "key:k1")).toEqual({ key: "rpm:key:k1", limit: 300, plan: "pro", scope: "page" });
  });

  it("stop at the limit until the next minute starts", async () => {
    const bucket = { key: `rpm:key:${await makeUser()}`, limit: 2, plan: "free" as const, scope: "account" as const };
    const now = Date.UTC(2026, 11, 6, 10, 0, 59, 900);
    const next = Date.UTC(2026, 11, 6, 10, 1);
    expect(await takeMinuteQuota(env, bucket, now)).toEqual({ ok: true, used: 1, limit: 2, resetAt: next });
    expect(await takeMinuteQuota(env, bucket, now)).toEqual({ ok: true, used: 2, limit: 2, resetAt: next });
    expect(await takeMinuteQuota(env, bucket, now)).toEqual({ ok: false, limit: 2, resetAt: next });
    expect(await takeMinuteQuota(env, bucket, now + 200)).toMatchObject({ ok: true, used: 1 });
  });

  it("let only one of two calls at once take the last one", async () => {
    const bucket = { key: `rpm:key:${await makeUser()}`, limit: 2, plan: "free" as const, scope: "account" as const };
    const now = Date.UTC(2026, 11, 6, 11, 30, 10);
    await takeMinuteQuota(env, bucket, now);
    const both = await Promise.all([takeMinuteQuota(env, bucket, now), takeMinuteQuota(env, bucket, now)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
  });
});

describe("which count a webhook delivery takes from", () => {
  it("is the page's own, at its plan's number; agencies come later", async () => {
    const userId = await makeUser();
    const [free, pro] = [await newPage(), await newPage()];
    await givePro(pro, "active", Date.now() + 10 * DAY);
    expect(await deliveryBucket(env, { pageId: free, createdBy: userId })).toEqual({ key: `hook:page:${free}`, limit: 500, plan: "free", scope: "page" });
    const raised = { ...env, PLAN_LIMITS: '{"pro":{"webhookDeliveriesPerDay":25000}}' };
    expect(await deliveryBucket(raised, { pageId: pro, createdBy: userId })).toEqual({ key: `hook:page:${pro}`, limit: 25_000, plan: "pro", scope: "page" });
    expect(await deliveryBucket(raised, { pageId: free, createdBy: userId })).toEqual({ key: `hook:page:${free}`, limit: 500, plan: "free", scope: "page" });
    expect(await agencyPoolFor(env, userId, "webhookDeliveriesPerDay")).toBeNull();
  });
});

describe("Agency client pages", () => {
  const member = (pageId: string, userId: string, role: "admin" | "editor") => db().insert(pageMembers).values({ pageId, userId, role, addedBy: userId, addedAt: Date.now() });

  it("are pages an Agency account owns or helps run as an admin or editor; a plan that ended makes none", async () => {
    const agency = await makeUser();
    await giveAgency(agency);
    const ended = await makeUser();
    await giveAgency(ended, { status: "canceled" });
    const own = (await createPage(db(), agency, uniqueHandle("ag"))).id;
    const [asAdmin, asEditor, lapsed, plain] = [await newPage(), await newPage(), await newPage(), await newPage()];
    await member(asAdmin, agency, "admin");
    await member(asEditor, agency, "editor");
    await member(lapsed, ended, "admin");
    expect(await Promise.all([own, asAdmin, asEditor, lapsed, plain].map((p) => planFor(env, p)))).toEqual(["agency", "agency", "agency", "free", "free"]);
  });

  it("keep their own Pro too: a page has every plan it's on", async () => {
    const agency = await makeUser();
    await giveAgency(agency);
    const page = await newPage();
    await givePro(page, "active", Date.now() + DAY);
    await member(page, agency, "admin");
    expect((await plansOfPages(env, [page])).get(page)).toEqual(["free", "pro", "agency"]);
    expect(await planFor(env, page)).toBe("agency");
    // Its own Pro still has its own daily count for AI apps.
    const userId = await makeUser();
    expect((await callBucket(env, { userId, pageId: page })).key).toBe(`api:page:${page}`);
  });

  it("get the most each plan allows for people, connections, contacts and endpoints, and the free daily numbers", async () => {
    const agency = await makeUser();
    await giveAgency(agency);
    const page = (await createPage(db(), agency, uniqueHandle("ag"))).id;
    const { plan, plans, limits } = await pageLimits(env, page);
    expect([plan, plans]).toEqual(["agency", ["free", "agency"]]);
    expect(limits).toMatchObject({ helpers: 25, connections: 25, contacts: 100_000, webhookEndpoints: 50, apiCallsPerDay: 2_000, pagesOwned: 25, staff: 0 });
  });

  it("are read for any number of pages at once", async () => {
    const agency = await makeUser();
    await giveAgency(agency);
    const someone = await makeUser();
    const stmt = env.DB.prepare("INSERT INTO pages (id, user_id, handle, display_name, theme_json, created_at, updated_at) VALUES (?, ?, ?, '', '{}', 1, 1)");
    const theirs = Array.from({ length: 60 }, () => crypto.randomUUID());
    const others = Array.from({ length: 60 }, () => crypto.randomUUID());
    await env.DB.batch([...theirs.map((id) => stmt.bind(id, agency, uniqueHandle("many"))), ...others.map((id) => stmt.bind(id, someone, uniqueHandle("many")))]);
    const all = await plansOfPages(env, [...others, ...theirs]);
    expect(all.size).toBe(120);
    for (const id of theirs) expect(all.get(id)).toEqual(["free", "agency"]);
    for (const id of others) expect(all.get(id)).toEqual(["free"]);
  });
});

describe("an Agency's shared pool", () => {
  const link = (accountId: string, staffUserId: string, addedAt: number) =>
    env.DB.prepare("INSERT INTO agency_staff (account_id, staff_user_id, added_at) VALUES (?, ?, ?)").bind(accountId, staffUserId, addedAt).run();
  const pageOf = async (userId: string) => (await createPage(db(), userId, uniqueHandle("pool"))).id;
  const runs = (pageId: string, userId: string) => db().insert(pageMembers).values({ pageId, userId, role: "admin", addedBy: userId, addedAt: Date.now() });

  it("takes an Agency account's calls, about a client page or none, at Agency's number per billed client page", async () => {
    const agency = await makeUser();
    await giveAgency(agency, { billedClients: 10 });
    const page = await pageOf(agency);
    expect(await callBucket(env, { userId: agency, pageId: page })).toEqual({ key: `api:acct:${agency}`, limit: 250_000, plan: "agency", scope: "agency" });
    expect(await callBucket(env, { userId: agency, pageId: null })).toEqual({ key: `api:acct:${agency}`, limit: 250_000, plan: "agency", scope: "agency" });
    const big = await makeUser();
    await giveAgency(big, { billedClients: 30 });
    expect((await callBucket(env, { userId: big, pageId: null })).limit).toBe(750_000);
    // Fewer on the bill than the price includes: the included number.
    const small = await makeUser();
    await giveAgency(small, { billedClients: 3 });
    expect((await callBucket(env, { userId: small, pageId: null })).limit).toBe(250_000);
    // Agency's own minute number for its keys and apps.
    expect(minuteBucket(env, await callBucket(env, { userId: agency, pageId: null }), "key:k1").limit).toBe(1_200);
  });

  it("takes its staff's calls on any page, the older link's when they're on two agencies' staff", async () => {
    const [one, two, staff] = [await makeUser(), await makeUser(), await makeUser()];
    await giveAgency(one);
    await giveAgency(two);
    await link(two, staff, Date.now() - 60_000);
    await link(one, staff, Date.now());
    expect((await callBucket(env, { userId: staff, pageId: await newPage() })).key).toBe(`api:acct:${two}`);
    expect((await callBucket(env, { userId: staff, pageId: null })).key).toBe(`api:acct:${two}`);
    // The older account's plan ends: the next one's pool.
    await giveAgency(two, { status: "canceled" });
    expect((await callBucket(env, { userId: staff, pageId: null })).key).toBe(`api:acct:${one}`);
  });

  it("leaves a client's own calls about their client page to the client, and each agency pays for its own", async () => {
    const [client, one, two] = [await makeUser(), await makeUser(), await makeUser()];
    await giveAgency(one);
    await giveAgency(two);
    const page = await pageOf(client);
    await runs(page, one);
    await runs(page, two);
    expect((await callBucket(env, { userId: client, pageId: page })).key).toBe(`api:user:${client}`);
    expect((await callBucket(env, { userId: one, pageId: page })).key).toBe(`api:acct:${one}`);
    expect((await callBucket(env, { userId: two, pageId: page })).key).toBe(`api:acct:${two}`);
    await givePro(page, "active", Date.now() + DAY);
    expect((await callBucket(env, { userId: client, pageId: page })).key).toBe(`api:page:${page}`);
  });

  it("is gone once the plan ends: calls go back to the person's own count", async () => {
    const agency = await makeUser();
    await giveAgency(agency, { status: "canceled" });
    expect(await callBucket(env, { userId: agency, pageId: null })).toEqual({ key: `api:user:${agency}`, limit: 2_000, plan: "free", scope: "account" });
    expect(await agencyPoolFor(env, agency, "apiCallsPerDay")).toBeNull();
  });

  it("stops at its number, and says to email for more", async () => {
    const tiny = { ...env, PLAN_LIMITS: '{"agency":{"apiCallsPerDay":1}}' };
    const agency = await makeUser();
    await giveAgency(agency, { billedClients: 1 });
    const bucket = await callBucket(tiny, { userId: agency, pageId: null });
    expect(bucket).toMatchObject({ key: `api:acct:${agency}`, limit: 10 });
    for (let i = 0; i < 10; i++) expect((await takeQuota(tiny, bucket)).ok).toBe(true);
    expect((await takeQuota(tiny, bucket)).ok).toBe(false);
    expect(dayQuotaMessage(tiny, bucket)).toBe("Your agency has used its 10 API and AI-app calls for today. They start again at midnight UTC. Need more? Email us at hello@example.com.");
    expect(dayQuotaMessage({ ...tiny, CONTACT_EMAIL: "" }, bucket)).toBe("Your agency has used its 10 API and AI-app calls for today. They start again at midnight UTC.");
  });

  it("takes webhook deliveries from endpoints the agency's people made; the client's own use the page's count", async () => {
    const [client, agency] = [await makeUser(), await makeUser()];
    await giveAgency(agency, { billedClients: 4 });
    const page = await pageOf(client);
    await runs(page, agency);
    expect(await deliveryBucket(env, { pageId: page, createdBy: agency })).toEqual({ key: `hook:acct:${agency}`, limit: 100_000, plan: "agency", scope: "agency" });
    expect(await deliveryBucket(env, { pageId: page, createdBy: client })).toEqual({ key: `hook:page:${page}`, limit: 500, plan: "free", scope: "page" });
  });
});
