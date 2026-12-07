import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../src/worker/db/client";
import { pageMembers } from "../../src/worker/db/schema";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { acceptInvite, clientPagesOf, invitePerson, offerHandover } from "../../src/worker/services/members";
import { createPage, newPage } from "../../src/worker/services/pages";
import { agencyCap, planFor } from "../../src/worker/services/plans";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { giveAgency, givePro } from "../fixtures/plans";
import { addProduct, checkout, type ProductBlock, shop, type Shop } from "../fixtures/store";
import { fakeStripe, type FakeStripe, offlineStripeFetch } from "../fixtures/stripe";
import { call, db, makeUser, ORIGIN, signIn, uniqueHandle } from "../helpers";

afterEach(() => vi.restoreAllMocks());

const refusal = (p: Promise<unknown>) => p.then(() => null, (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));
const email = () => `${uniqueHandle("cl")}@example.com`;
const tokenOf = (devLink: string | undefined) => new URL(devLink!).searchParams.get("t")!;
const member = (pageId: string, userId: string, role: "admin" | "editor" = "editor") => db().insert(pageMembers).values({ pageId, userId, role, addedBy: userId, addedAt: Date.now() });

/** `n` pages owned by the account, written straight to the database. */
async function ownPages(userId: string, n: number): Promise<string[]> {
  const stmt = env.DB.prepare("INSERT INTO pages (id, user_id, handle, display_name, theme_json, created_at, updated_at) VALUES (?, ?, ?, '', '{}', 1, 1)");
  const ids = Array.from({ length: n }, () => newId());
  if (n) await env.DB.batch(ids.map((id) => stmt.bind(id, userId, uniqueHandle("own"))));
  return ids;
}

/** An account with an email, and a page someone else owns with `helpers` editors on it. */
async function pageWith(helpers: number) {
  const ownerId = await makeUser();
  const pageId = (await createPage(db(), ownerId, uniqueHandle("full"))).id;
  for (let i = 0; i < helpers; i++) await member(pageId, await makeUser());
  return { ownerId, pageId };
}

describe("people on a free page, with Agency for sale", () => {
  const one = { ...env, PLAN_LIMITS: '{"free":{"helpers":1},"pro":{"helpers":25}}' };

  it("says 1 helper, and lets in an account that has Agency however full the page is", async () => {
    const { ownerId, pageId } = await pageWith(1);
    expect(await refusal(invitePerson(one, pageId, ownerId, { email: email(), role: "editor" }, ORIGIN))).toEqual({
      code: "limit_reached",
      message: "This page can have 1 helper on the free plan. Pro allows 25, or invite someone whose account has Agency.",
    });
    const agencyEmail = email();
    const agency = await makeUser(agencyEmail);
    await giveAgency(agency);
    const { devLink } = await invitePerson(one, pageId, ownerId, { email: agencyEmail, role: "admin" }, ORIGIN);
    expect(await acceptInvite(one, agency, tokenOf(devLink))).toMatchObject({ pageId });
    expect(await planFor(one, pageId)).toBe("agency");
    // The agency doesn't count, but the page is an Agency client page now: Agency's 25 helpers.
    expect(await invitePerson(one, pageId, ownerId, { email: email(), role: "editor" }, ORIGIN)).toHaveProperty("devLink");
  });

  it("still refuses a free address on a full free page after an agency's invite is pending", async () => {
    const { ownerId, pageId } = await pageWith(1);
    const agencyEmail = email();
    await giveAgency(await makeUser(agencyEmail));
    expect(await invitePerson(one, pageId, ownerId, { email: agencyEmail, role: "editor" }, ORIGIN)).toHaveProperty("devLink");
    expect(await refusal(invitePerson(one, pageId, ownerId, { email: email(), role: "editor" }, ORIGIN))).toMatchObject({ code: "limit_reached" });
  });

  it("says 2 helpers when the number is 2", async () => {
    const { ownerId, pageId } = await pageWith(2);
    const two = { ...env, PLAN_LIMITS: '{"free":{"helpers":2},"pro":{"helpers":25}}' };
    expect((await refusal(invitePerson(two, pageId, ownerId, { email: email(), role: "editor" }, ORIGIN)))?.message).toBe(
      "This page can have 2 helpers on the free plan. Pro allows 25, or invite someone whose account has Agency.",
    );
  });
});

describe("an Agency account's client cap", () => {
  it("stops a new page, an accepted invite and a handover at the cap, with the contact address when there is one", async () => {
    const agencyEmail = email();
    const cookie = await signIn(agencyEmail);
    const agency = ((await (await call("/api/me", { cookie })).json()) as { user: { id: string } }).user.id;
    await giveAgency(agency, { maxClients: 3 });
    await ownPages(agency, 3);
    const full = "Agency allows up to 3 client pages. More than 3 clients? Email us at hello@example.com.";
    expect(await refusal(newPage(env, agency, uniqueHandle("cap")))).toEqual({ code: "limit_reached", message: full });
    expect(await refusal(newPage({ ...env, CONTACT_EMAIL: "" }, agency, uniqueHandle("cap")))).toEqual({ code: "limit_reached", message: "Agency allows up to 3 client pages." });

    const { ownerId, pageId } = await pageWith(0);
    const { devLink } = await invitePerson(env, pageId, ownerId, { email: agencyEmail, role: "admin" }, ORIGIN);
    const res = await call("/invite", { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: tokenOf(devLink) }).toString() });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain(full);

    const handover = await offerHandover(env, pageId, ownerId, { email: agencyEmail }, ORIGIN);
    expect(await refusal(acceptInvite(env, agency, tokenOf(handover.devLink)))).toEqual({ code: "limit_reached", message: full });
    expect(await clientPagesOf(db(), agency)).toHaveLength(3);
  });

  it("falls back to the free plan's pages when the deployment stops selling Agency, and nothing breaks", async () => {
    const agency = await makeUser();
    await giveAgency(agency);
    const pages = await ownPages(agency, 30);
    const unsold = { ...env, STRIPE_AGENCY_PRICE_ID: "" };
    expect(await agencyCap(unsold, agency)).toBe(25);
    expect(await planFor(unsold, pages[0]!)).toBe("agency");
    expect((await refusal(newPage(unsold, agency, uniqueHandle("cap"))))?.message).toMatch(/^Agency allows up to 25 client pages\./);
  });
});

describe("a free account's pages", () => {
  it("names Agency's number when an account owns as many as it can", async () => {
    const userId = await makeUser();
    await ownPages(userId, 25);
    expect(await refusal(newPage(env, userId, uniqueHandle("pg")))).toEqual({ code: "limit_reached", message: "An account can own up to 25 pages. Agency allows 100 client pages." });
  });

  it("stops pages it helps run at pagesManaged", async () => {
    const limited = { ...env, PLAN_LIMITS: '{"free":{"pagesManaged":2}}' };
    const helperEmail = email();
    const helper = await makeUser(helperEmail);
    for (let i = 0; i < 2; i++) await member((await pageWith(0)).pageId, helper);
    const { ownerId, pageId } = await pageWith(0);
    const { devLink } = await invitePerson(limited, pageId, ownerId, { email: helperEmail, role: "editor" }, ORIGIN);
    expect(await refusal(acceptInvite(limited, helper, tokenOf(devLink)))).toEqual({
      code: "limit_reached",
      message: "An account can help run up to 2 pages it doesn't own. Agency allows 100 client pages.",
    });
  });

  it("keeps every page when Agency ends with 30 client pages, and can't add a 31st", async () => {
    const cookie = await signIn(email());
    const agency = ((await (await call("/api/me", { cookie })).json()) as { user: { id: string } }).user.id;
    await giveAgency(agency, { status: "canceled" });
    const owned = await ownPages(agency, 28);
    for (let i = 0; i < 2; i++) await member((await pageWith(0)).pageId, agency, "admin");
    expect(await clientPagesOf(db(), agency)).toHaveLength(30);
    const me = (await (await call("/api/me", { cookie })).json()) as { pages: { id: string }[] };
    expect(me.pages).toHaveLength(30);
    const opened = await call("/api/page", { cookie: `${cookie}; stomp_page=${owned[27]}` });
    expect(((await opened.json()) as { id: string }).id).toBe(owned[27]);
    expect(await refusal(newPage(env, agency, uniqueHandle("pg")))).toEqual({ code: "limit_reached", message: "An account can own up to 25 pages. Agency allows 100 client pages." });
  });
});

describe("the selling fee on an Agency client page", () => {
  let fake: FakeStripe;
  beforeEach(() => {
    fake = fakeStripe();
    setStripeFetch(fake.fetch);
    setStoreEnabledForTests(true);
  });
  afterEach(() => {
    setStripeFetch(offlineStripeFetch);
    setStoreEnabledForTests(null);
  });

  /** stomp.to's fee on a sale from the page now, as its Checkout Session asks for it (0: none). */
  async function feeNow(s: Shop, p: ProductBlock): Promise<number> {
    await checkout(s, p);
    const session = fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/checkout/sessions" && r.account === s.account).at(-1)!;
    return Number(session.body.payment_intent_data?.application_fee_amount ?? 0);
  }

  it("is still charged: only the page's own Pro takes it away", async () => {
    const s = await shop();
    const p = await addProduct(s);
    const agency = await makeUser();
    await giveAgency(agency);
    await member(s.pageId, agency, "admin");
    expect(await planFor(env, s.pageId)).toBe("agency");
    const charged = await feeNow(s, p);
    expect(charged).toBeGreaterThan(0);
    await givePro(s.pageId);
    expect(await feeNow(s, p)).toBe(0);
  });
});
