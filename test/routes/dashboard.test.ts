import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newId } from "../../src/worker/db/client";
import { inviteStaff } from "../../src/worker/services/staff";
import { giveAgency } from "../fixtures/plans";
import { call, makeUser, ORIGIN, signIn, uniqueHandle } from "../helpers";

type Row = {
  pageId: string;
  handle: string;
  owner: string;
  role: string;
  staffFor: string | null;
  plan: string;
  locked: boolean;
  views7: number | null;
  clicks7: number | null;
  views30: number | null;
  clicks30: number | null;
  subscribers: number | null;
  lastChange: { at: number; email: string; action: string } | null;
};
const DAY = 86_400_000;
const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
const mail = (p = "dash") => `${uniqueHandle(p)}@example.com`;
const all = async (cookie: string) => {
  const res = await call("/api/pages", { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { pages: Row[] }).pages;
};

async function person(prefix = "dash") {
  const email = mail(prefix);
  const cookie = await signIn(email);
  const id = ((await (await call("/api/me", { cookie })).json()) as { user: { id: string } }).user.id;
  return { email, cookie, id };
}

/** A page owned by `userId`, written straight to the database. */
async function pageOf(userId: string, name = "") {
  const id = newId();
  await env.DB.prepare("INSERT INTO pages (id, user_id, handle, display_name, theme_json, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', 1, 1)").bind(id, userId, uniqueHandle("dp"), name).run();
  return id;
}
const member = (pageId: string, userId: string, role: "admin" | "editor") =>
  env.DB.prepare("INSERT INTO page_members (page_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)").bind(pageId, userId, role, userId, Date.now()).run();
const stat = (pageId: string, ago: number, block: string, views: number, clicks: number) =>
  env.DB.prepare("INSERT INTO daily_stats (page_id, day, block_id, country, views, clicks) VALUES (?, ?, ?, '', ?, ?)").bind(pageId, day(ago), block, views, clicks).run();
const subscriber = (pageId: string, status: "pending" | "confirmed") =>
  env.DB.prepare("INSERT INTO subscribers (id, page_id, email, status, token_hash, via, created_at) VALUES (?, ?, ?, ?, ?, 'web', ?)").bind(newId(), pageId, mail("fan"), status, newId(), Date.now()).run();
const activity = (pageId: string, userId: string, action: string, at: number) =>
  env.DB.prepare("INSERT INTO page_activity (id, page_id, user_id, action, at) VALUES (?, ?, ?, ?, ?)").bind(newId(), pageId, userId, action, at).run();

describe("All my pages", () => {
  it("is for signed-in people", async () => {
    expect((await call("/api/pages")).status).toBe(401);
  });

  it("lists each page with its owner, role, plan and numbers over 7 and 30 days", async () => {
    const p = await person();
    const own = await pageOf(p.id, "Mine");
    const agencyEmail = mail("agency");
    const agency = await makeUser(agencyEmail);
    await giveAgency(agency);
    const client = await pageOf(agency, "Client");
    await member(client, p.id, "admin");
    const otherEmail = mail("other");
    const edited = await pageOf(await makeUser(otherEmail), "Edited");
    await member(edited, p.id, "editor");

    await stat(own, 3, "", 10, 0);
    await stat(own, 3, "b1", 0, 4);
    await stat(own, 3, "qr", 5, 0);
    await stat(own, 10, "", 20, 0);
    await stat(own, 10, "b1", 0, 6);
    await stat(own, 40, "", 100, 50);
    await stat(own, 0, "", 1, 0);
    for (const status of ["confirmed", "confirmed", "pending"] as const) {
      await subscriber(own, status);
      await subscriber(edited, status);
    }
    await activity(own, agency, "edited a block", Date.now() - 2 * DAY);
    await activity(own, p.id, "changed the design", Date.now() - DAY);

    const rows = await all(p.cookie);
    expect(rows.map((r) => [r.pageId, r.role, r.plan, r.owner])).toEqual([
      [own, "owner", "free", p.email],
      [client, "admin", "agency", agencyEmail],
      [edited, "editor", "free", otherEmail],
    ]);
    expect(rows[0]).toMatchObject({ locked: false, staffFor: null, views7: 11, clicks7: 4, views30: 31, clicks30: 10, subscribers: 2 });
    expect(rows[0]!.lastChange).toMatchObject({ email: p.email, action: "changed the design" });
    expect(rows[1]).toMatchObject({ views7: 0, clicks7: 0, subscribers: 0, lastChange: null });
    expect(rows[2]!.subscribers).toBeNull();
  });

  it("shows nothing but the page on one that requires a passkey this session doesn't have", async () => {
    const p = await person();
    const locked = await pageOf(p.id);
    await stat(locked, 1, "", 9, 0);
    await activity(locked, p.id, "edited a block", Date.now());
    await env.DB.prepare("INSERT INTO page_security (page_id, require_passkey, changed_by, changed_at) VALUES (?, 1, ?, ?)").bind(locked, p.id, Date.now()).run();
    const [row] = await all(p.cookie);
    expect(row).toMatchObject({ pageId: locked, locked: true, views7: null, clicks7: null, views30: null, clicks30: null, subscribers: null, lastChange: null });
  });

  it("shows Agency staff their client pages, with the account they come through", async () => {
    const agency = await person("agency");
    await giveAgency(agency.id);
    const page = await pageOf(agency.id);
    const staff = await person("staff");
    const { devLink } = await inviteStaff(env, agency.id, staff.email, ORIGIN);
    const t = new URL(devLink!).searchParams.get("t")!;
    await call("/invite", { method: "POST", cookie: staff.cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t }).toString() });
    expect((await all(staff.cookie)).map((r) => [r.pageId, r.role, r.staffFor, r.plan])).toEqual([[page, "admin", agency.email, "agency"]]);
  });

  it("lists every page, however many", async () => {
    const p = await person();
    await giveAgency(p.id, { maxClients: 150 });
    const stmt = env.DB.prepare("INSERT INTO pages (id, user_id, handle, display_name, theme_json, created_at, updated_at) VALUES (?, ?, ?, '', '{}', 1, 1)");
    const ids = Array.from({ length: 120 }, () => newId());
    await env.DB.batch(ids.map((id) => stmt.bind(id, p.id, uniqueHandle("many"))));
    for (const id of ids.slice(0, 95)) await stat(id, 1, "", 1, 0);
    const rows = await all(p.cookie);
    expect(rows).toHaveLength(120);
    expect(new Set(rows.map((r) => r.pageId))).toEqual(new Set(ids));
    expect(rows.filter((r) => r.views7 === 1)).toHaveLength(95);
    expect(rows.every((r) => r.plan === "agency")).toBe(true);
  });
});
