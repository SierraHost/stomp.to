import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectionOptions } from "../../src/shared/connections";
import { newId } from "../../src/worker/db/client";
import { agencyStaff, connectionJobs, connections, pageMembers, pages, pageSecurity, subscribers } from "../../src/worker/db/schema";
import { advanceBackfill, startBackfill } from "../../src/worker/services/backfill";
import {
  addConnection, connectionsRemovedFrom, countedConnections, covers, listConnections, pagesCoveredBy, queueContact, rehomeAccountConnections, removeConnection, restoreConnection, runDueJobs,
  sendNewSubscriber,
  setConnectionFetcher, testConnection, updateConnection,
} from "../../src/worker/services/connections";
import { changeMember } from "../../src/worker/services/members";
import { createPage } from "../../src/worker/services/pages";
import { fakeMailchimp } from "../fixtures/mailchimp";
import { giveAgency } from "../fixtures/plans";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

afterEach(() => setConnectionFetcher(async () => new Response("no network in tests", { status: 503 })));

const mailchimp = { kind: "mailchimp" as const, values: { apiKey: "abc123-us21", listId: "list1" } };
const page = async (owner: string, prefix = "acc") => createPage(db(), owner, uniqueHandle(prefix));
const join = (pageId: string, userId: string, role: "admin" | "editor") => db().insert(pageMembers).values({ pageId, userId, role, addedBy: userId, addedAt: Date.now() });
const actor = (userId: string, passkey = false) => ({ userId, passkey });
const accountWide = (pageId: string, userId: string, options: ConnectionOptions = {}, passkey = false) =>
  addConnection(env, pageId, { ...mailchimp, scope: "all", ...options }, actor(userId, passkey));
const idsOn = async (pageId: string, viewer?: string) => (await listConnections(db(), pageId, viewer)).map((c) => c.id);
const confirmed = async (pageId: string, email: string) => {
  const id = newId();
  await db().insert(subscribers).values({ id, pageId, email, status: "confirmed", tokenHash: newId(), via: "web", createdAt: Date.now() - 60_000, confirmedAt: Date.now() - 60_000 });
  return id;
};

describe("connections that cover several pages", () => {
  it("covers every page its maker can admin, now and later, but not pages it only edits", async () => {
    fakeMailchimp();
    const maker = await makeUser();
    const [a, b] = [await page(maker), await page(maker)];
    const { connection } = await accountWide(a.id, maker);
    expect(connection).toMatchObject({ scope: "all", pages: 2, addedBy: null, canEdit: true });
    expect(await idsOn(b.id, maker)).toEqual([connection.id]);
    expect((await listConnections(db(), b.id, maker))[0]).toMatchObject({ pages: 2 });

    const other = await makeUser("other.owner@example.com");
    const [c, d] = [await page(other), await page(other)];
    await join(c.id, maker, "admin");
    await join(d.id, maker, "editor");
    expect(await covers(db(), connection.id, c.id)).toBe(true);
    expect(await covers(db(), connection.id, d.id)).toBe(false);
    expect((await pagesCoveredBy(db(), connection.id)).sort()).toEqual([a.id, b.id, c.id].sort());
    const onC = (await listConnections(db(), c.id, other))[0]!;
    expect(onC).toMatchObject({ id: connection.id, pages: 3, canEdit: false });
    expect(onC.addedBy).toMatch(/@example\.com$/);
    expect(await idsOn(d.id, other)).toEqual([]);
  });

  it("stops at once when its maker loses admin, queued deliveries included", async () => {
    const fake = fakeMailchimp();
    const maker = await makeUser();
    const other = await makeUser();
    const a = await page(maker);
    const c = await page(other);
    await join(c.id, maker, "admin");
    const { connection } = await accountWide(a.id, maker, { sends: ["swaps"] });
    const { setPublicOrigin } = await import("../../src/worker/origin");
    setPublicOrigin({}, null);
    try {
      await queueContact(env, c.id, { what: "swaps", email: "swap@example.com", name: "Swap" });
    } finally {
      setPublicOrigin({}, ORIGIN);
    }
    expect(await db().select().from(connectionJobs).where(eq(connectionJobs.pageId, c.id))).toHaveLength(1);
    await changeMember(db(), c.id, { userId: other, role: "owner" }, maker, { role: "editor" });
    expect(await idsOn(c.id, other)).toEqual([]);
    fake.calls.length = 0;
    await runDueJobs(env, ORIGIN, c.id);
    expect(await db().select().from(connectionJobs).where(eq(connectionJobs.pageId, c.id))).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect(await idsOn(a.id, maker)).toEqual([connection.id]);
  });

  it("covers only the pages chosen, which must be the maker's and include this one", async () => {
    fakeMailchimp();
    const maker = await makeUser();
    const [a, b] = [await page(maker), await page(maker)];
    const { connection } = await addConnection(env, a.id, { ...mailchimp, scope: "pages", pageIds: [a.id] }, actor(maker));
    expect(connection).toMatchObject({ scope: "pages", pages: 1 });
    expect(await idsOn(b.id, maker)).toEqual([]);
    const chooseMine = "Choose pages you own or help run as an admin, including this one.";
    await expect(addConnection(env, a.id, { ...mailchimp, scope: "pages", pageIds: [b.id] }, actor(maker))).rejects.toMatchObject({ code: "invalid_input", message: chooseMine });
    const stranger = await page(await makeUser());
    await expect(addConnection(env, a.id, { ...mailchimp, scope: "pages", pageIds: [a.id, stranger.id] }, actor(maker))).rejects.toMatchObject({ code: "invalid_input", message: chooseMine });
    const changed = await updateConnection(env, a.id, connection.id, { scope: "pages", pageIds: [a.id, b.id] }, actor(maker));
    expect(changed).toMatchObject({ pages: 2 });
    expect(await idsOn(b.id, maker)).toEqual([connection.id]);
    expect(await updateConnection(env, a.id, connection.id, { scope: "all" }, actor(maker))).toMatchObject({ scope: "all", pages: 2 });
  });

  it("can be taken off a page by its other admins, and removed everywhere only by its maker", async () => {
    fakeMailchimp();
    const maker = await makeUser();
    const other = await makeUser();
    const a = await page(maker);
    const c = await page(other);
    await join(c.id, maker, "admin");
    const { connection } = await accountWide(a.id, maker);
    await expect(updateConnection(env, c.id, connection.id, { sends: ["swaps"] }, actor(other))).rejects.toMatchObject({
      code: "unauthorized",
      message: "Only the person who added this connection can change it.",
    });
    await expect(testConnection(env, c.id, connection.id, other)).rejects.toMatchObject({ code: "unauthorized" });
    await expect(startBackfill(env, c.id, connection.id, actor(other), ORIGIN)).rejects.toMatchObject({ code: "unauthorized", message: "Only the person who added this connection can change it." });
    expect(await removeConnection(db(), c.id, connection.id, other)).toBe("page");
    expect(await idsOn(c.id, other)).toEqual([]);
    expect(await idsOn(a.id, maker)).toEqual([connection.id]);
    expect(await covers(db(), connection.id, c.id)).toBe(false);
    expect(await removeConnection(db(), a.id, connection.id, maker)).toBe("everywhere");
    expect(await db().select().from(connections).where(eq(connections.id, connection.id))).toEqual([]);
  });

  it("keeps a page an admin took it off, whatever its maker changes, and only that page's admins can add it back", async () => {
    fakeMailchimp();
    const maker = await makeUser();
    const other = await makeUser();
    const a = await page(maker);
    const [c, d] = [await page(other), await page(other)];
    for (const p of [c, d]) await join(p.id, maker, "admin");
    const handleOf = async (id: string) => (await db().select({ handle: pages.handle }).from(pages).where(eq(pages.id, id)))[0]!.handle;
    const cHandle = await handleOf(c.id);

    // Every page: C's owner takes it off C.
    const all = (await accountWide(a.id, maker)).connection;
    expect(await removeConnection(db(), c.id, all.id, other)).toBe("page");
    expect((await listConnections(db(), a.id, maker))[0]!.removedFrom).toEqual([{ id: c.id, handle: cHandle }]);
    expect((await listConnections(db(), d.id, other))[0]!.removedFrom).toBeNull();
    // Its maker can't put it back, by choosing pages or by going back to every page.
    const takenOff = `An admin of @${cHandle} took this connection off it. Only they can add it back.`;
    await expect(updateConnection(env, a.id, all.id, { scope: "pages", pageIds: [a.id, c.id] }, actor(maker))).rejects.toMatchObject({ code: "invalid_input", message: takenOff });
    await updateConnection(env, a.id, all.id, { scope: "pages", pageIds: [a.id, d.id] }, actor(maker));
    await updateConnection(env, a.id, all.id, { scope: "all" }, actor(maker));
    expect(await covers(db(), all.id, c.id)).toBe(false);
    expect(await covers(db(), all.id, d.id)).toBe(true);
    await expect(restoreConnection(env, c.id, all.id, maker)).rejects.toMatchObject({ code: "unauthorized" });
    // C's admins see it, and can add it back.
    expect((await connectionsRemovedFrom(db(), c.id, other)).map((x) => x.id)).toEqual([all.id]);
    await restoreConnection(env, c.id, all.id, other);
    expect(await covers(db(), all.id, c.id)).toBe(true);
    expect(await connectionsRemovedFrom(db(), c.id, other)).toEqual([]);
    expect((await listConnections(db(), a.id, maker))[0]!.removedFrom).toEqual([]);

    // Chosen pages: taken off D, it stays off D too.
    const chosen = (await addConnection(env, a.id, { ...mailchimp, scope: "pages", pageIds: [a.id, d.id] }, actor(maker))).connection;
    expect(await removeConnection(db(), d.id, chosen.id, other)).toBe("page");
    expect(await covers(db(), chosen.id, d.id)).toBe(false);
    await expect(updateConnection(env, a.id, chosen.id, { scope: "pages", pageIds: [a.id, d.id] }, actor(maker))).rejects.toMatchObject({ code: "invalid_input" });
    await updateConnection(env, a.id, chosen.id, { scope: "all" }, actor(maker));
    expect(await covers(db(), chosen.id, d.id)).toBe(false);
    expect(await covers(db(), chosen.id, c.id)).toBe(true);
    await restoreConnection(env, d.id, chosen.id, other);
    expect(await covers(db(), chosen.id, d.id)).toBe(true);
  });

  it("covers a page that requires passkeys only when made in a passkey session", async () => {
    fakeMailchimp();
    const maker = await makeUser();
    const other = await makeUser();
    const a = await page(maker);
    const c = await page(other);
    await join(c.id, maker, "admin");
    await db().insert(pageSecurity).values({ pageId: c.id, requirePasskey: true, changedBy: other, changedAt: Date.now() });
    const without = (await accountWide(a.id, maker)).connection;
    const withPasskey = (await accountWide(a.id, maker, {}, true)).connection;
    expect(await idsOn(c.id, other)).toEqual([withPasskey.id]);
    expect(without.pages).toBe(1);
    expect(withPasskey.pages).toBe(2);
  });

  it("counts as one on each page it covers, and isn't added past a page's limit", async () => {
    fakeMailchimp();
    const maker = await makeUser();
    const [a, b] = [await page(maker), await page(maker)];
    const bHandle = (await db().select({ handle: pages.handle }).from(pages).where(eq(pages.id, b.id)))[0]!.handle;
    for (let i = 0; i < 5; i++) await addConnection(env, b.id, mailchimp, actor(maker));
    expect(await countedConnections(env, b.id)).toBe(5);
    await expect(accountWide(a.id, maker)).rejects.toMatchObject({
      code: "limit_reached",
      message: `@${bHandle} can't take another connection (a page can send to up to 5 places). Choose other pages, or remove a connection there first.`,
    });
    const before = await countedConnections(env, a.id);
    const { connection } = await addConnection(env, a.id, { ...mailchimp, scope: "pages", pageIds: [a.id] }, actor(maker));
    expect(await countedConnections(env, a.id)).toBe(before + 1);
    await expect(updateConnection(env, a.id, connection.id, { scope: "pages", pageIds: [a.id, b.id] }, actor(maker))).rejects.toMatchObject({ code: "limit_reached" });
    // A page full of them takes no more of its own either.
    for (let i = 0; i < 4; i++) await addConnection(env, a.id, mailchimp, actor(maker));
    await expect(addConnection(env, a.id, mailchimp, actor(maker))).rejects.toMatchObject({ code: "limit_reached" });
  });

  it("doesn't count an Agency's own on its client pages, up to Agency's number of them, and counts its staff's", async () => {
    fakeMailchimp();
    const agencyEnv = { ...env, PLAN_LIMITS: '{"agency":{"connections":2}}' } as typeof env;
    const agency = await makeUser();
    const [a, b] = [await page(agency), await page(agency)];
    // A page's limit is the best of its plans: free's 5 here, as Agency's is set lower.
    for (let i = 0; i < 5; i++) await addConnection(agencyEnv, b.id, mailchimp, actor(agency));
    await giveAgency(agency);
    await addConnection(agencyEnv, a.id, { ...mailchimp, scope: "all" }, actor(agency));
    expect(await countedConnections(agencyEnv, b.id)).toBe(5);
    await addConnection(agencyEnv, a.id, { ...mailchimp, scope: "all" }, actor(agency));
    await expect(addConnection(agencyEnv, a.id, { ...mailchimp, scope: "all" }, actor(agency))).rejects.toMatchObject({
      code: "limit_reached",
      message: "An Agency account can have up to 2 connections that cover several pages.",
    });
    // Its staff reach its client pages as admins, and what they add counts as anyone's does.
    const staff = await makeUser();
    await db().insert(agencyStaff).values({ accountId: agency, staffUserId: staff, addedAt: Date.now() });
    expect(await covers(db(), (await addConnection(env, a.id, { ...mailchimp, scope: "pages", pageIds: [a.id] }, actor(staff))).connection.id, a.id)).toBe(true);
    expect(await countedConnections(agencyEnv, a.id)).toBe(1);
    await expect(addConnection(agencyEnv, a.id, { ...mailchimp, scope: "all" }, actor(staff))).rejects.toMatchObject({ code: "limit_reached" });
  });

  it("tags each person with their page and how they came, so a page's tag holds only its subscribers", async () => {
    const fake = fakeMailchimp();
    const maker = await makeUser();
    const [a, b] = [await page(maker), await page(maker)];
    const handleOf = async (id: string) => (await db().select({ handle: pages.handle }).from(pages).where(eq(pages.id, id)))[0]!.handle;
    const [aHandle, bHandle] = [await handleOf(a.id), await handleOf(b.id)];
    const { connection } = await accountWide(a.id, maker, { sends: ["subscribers", "swaps", "contacts", "messages"] });
    // Subscribed on @a, swapped on @b: in b's subscriber segment, never.
    await sendNewSubscriber(env, await confirmed(a.id, "fan@example.com"), ORIGIN);
    await queueContact(env, b.id, { what: "swaps", email: "fan@example.com", name: "Fan" });
    expect(fake.members.get("fan@example.com")).toMatchObject({ status: "subscribed", tags: ["stomp.to", `stomp.test/${aHandle}`, "stomp.to swap", `stomp.test/${bHandle} swap`] });
    expect(fake.members.get("fan@example.com")!.tags).not.toContain(`stomp.test/${bHandle}`);
    await queueContact(env, b.id, { what: "messages", email: "writer@example.com", name: "Writer" });
    expect(fake.members.get("writer@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to message", `stomp.test/${bHandle} message`] });

    // Send everyone so far tags the same way.
    const { contacts } = await import("../../src/worker/db/schema");
    await db().insert(contacts).values({ id: newId(), pageId: b.id, name: "Card Scan", email: "scan@example.com", source: "scan", createdAt: Date.now() - 60_000, updatedAt: Date.now() - 60_000 });
    await startBackfill(env, a.id, connection.id, actor(maker), ORIGIN);
    const { connectionBackfills } = await import("../../src/worker/db/schema");
    for (let i = 0; i < 10; i++) {
      const [run] = await db().select().from(connectionBackfills).where(eq(connectionBackfills.connectionId, connection.id));
      if (run!.status !== "running") break;
      await advanceBackfill(env, run!.id, ORIGIN);
    }
    expect(fake.members.get("scan@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to contact", `stomp.test/${bHandle} contact`] });
    expect(fake.members.get("fan@example.com")!.tags).not.toContain(`stomp.test/${bHandle}`);
  });

  it("sends everyone so far from every page it covers, and skips a page its maker stops running", async () => {
    const fake = fakeMailchimp({ batchPolls: 2 });
    const maker = await makeUser();
    const other = await makeUser();
    const home = await page(maker);
    // Two pages the maker helps run; rows go by page id, so the second one's people come after the first's.
    const [first, second] = [await page(other), await page(other)].sort((x, y) => (x.id < y.id ? -1 : 1));
    for (const p of [first!, second!]) await join(p.id, maker, "admin");
    const secondHandle = (await db().select({ handle: pages.handle }).from(pages).where(eq(pages.id, second!.id)))[0]!.handle;
    const { connection } = await accountWide(home.id, maker);
    await confirmed(first!.id, "first@example.com");
    await confirmed(second!.id, "second@example.com");
    const { connectionBackfills } = await import("../../src/worker/db/schema");
    const { setBackfillChunkForTests } = await import("../../src/worker/services/backfill");
    setBackfillChunkForTests(1);
    try {
      expect((await startBackfill(env, home.id, connection.id, actor(maker), ORIGIN)).total).toBe(2);
      await changeMember(db(), second!.id, { userId: other, role: "owner" }, maker, "remove");
      for (let i = 0; i < 20; i++) {
        const [run] = await db().select().from(connectionBackfills).where(eq(connectionBackfills.connectionId, connection.id));
        if (run!.status !== "running") break;
        await advanceBackfill(env, run!.id, ORIGIN);
      }
      const [run] = await db().select().from(connectionBackfills).where(eq(connectionBackfills.connectionId, connection.id));
      expect(run).toMatchObject({ status: "done", done: 1, added: 1 });
    } finally {
      setBackfillChunkForTests(null);
    }
    const batched = fake.calls.filter((c) => c.url.endsWith("/batches") && c.method === "POST").map((c) => c.body).join("\n");
    expect(batched).toContain("first@example.com");
    expect(batched).not.toContain("second@example.com");
    expect(batched).not.toContain(secondHandle);
    expect(fake.members.has("second@example.com")).toBe(false);
  });

  it("moves to another page it covers when its home page goes", async () => {
    fakeMailchimp();
    const maker = await makeUser();
    const [a, b] = [await page(maker), await page(maker)];
    const { connection } = await accountWide(a.id, maker);
    const only = (await addConnection(env, a.id, { ...mailchimp, scope: "pages", pageIds: [a.id] }, actor(maker))).connection;
    await rehomeAccountConnections(db(), a.id);
    await db().delete(pages).where(eq(pages.id, a.id));
    expect(await idsOn(b.id, maker)).toEqual([connection.id]);
    expect(await db().select().from(connections).where(eq(connections.id, only.id))).toEqual([]);
  });
});
