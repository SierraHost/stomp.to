import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { findOrCreateUser } from "../../src/worker/auth/login";
import { inviteInputSchema, invitePerson } from "../../src/worker/services/members";
import { createPage } from "../../src/worker/services/pages";
import { inviteStaff } from "../../src/worker/services/staff";
import { giveAgency } from "../fixtures/plans";
import { call, db, makeUser, ORIGIN, signIn, uniqueHandle } from "../helpers";

/**
 * Every address is stored lowercase: Agency's checks (members.ts, agencyAddresses) and invites look people up by
 * exact email, so a capital letter anywhere would let an agency count as a helper, or miss its staff.
 */
describe("email addresses are stored lowercase", () => {
  const mixed = (prefix: string) => `${uniqueHandle(prefix)}.Mixed@Example.COM`;
  const stored = (table: string, column: string, id: string) => env.DB.prepare(`SELECT email FROM ${table} WHERE ${column} = ?`).bind(id).first<{ email: string }>();

  it("for people who sign in, by link or any other way", async () => {
    const typed = mixed("signin");
    const cookie = await signIn(typed);
    const me = (await (await call("/api/me", { cookie })).json()) as { user: { id: string; email: string } };
    expect(me.user.email).toBe(typed.toLowerCase());
    expect((await stored("users", "id", me.user.id))!.email).toBe(typed.toLowerCase());
    const direct = await findOrCreateUser(db(), `  ${mixed("direct")}  `);
    expect((await stored("users", "id", direct))!.email).toMatch(/^[^A-Z\s]+$/);
  });

  it("for page invites and staff invites", async () => {
    const owner = await makeUser();
    const page = (await createPage(db(), owner, uniqueHandle("case"))).id;
    const helper = mixed("helper");
    // As the People route reads it.
    await invitePerson(env, page, owner, inviteInputSchema.parse({ email: helper, role: "editor" }), ORIGIN);
    const pageInvites = (await env.DB.prepare("SELECT email FROM page_invites WHERE page_id = ?").bind(page).all<{ email: string }>()).results;
    expect(pageInvites.map((i) => i.email)).toEqual([helper.toLowerCase()]);

    const agency = await makeUser();
    await giveAgency(agency);
    const staffer = mixed("staff");
    await inviteStaff(env, agency, staffer, ORIGIN);
    expect((await stored("agency_invites", "account_id", agency))!.email).toBe(staffer.toLowerCase());
  });
});
