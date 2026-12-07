import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { connectionInputSchema } from "../../src/shared/connections";
import { connectionJobs, connections, subscribers } from "../../src/worker/db/schema";
import { ServiceError } from "../../src/worker/errors";
import { addConnection, listConnections, open, queueContact, runDueJobs, seal, sendNewSubscriber, setConnectionFetcher, testConnection, updateConnection } from "../../src/worker/services/connections";
import { fakeMailchimp } from "../fixtures/mailchimp";
import { createPage, updateProfile } from "../../src/worker/services/pages";
import { confirmSubscription, subscribe } from "../../src/worker/services/visitors";
import { newId } from "../../src/worker/db/client";
import { db, makeUser, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const withKey = { ...env, INTEGRATIONS_KEY: KEY } as typeof env;
const ORIGIN = "https://stomp.test";

type Call = { url: string; method: string; headers: Headers; body: string };
function answer(handler: (c: Call) => Response) {
  const calls: Call[] = [];
  setConnectionFetcher(async (url, init) => {
    const c = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "" };
    calls.push(c);
    return handler(c);
  });
  return calls;
}
afterEach(() => setConnectionFetcher(async () => new Response("no network in tests", { status: 503 })));

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
  return "no error";
};
const freshPage = async () => (await updateProfile(db(), (await createPage(db(), await makeUser(), uniqueHandle("conn"))).id, { displayName: "Maya" })).id;
const mailchimp = { kind: "mailchimp" as const, values: { apiKey: "abc123-us21", listId: "list1" } };

describe("newsletter connections", () => {
  it("encrypts keys so they can only be read back with the secret", async () => {
    const sealed = await seal(withKey, { apiKey: "super-secret" });
    expect(sealed).not.toContain("super-secret");
    expect(await open(withKey, sealed)).toEqual({ apiKey: "super-secret" });
    const other = { ...env, INTEGRATIONS_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) } as typeof env;
    await expect(open(other, sealed)).rejects.toThrow();
  });

  it("stays off without the key secret", async () => {
    const noKey = { ...env, INTEGRATIONS_KEY: undefined } as typeof env;
    expect(await code(addConnection(noKey, await freshPage(), mailchimp))).toBe("not_ready");
  });

  it("refuses a 6th connection on a free page, and takes it on a Pro page with room for more", async () => {
    const raised = { ...withKey, PLAN_LIMITS: '{"pro":{"connections":25}}' } as typeof env;
    answer(() => Response.json({ name: "Fans" }));
    const [free, pro] = [await freshPage(), await freshPage()];
    await env.DB.prepare("INSERT INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, 'cus_conn', 'sub_conn', 'active', ?)").bind(pro, Date.now() + 86_400_000).run();
    for (const pageId of [free, pro]) for (let i = 0; i < 5; i++) await addConnection(raised, pageId, mailchimp);
    await expect(addConnection(raised, free, mailchimp)).rejects.toMatchObject({ code: "limit_reached", message: "A page can send subscribers to up to 5 places. Pro allows 25." });
    expect((await addConnection(raised, pro, mailchimp)).connection.label).toBe("Mailchimp: Fans");
    expect(await listConnections(db(), pro)).toHaveLength(6);
  });

  it("checks the key with the tool, names the list, and never shows the key", async () => {
    const pageId = await freshPage();
    const calls = answer((c) => (c.url.endsWith("/lists/list1?fields=name") ? Response.json({ name: "Fans" }) : new Response("?", { status: 404 })));
    const { connection } = await addConnection(withKey, pageId, mailchimp);
    expect(connection.label).toBe("Mailchimp: Fans");
    expect(calls[0]!.url).toBe("https://us21.api.mailchimp.com/3.0/lists/list1?fields=name");
    expect(calls[0]!.headers.get("authorization")).toBe(`Basic ${btoa("stomp:abc123-us21")}`);
    const [row] = await db().select().from(connections).where(eq(connections.pageId, pageId));
    expect(row!.secretEnc).not.toContain("abc123");
    expect(JSON.stringify(await listConnections(db(), pageId))).not.toContain("abc123");
    answer(() => new Response("nope", { status: 401 }));
    expect(await code(addConnection(withKey, pageId, mailchimp))).toBe("invalid_input");
  });

  it("signs webhooks, and returns the signing secret once", async () => {
    const pageId = await freshPage();
    const calls = answer(() => new Response("ok"));
    const { connection, signingSecret } = await addConnection(withKey, pageId, { kind: "webhook", values: { url: "https://hooks.example.com/abc" } });
    expect(connection.label).toBe("Webhook: hooks.example.com");
    const sent = calls[0]!;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signingSecret!), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(sent.body)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(sent.headers.get("x-stomp-signature")).toBe(`sha256=${mac}`);
    expect(JSON.parse(sent.body)).toMatchObject({ event: "test" });
  });

  it("sends each newly confirmed subscriber once and retries failures", async () => {
    const pageId = await freshPage();
    let down = true;
    const calls = answer((c) => {
      if (c.method === "GET") return Response.json({ name: "Fans" });
      if (c.body.includes("again@example.com")) return Response.json({ title: "Member Exists" }, { status: 400 });
      return down ? new Response("busy", { status: 503 }) : Response.json({ id: "m1" });
    });
    await addConnection(withKey, pageId, mailchimp);
    const { mailer, sent } = fakeMailer();
    const page = (await import("../../src/worker/services/pages")).getPageById;
    const p = await page(db(), pageId);
    await subscribe(liveEnv(mailer), { ...p, allowSubscribe: true }, "fan@example.com", "web", ORIGIN);
    const token = new URL(sent[0]!.text!.match(/https:\/\/stomp\.test\/s\/confirm\?t=\S+/)![0]).searchParams.get("t")!;
    const confirmed = await confirmSubscription(db(), token);
    expect(confirmed.justConfirmed).toBe(true);
    expect((await confirmSubscription(db(), token)).justConfirmed).toBe(false);

    await sendNewSubscriber(withKey, confirmed.id, ORIGIN);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("https://us21.api.mailchimp.com/3.0/lists/list1/members");
    expect(JSON.parse(post.body)).toMatchObject({ email_address: "fan@example.com", status: "subscribed" });
    let [job] = await db().select().from(connectionJobs).where(eq(connectionJobs.pageId, pageId));
    expect(job).toMatchObject({ attempts: 1 });
    expect(job!.nextAt).toBeGreaterThan(Date.now());
    expect((await listConnections(db(), pageId))[0]!.lastError).toContain("(503)");

    down = false;
    await db().update(connectionJobs).set({ nextAt: Date.now() - 1 }).where(eq(connectionJobs.id, job!.id));
    expect(await runDueJobs(withKey, ORIGIN)).toMatchObject({ sent: 1 });
    [job] = await db().select().from(connectionJobs).where(eq(connectionJobs.pageId, pageId));
    expect(job).toBeUndefined();
    const view = (await listConnections(db(), pageId))[0]!;
    expect(view.lastError).toBeNull();
    expect((await testConnection(withKey, pageId, view.id)).lastError).toBeNull();
  });

  it("checks what each tool needs", () => {
    expect(connectionInputSchema.safeParse({ kind: "mailchimp", values: { apiKey: "abc", listId: "x" } }).success).toBe(false);
    expect(connectionInputSchema.safeParse({ kind: "sheets", values: { url: "https://example.com/hook" } }).success).toBe(false);
    expect(connectionInputSchema.safeParse({ kind: "sheets", values: { url: "https://script.google.com/macros/s/AKfy_123/exec" } }).success).toBe(true);
    expect(connectionInputSchema.safeParse({ kind: "kit", values: { apiKey: "k" } }).success).toBe(true);
    expect(connectionInputSchema.safeParse({ kind: "webhook", values: { url: "http://insecure.example.com" } }).success).toBe(false);
  });
});

describe("what a Mailchimp connection sends", () => {
  const actor = async () => ({ userId: await makeUser(), passkey: false });
  const settingsOf = async (id: string) => JSON.parse((await db().select().from(connections).where(eq(connections.id, id)))[0]!.settingsJson) as Record<string, string>;
  const mergeFieldCalls = (calls: { url: string }[]) => calls.filter((c) => c.url.includes("/merge-fields"));

  it("sends only subscribers when made the old way, and stores nothing new", async () => {
    const fake = fakeMailchimp();
    const { connection } = await addConnection(withKey, await freshPage(), mailchimp, await actor());
    expect(connection).toMatchObject({ sends: ["subscribers"], optIn: false, scope: "page", pages: null, addedBy: null, canEdit: true, backfill: null });
    expect(await settingsOf(connection.id)).toEqual({ listId: "list1" });
    expect(mergeFieldCalls(fake.calls)).toHaveLength(0);
  });

  it("reads the audience's name fields when it sends more than subscribers", async () => {
    const fake = fakeMailchimp({ mergeTags: ["FNAME", "BIRTHDAY"] });
    const { connection } = await addConnection(withKey, await freshPage(), { ...mailchimp, sends: ["swaps", "subscribers"] }, await actor());
    expect(connection.sends).toEqual(["subscribers", "swaps"]);
    expect(await settingsOf(connection.id)).toEqual({ listId: "list1", sends: "subscribers,swaps", nameFields: "FNAME" });
    expect(mergeFieldCalls(fake.calls).map((c) => c.url)).toEqual(["https://us21.api.mailchimp.com/3.0/lists/list1/merge-fields?count=100&fields=merge_fields.tag"]);
  });

  it("changes what it sends and whether Mailchimp asks first", async () => {
    fakeMailchimp();
    const pageId = await freshPage();
    const who = await actor();
    const { connection } = await addConnection(withKey, pageId, mailchimp, who);
    const changed = await updateConnection(withKey, pageId, connection.id, { sends: ["messages"], optIn: true }, who);
    expect(changed).toMatchObject({ sends: ["messages"], optIn: true });
    expect((await listConnections(db(), pageId))[0]).toMatchObject({ sends: ["messages"], optIn: true });
    expect(await settingsOf(connection.id)).toEqual({ listId: "list1", sends: "messages", optIn: "1", nameFields: "FNAME,LNAME" });
    const back = await updateConnection(withKey, pageId, connection.id, { sends: ["subscribers"], optIn: false }, who);
    expect(back).toMatchObject({ sends: ["subscribers"], optIn: false });
    expect(await settingsOf(connection.id)).toEqual({ listId: "list1" });
  });

  it("keeps other tools to subscribers, and a page's connection on its page", async () => {
    answer(() => Response.json({ account: { name: "Maya" } }));
    const pageId = await freshPage();
    const who = await actor();
    const kit = await addConnection(withKey, pageId, { kind: "kit", values: { apiKey: "k" } }, who);
    await expect(updateConnection(withKey, pageId, kit.connection.id, { sends: ["swaps"] }, who)).rejects.toMatchObject({ code: "invalid_input", message: "Only Mailchimp can get contacts and message senders for now." });
    fakeMailchimp();
    const mc = await addConnection(withKey, pageId, mailchimp, who);
    await expect(updateConnection(withKey, pageId, mc.connection.id, { scope: "all" }, who)).rejects.toMatchObject({
      code: "invalid_input",
      message: "A connection made for one page stays on that page. Add a new one to cover several pages.",
    });
    await expect(updateConnection(withKey, await freshPage(), mc.connection.id, { sends: ["swaps"] }, who)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("live deliveries for each kind", () => {
  const owner = async () => ({ userId: await makeUser(), passkey: false });
  /** A Mailchimp connection on a new page that sends `sends`, with Mailchimp's calls cleared after it's made. */
  async function connected(fake: ReturnType<typeof fakeMailchimp>, options: { sends?: ("subscribers" | "swaps" | "contacts" | "messages")[]; optIn?: boolean } = {}) {
    const pageId = await freshPage();
    await addConnection(withKey, pageId, { ...mailchimp, ...options }, await owner());
    fake.calls.length = 0;
    return pageId;
  }
  async function confirmed(pageId: string, email: string) {
    const id = newId();
    await db().insert(subscribers).values({ id, pageId, email, status: "confirmed", tokenHash: newId(), via: "web", createdAt: Date.now(), confirmedAt: Date.now() });
    return id;
  }
  const jobsOn = (pageId: string) => db().select().from(connectionJobs).where(eq(connectionJobs.pageId, pageId));
  const posts = (calls: { method: string; url: string }[]) => calls.filter((c) => c.method !== "GET");

  it("sends a connection made the old way exactly today's request, and nothing more when they're already there", async () => {
    const fake = fakeMailchimp();
    const pageId = await connected(fake);
    await sendNewSubscriber(withKey, await confirmed(pageId, "fan@example.com"), ORIGIN);
    expect(fake.calls).toEqual([
      { url: "https://us21.api.mailchimp.com/3.0/lists/list1/members", method: "POST", body: '{"email_address":"fan@example.com","status":"subscribed","tags":["stomp.to"]}' },
    ]);
    fake.calls.length = 0;
    fake.members.set("again@example.com", { status: "transactional", tags: ["stomp.to swap"], merge: {} });
    await sendNewSubscriber(withKey, await confirmed(pageId, "again@example.com"), ORIGIN);
    expect(fake.calls).toHaveLength(1);
    expect(fake.members.get("again@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to swap"] });
    expect(await jobsOn(pageId)).toEqual([]);
  });

  it("adds a swap as a contact who doesn't get the newsletter, with its tag and name", async () => {
    const fake = fakeMailchimp();
    const pageId = await connected(fake, { sends: ["swaps"] });
    await queueContact(withKey, pageId, { what: "swaps", email: "Sam@Example.com", name: "Sam Lee" });
    expect(fake.members.get("sam@example.com")).toEqual({ status: "transactional", tags: ["stomp.to swap"], merge: { FNAME: "Sam", LNAME: "Lee" } });
    expect(posts(fake.calls).map((c) => c.url)).toEqual(["https://us21.api.mailchimp.com/3.0/lists/list1/members?skip_merge_validation=true"]);
    expect(await jobsOn(pageId)).toEqual([]);
    expect((await listConnections(db(), pageId))[0]!.lastOkAt).not.toBeNull();
  });

  it("has Mailchimp ask them first when the owner chose that", async () => {
    const fake = fakeMailchimp();
    const pageId = await connected(fake, { sends: ["messages"], optIn: true });
    await queueContact(withKey, pageId, { what: "messages", email: "ask@example.com", name: "Ask Me" });
    expect(fake.members.get("ask@example.com")).toMatchObject({ status: "pending", tags: ["stomp.to message"] });
  });

  it("leaves people already in the audience as they are, and only adds the tag", async () => {
    const fake = fakeMailchimp();
    const pageId = await connected(fake, { sends: ["swaps", "contacts"] });
    fake.members.set("sub@example.com", { status: "subscribed", tags: ["vip"], merge: { FNAME: "Old" } });
    fake.members.set("gone@example.com", { status: "unsubscribed", tags: [], merge: {} });
    fake.members.set("bounced@example.com", { status: "cleaned", tags: [], merge: {} });
    await queueContact(withKey, pageId, { what: "swaps", email: "sub@example.com", name: "New Name" });
    await queueContact(withKey, pageId, { what: "swaps", email: "gone@example.com", name: "Gone" });
    await queueContact(withKey, pageId, { what: "contacts", email: "bounced@example.com", name: null });
    expect(fake.members.get("sub@example.com")).toEqual({ status: "subscribed", tags: ["vip", "stomp.to swap"], merge: { FNAME: "Old" } });
    expect(fake.members.get("gone@example.com")).toEqual({ status: "unsubscribed", tags: ["stomp.to swap"], merge: {} });
    expect(fake.members.get("bounced@example.com")).toEqual({ status: "cleaned", tags: ["stomp.to contact"], merge: {} });
    expect(fake.calls.filter((c) => c.method === "PATCH")).toEqual([]);
    expect(await jobsOn(pageId)).toEqual([]);
  });

  it("subscribes someone who swapped first and then confirmed on the page, and nobody else", async () => {
    const fake = fakeMailchimp();
    const pageId = await connected(fake, { sends: ["subscribers", "swaps"] });
    fake.members.set("swapped@example.com", { status: "transactional", tags: ["stomp.to swap"], merge: {} });
    fake.members.set("asked@example.com", { status: "pending", tags: ["stomp.to message"], merge: {} });
    fake.members.set("elsewhere@example.com", { status: "transactional", tags: ["shop"], merge: {} });
    fake.members.set("left@example.com", { status: "unsubscribed", tags: ["stomp.to swap"], merge: {} });
    for (const email of ["swapped@example.com", "asked@example.com", "elsewhere@example.com", "left@example.com"]) await sendNewSubscriber(withKey, await confirmed(pageId, email), ORIGIN);
    expect(fake.members.get("swapped@example.com")).toMatchObject({ status: "subscribed", tags: ["stomp.to swap", "stomp.to"] });
    expect(fake.members.get("asked@example.com")).toMatchObject({ status: "subscribed", tags: ["stomp.to message", "stomp.to"] });
    expect(fake.members.get("elsewhere@example.com")).toMatchObject({ status: "transactional", tags: ["shop", "stomp.to"] });
    expect(fake.members.get("left@example.com")).toMatchObject({ status: "unsubscribed", tags: ["stomp.to swap", "stomp.to"] });
    expect(fake.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual(['{"status":"subscribed"}', '{"status":"subscribed"}']);
  });

  it("sends only the kinds a connection was given", async () => {
    const fake = fakeMailchimp();
    const subsOnly = await connected(fake);
    await queueContact(withKey, subsOnly, { what: "swaps", email: "swap@example.com", name: "Swap" });
    expect(await jobsOn(subsOnly)).toEqual([]);
    const swapsOnly = await connected(fake, { sends: ["swaps"] });
    await sendNewSubscriber(withKey, await confirmed(swapsOnly, "fan@example.com"), ORIGIN);
    expect(await jobsOn(swapsOnly)).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect(fake.members.size).toBe(0);
  });

  it("drops a queued kind the owner stopped sending", async () => {
    const fake = fakeMailchimp();
    const pageId = await connected(fake, { sends: ["swaps"] });
    const [conn] = await listConnections(db(), pageId);
    await queueContact({ ...withKey, INTEGRATIONS_KEY: undefined } as typeof env, pageId, { what: "swaps", email: "late@example.com", name: null });
    expect(await jobsOn(pageId)).toEqual([]);
    const { setPublicOrigin } = await import("../../src/worker/origin");
    setPublicOrigin({}, null);
    try {
      await queueContact(withKey, pageId, { what: "swaps", email: "late@example.com", name: null });
    } finally {
      setPublicOrigin({}, ORIGIN);
    }
    expect(await jobsOn(pageId)).toHaveLength(1);
    await updateConnection(withKey, pageId, conn!.id, { sends: ["contacts"] }, await owner());
    await runDueJobs(withKey, ORIGIN, pageId);
    expect(await jobsOn(pageId)).toEqual([]);
    expect(fake.members.size).toBe(0);
  });

  it("sends nobody without an email", async () => {
    const fake = fakeMailchimp();
    const pageId = await connected(fake, { sends: ["swaps", "contacts"] });
    await queueContact(withKey, pageId, { what: "swaps", email: null, name: "Phone Only" });
    await queueContact(withKey, pageId, { what: "contacts", email: "", name: "Name Only" });
    expect(await jobsOn(pageId)).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("never sends a contact as a subscriber, even when its kind can't be saved", async () => {
    const fake = fakeMailchimp();
    const pageId = await connected(fake, { sends: ["swaps"] });
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    await env.DB.exec("DROP TABLE connection_job_meta");
    try {
      await queueContact(withKey, pageId, { what: "swaps", email: "swap@example.com", name: "Swap" });
      expect(await jobsOn(pageId)).toEqual([]);
      expect(fake.calls).toEqual([]);
      expect(errors).toHaveLength(1);
    } finally {
      console.error = log;
      const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `connection_job_meta`")))!;
      for (const q of m.queries.filter((q) => q.includes("CREATE TABLE `connection_job_meta`"))) await env.DB.prepare(q).run();
    }
  });
});

describe("one delivery per job, never a subscriber by mistake", () => {
  const owner = async () => ({ userId: await makeUser(), passkey: false });
  const jobsOn = (pageId: string) => db().select().from(connectionJobs).where(eq(connectionJobs.pageId, pageId));
  /** Queues without sending: no site address, as in a cron run without SITE_URL. */
  async function queueOnly(pageId: string, email: string) {
    const { setPublicOrigin } = await import("../../src/worker/origin");
    setPublicOrigin({}, null);
    try {
      await queueContact(withKey, pageId, { what: "swaps", email, name: "Sam Lee" });
    } finally {
      setPublicOrigin({}, ORIGIN);
    }
  }

  it("sends a job once when two runners take it up at the same moment", async () => {
    const fake = fakeMailchimp();
    const pageId = await freshPage();
    await addConnection(withKey, pageId, { ...mailchimp, sends: ["subscribers", "swaps"] }, await owner());
    await queueOnly(pageId, "swap@example.com");
    expect(await jobsOn(pageId)).toHaveLength(1);
    fake.calls.length = 0;
    const [a, b] = await Promise.all([runDueJobs(withKey, ORIGIN, pageId), runDueJobs(withKey, ORIGIN)]);
    expect(a.sent + b.sent).toBe(1);
    expect(fake.calls.filter((c) => c.method === "POST" && c.url.includes("/members"))).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "PATCH")).toEqual([]);
    expect(fake.members.get("swap@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to swap"] });
    expect(await jobsOn(pageId)).toEqual([]);
  });

  it("still sends a subscriber job queued the old way, without a kind, once the kinds' table is there", async () => {
    const fake = fakeMailchimp();
    const pageId = await freshPage();
    const { connection } = await addConnection(withKey, pageId, mailchimp, await owner());
    fake.calls.length = 0;
    await db().insert(connectionJobs).values({ id: newId(), connectionId: connection.id, pageId, email: "old@example.com", phone: null, attempts: 1, nextAt: Date.now(), createdAt: Date.now() });
    expect(await runDueJobs(withKey, ORIGIN, pageId)).toEqual({ sent: 1, failed: 0 });
    expect(fake.calls).toEqual([
      { url: "https://us21.api.mailchimp.com/3.0/lists/list1/members", method: "POST", body: '{"email_address":"old@example.com","status":"subscribed","tags":["stomp.to"]}' },
    ]);
    expect(await jobsOn(pageId)).toEqual([]);
  });

  it("sends subscribers with their kind written down, and as before when the kinds' table isn't there yet", async () => {
    fakeMailchimp();
    const pageId = await freshPage();
    await addConnection(withKey, pageId, mailchimp, await owner());
    const confirmed = async (email: string) => {
      const id = newId();
      await db().insert(subscribers).values({ id, pageId, email, status: "confirmed", tokenHash: newId(), via: "web", createdAt: Date.now(), confirmedAt: Date.now() });
      return id;
    };
    // Mailchimp is down, so the job waits, with its kind.
    answer(() => new Response("busy", { status: 503 }));
    await sendNewSubscriber(withKey, await confirmed("kind@example.com"), ORIGIN);
    const [job] = await jobsOn(pageId);
    const { connectionJobMeta } = await import("../../src/worker/db/schema");
    expect(await db().select().from(connectionJobMeta).where(eq(connectionJobMeta.jobId, job!.id))).toEqual([{ jobId: job!.id, what: "subscribers", name: null }]);
    await db().delete(connectionJobs).where(eq(connectionJobs.pageId, pageId));
    const after = fakeMailchimp();
    await env.DB.exec("DROP TABLE connection_job_meta");
    try {
      await sendNewSubscriber(withKey, await confirmed("before@example.com"), ORIGIN);
      expect(after.calls.filter((c) => c.body.includes("before@example.com"))).toEqual([
        { url: "https://us21.api.mailchimp.com/3.0/lists/list1/members", method: "POST", body: '{"email_address":"before@example.com","status":"subscribed","tags":["stomp.to"]}' },
      ]);
    } finally {
      const m = env.TEST_MIGRATIONS.find((x) => x.queries.some((q) => q.includes("CREATE TABLE `connection_job_meta`")))!;
      for (const q of m.queries.filter((q) => q.includes("CREATE TABLE `connection_job_meta`"))) await env.DB.prepare(q).run();
    }
  });
});

describe("many connections on one page", () => {
  it("sends a subscriber and a swap to each of 25 connections", async () => {
    const fake = fakeMailchimp();
    const roomy = { ...withKey, PLAN_LIMITS: '{"free":{"connections":30}}' } as typeof env;
    const pageId = await freshPage();
    const who = { userId: await makeUser(), passkey: false };
    for (let i = 0; i < 25; i++) await addConnection(roomy, pageId, { ...mailchimp, sends: ["subscribers", "swaps"] }, who);
    fake.calls.length = 0;
    const id = newId();
    await db().insert(subscribers).values({ id, pageId, email: "fan@example.com", status: "confirmed", tokenHash: newId(), via: "web", createdAt: Date.now(), confirmedAt: Date.now() });
    await sendNewSubscriber(roomy, id, ORIGIN);
    await queueContact(roomy, pageId, { what: "swaps", email: "swap@example.com", name: "Sam Lee" });
    const adds = (email: string) => fake.calls.filter((c) => c.method === "POST" && c.body.includes(email) && !c.url.includes("/tags")).length;
    expect(adds("fan@example.com")).toBe(25);
    expect(adds("swap@example.com")).toBe(25);
    expect(await db().select().from(connectionJobs).where(eq(connectionJobs.pageId, pageId))).toEqual([]);
  });
});
