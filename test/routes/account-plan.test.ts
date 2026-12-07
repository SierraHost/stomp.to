import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/worker/db/client";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { accountPlan } from "../../src/worker/services/accountPlan";
import { giveAgency } from "../fixtures/plans";
import { fakeStripe, type FakeStripe, offlineStripeFetch } from "../fixtures/stripe";
import { call, signIn, uniqueHandle } from "../helpers";

let fake: FakeStripe;
beforeEach(() => {
  fake = fakeStripe();
  setStripeFetch(fake.fetch);
});
afterEach(() => setStripeFetch(offlineStripeFetch));

const mail = (p = "acct") => `${uniqueHandle(p)}@example.com`;
type Me = { user: { id: string }; account: { agencyOffered: boolean; agency: boolean; staffLimit: number; staffCount: number; staffFor: { accountId: string; email: string }[]; pagesOwnedLimit: number } };
const me = async (cookie: string) => (await (await call("/api/me", { cookie })).json()) as Me;
const json = async <T,>(res: Response) => (await res.json()) as T;

async function person(prefix = "acct") {
  const email = mail(prefix);
  const cookie = await signIn(email);
  return { email, cookie, id: (await me(cookie)).user.id };
}

async function ownPages(userId: string, n: number) {
  const stmt = env.DB.prepare("INSERT INTO pages (id, user_id, handle, display_name, theme_json, created_at, updated_at) VALUES (?, ?, ?, '', '{}', 1, 1)");
  await env.DB.batch(Array.from({ length: n }, () => stmt.bind(newId(), userId, uniqueHandle("cp"))));
}

describe("the account's plan", () => {
  it("is for signed-in people only", async () => {
    for (const [method, path] of [
      ["GET", "/api/account/plan"],
      ["POST", "/api/account/plan/checkout"],
      ["POST", "/api/account/plan/portal"],
      ["GET", "/api/account/staff"],
      ["POST", "/api/account/staff"],
      ["DELETE", "/api/account/staff/someone"],
      ["DELETE", "/api/account/staff/invites/some"],
      ["POST", "/api/account/staff/leave"],
    ] as const) {
      expect((await call(path, { method, json: method === "GET" || method === "DELETE" ? undefined : {} })).status, `${method} ${path}`).toBe(401);
    }
  });

  it("says what Agency would cost for the client pages a free account runs now", async () => {
    const p = await person();
    await ownPages(p.id, 3);
    const view = await json<{ offer: unknown; agency: { active: boolean }; clients: { count: number; cap: number | null }; priceUsd: number; pools: unknown; feePercent: number; proMonthlyUsd: number; contact: string }>(
      await call("/api/account/plan", { cookie: p.cookie }),
    );
    expect(view).toMatchObject({
      offer: { monthlyUsd: 20, includedClients: 10, extraClientUsd: 2, maxClients: 100 },
      agency: { active: false },
      clients: { count: 3, cap: null },
      priceUsd: 20,
      pools: null,
      feePercent: 4,
      proMonthlyUsd: 15,
      contact: "hello@example.com",
    });
    expect((await accountPlan({ ...env, CONTACT_EMAIL: "" }, p.id)).contact).toBeNull();
    expect((await me(p.cookie)).account).toEqual({ agencyOffered: true, agency: false, staffLimit: 0, staffCount: 0, staffFor: [], pagesOwnedLimit: 25 });
  });

  it("shows an agency its price, cap, pools and staff; checkout bills its client pages; the portal opens", async () => {
    const p = await person("agency");
    await ownPages(p.id, 12);
    const view = await json<{ priceUsd: number; clients: { cap: number }; pools: { api: { used: number; limit: number }; hooks: { limit: number } }; staff: { limit: number }; nextBillAt: number | null }>(
      await call("/api/account/plan", { cookie: p.cookie }),
    );
    expect(view.priceUsd).toBe(24);
    const sent = await call("/api/account/plan/checkout", { method: "POST", cookie: p.cookie });
    expect(sent.status).toBe(200);
    const session = fake.requests.find((r) => r.path === "/v1/checkout/sessions")!;
    expect(session.body.line_items).toEqual([{ price: "price_test_agency", quantity: "12" }]);

    const customer = `cus_acct_${p.id}`;
    fake.customers.set(customer, { id: customer, object: "customer" });
    fake.owners.set(customer, null);
    await giveAgency(p.id, { billedClients: 12, customerId: customer });
    const on = await json<typeof view>(await call("/api/account/plan", { cookie: p.cookie }));
    expect(on).toMatchObject({ priceUsd: 24, clients: { cap: 100 }, pools: { api: { used: 0, limit: 300_000 }, hooks: { limit: 120_000 } }, staff: { limit: 10 } });
    expect(on.nextBillAt).toBeGreaterThan(Date.now());
    expect(((await me(p.cookie)).account)).toMatchObject({ agency: true, staffLimit: 10, pagesOwnedLimit: 100 });
    const portal = await call("/api/account/plan/portal", { method: "POST", cookie: p.cookie });
    expect(portal.status).toBe(200);
    expect(((await portal.json()) as { url: string }).url).toMatch(/^https:\/\/billing\.stripe\.test\//);
  });
});

describe("the account's staff", () => {
  it("invite, list, accept, remove, cancel and leave", async () => {
    const agency = await person("agency");
    await giveAgency(agency.id);
    const staff = await person("staff");
    const invited = await call("/api/account/staff", { method: "POST", cookie: agency.cookie, json: { email: staff.email } });
    expect(invited.status).toBe(200);
    const token = new URL(((await invited.json()) as { devLink: string }).devLink).searchParams.get("t")!;
    const confirm = await call(`/invite?t=${token}`, { cookie: staff.cookie });
    const page = await confirm.text();
    expect(page).toContain(agency.email);
    expect(page).toContain("team?");
    expect(page).toContain("as an admin at most");
    expect(
      (await call("/invite", { method: "POST", cookie: staff.cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() })).status,
    ).toBe(302);
    const list = await json<{ staff: { userId: string; email: string }[]; invites: { id: string }[]; limit: number; staffFor: unknown[] }>(await call("/api/account/staff", { cookie: agency.cookie }));
    expect(list).toMatchObject({ staff: [{ userId: staff.id, email: staff.email }], invites: [], limit: 10, staffFor: [] });
    expect((await me(staff.cookie)).account.staffFor).toEqual([{ accountId: agency.id, email: agency.email }]);
    expect((await me(agency.cookie)).account.staffCount).toBe(1);

    const other = mail();
    await call("/api/account/staff", { method: "POST", cookie: agency.cookie, json: { email: other } });
    const pending = await json<{ invites: { id: string; email: string }[] }>(await call("/api/account/staff", { cookie: agency.cookie }));
    expect(pending.invites.map((i) => i.email)).toEqual([other]);
    expect((await call(`/api/account/staff/invites/${pending.invites[0]!.id}`, { method: "DELETE", cookie: agency.cookie })).status).toBe(200);
    expect((await json<{ invites: unknown[] }>(await call("/api/account/staff", { cookie: agency.cookie }))).invites).toEqual([]);

    expect((await call("/api/account/staff/leave", { method: "POST", cookie: staff.cookie, json: { accountId: agency.id } })).status).toBe(200);
    expect((await me(staff.cookie)).account.staffFor).toEqual([]);
    await env.DB.prepare("INSERT INTO agency_staff (account_id, staff_user_id, added_at) VALUES (?, ?, ?)").bind(agency.id, staff.id, Date.now()).run();
    expect((await call(`/api/account/staff/${staff.id}`, { method: "DELETE", cookie: agency.cookie })).status).toBe(200);
    expect((await json<{ staff: unknown[] }>(await call("/api/account/staff", { cookie: agency.cookie }))).staff).toEqual([]);
  });

  it("come with Agency", async () => {
    const p = await person();
    const res = await call("/api/account/staff", { method: "POST", cookie: p.cookie, json: { email: mail() } });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { message: string }).message).toBe("Staff come with Agency.");
  });
});
