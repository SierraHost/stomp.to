import { createScheduledController, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionView } from "../../src/shared/connections";
import { newId } from "../../src/worker/db/client";
import { connectionBackfills, pageMembers, subscribers } from "../../src/worker/db/schema";
import worker from "../../src/worker/index";
import { setConnectionFetcher } from "../../src/worker/services/connections";
import { fakeMailchimp } from "../fixtures/mailchimp";
import { call, db, ORIGIN, signIn, uniqueHandle } from "../helpers";
import { userIdOf } from "../api";

afterEach(() => setConnectionFetcher(async () => new Response("no network in tests", { status: 503 })));

/** An owner with a page that has a Mailchimp connection sending everyone, and a subscriber to send. */
async function withConnection(fake = fakeMailchimp()) {
  const cookie = await signIn();
  const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("sa") } })).json()) as { id: string; handle: string };
  const added = await call("/api/page/connections", { method: "POST", cookie, json: { kind: "mailchimp", values: { apiKey: "abc123-us21", listId: "list1" }, sends: ["subscribers", "swaps"] } });
  const { connection } = (await added.json()) as { connection: ConnectionView };
  await db().insert(subscribers).values({ id: newId(), pageId: page.id, email: "fan@example.com", status: "confirmed", tokenHash: newId(), via: "web", createdAt: Date.now() - 60_000, confirmedAt: Date.now() - 60_000 });
  fake.calls.length = 0;
  return { cookie, page, connection, fake };
}

/** Someone else on the page with `role`, signed in. */
async function member(pageId: string, ownerCookie: string, role: "admin" | "editor") {
  const cookie = await signIn();
  await db().insert(pageMembers).values({ pageId, userId: await userIdOf(cookie), role, addedBy: await userIdOf(ownerCookie), addedAt: Date.now() });
  return cookie;
}

const batchPolls = (calls: { url: string; method: string }[]) => calls.filter((c) => c.method === "GET" && /\/batches\/[^/]+$/.test(c.url));

describe("send everyone so far in the editor", () => {
  it("is for the page's owner and admins", async () => {
    const { cookie, page, connection } = await withConnection();
    const editor = await member(page.id, cookie, "editor");
    expect((await call(`/api/page/connections/${connection.id}/send-all`, { method: "POST", cookie: editor })).status).toBe(401);
    const admin = await member(page.id, cookie, "admin");
    const res = await call(`/api/page/connections/${connection.id}/send-all`, { method: "POST", cookie: admin });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ConnectionView).backfill).toMatchObject({ status: "running", total: 1, done: 0 });
    await vi.waitFor(async () => {
      const { activity } = (await (await call("/api/page/people", { cookie })).json()) as { activity: { action: string }[] };
      expect(activity.map((a) => a.action)).toContain("sent everyone so far to Mailchimp");
    });
  });

  it("moves a run along when the list loads, at most every 15 seconds", async () => {
    const { cookie, connection, fake } = await withConnection();
    expect((await call(`/api/page/connections/${connection.id}/send-all`, { method: "POST", cookie })).status).toBe(200);
    await db().update(connectionBackfills).set({ checkedAt: Date.now() - 20_000 }).where(eq(connectionBackfills.connectionId, connection.id));
    const list = (await (await call("/api/page/connections", { cookie })).json()) as { connections: ConnectionView[] };
    expect(list.connections[0]!.backfill).toMatchObject({ status: "running" });
    await vi.waitFor(() => expect(batchPolls(fake.calls)).toHaveLength(1));
    await vi.waitFor(async () => expect((await db().select().from(connectionBackfills).where(eq(connectionBackfills.connectionId, connection.id)))[0]!.checkedAt).toBeGreaterThan(Date.now() - 15_000));
    await call("/api/page/connections", { cookie });
    await new Promise((r) => setTimeout(r, 50));
    expect(batchPolls(fake.calls)).toHaveLength(1);
  });

  it("moves every running run along on the hourly cron, however recently it was checked", async () => {
    const { cookie, connection, fake } = await withConnection();
    expect((await call(`/api/page/connections/${connection.id}/send-all`, { method: "POST", cookie })).status).toBe(200);
    await worker.scheduled!(createScheduledController({ cron: "7 * * * *" }), { ...env, SITE_URL: ORIGIN });
    expect(batchPolls(fake.calls).length).toBeGreaterThanOrEqual(1);
  });

  it("says it's almost ready before migration 0017", async () => {
    const { cookie, connection } = await withConnection();
    await env.DB.exec("DROP TABLE connection_job_meta; DROP TABLE connection_backfills; DROP TABLE connection_pages; DROP TABLE account_connections");
    try {
      const res = await call(`/api/page/connections/${connection.id}/send-all`, { method: "POST", cookie });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { message: string }).message).toBe("Sending everyone so far is almost ready. Try again in a little while.");
      const list = (await (await call("/api/page/connections", { cookie })).json()) as { connections: ConnectionView[]; contactsReady: boolean };
      expect(list.contactsReady).toBe(false);
      expect(list.connections[0]!.backfill).toBeNull();
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `connection_backfills`")))!;
      for (const q of m.queries) await env.DB.prepare(q).run();
    }
  });
});
