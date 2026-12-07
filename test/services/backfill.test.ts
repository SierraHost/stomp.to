import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { AudienceKind } from "../../src/shared/connections";
import { newId } from "../../src/worker/db/client";
import { connectionBackfills, contacts, messages, subscribers } from "../../src/worker/db/schema";
import { advanceBackfill, setBackfillChunkForTests, startBackfill } from "../../src/worker/services/backfill";
import { addConnection, setConnectionFetcher } from "../../src/worker/services/connections";
import { addContact } from "../../src/worker/services/contacts";
import { createPage } from "../../src/worker/services/pages";
import { fakeMailchimp } from "../fixtures/mailchimp";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

const ALL: AudienceKind[] = ["subscribers", "swaps", "contacts", "messages"];
const mailchimp = { kind: "mailchimp" as const, values: { apiKey: "abc123-us21", listId: "list1" } };

afterEach(() => {
  setConnectionFetcher(async () => new Response("no network in tests", { status: 503 }));
  setBackfillChunkForTests(null);
});

/** A page with a Mailchimp connection that sends `sends`, its owner, and Mailchimp's calls cleared. */
async function setUp(fake: ReturnType<typeof fakeMailchimp>, sends: AudienceKind[] = ALL) {
  const userId = await makeUser();
  const pageId = (await createPage(db(), userId, uniqueHandle("bf"))).id;
  const { connection } = await addConnection(env, pageId, { ...mailchimp, sends }, { userId, passkey: false });
  fake.calls.length = 0;
  return { userId, pageId, connectionId: connection.id, actor: { userId, passkey: false } };
}

const at = Date.now() - 60_000;
const subscriber = (pageId: string, email: string, status: "confirmed" | "pending" = "confirmed") =>
  db().insert(subscribers).values({ id: newId(), pageId, email, status, tokenHash: newId(), via: "web", createdAt: at, confirmedAt: status === "confirmed" ? at : null });
const contact = (pageId: string, source: "swap" | "scan", c: { name: string; email?: string; phone?: string }) =>
  db().insert(contacts).values({ id: newId(), pageId, name: c.name, email: c.email ?? null, phone: c.phone ?? null, source, createdAt: at, updatedAt: at });
const message = (pageId: string, fromName: string, fromEmail: string) => db().insert(messages).values({ id: newId(), pageId, fromName, fromEmail, body: "Hi", via: "web", createdAt: at });

/** The run's state, from the table. */
const runOf = async (connectionId: string) => (await db().select().from(connectionBackfills).where(eq(connectionBackfills.connectionId, connectionId)))[0]!;

/** Moves a run until it's done or failed (a few dozen steps at most). */
async function finish(connectionId: string) {
  for (let i = 0; i < 40; i++) {
    const run = await runOf(connectionId);
    if (run.status !== "running") return run;
    await advanceBackfill(env, run.id, ORIGIN);
  }
  throw new Error("The run didn't finish.");
}

/** Every email sent in a batch's operations. */
const batchedEmails = (calls: { url: string; method: string; body: string }[]) =>
  calls
    .filter((c) => c.method === "POST" && c.url.endsWith("/batches"))
    .flatMap((c) => (JSON.parse(c.body) as { operations: { body: string }[] }).operations.map((o) => (JSON.parse(o.body) as { email_address?: string }).email_address))
    .filter(Boolean);

describe("send everyone so far", () => {
  it("sends everyone who was there, subscribers first, one member per email", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor } = await setUp(fake);
    for (const email of ["one@example.com", "two@example.com", "shared@example.com"]) await subscriber(pageId, email);
    await subscriber(pageId, "waiting@example.com", "pending");
    await contact(pageId, "swap", { name: "Shared Person", email: "Shared@Example.com" });
    await contact(pageId, "swap", { name: "Phone Only", phone: "+15035550123" });
    await contact(pageId, "scan", { name: "Card Scan", email: "scan@example.com" });
    await message(pageId, "Sam Writer", "sam@example.com");
    await message(pageId, "Sam Writer", "sam@example.com");

    const started = await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    expect(started).toMatchObject({ status: "running", total: 7, done: 0 });
    const run = await finish(connectionId);
    expect(run).toMatchObject({ status: "done", total: 7, done: 7, added: 5, existing: 0, refused: 0, error: null });
    expect(fake.members.get("shared@example.com")).toMatchObject({ status: "subscribed", tags: ["stomp.to", "stomp.to swap"] });
    expect(fake.members.get("one@example.com")).toMatchObject({ status: "subscribed", tags: ["stomp.to"] });
    expect(fake.members.get("scan@example.com")).toEqual({ status: "transactional", tags: ["stomp.to contact"], merge: { FNAME: "Card", LNAME: "Scan" } });
    expect(fake.members.get("sam@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to message"] });
    expect(fake.members.has("waiting@example.com")).toBe(false);
    expect(fake.members.size).toBe(5);
    // Two batches: one adds members, one tags them, without setting off tag automations.
    const tagBatch = fake.calls.filter((c) => c.url.endsWith("/batches"))[1]!;
    expect((JSON.parse(tagBatch.body) as { operations: { body: string }[] }).operations.map((o) => JSON.parse(o.body))).toContainEqual({ tags: [{ name: "stomp.to", status: "active" }, { name: "stomp.to swap", status: "active" }], is_syncing: true });
  });

  it("asks Mailchimp to email them first when the owner chose that, but never subscribes them", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor, userId } = await setUp(fake, ["swaps"]);
    const { updateConnection } = await import("../../src/worker/services/connections");
    await updateConnection(env, pageId, connectionId, { optIn: true }, { userId, passkey: false });
    await contact(pageId, "swap", { name: "Ana", email: "ana@example.com" });
    await subscriber(pageId, "fan@example.com");
    await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    expect(await finish(connectionId)).toMatchObject({ status: "done", total: 1, added: 1 });
    expect(fake.members.get("ana@example.com")).toMatchObject({ status: "pending", tags: ["stomp.to swap"] });
    expect(fake.members.has("fan@example.com")).toBe(false);
  });

  it("leaves people already in the audience as they are, and only adds tags", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor } = await setUp(fake);
    fake.members.set("gone@example.com", { status: "unsubscribed", tags: ["old"], merge: { FNAME: "Keep" } });
    fake.members.set("asked@example.com", { status: "pending", tags: [], merge: {} });
    await subscriber(pageId, "gone@example.com");
    await contact(pageId, "swap", { name: "Asked Before", email: "asked@example.com" });
    await contact(pageId, "scan", { name: "Bad Address", email: "not-an-email" });
    await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    expect(await finish(connectionId)).toMatchObject({ status: "done", total: 3, done: 3, added: 0, existing: 2, refused: 1 });
    expect(fake.members.get("gone@example.com")).toEqual({ status: "unsubscribed", tags: ["old", "stomp.to"], merge: { FNAME: "Keep" } });
    expect(fake.members.get("asked@example.com")).toEqual({ status: "pending", tags: ["stomp.to swap"], merge: {} });
    expect(fake.calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });

  it("sends only who was there when it started", async () => {
    const fake = fakeMailchimp({ batchPolls: 2 });
    const { pageId, connectionId, actor } = await setUp(fake, ["swaps"]);
    await contact(pageId, "swap", { name: "Early", email: "early@example.com" });
    const started = await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    await addContact(env, pageId, { name: "Late", email: "late@example.com" }, "swap", { now: started.startedAt + 1_000 });
    expect(await finish(connectionId)).toMatchObject({ status: "done", total: 1, done: 1 });
    expect(batchedEmails(fake.calls)).toEqual(["early@example.com"]);
    // The live way sent the new one on its own.
    expect(fake.members.get("late@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to swap"] });
  });

  it("runs one at a time", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor } = await setUp(fake);
    for (let i = 0; i < 7; i++) await subscriber(pageId, `fan${i}@example.com`);
    const both = await Promise.allSettled([startBackfill(env, pageId, connectionId, actor, ORIGIN), startBackfill(env, pageId, connectionId, actor, ORIGIN)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "conflict", message: "Already sending: 0 of 7 so far." });
    await expect(startBackfill(env, pageId, connectionId, actor, ORIGIN)).rejects.toMatchObject({ code: "conflict", message: "Already sending: 0 of 7 so far." });
    expect((await db().select().from(connectionBackfills).where(eq(connectionBackfills.connectionId, connectionId))).length).toBe(1);
  });

  it("runs three times a day for each connection", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor } = await setUp(fake);
    await subscriber(pageId, "fan@example.com");
    for (let i = 0; i < 3; i++) {
      await startBackfill(env, pageId, connectionId, actor, ORIGIN);
      await finish(connectionId);
      await db().delete(connectionBackfills).where(eq(connectionBackfills.connectionId, connectionId));
    }
    await expect(startBackfill(env, pageId, connectionId, actor, ORIGIN)).rejects.toMatchObject({
      code: "rate_limited",
      message: "Send everyone so far can run 3 times a day for each connection. Try again tomorrow.",
    });
  });

  it("says when there's no one to send, and doesn't count it", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor } = await setUp(fake, ["swaps"]);
    await contact(pageId, "swap", { name: "Phone Only", phone: "+15035550123" });
    for (let i = 0; i < 4; i++) await expect(startBackfill(env, pageId, connectionId, actor, ORIGIN)).rejects.toMatchObject({ code: "invalid_input", message: "There's no one to send yet." });
  });

  it("is for Mailchimp connections only", async () => {
    answerKit();
    const userId = await makeUser();
    const pageId = (await createPage(db(), userId, uniqueHandle("bfk"))).id;
    const { connection } = await addConnection(env, pageId, { kind: "kit", values: { apiKey: "k" } }, { userId, passkey: false });
    await expect(startBackfill(env, pageId, connection.id, { userId, passkey: false }, ORIGIN)).rejects.toMatchObject({ code: "invalid_input", message: "Only Mailchimp connections can send everyone so far." });
  });

  it("goes in chunks, each a batch of members and then a batch of tags", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor } = await setUp(fake, ["subscribers"]);
    for (let i = 0; i < 5; i++) await subscriber(pageId, `fan${i}@example.com`);
    setBackfillChunkForTests(2);
    await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    expect(await finish(connectionId)).toMatchObject({ status: "done", total: 5, done: 5, added: 5 });
    expect(fake.calls.filter((c) => c.method === "POST" && c.url.endsWith("/batches"))).toHaveLength(6);
    expect(fake.members.size).toBe(5);
  });

  it("stops after five refused calls in a row", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor } = await setUp(fake);
    await subscriber(pageId, "fan@example.com");
    fakeMailchimp({ refuseKey: true });
    const started = await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    expect(started).toMatchObject({ status: "running", error: expect.stringMatching(/^Mailchimp refused the API key\./) });
    for (let i = 0; i < 3; i++) await advanceBackfill(env, (await runOf(connectionId)).id, ORIGIN);
    expect((await runOf(connectionId)).status).toBe("running");
    await advanceBackfill(env, (await runOf(connectionId)).id, ORIGIN);
    const run = await runOf(connectionId);
    expect(run).toMatchObject({ status: "failed", tries: 5 });
    expect(run.error).toMatch(/^Mailchimp refused the API key\./);
    expect(run.finishedAt).not.toBeNull();
  });

  it("stops sending a kind the owner unticks during the run", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor, userId } = await setUp(fake, ["subscribers", "swaps"]);
    await subscriber(pageId, "fan@example.com");
    await contact(pageId, "swap", { name: "Ana", email: "ana@example.com" });
    setBackfillChunkForTests(1);
    await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    const { updateConnection } = await import("../../src/worker/services/connections");
    await updateConnection(env, pageId, connectionId, { sends: ["subscribers"] }, { userId, passkey: false });
    expect(await finish(connectionId)).toMatchObject({ status: "done", total: 2, done: 1 });
    expect(batchedEmails(fake.calls)).toEqual(["fan@example.com"]);
    expect(fake.members.has("ana@example.com")).toBe(false);
  });

  it("keeps the opt-in choice it started with", async () => {
    const fake = fakeMailchimp();
    const { pageId, connectionId, actor, userId } = await setUp(fake, ["subscribers", "swaps"]);
    const { updateConnection } = await import("../../src/worker/services/connections");
    await subscriber(pageId, "fan@example.com");
    await contact(pageId, "swap", { name: "Ana", email: "ana@example.com" });
    await contact(pageId, "swap", { name: "Bo", email: "bo@example.com" });
    setBackfillChunkForTests(1);
    await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    // Started without asking: turning the choice on now doesn't email the rest of this run's people.
    await updateConnection(env, pageId, connectionId, { optIn: true }, { userId, passkey: false });
    expect(await finish(connectionId)).toMatchObject({ status: "done", done: 3 });
    expect(fake.members.get("ana@example.com")).toMatchObject({ status: "transactional" });
    expect(fake.members.get("bo@example.com")).toMatchObject({ status: "transactional" });
    // A run started with it on asks everyone it sends, though the owner turned it off since.
    await db().delete(connectionBackfills).where(eq(connectionBackfills.connectionId, connectionId));
    fake.members.clear();
    await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    await updateConnection(env, pageId, connectionId, { optIn: false }, { userId, passkey: false });
    await finish(connectionId);
    expect(fake.members.get("bo@example.com")).toMatchObject({ status: "pending" });
  });

  it("gives up on a batch Mailchimp hasn't finished in a day", async () => {
    const fake = fakeMailchimp({ batchPolls: 99 });
    const { pageId, connectionId, actor } = await setUp(fake);
    await subscriber(pageId, "fan@example.com");
    await startBackfill(env, pageId, connectionId, actor, ORIGIN);
    const run = await runOf(connectionId);
    await advanceBackfill(env, run.id, ORIGIN);
    expect((await runOf(connectionId)).status).toBe("running");
    await db().update(connectionBackfills).set({ batchAt: Date.now() - 25 * 3_600_000 }).where(eq(connectionBackfills.id, run.id));
    await advanceBackfill(env, run.id, ORIGIN);
    expect(await runOf(connectionId)).toMatchObject({ status: "failed", error: "Mailchimp didn't finish. Try again." });
  });
});

function answerKit() {
  setConnectionFetcher(async () => Response.json({ account: { name: "Maya" } }));
}
