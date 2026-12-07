import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newId } from "../../src/worker/db/client";
import { addContact, pageContacts } from "../../src/worker/services/contacts";
import { createPage } from "../../src/worker/services/pages";
import { pageMessages, pageSubscribers } from "../../src/worker/services/visitors";
import { db, makeUser, uniqueHandle } from "../helpers";

const newPage = async () => (await createPage(db(), await makeUser(), uniqueHandle("paging"))).id;
const subscriber = (pageId: string, email: string, createdAt: number, status: "pending" | "confirmed" = "confirmed", id = newId()) =>
  env.DB.prepare("INSERT INTO subscribers (id, page_id, email, status, token_hash, via, created_at, confirmed_at) VALUES (?, ?, ?, ?, ?, 'web', ?, ?)")
    .bind(id, pageId, email, status, newId(), createdAt, status === "confirmed" ? createdAt : null)
    .run();
const message = (pageId: string, body: string, createdAt: number) =>
  env.DB.prepare("INSERT INTO messages (id, page_id, from_name, from_email, body, via, created_at) VALUES (?, ?, 'Sam', 'sam@example.com', ?, 'mcp', ?)").bind(newId(), pageId, body, createdAt).run();

describe("paging through subscribers", () => {
  it("gives the newest first, a cursor to the rest, and none after the last", async () => {
    const pageId = await newPage();
    await subscriber(pageId, "one@example.com", 1000);
    await subscriber(pageId, "two@example.com", 2000, "pending");
    await subscriber(pageId, "three@example.com", 3000);
    const first = await pageSubscribers(db(), pageId, { limit: 2 });
    expect(first.data.map((s) => s.email)).toEqual(["three@example.com", "two@example.com"]);
    expect(first.next).toEqual(expect.any(String));
    expect(first.data[0]).toEqual({ id: expect.any(String), email: "three@example.com", status: "confirmed", source: "web", phone: null, smsConsentAt: null, createdAt: 3000, confirmedAt: 3000 });
    const second = await pageSubscribers(db(), pageId, { limit: 2, cursor: first.next! });
    expect(second).toEqual({ data: [expect.objectContaining({ email: "one@example.com" })], next: null });
    expect((await pageSubscribers(db(), pageId, { limit: 50, status: "confirmed" })).data.map((s) => s.email)).toEqual(["three@example.com", "one@example.com"]);
  });

  it("pages rows made in the same millisecond by id, missing none", async () => {
    const pageId = await newPage();
    for (const id of ["a1", "a2", "a3"]) await subscriber(pageId, `${id}@example.com`, 5000, "confirmed", `${id}${newId()}`);
    const first = await pageSubscribers(db(), pageId, { limit: 2 });
    const second = await pageSubscribers(db(), pageId, { limit: 2, cursor: first.next! });
    expect([...first.data, ...second.data].map((s) => s.email).sort()).toEqual(["a1@example.com", "a2@example.com", "a3@example.com"]);
    expect(second.next).toBeNull();
  });

  it("refuses a cursor that isn't one of ours", async () => {
    await expect(pageSubscribers(db(), await newPage(), { limit: 50, cursor: "x" })).rejects.toMatchObject({ code: "invalid_input", message: "That page of subscribers doesn't exist." });
  });
});

describe("paging through messages", () => {
  it("gives the newest first, with where each came from", async () => {
    const pageId = await newPage();
    for (const [i, at] of [1000, 2000, 3000].entries()) await message(pageId, `Hello ${i}`, at);
    const first = await pageMessages(db(), pageId, { limit: 2 });
    expect(first.data.map((m) => m.message)).toEqual(["Hello 2", "Hello 1"]);
    expect(first.data[0]).toMatchObject({ fromName: "Sam", fromEmail: "sam@example.com", source: "ai", createdAt: 3000 });
    expect((await pageMessages(db(), pageId, { limit: 2, cursor: first.next! })).data.map((m) => m.message)).toEqual(["Hello 0"]);
    await expect(pageMessages(db(), pageId, { limit: 2, cursor: "nope" })).rejects.toMatchObject({ message: "That page of messages doesn't exist." });
  });
});

describe("paging through contacts", () => {
  it("gives the newest first, and searches as the editor does", async () => {
    const pageId = await newPage();
    for (const [i, name] of ["Ada Lovelace", "Bo Diddley", "Cy Twombly"].entries()) await addContact(env, pageId, { name, email: `c${i}@example.com` }, "manual", { now: 1000 * (i + 1) });
    const first = await pageContacts(db(), pageId, { limit: 2 });
    expect(first.data.map((c) => c.name)).toEqual(["Cy Twombly", "Bo Diddley"]);
    expect((await pageContacts(db(), pageId, { limit: 2, cursor: first.next! })).data.map((c) => c.name)).toEqual(["Ada Lovelace"]);
    expect((await pageContacts(db(), pageId, { limit: 50, search: "bo" })).data.map((c) => c.name)).toEqual(["Bo Diddley"]);
    await expect(pageContacts(db(), pageId, { limit: 2, cursor: "nope" })).rejects.toMatchObject({ message: "That page of contacts doesn't exist." });
  });
});
