import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { setStripeFetch } from "../../src/worker/payments/stripe/client";
import { setStoreEnabledForTests } from "../../src/worker/services/store";
import { fakeStripe, offlineStripeFetch, postWebhook, stripeEvent } from "../fixtures/stripe";
import { MAX_OWNED_PAGES } from "../../src/shared/handles";
import { newId } from "../../src/worker/db/client";
import { HANDOVER_BLOCKED, HANDOVER_SALES, offerHandover, peekInvite, takeOver } from "../../src/worker/services/members";
import type { PageView } from "../../src/worker/services/pages";
import { call, db, signIn, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

type Me = { user: { id: string }; page: PageView | null; role: string; pages: { id: string; handle: string; role: string }[]; hasOwnPage: boolean };
type People = { role: string; people: { userId: string; email: string; role: string }[]; invites: { id: string }[]; handover: { id: string; email: string } | null; activity: { email: string; action: string }[] };

const pageCookie = (res: Response) => (res.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0];
const form = (fields: Record<string, string>) => ({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

/** Signs someone in; their cookie, and a way to work on one of their pages. */
async function person(email = `${uniqueHandle("p")}@example.com`) {
  const session = await signIn(email);
  return { email, session, on: (pageId: string) => `${session}; stomp_page=${pageId}` };
}

async function newPage(session: string): Promise<{ page: PageView; cookie: string }> {
  const res = await call("/api/page", { method: "POST", cookie: session, json: { handle: uniqueHandle("pg") } });
  expect(res.status).toBe(200);
  return { page: (await res.json()) as PageView, cookie: `${session}; ${pageCookie(res)}` };
}

const me = async (cookie: string) => (await (await call("/api/me", { cookie })).json()) as Me;
const people = async (cookie: string) => (await (await call("/api/page/people", { cookie })).json()) as People;

/** Offers the page in `cookie` to `email`; the token from the invite link. */
async function offer(cookie: string, email: string): Promise<string> {
  const res = await call("/api/page/handover", { method: "POST", cookie, json: { email } });
  expect(res.status, await res.clone().text()).toBe(200);
  return new URL(((await res.json()) as { devLink: string }).devLink).searchParams.get("t")!;
}

const accept = (session: string, token: string) => call("/invite", { method: "POST", cookie: session, ...form({ t: token }) });

describe("several pages on one account", () => {
  it("makes a second page that the editor then works on, and switches between them", async () => {
    const a = await person();
    const first = await newPage(a.session);
    const second = await newPage(a.session);
    expect(second.page.id).not.toBe(first.page.id);
    // The new page is the one the editor opens.
    expect(((await (await call("/api/page", { cookie: second.cookie })).json()) as PageView).id).toBe(second.page.id);
    const mine = await me(second.cookie);
    expect(mine.page?.id).toBe(second.page.id);
    expect(mine.pages.map((p) => [p.id, p.role])).toEqual([
      [first.page.id, "owner"],
      [second.page.id, "owner"],
    ]);
    const back = await call("/api/pages/active", { method: "POST", cookie: second.cookie, json: { pageId: first.page.id } });
    expect(back.status).toBe(200);
    const onFirst = `${a.session}; ${pageCookie(back)}`;
    expect(((await (await call("/api/page", { cookie: onFirst })).json()) as PageView).id).toBe(first.page.id);
    // Changes land on the page being worked on.
    await call("/api/page/blocks", { method: "POST", cookie: onFirst, json: { type: "header", text: "First only" } });
    expect(((await (await call("/api/page", { cookie: second.cookie })).json()) as PageView).blocks).toHaveLength(0);
  });

  it(`stops at ${MAX_OWNED_PAGES} pages an account owns`, async () => {
    const a = await person();
    await newPage(a.session);
    const userId = (await me(a.session)).user.id;
    const stmt = env.DB.prepare("INSERT INTO pages (id, user_id, handle, display_name, theme_json, created_at, updated_at) VALUES (?, ?, ?, '', '{}', 1, 1)");
    await env.DB.batch(Array.from({ length: MAX_OWNED_PAGES - 1 }, () => stmt.bind(newId(), userId, uniqueHandle("bulk"))));
    const res = await call("/api/page", { method: "POST", cookie: a.session, json: { handle: uniqueHandle("pg") } });
    expect(res.status).toBe(422);
    // The core's tests sell Agency (vitest.config.ts), so the message says what raises the number.
    expect(((await res.json()) as { message: string }).message).toBe(`An account can own up to ${MAX_OWNED_PAGES} pages. Agency allows 100 client pages.`);
  });
});

describe("handing a page over", () => {
  it("makes the new owner the owner and keeps the old owner on as an admin, who can leave", async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    const b = await person();
    const token = await offer(cookie, b.email);
    const before = await people(cookie);
    expect(before.handover?.email).toBe(b.email);
    expect(before.invites).toHaveLength(0);
    // The link asks the right person to take it over.
    expect((await call(`/invite?t=${token}`)).headers.get("location")).toContain("/login?next=");
    expect(await (await call(`/invite?t=${token}`, { cookie: b.session })).text()).toContain("Take over");
    const res = await accept(b.session, token);
    expect(res.status).toBe(302);
    const bCookie = `${b.session}; ${pageCookie(res)}`;
    expect(await me(bCookie)).toMatchObject({ role: "owner", page: { id: page.id }, hasOwnPage: true });
    expect(await me(cookie)).toMatchObject({ role: "admin", page: { id: page.id }, hasOwnPage: false });
    const after = await people(bCookie);
    expect(after.people.map((p) => [p.email, p.role])).toEqual([
      [b.email, "owner"],
      [a.email, "admin"],
    ]);
    expect(after.handover).toBeNull();
    expect(after.activity.some((x) => x.email === b.email && x.action === "took over as owner")).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect((await people(bCookie)).activity.some((x) => x.email === a.email && x.action === "offered the page to a new owner")).toBe(true);
    // The link is used up, and the old owner can't hand the page over any more.
    expect((await accept(b.session, token)).status).toBe(404);
    expect((await call("/api/page/handover", { method: "POST", cookie, json: { email: `${uniqueHandle("x")}@example.com` } })).status).toBe(401);
    // The old owner leaves: they no longer manage the page.
    const aId = after.people.find((p) => p.email === a.email)!.userId;
    expect((await call(`/api/page/people/${aId}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call("/api/page", { cookie })).status).toBe(404);
  });

  it("emails the new owner a link to take the page over", async () => {
    const a = await person();
    const { page } = await newPage(a.session);
    const userId = (await me(a.session)).user.id;
    const { sent, mailer } = fakeMailer();
    const email = `${uniqueHandle("new")}@example.com`;
    await offerHandover(liveEnv(mailer), page.id, userId, { email }, "https://stomp.test");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    expect(sent[0]!.subject).toBe(`Take over ${page.displayName} on stomp.to`);
    expect(sent[0]!.text).toContain(`${a.email} wants to hand ${page.displayName} (https://stomp.test/${page.handle}) over to you`);
    expect(sent[0]!.text).toContain("stays on as an admin");
    expect(sent[0]!.text).toMatch(/Accept: https:\/\/stomp\.test\/invite\?t=\S+/);
  });

  it("only works for the invited address, and only the owner offers or cancels", async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    const b = await person();
    const token = await offer(cookie, b.email);
    const stranger = await person();
    const wrong = await accept(stranger.session, token);
    expect(wrong.status).toBe(403);
    expect(await wrong.text()).toContain(`This invite is for ${b.email}`);
    expect((await me(cookie)).role).toBe("owner");
    // An admin sees the offer but can't make or cancel one, nor cancel it as an invite.
    const adminInvite = await call("/api/page/people", { method: "POST", cookie, json: { email: stranger.email, role: "admin" } });
    const adminToken = new URL(((await adminInvite.json()) as { devLink: string }).devLink).searchParams.get("t")!;
    const admin = `${stranger.session}; ${pageCookie(await accept(stranger.session, adminToken))}`;
    const seen = await people(admin);
    expect(seen.handover?.email).toBe(b.email);
    expect((await call("/api/page/handover", { method: "POST", cookie: admin, json: { email: stranger.email } })).status).toBe(401);
    expect((await call("/api/page/handover", { method: "DELETE", cookie: admin })).status).toBe(401);
    await call(`/api/page/invites/${seen.handover!.id}`, { method: "DELETE", cookie: admin });
    expect((await people(cookie)).handover?.email).toBe(b.email);
    // Inviting the same address to help leaves the offer as it is.
    await call("/api/page/people", { method: "POST", cookie, json: { email: b.email, role: "editor" } });
    expect((await people(cookie)).handover?.email).toBe(b.email);
    // You can't offer the page to yourself.
    const self = await call("/api/page/handover", { method: "POST", cookie, json: { email: a.email } });
    expect(self.status).toBe(400);
    // The owner cancels: the link stops working.
    expect((await call("/api/page/handover", { method: "DELETE", cookie })).status).toBe(200);
    expect((await people(cookie)).handover).toBeNull();
    expect((await call(`/invite?t=${token}`, { cookie: b.session })).status).toBe(404);
    expect((await accept(b.session, token)).status).toBe(404);
    expect((await env.DB.prepare("SELECT user_id FROM pages WHERE id = ?").bind(page.id).first<{ user_id: string }>())!.user_id).toBe((await me(cookie)).user.id);
  });

  it("expires after 7 days, and a new offer replaces the last", async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    const b = await person();
    const c = await person();
    const old = await offer(cookie, b.email);
    const token = await offer(cookie, c.email);
    expect((await people(cookie)).handover?.email).toBe(c.email);
    expect((await accept(b.session, old)).status).toBe(404);
    await env.DB.prepare("UPDATE page_invites SET expires_at = ? WHERE page_id = ? AND role = 'owner'").bind(Date.now() - 1, page.id).run();
    expect((await people(cookie)).handover).toBeNull();
    expect((await call(`/invite?t=${token}`, { cookie: c.session })).status).toBe(404);
    expect((await accept(c.session, token)).status).toBe(404);
    expect((await me(cookie)).role).toBe("owner");
  });

  it("hands a page to someone already helping with it, and shows the right owner on each page", async () => {
    const a = await person();
    const one = await newPage(a.session);
    const two = await newPage(a.session);
    const b = await person();
    const invite = await call("/api/page/people", { method: "POST", cookie: two.cookie, json: { email: b.email, role: "editor" } });
    const editorToken = new URL(((await invite.json()) as { devLink: string }).devLink).searchParams.get("t")!;
    expect((await accept(b.session, editorToken)).status).toBe(302);
    const token = await offer(two.cookie, b.email);
    const bCookie = `${b.session}; ${pageCookie(await accept(b.session, token))}`;
    expect((await people(bCookie)).people.map((p) => [p.email, p.role])).toEqual([
      [b.email, "owner"],
      [a.email, "admin"],
    ]);
    // The other page is still the old owner's alone.
    expect((await people(a.on(one.page.id))).people.map((p) => [p.email, p.role])).toEqual([[a.email, "owner"]]);
    expect((await me(a.on(one.page.id))).pages.map((p) => [p.id, p.role])).toEqual([
      [one.page.id, "owner"],
      [two.page.id, "admin"],
    ]);
    expect((await me(bCookie)).pages.map((p) => [p.id, p.role])).toEqual([[two.page.id, "owner"]]);
  });

  it(`is refused when the new owner already owns ${MAX_OWNED_PAGES} pages`, async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    const b = await person();
    await newPage(b.session);
    const bId = (await me(b.session)).user.id;
    const stmt = env.DB.prepare("INSERT INTO pages (id, user_id, handle, display_name, theme_json, created_at, updated_at) VALUES (?, ?, ?, '', '{}', 1, 1)");
    await env.DB.batch(Array.from({ length: MAX_OWNED_PAGES - 1 }, () => stmt.bind(newId(), bId, uniqueHandle("bulk"))));
    const token = await offer(cookie, b.email);
    const res = await accept(b.session, token);
    expect(res.status).toBe(422);
    expect(await res.text()).toContain(`An account can own up to ${MAX_OWNED_PAGES} pages.`);
    expect((await env.DB.prepare("SELECT user_id FROM pages WHERE id = ?").bind(page.id).first<{ user_id: string }>())!.user_id).not.toBe(bId);
  });

  it("is refused while the page has payouts or a Pro subscription", async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    const b = await person();
    const message = async (res: Response) => ((await res.json()) as { message: string }).message;
    const tryOffer = () => call("/api/page/handover", { method: "POST", cookie, json: { email: b.email } });

    // An offer made before payouts were connected can't be accepted after.
    const early = await offer(cookie, b.email);
    await env.DB.prepare("INSERT INTO stripe_accounts (page_id, account_id, can_sell, details_submitted, updated_at) VALUES (?, 'acct_hand', 0, 0, ?)").bind(page.id, Date.now()).run();
    const blocked = await tryOffer();
    expect(blocked.status).toBe(400);
    expect(await message(blocked)).toBe(HANDOVER_BLOCKED);
    const late = await accept(b.session, early);
    expect(late.status).toBe(400);
    expect(await late.text()).toContain("payouts or Pro");
    await env.DB.prepare("DELETE FROM stripe_accounts WHERE page_id = ?").bind(page.id).run();

    const plan = (status: string, cancelAtPeriodEnd: boolean) =>
      env.DB.prepare("INSERT OR REPLACE INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end, cancel_at_period_end) VALUES (?, 'cus_hand', 'sub_hand', ?, ?, ?)")
        .bind(page.id, status, Date.UTC(2027, 0, 15), cancelAtPeriodEnd ? 1 : 0)
        .run();
    await plan("active", false);
    expect(await message(await tryOffer())).toBe(HANDOVER_BLOCKED);
    // A failed renewal still bills: Stripe tries again.
    await plan("past_due", false);
    expect(await message(await tryOffer())).toBe(HANDOVER_BLOCKED);
    await plan("active", true);
    expect(await message(await tryOffer())).toBe("Pro is canceled and ends on January 15, 2027. You can hand this page over after that.");
    // Once it has ended, the page can change hands.
    await plan("canceled", true);
    const token = await offer(cookie, b.email);
    expect((await accept(b.session, token)).status).toBe(302);
  });

  it("is refused while the page has sales records", async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    const b = await person();
    const early = await offer(cookie, b.email);
    await env.DB.prepare(
      "INSERT INTO orders (id, page_id, block_id, stripe_account_id, product_json, buyer_email, amount_cents, checkout_session_id, token, created_at) VALUES (?, ?, 'blk', 'acct_1', '{}', 'buyer@example.com', 0, ?, ?, 1)",
    )
      .bind(newId(), page.id, `free_${newId()}`, newId())
      .run();
    const refused = await call("/api/page/handover", { method: "POST", cookie, json: { email: b.email } });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { message: string }).message).toBe(HANDOVER_SALES);
    const late = await accept(b.session, early);
    expect(late.status).toBe(400);
    expect(await late.text()).toContain("sales records");
    expect((await me(cookie)).role).toBe("owner");
  });

  it("says what comes with the page on the accept screen", async () => {
    const a = await person();
    const { cookie } = await newPage(a.session);
    const b = await person();
    const html = await (await call(`/invite?t=${await offer(cookie, b.email)}`, { cookie: b.session })).text();
    expect(html).toContain("its stats, its subscribers and messages");
  });

  it("never treats a stray member row that says owner as an owner", async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    const x = await person();
    const xId = (await me(x.session)).user.id;
    await env.DB.prepare("INSERT INTO page_members (page_id, user_id, role, added_by, added_at) VALUES (?, ?, 'owner', ?, 1)").bind(page.id, xId, xId).run();
    const xCookie = x.on(page.id);
    expect(await me(xCookie)).toMatchObject({ role: "editor", page: { id: page.id }, hasOwnPage: false });
    expect((await call("/api/page/handover", { method: "POST", cookie: xCookie, json: { email: x.email } })).status).toBe(401);
    expect((await call("/api/page/settings", { method: "PATCH", cookie: xCookie, json: { seoTitle: "Mine" } })).status).toBe(401);
    expect((await people(cookie)).people.map((p) => [p.email, p.role])).toEqual([
      [a.email, "owner"],
      [x.email, "editor"],
    ]);
  });

  it("changes nothing when the offer was replaced while it was being accepted", async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    const b = await person();
    const c = await person();
    const read = (await peekInvite(db(), await offer(cookie, b.email)))!;
    await offer(cookie, c.email);
    const bId = (await me(b.session)).user.id;
    await expect(takeOver(env, bId, read)).rejects.toMatchObject({ code: "invalid_token", message: "That offer was just replaced or used. Ask the page's owner for a new one." });
    const after = await people(cookie);
    expect(after.people.map((p) => [p.email, p.role])).toEqual([[a.email, "owner"]]);
    expect(after.handover?.email).toBe(c.email);
    expect(after.activity.some((x) => x.action === "took over as owner")).toBe(false);
    expect((await env.DB.prepare("SELECT user_id FROM pages WHERE id = ?").bind(page.id).first<{ user_id: string }>())!.user_id).not.toBe(bId);
  });

  it("takes over once when the same offer is accepted twice at the same moment", async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    const b = await person();
    const token = await offer(cookie, b.email);
    const read = (await peekInvite(db(), token))!;
    const bId = (await me(b.session)).user.id;
    const [one, two] = await Promise.all([accept(b.session, token), takeOver(env, bId, read).then(() => "ok", (e: { code: string }) => e.code)]);
    expect([302, 404]).toContain(one.status);
    expect(["ok", "invalid_token"]).toContain(two);
    const bCookie = b.on(page.id);
    const after = await people(bCookie);
    expect(after.people.map((p) => [p.email, p.role])).toEqual([
      [b.email, "owner"],
      [a.email, "admin"],
    ]);
    expect(after.activity.filter((x) => x.action === "took over as owner")).toHaveLength(1);
  });

  it("doesn't bring the old owner's Pro back when Stripe sends a late event for it", async () => {
    const fake = fakeStripe();
    setStripeFetch(fake.fetch);
    setStoreEnabledForTests(true);
    try {
      const a = await person();
      const { page, cookie } = await newPage(a.session);
      const bought = await call("/api/page/store/pro/checkout", { method: "POST", cookie });
      expect(bought.status).toBe(200);
      const done = fake.completeSubscription(new URL(((await bought.json()) as { url: string }).url).pathname.split("/").pop()!);
      const event = (type: string, object: Record<string, unknown>) => postWebhook("platform", stripeEvent(type, structuredClone(object)));
      expect((await event("checkout.session.completed", done.session)).status).toBe(200);
      fake.endSubscription(done.subscription.id);
      const sub = () => fake.subscriptions.get(done.subscription.id)!;
      expect((await event("customer.subscription.deleted", sub())).status).toBe(200);
      const plan = () => env.DB.prepare("SELECT customer_id, status FROM pro_plans WHERE page_id = ?").bind(page.id).first();
      expect(await plan()).toMatchObject({ status: "canceled" });

      const b = await person();
      expect((await accept(b.session, await offer(cookie, b.email))).status).toBe(302);
      expect(await plan()).toBeNull();
      for (const [type, object] of [
        ["customer.subscription.updated", sub()],
        ["customer.subscription.deleted", sub()],
        ["invoice.paid", done.invoice],
        ["checkout.session.completed", done.session],
      ] as const) {
        expect((await event(type, object)).status, type).toBe(200);
      }
      expect(await plan()).toBeNull();
    } finally {
      setStripeFetch(offlineStripeFetch);
      setStoreEnabledForTests(false);
    }
  });

  it("drops the old owner's ended Pro plan, so the new owner's Pro gets a Stripe customer of their own", async () => {
    const a = await person();
    const { page, cookie } = await newPage(a.session);
    await env.DB.prepare("INSERT INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end, cancel_at_period_end) VALUES (?, 'cus_old_owner', 'sub_old', 'canceled', 1, 1)")
      .bind(page.id)
      .run();
    const b = await person();
    const bCookie = `${b.session}; ${pageCookie(await accept(b.session, await offer(cookie, b.email)))}`;
    expect(await env.DB.prepare("SELECT page_id FROM pro_plans WHERE page_id = ?").bind(page.id).first()).toBeNull();
    const fake = fakeStripe();
    setStripeFetch(fake.fetch);
    setStoreEnabledForTests(true);
    try {
      // The portal has nothing of the old owner's to show, and Pro's checkout starts from the new owner's email.
      expect((await call("/api/page/store/pro/portal", { method: "POST", cookie: bCookie })).status).toBe(400);
      expect((await call("/api/page/store/pro/checkout", { method: "POST", cookie: bCookie })).status).toBe(200);
      const session = fake.requests.find((r) => r.method === "POST" && r.path === "/v1/checkout/sessions" && r.body.mode === "subscription")!;
      expect(session.body).toMatchObject({ customer_email: b.email, client_reference_id: page.id });
      expect(session.body).not.toHaveProperty("customer");
    } finally {
      setStripeFetch(offlineStripeFetch);
      setStoreEnabledForTests(false);
    }
  });
});
