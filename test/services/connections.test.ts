import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { connectionInputSchema } from "../../src/shared/connections";
import { connectionJobs, connections } from "../../src/worker/db/schema";
import { ServiceError } from "../../src/worker/errors";
import { addConnection, listConnections, open, runDueJobs, seal, sendNewSubscriber, setConnectionFetcher, testConnection } from "../../src/worker/services/connections";
import { createPage, updateProfile } from "../../src/worker/services/pages";
import { confirmSubscription, subscribe } from "../../src/worker/services/visitors";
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
