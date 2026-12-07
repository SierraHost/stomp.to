import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/worker/db/client";
import { pageMembers } from "../../src/worker/db/schema";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import type { ConnectionView } from "../../src/shared/connections";
import { setConnectionFetcher } from "../../src/worker/services/connections";
import { fakeMailchimp } from "../fixtures/mailchimp";
import { call } from "../helpers";
import type { ContactView } from "../../src/worker/services/contacts";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { json, makeKey, owner, userIdOf, v1, v1With } from "../api";
import { addProduct, mailEnv, paidOrder, pdf, shop } from "../fixtures/store";
import { fakeStripe, offlineStripeFetch } from "../fixtures/stripe";
import { db, signIn } from "../helpers";

type Err = { error: string; message: string };
type Paged<T> = { data: T[]; next: string | null };

afterEach(() => {
  setStoreEnabledForTests(null);
  setStripeFetch(offlineStripeFetch);
});

async function withKeys() {
  const o = await owner("aud");
  const editorCookie = await signIn();
  await db().insert(pageMembers).values({ pageId: o.page.id, userId: await userIdOf(editorCookie), role: "editor", addedBy: o.userId, addedAt: Date.now() });
  return { ...o, key: await makeKey(o.cookie), editorKey: await makeKey(editorCookie), at: (path: string) => `/pages/@${o.handle}${path}` };
}

const subscriber = (pageId: string, email: string, createdAt: number) =>
  env.DB.prepare("INSERT INTO subscribers (id, page_id, email, status, token_hash, via, created_at, confirmed_at) VALUES (?, ?, ?, 'confirmed', ?, 'web', ?, ?)").bind(newId(), pageId, email, newId(), createdAt, createdAt).run();

describe("a page's audience through the REST API", () => {
  it("pages through subscribers and messages", async () => {
    const o = await withKeys();
    for (const [i, email] of ["a@example.com", "b@example.com", "c@example.com"].entries()) await subscriber(o.page.id, email, 1000 + i);
    await env.DB.prepare("INSERT INTO messages (id, page_id, from_name, from_email, body, via, created_at) VALUES (?, ?, 'Sam', 'sam@example.com', 'Hello!', 'web', ?)").bind(newId(), o.page.id, Date.now()).run();
    const first = await json<Paged<{ email: string }>>(await v1(`${o.at("/subscribers")}?limit=2`, o.key));
    expect(first.data.map((s) => s.email)).toEqual(["c@example.com", "b@example.com"]);
    const rest = await json<Paged<{ email: string }>>(await v1(`${o.at("/subscribers")}?limit=2&cursor=${first.next}`, o.key));
    expect(rest).toEqual({ data: [expect.objectContaining({ email: "a@example.com" })], next: null });
    expect((await json<Paged<{ message: string }>>(await v1(o.at("/messages"), o.key))).data).toEqual([expect.objectContaining({ fromName: "Sam", message: "Hello!", source: "web" })]);
    expect((await v1(`${o.at("/subscribers")}?limit=500`, o.key)).status).toBe(400);
  });

  it("adds, edits and deletes contacts, within the plan's contacts", async () => {
    const o = await withKeys();
    const added = await v1(o.at("/contacts"), o.key, { method: "POST", json: { name: "Ada Lovelace", email: "ada@example.com", phone: "503 555 0123" } });
    expect(added.status).toBe(201);
    const contact = await json<ContactView>(added);
    expect(contact).toMatchObject({ name: "Ada Lovelace", email: "ada@example.com", phone: "+15035550123", source: "manual" });
    const edited = await v1(o.at(`/contacts/${contact.id}`), o.key, { method: "PATCH", json: { company: "Engines Ltd" } });
    expect(await json(edited)).toMatchObject({ id: contact.id, company: "Engines Ltd" });
    expect((await json<Paged<ContactView>>(await v1(`${o.at("/contacts")}?search=engines`, o.key))).data.map((c) => c.id)).toEqual([contact.id]);
    const full = await v1With({ PLAN_LIMITS: '{"free":{"contacts":1}}' }, o.at("/contacts"), o.key, { method: "POST", json: { name: "Bo", email: "bo@example.com" } });
    expect(full.status).toBe(422);
    expect((await json<Err>(full)).message).toMatch(/^A page keeps up to 1 contacts\./);
    expect(await json(await v1(o.at(`/contacts/${contact.id}`), o.key, { method: "DELETE" }))).toEqual({ deleted: true, id: contact.id });
    expect((await json<Paged<ContactView>>(await v1(o.at("/contacts"), o.key))).data).toEqual([]);
  });

  it("is for the page's owner and admins: an editor's key is refused, and says why", async () => {
    const o = await withKeys();
    setStoreEnabledForTests(true);
    const routes: [string, string, unknown?][] = [
      ["GET", "/subscribers"],
      ["GET", "/messages"],
      ["GET", "/contacts"],
      ["POST", "/contacts", { name: "Bo", email: "bo@example.com" }],
      ["PATCH", "/contacts/x", { name: "Bo" }],
      ["DELETE", "/contacts/x"],
      ["GET", "/orders"],
      ["POST", "/orders/x/resend"],
    ];
    for (const [method, path, body] of routes) {
      const res = await v1(o.at(path), o.editorKey, { method, ...(body !== undefined && { json: body }) });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await json(res)).toEqual({ error: "forbidden", message: `Only the page's owner or an admin can do that. You're an editor on @${o.handle}.` });
    }
    expect((await v1(o.at("/stats"), o.editorKey)).status).toBe(200);
  });

  it("gives stats for a range of days, and refuses a range backwards", async () => {
    const o = await withKeys();
    const res = await v1(`${o.at("/stats")}?from=2026-11-01&to=2026-11-03`, o.key);
    expect(res.status).toBe(200);
    expect((await json<{ daily: { day: string }[] }>(res)).daily.map((d) => d.day)).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
    const backwards = await v1(`${o.at("/stats")}?from=2026-11-03&to=2026-11-01`, o.key);
    expect(backwards.status).toBe(400);
    expect((await json<Err>(backwards)).message).toBe("Pick a start date before the end date, within three years.");
  });
});

describe("sales through the REST API", () => {
  let fake: ReturnType<typeof fakeStripe>;
  beforeEach(() => {
    fake = fakeStripe();
    setStripeFetch(fake.fetch);
    setStoreEnabledForTests(true);
  });

  it("lists orders and sends one's email again, and never refunds", async () => {
    const s = await shop();
    const p = await addProduct(s, { title: "Bread guide" }, [pdf("guide.pdf")]);
    const { order } = await paidOrder(fake, s, p, { buyer: { email: "fan@example.com" } });
    const key = await makeKey(s.cookie);
    const list = await json<Paged<{ id: string; buyerEmail: string }> & { totals: { count: number } }>(await v1(`/pages/@${s.handle}/orders`, key));
    expect(list.data).toEqual([expect.objectContaining({ id: order.id, buyerEmail: "fan@example.com" })]);
    expect(list.totals.count).toBe(1);
    expect(JSON.stringify(list)).not.toContain(order.token);
    const { env: mail, sent } = mailEnv();
    const resent = await v1With(mail, `/pages/@${s.handle}/orders/${order.id}/resend`, key, { method: "POST" });
    expect(resent.status).toBe(200);
    expect(await json(resent)).toMatchObject({ sent: true, order: { id: order.id } });
    expect(sent).toHaveLength(1);
    expect((await v1(`/pages/@${s.handle}/orders/${order.id}/refund`, key, { method: "POST" })).status).toBe(404);
  });

  it("aren't there while selling is off", async () => {
    const o = await withKeys();
    setStoreEnabledForTests(false);
    expect((await v1(o.at("/orders"), o.key)).status).toBe(404);
  });
});

describe("integrations through the REST API", () => {
  afterEach(() => setConnectionFetcher(async () => new Response("no network in tests", { status: 503 })));

  it("lists a page's integrations without keys, and sends everyone so far with a write key", async () => {
    fakeMailchimp();
    const o = await withKeys();
    const added = await call("/api/page/connections", { method: "POST", cookie: o.cookie, json: { kind: "mailchimp", values: { apiKey: "abc123-us21", listId: "list1" }, sends: ["subscribers"] } });
    const { connection } = (await added.json()) as { connection: ConnectionView };
    await subscriber(o.page.id, "fan@example.com", Date.now() - 60_000);
    const readOnly = await makeKey(o.cookie, { access: "read" });

    const refused = await v1(o.at(`/integrations/${connection.id}/send-all`), readOnly, { method: "POST" });
    expect(refused.status).toBe(403);
    expect(await json(refused)).toEqual({ error: "forbidden", message: "This key can only read. Make a key with read and write access in Settings → API keys." });
    expect((await v1(o.at(`/integrations/${connection.id}/send-all`), o.editorKey, { method: "POST" })).status).toBe(403);

    const sent = await v1(o.at(`/integrations/${connection.id}/send-all`), o.key, { method: "POST" });
    expect(sent.status).toBe(200);
    expect((await json<ConnectionView>(sent)).backfill).toMatchObject({ status: "running", total: 1 });
    expect((await v1(o.at(`/integrations/${connection.id}/send-all`), o.key, { method: "POST" })).status).toBe(409);

    const list = await v1(o.at("/integrations"), readOnly);
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(text).not.toContain("abc123");
    expect((JSON.parse(text) as { data: ConnectionView[] }).data).toEqual([expect.objectContaining({ id: connection.id, kind: "mailchimp", sends: ["subscribers"], backfill: expect.objectContaining({ status: "running" }) })]);
  });

  it("says sending everyone so far is almost ready before migration 0017", async () => {
    fakeMailchimp();
    const o = await withKeys();
    const added = await call("/api/page/connections", { method: "POST", cookie: o.cookie, json: { kind: "mailchimp", values: { apiKey: "abc123-us21", listId: "list1" } } });
    const { connection } = (await added.json()) as { connection: ConnectionView };
    await env.DB.exec("DROP TABLE connection_job_meta; DROP TABLE connection_backfills; DROP TABLE connection_pages; DROP TABLE account_connections");
    try {
      const res = await v1(o.at(`/integrations/${connection.id}/send-all`), o.key, { method: "POST" });
      expect(res.status).toBe(503);
      expect((await v1(o.at("/integrations"), o.key)).status).toBe(200);
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `connection_backfills`")))!;
      for (const q of m.queries) await env.DB.prepare(q).run();
    }
  });
});
