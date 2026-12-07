import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { pageMembers } from "../../src/worker/db/schema";
import { ServiceError } from "../../src/worker/errors";
import { acceptInvite, changeMember, invitePerson, listPeople, takeOver } from "../../src/worker/services/members";
import { createPage } from "../../src/worker/services/pages";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";

/** Pro raises the people on a page to 25, as stomp.to sets it. */
const raised = { ...env, PLAN_LIMITS: '{"pro":{"helpers":25}}' };
const email = () => `${uniqueHandle("help")}@example.com`;

/** A page whose owner has `n` helpers already on it. */
async function pageWithHelpers(n: number) {
  const ownerId = await makeUser();
  const page = await createPage(db(), ownerId, uniqueHandle("crew"));
  const helpers: string[] = [];
  for (let i = 0; i < n; i++) helpers.push(await makeUser());
  if (n) await db().insert(pageMembers).values(helpers.map((userId) => ({ pageId: page.id, userId, role: "editor" as const, addedBy: ownerId, addedAt: Date.now() })));
  return { ownerId, pageId: page.id, helpers };
}

const givePro = (pageId: string, status: string) =>
  env.DB.prepare("INSERT OR REPLACE INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, 'cus_team', 'sub_team', ?, ?)").bind(pageId, status, Date.now() + 86_400_000).run();

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return { code: e.code, message: e.message };
    throw e;
  }
  return null;
};

describe("people on a page follow its plan", () => {
  it("refuses a 10th helper on a free page, naming the limit and Pro's", async () => {
    const { ownerId, pageId } = await pageWithHelpers(9);
    expect(await refusal(invitePerson(raised, pageId, ownerId, { email: email(), role: "editor" }, ORIGIN))).toEqual({
      code: "limit_reached",
      message: "This page can have 9 helpers on the free plan. Pro allows 25, or invite someone whose account has Agency.",
    });
  });

  it("counts pending invites, and leaves Pro out where it raises nothing", async () => {
    const { ownerId, pageId } = await pageWithHelpers(8);
    expect(await invitePerson(env, pageId, ownerId, { email: email(), role: "admin" }, ORIGIN)).toHaveProperty("devLink");
    expect(await refusal(invitePerson(env, pageId, ownerId, { email: email(), role: "editor" }, ORIGIN))).toEqual({
      code: "limit_reached",
      message: "This page can have 9 helpers on the free plan. Invite someone whose account has Agency.",
    });
  });

  it("takes a 10th helper on a Pro page", async () => {
    const { ownerId, pageId } = await pageWithHelpers(9);
    await givePro(pageId, "active");
    expect(await invitePerson(raised, pageId, ownerId, { email: email(), role: "editor" }, ORIGIN)).toHaveProperty("devLink");
  });

  it("keeps everyone on a page whose Pro ended: they're listed and can be removed, but no one new can join", async () => {
    const { ownerId, pageId, helpers } = await pageWithHelpers(12);
    await givePro(pageId, "canceled");
    expect((await listPeople(db(), pageId)).people).toHaveLength(13);
    await changeMember(db(), pageId, { userId: ownerId, role: "owner" }, helpers[0]!, { role: "admin" });
    await changeMember(db(), pageId, { userId: ownerId, role: "owner" }, helpers[1]!, "remove");
    expect((await listPeople(db(), pageId)).people).toHaveLength(12);
    expect(await refusal(invitePerson(raised, pageId, ownerId, { email: email(), role: "editor" }, ORIGIN))).toMatchObject({ code: "limit_reached" });
  });

  it("refuses an invite sent under Pro once Pro has ended and the page is full, and takes it while there's room", async () => {
    const { ownerId, pageId } = await pageWithHelpers(9);
    await givePro(pageId, "active");
    const late = email();
    const { devLink } = await invitePerson(raised, pageId, ownerId, { email: late, role: "editor" }, ORIGIN);
    const token = new URL(devLink!).searchParams.get("t")!;
    const lateId = await makeUser(late);
    await givePro(pageId, "canceled");
    expect(await refusal(acceptInvite(raised, lateId, token))).toMatchObject({ code: "limit_reached", message: expect.stringContaining("it's full") });
    await givePro(pageId, "active");
    expect(await acceptInvite(raised, lateId, token)).toMatchObject({ pageId });
    expect((await listPeople(db(), pageId)).people).toHaveLength(11);
  });

  it("says one helper, not one helpers, when the limit is one", async () => {
    const { ownerId, pageId } = await pageWithHelpers(1);
    const one = { ...env, PLAN_LIMITS: '{"free":{"helpers":1},"pro":{"helpers":25}}' };
    expect((await refusal(invitePerson(one, pageId, ownerId, { email: email(), role: "editor" }, ORIGIN)))?.message).toBe(
      "This page can have 1 helper on the free plan. Pro allows 25, or invite someone whose account has Agency.",
    );
  });
});

describe("owning pages", () => {
  it("refuses a handover to someone who already owns the most pages an account can have", async () => {
    const { ownerId, pageId } = await pageWithHelpers(0);
    const taker = await makeUser();
    for (let i = 0; i < 2; i++) await createPage(db(), taker, uniqueHandle("own"));
    const invite = { id: "no-such-invite", pageId, email: "taker@example.com", role: "owner" as const, invitedBy: ownerId, pageName: "Team", handle: "team" };
    const two = { ...env, PLAN_LIMITS: '{"free":{"pagesOwned":2}}' };
    expect(await refusal(takeOver(two, taker, invite))).toEqual({ code: "limit_reached", message: "An account can own up to 2 pages. Agency allows 100 client pages." });
  });
});
