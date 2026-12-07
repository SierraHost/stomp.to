import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agencyStaff, pageMembers } from "../../src/worker/db/schema";
import { accessiblePages, invitePerson } from "../../src/worker/services/members";
import { planFor } from "../../src/worker/services/plans";
import { inviteStaff, leaveAgency, listStaff, removeStaff } from "../../src/worker/services/staff";
import { giveAgency } from "../fixtures/plans";
import { call, db, makeUser, ORIGIN, signIn, uniqueHandle } from "../helpers";

afterEach(() => vi.restoreAllMocks());

const refusal = (p: Promise<unknown>) => p.then(() => null, (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));
const mail = (prefix = "st") => `${uniqueHandle(prefix)}@example.com`;
const tokenOf = (devLink: string | undefined) => new URL(devLink!).searchParams.get("t")!;
const form = (t: string) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t }).toString() });
type Me = { user: { id: string }; pages: { id: string; handle: string; role: string }[] };
const me = async (cookie: string) => (await (await call("/api/me", { cookie })).json()) as Me;
const on = (cookie: string, pageId: string) => `${cookie}; stomp_page=${pageId}`;

/** A signed-in person: their cookie, email and id. */
async function person(prefix = "st") {
  const email = mail(prefix);
  const cookie = await signIn(email);
  return { email, cookie, id: (await me(cookie)).user.id };
}

/** A page the person makes in the editor. */
async function pageOf(cookie: string) {
  const res = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("pg") } });
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string; handle: string };
}

/**
 * An Agency account with its own page, and a client's page it's an editor on; and a staff member who accepted the
 * account's invite at /invite.
 */
async function agencyWithStaff() {
  const agency = await person("agency");
  await giveAgency(agency.id);
  const own = await pageOf(agency.cookie);
  const client = await person("client");
  const clientPage = await pageOf(client.cookie);
  await db().insert(pageMembers).values({ pageId: clientPage.id, userId: agency.id, role: "editor", addedBy: client.id, addedAt: Date.now() });
  const staff = await person("staff");
  const { devLink } = await inviteStaff(env, agency.id, staff.email, ORIGIN);
  const accepted = await call("/invite", { ...form(tokenOf(devLink)), cookie: staff.cookie });
  expect(accepted.status).toBe(302);
  expect(accepted.headers.get("location")).toBe("/edit/pages");
  return { agency, own, client, clientPage, staff };
}

describe("Agency staff", () => {
  it("get the account's role on every client page, an admin's at most, and their own name in activity", async () => {
    const { own, clientPage, staff } = await agencyWithStaff();
    const pages = (await me(staff.cookie)).pages.map((p) => [p.id, p.role]);
    expect(pages).toEqual([
      [own.id, "admin"],
      [clientPage.id, "editor"],
    ]);
    const confirm = await call(`/invite?t=nothing`, { cookie: staff.cookie });
    expect(confirm.status).toBe(404);
    expect((await call("/api/page/blocks", { method: "POST", cookie: on(staff.cookie, own.id), json: { type: "header", text: "From staff" } })).status).toBe(200);
    const people = (await (await call("/api/page/people", { cookie: on(staff.cookie, own.id) })).json()) as { activity: { email: string; action: string }[] };
    expect(people.activity[0]).toMatchObject({ email: staff.email, action: "added a block" });
  });

  it("can't buy or manage Pro, hand a page over, or connect payouts", async () => {
    const { own, staff } = await agencyWithStaff();
    const cookie = on(staff.cookie, own.id);
    for (const path of ["/api/page/store/pro/checkout", "/api/page/store/pro/portal"]) {
      const res = await call(path, { method: "POST", cookie });
      expect(res.status).toBe(401);
      expect(((await res.json()) as { message: string }).message).toBe("Only the agency's own account can buy or manage Pro for a client page.");
    }
    expect((await call("/api/page/handover", { method: "POST", cookie, json: { email: mail() } })).status).toBe(401);
    expect((await call("/api/page/store/connect", { method: "POST", cookie })).status).toBe(401);
  });

  it("can't invite their own address, or change their own role or place, through the staff link", async () => {
    const { agency, own, client, staff } = await agencyWithStaff();
    const notSelf = "You're on this page as agency staff, so you can't give yourself a role here. Ask the page's owner.";
    const invite = await call("/api/page/people", { method: "POST", cookie: on(staff.cookie, own.id), json: { email: staff.email.toUpperCase(), role: "admin" } });
    expect(invite.status).toBe(401);
    expect(((await invite.json()) as { message: string }).message).toBe(notSelf);
    // Anyone else, as usual.
    expect((await call("/api/page/people", { method: "POST", cookie: on(staff.cookie, own.id), json: { email: mail(), role: "editor" } })).status).toBe(200);

    // A page where the agency is an admin and the staff member also has an editor row of their own.
    const page = await pageOf(client.cookie);
    await db().insert(pageMembers).values([
      { pageId: page.id, userId: agency.id, role: "admin", addedBy: client.id, addedAt: Date.now() },
      { pageId: page.id, userId: staff.id, role: "editor", addedBy: client.id, addedAt: Date.now() },
    ]);
    const cookie = on(staff.cookie, page.id);
    expect((await me(staff.cookie)).pages.find((p) => p.id === page.id)?.role).toBe("admin");
    for (const res of [
      await call(`/api/page/people/${staff.id}`, { method: "PATCH", cookie, json: { role: "admin" } }),
      await call(`/api/page/people/${staff.id}`, { method: "DELETE", cookie }),
    ]) {
      expect(res.status).toBe(401);
      expect(((await res.json()) as { message: string }).message).toBe(notSelf);
    }
    const row = await env.DB.prepare("SELECT role FROM page_members WHERE page_id = ? AND user_id = ?").bind(page.id, staff.id).first<{ role: string }>();
    expect(row).toEqual({ role: "editor" });
  });

  it("need a passkey on a client page that requires one", async () => {
    const { own, agency, staff } = await agencyWithStaff();
    await env.DB.prepare("INSERT INTO page_security (page_id, require_passkey, changed_by, changed_at) VALUES (?, 1, ?, ?)").bind(own.id, agency.id, Date.now()).run();
    const res = await call("/api/page", { cookie: on(staff.cookie, own.id) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("passkey_required");
  });

  it("reach client pages through their API keys and AI-app tokens too, until they're removed", async () => {
    const { makeKey, v1 } = await import("../api");
    const { oauthToken } = await import("../oauth");
    const { agency, own, clientPage, staff } = await agencyWithStaff();
    const [key, token] = [await makeKey(staff.cookie), await oauthToken(staff.cookie)];
    for (const credential of [key, token]) {
      const listed = (await (await v1("/pages", credential)).json()) as { data: { id: string; role: string; plan: string }[] };
      expect(listed.data.map((p) => [p.id, p.role, p.plan])).toEqual([
        [own.id, "admin", "agency"],
        [clientPage.id, "editor", "agency"],
      ]);
    }
    await removeStaff(db(), agency.id, staff.id);
    for (const credential of [key, token]) expect(((await (await v1("/pages", credential)).json()) as { data: unknown[] }).data).toEqual([]);
  });

  it("lose every client page at once when removed, or when they leave", async () => {
    const one = await agencyWithStaff();
    await removeStaff(db(), one.agency.id, one.staff.id);
    expect((await me(one.staff.cookie)).pages).toEqual([]);
    const two = await agencyWithStaff();
    await leaveAgency(db(), two.staff.id, two.agency.id);
    expect(await accessiblePages(db(), two.staff.id)).toEqual([]);
  });

  it("are up to the plan's number, staff and invites together; free accounts have none", async () => {
    const agency = await makeUser(mail("agency"));
    await giveAgency(agency);
    for (let i = 0; i < 4; i++) await db().insert(agencyStaff).values({ accountId: agency, staffUserId: await makeUser(), addedAt: Date.now() });
    for (let i = 0; i < 6; i++) await inviteStaff(env, agency, mail(), ORIGIN);
    expect(await refusal(inviteStaff(env, agency, mail(), ORIGIN))).toEqual({ code: "limit_reached", message: "An Agency account can have up to 10 staff." });
    expect(await refusal(inviteStaff(env, await makeUser(), mail(), ORIGIN))).toEqual({ code: "limit_reached", message: "Staff come with Agency." });
    expect(await refusal(inviteStaff({ ...env, STRIPE_AGENCY_PRICE_ID: "" }, await makeUser(), mail(), ORIGIN))).toEqual({ code: "limit_reached", message: "This account can't add staff." });
  });

  it("keep their access when the plan ends, but no one new can join", async () => {
    const { agency, own, staff } = await agencyWithStaff();
    await giveAgency(agency.id, { status: "canceled" });
    expect((await me(staff.cookie)).pages.map((p) => p.id)).toContain(own.id);
    expect(await refusal(inviteStaff(env, agency.id, mail(), ORIGIN))).toEqual({ code: "limit_reached", message: "Staff come with Agency." });
    expect((await listStaff(db(), agency.id)).staff.map((s) => s.email)).toEqual([staff.email]);
  });

  it("refuse adding yourself, or someone already on the staff", async () => {
    const { agency, staff } = await agencyWithStaff();
    expect(await refusal(inviteStaff(env, agency.id, agency.email, ORIGIN))).toEqual({ code: "invalid_input", message: "You can't add yourself as staff." });
    expect(await refusal(inviteStaff(env, agency.id, staff.email.toUpperCase(), ORIGIN))).toEqual({ code: "invalid_input", message: "That person is already on your staff." });
  });

  it("make pages for the account they're staff for, within its cap; never for another account", async () => {
    const { agency, staff } = await agencyWithStaff();
    const res = await call("/api/page", { method: "POST", cookie: staff.cookie, json: { handle: uniqueHandle("forc"), forAccount: agency.id } });
    expect(res.status).toBe(200);
    const made = (await res.json()) as { id: string };
    expect((await env.DB.prepare("SELECT user_id FROM pages WHERE id = ?").bind(made.id).first<{ user_id: string }>())!.user_id).toBe(agency.id);
    const people = (await (await call("/api/page/people", { cookie: on(staff.cookie, made.id) })).json()) as { activity: { email: string; action: string }[] };
    expect(people.activity.map((a) => [a.email, a.action])).toContainEqual([staff.email, "made this page for a client"]);

    await giveAgency(agency.id, { maxClients: 3 });
    const capped = await call("/api/page", { method: "POST", cookie: staff.cookie, json: { handle: uniqueHandle("forc"), forAccount: agency.id } });
    expect(capped.status).toBe(422);
    expect(((await capped.json()) as { message: string }).message).toBe("Agency allows up to 3 client pages. More than 3 clients? Email us at hello@example.com.");

    const stranger = await makeUser();
    expect((await call("/api/page", { method: "POST", cookie: staff.cookie, json: { handle: uniqueHandle("forc"), forAccount: stranger } })).status).toBe(401);
  });

  it("don't make a page a client page by joining it in their own name, and never count on a client page", async () => {
    const { staff } = await agencyWithStaff();
    const owner = await person("own");
    const page = await pageOf(owner.cookie);
    const one = { ...env, PLAN_LIMITS: '{"free":{"helpers":1},"pro":{"helpers":25}}' };
    const invited = await invitePerson(one, page.id, owner.id, { email: staff.email, role: "editor" }, ORIGIN);
    expect((await call("/invite", { ...form(tokenOf(invited.devLink)), cookie: staff.cookie })).status).toBe(302);
    expect(await planFor(one, page.id)).toBe("free");
    expect(await refusal(invitePerson(one, page.id, owner.id, { email: mail(), role: "editor" }, ORIGIN))).toMatchObject({ code: "limit_reached" });
  });

  it("show in a client page's People, read-only, with the account they come through", async () => {
    const { agency, client, clientPage, staff } = await agencyWithStaff();
    const people = (await (await call("/api/page/people", { cookie: on(client.cookie, clientPage.id) })).json()) as { staff: { email: string; via: string }[]; people: { email: string }[] };
    expect(people.staff).toEqual([{ email: staff.email, via: agency.email }]);
    expect(people.people.map((p) => p.email)).not.toContain(staff.email);
  });
});
