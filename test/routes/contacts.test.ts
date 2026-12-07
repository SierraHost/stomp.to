import { afterEach, describe, expect, it } from "vitest";
import { setConnectionFetcher } from "../../src/worker/services/connections";
import type { ContactView } from "../../src/worker/services/contacts";
import * as svc from "../../src/worker/services/pages";
import type { PageView } from "../../src/worker/services/pages";
import { fakeMailchimp } from "../fixtures/mailchimp";
import { callWith, mailEnv } from "../fixtures/store";
import { call, db, ORIGIN, signIn, uniqueHandle } from "../helpers";

async function owner() {
  const email = `${uniqueHandle("own")}@example.com`;
  const cookie = await signIn(email);
  const res = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("pg") } });
  return { cookie, page: (await res.json()) as PageView };
}

/** Invites someone with a role, signs them in and accepts. */
async function helper(ownerCookie: string, role: "editor" | "admin") {
  const email = `${uniqueHandle("help")}@example.com`;
  const res = await call("/api/page/people", { method: "POST", cookie: ownerCookie, json: { email, role } });
  const token = new URL(((await res.json()) as { devLink: string }).devLink).searchParams.get("t")!;
  const cookie = await signIn(email);
  const accept = await call("/invite", { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() });
  const active = (accept.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0];
  return `${cookie}; ${active}`;
}

type List = { contacts: ContactView[]; tag: { tag: string; until: number } | null };

describe("contacts API", () => {
  it("adds, lists, edits, tags, exports and deletes", async () => {
    const { cookie, page } = await owner();
    const add = await call("/api/page/contacts", { method: "POST", cookie, json: { name: "Jordan Lee", email: "jordan@acme.example", company: "Acme, Inc." } });
    expect(add.status).toBe(200);
    const jordan = (await add.json()) as ContactView;
    expect(jordan).toMatchObject({ name: "Jordan Lee", source: "manual" });

    const until = Date.now() + 3_600_000;
    expect((await call("/api/page/contacts/tag", { method: "PUT", cookie, json: { tag: "SXSW", until } })).status).toBe(200);
    const priya = (await (await call("/api/page/contacts", { method: "POST", cookie, json: { name: "Priya Shah" } })).json()) as ContactView;
    expect(priya.tag).toBe("SXSW");

    let list = (await (await call("/api/page/contacts", { cookie })).json()) as List;
    expect(list.contacts.map((c) => c.name)).toEqual(["Priya Shah", "Jordan Lee"]);
    expect(list.tag).toEqual({ tag: "SXSW", until });

    const edited = await call(`/api/page/contacts/${jordan.id}`, { method: "PATCH", cookie, json: { note: "Follow up Tuesday" } });
    expect(((await edited.json()) as ContactView).note).toBe("Follow up Tuesday");

    const csv = await call("/api/page/contacts.csv", { cookie });
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain(`stomp-${page.handle}-contacts.csv`);
    expect(await csv.text()).toContain('"Acme, Inc."');

    const all = await call("/api/page/contacts.vcf", { cookie });
    expect(all.headers.get("content-type")).toContain("text/vcard");
    expect((await all.text()).match(/BEGIN:VCARD/g)).toHaveLength(2);
    const one = await call(`/api/page/contacts/${jordan.id}.vcf`, { cookie });
    expect(one.headers.get("content-disposition")).toContain("Jordan Lee.vcf");
    expect((await one.text()).match(/BEGIN:VCARD/g)).toHaveLength(1);

    expect((await call(`/api/page/contacts/${jordan.id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call("/api/page/contacts/tag", { method: "PUT", cookie, json: { tag: null, until: null } })).status).toBe(200);
    list = (await (await call("/api/page/contacts", { cookie })).json()) as List;
    expect(list.contacts.map((c) => c.name)).toEqual(["Priya Shah"]);
    expect(list.tag).toBeNull();
  });

  it("adds a contact from a message, with the message as its note", async () => {
    const { cookie } = await owner();
    const res = await call("/api/page/contacts", { method: "POST", cookie, json: { name: "Sam", email: "sam@example.com", note: "Do you take commissions?", source: "message" } });
    expect(((await res.json()) as ContactView).source).toBe("message");
    const bad = await call("/api/page/contacts", { method: "POST", cookie, json: { name: "Sam", source: "swap" } });
    expect(bad.status).toBe(400);
  });

  it("is for the owner and admins only, like messages", async () => {
    const o = await owner();
    const added = (await (await call("/api/page/contacts", { method: "POST", cookie: o.cookie, json: { name: "Jordan Lee", email: "j@example.com" } })).json()) as ContactView;
    const ed = await helper(o.cookie, "editor");
    for (const [method, path, json] of [
      ["GET", "/api/page/contacts", undefined],
      ["POST", "/api/page/contacts", { name: "x" }],
      ["PATCH", `/api/page/contacts/${added.id}`, { note: "x" }],
      ["DELETE", `/api/page/contacts/${added.id}`, undefined],
      ["GET", "/api/page/contacts.csv", undefined],
      ["GET", "/api/page/contacts.vcf", undefined],
      ["GET", `/api/page/contacts/${added.id}.vcf`, undefined],
      ["PUT", "/api/page/contacts/tag", { tag: "x", until: Date.now() + 1000 }],
    ] as const) {
      expect((await call(path, { method, cookie: ed, json })).status, `${method} ${path}`).toBe(401);
    }
    const admin = await helper(o.cookie, "admin");
    expect(((await (await call("/api/page/contacts", { cookie: admin })).json()) as List).contacts).toHaveLength(1);
  });
});

describe("sending contacts to Mailchimp", () => {
  afterEach(() => setConnectionFetcher(async () => new Response("no network in tests", { status: 503 })));
  const form = (fields: Record<string, string>) => ({ method: "POST", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
  const json = (cookie: string, body: unknown) => ({ method: "POST", cookie, headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });
  /** How many times each address was sent to Mailchimp to be added. */
  const adds = (calls: { url: string; method: string; body: string }[]) => {
    const n: Record<string, number> = {};
    for (const c of calls) if (c.method === "POST" && /\/members(\?|$)/.test(c.url)) n[(JSON.parse(c.body) as { email_address: string }).email_address] = (n[(JSON.parse(c.body) as { email_address: string }).email_address] ?? 0) + 1;
    return n;
  };

  it("sends swaps, contacts added by hand or scanned, and message senders, once each", async () => {
    const fake = fakeMailchimp();
    const { cookie, page } = await owner();
    const added = await call("/api/page/connections", { method: "POST", cookie, json: { kind: "mailchimp", values: { apiKey: "abc123-us21", listId: "list1" }, sends: ["swaps", "contacts", "messages"] } });
    expect(added.status).toBe(200);
    expect((await call("/api/page/visitors", { method: "PUT", cookie, json: { allowMessages: true } })).status).toBe(200);
    const withCard = await svc.addBlock(db(), page.id, { type: "contact", name: "Ana Ruiz", email: "ana@example.com" });
    await svc.updateBlock(db(), page.id, withCard.blocks.find((b) => b.type === "contact")!.id, { swap: true });
    const { env: e } = mailEnv();

    expect((await callWith(e, "/api/page/contacts", json(cookie, { name: "Hand Added", email: "hand@example.com" }))).status).toBe(200);
    expect((await callWith(e, "/api/page/contacts", json(cookie, { name: "Card Scan", email: "scan@example.com", source: "scan" }))).status).toBe(200);
    expect((await callWith(e, "/api/page/contacts", json(cookie, { name: "Name Only", source: "scan" }))).status).toBe(200);
    expect((await callWith(e, `/${page.handle}/swap`, form({ name: "Jordan Lee", email: "jordan@example.com" }))).status).toBe(200);
    expect((await callWith(e, `/${page.handle}/swap`, form({ name: "Jordan Lee", email: "jordan@example.com", note: "Booth 12" }))).status).toBe(200);
    expect((await callWith(e, `/${page.handle}/swap`, form({ name: "Phone Only", phone: "+15035550123" }))).status).toBe(200);
    expect((await callWith(e, `/${page.handle}/message`, form({ fromName: "Sam Writer", fromEmail: "sam@example.com", message: "Hello" }))).status).toBe(200);

    expect(adds(fake.calls)).toEqual({ "hand@example.com": 1, "scan@example.com": 1, "jordan@example.com": 1, "sam@example.com": 1 });
    expect(fake.members.get("hand@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to contact"] });
    expect(fake.members.get("scan@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to contact"] });
    expect(fake.members.get("jordan@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to swap"], merge: { FNAME: "Jordan", LNAME: "Lee" } });
    expect(fake.members.get("sam@example.com")).toMatchObject({ status: "transactional", tags: ["stomp.to message"] });
  });
});
