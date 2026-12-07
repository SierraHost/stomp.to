import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newId } from "../../src/worker/db/client";
import { createPage, type PageView } from "../../src/worker/services/pages";
import { pageUsage } from "../../src/worker/services/planUsage";
import { takeQuota } from "../../src/worker/services/plans";
import { call, db, makeUser, signIn, uniqueHandle } from "../helpers";

type Usage = { plan: string; rows: { key: string; label: string; used: number; limit: number; raisedBy: string }[] };

async function owner() {
  const cookie = await signIn();
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("use") } })).json()) as PageView;
  const { me } = (await (await call("/api/page/people", { cookie })).json()) as { me: string };
  return { cookie, page, userId: me };
}

describe("a page's usage", () => {
  it("counts people, connections, contacts and today's API and AI-app calls against the plan's limits", async () => {
    const { cookie, page, userId } = await owner();
    for (let i = 0; i < 2; i++) expect((await call("/api/page/people", { method: "POST", cookie, json: { email: `${uniqueHandle("help")}@example.com`, role: "editor" } })).status).toBe(200);
    await env.DB.prepare("INSERT INTO connections (id, page_id, kind, label, settings_json, secret_enc, created_at) VALUES (?, ?, 'webhook', 'Webhook', '{}', 'sealed', ?)").bind(newId(), page.id, Date.now()).run();
    for (let i = 0; i < 3; i++) expect((await call("/api/page/contacts", { method: "POST", cookie, json: { name: `Fan ${i}`, email: `fan${i}@example.com` } })).status).toBe(200);
    for (let i = 0; i < 4; i++) await takeQuota(env, { key: `api:user:${userId}`, limit: 2_000, plan: "free", scope: "account" });

    const res = await call("/api/page/usage", { cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      plan: "free",
      rows: [
        { key: "helpers", label: "People besides the owner", used: 2, limit: 9, raisedBy: "" },
        { key: "connections", label: "Places subscribers go", used: 1, limit: 5, raisedBy: "" },
        { key: "contacts", label: "Contacts kept", used: 3, limit: 10_000, raisedBy: "" },
        { key: "apiCallsPerDay", label: "Your API and AI-app calls today, on all your pages", used: 4, limit: 2_000, raisedBy: "" },
        { key: "webhookEndpoints", label: "Webhook endpoints", used: 0, limit: 5, raisedBy: "" },
        { key: "webhookDeliveriesPerDay", label: "Webhook deliveries today", used: 0, limit: 500, raisedBy: "" },
      ],
    } satisfies Usage);
  });

  it("counts webhook endpoints and today's deliveries", async () => {
    const { cookie, page } = await owner();
    for (const n of [1, 2]) expect((await call("/api/page/webhooks", { method: "POST", cookie, json: { url: `https://hooks.example.com/${n}`, events: ["order.paid"] } })).status).toBe(200);
    for (let i = 0; i < 3; i++) await takeQuota(env, { key: `hook:page:${page.id}`, limit: 500, plan: "free", scope: "page" });
    const rows = ((await (await call("/api/page/usage", { cookie })).json()) as Usage).rows;
    expect(rows.find((r) => r.key === "webhookEndpoints")).toMatchObject({ used: 2, limit: 5 });
    expect(rows.find((r) => r.key === "webhookDeliveriesPerDay")).toMatchObject({ used: 3, limit: 500 });
  });

  it("is for people signed in to a page they manage", async () => {
    expect((await call("/api/page/usage")).status).toBe(401);
    expect((await call("/api/page/usage", { cookie: await signIn() })).status).toBe(404);
  });
});

describe("usage with Pro's higher limits", () => {
  const raised = { ...env, PLAN_LIMITS: '{"pro":{"helpers":25,"apiCallsPerDay":50000}}' };

  it("says what Pro allows on a free page, and shows Pro's numbers and the page's own AI-app count on a Pro page", async () => {
    const userId = await makeUser();
    const [free, pro] = [await createPage(db(), userId, uniqueHandle("use")), await createPage(db(), userId, uniqueHandle("use"))];
    await env.DB.prepare("INSERT INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, 'cus_use', 'sub_use', 'active', ?)").bind(pro.id, Date.now() + 86_400_000).run();
    await takeQuota(env, { key: `api:page:${pro.id}`, limit: 50_000, plan: "pro", scope: "page" });
    const byKey = async (pageId: string) => Object.fromEntries((await pageUsage(raised, pageId, userId)).rows.map((r) => [r.key, r]));
    expect((await byKey(free.id)).helpers).toMatchObject({ limit: 9, raisedBy: " Pro allows 25." });
    expect((await byKey(free.id)).apiCallsPerDay).toMatchObject({ used: 0, limit: 2_000, raisedBy: " Pro allows 50,000." });
    expect(await byKey(pro.id)).toMatchObject({ helpers: { limit: 25, raisedBy: "" }, apiCallsPerDay: { used: 1, limit: 50_000, raisedBy: "" } });
  });
});
