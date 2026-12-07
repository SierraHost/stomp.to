import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/worker/env";
import worker from "../../src/worker/index";
import { requestLogin } from "../../src/worker/auth/login";
import { invitePerson } from "../../src/worker/services/members";
import * as svc from "../../src/worker/services/pages";
import { subscribe } from "../../src/worker/services/visitors";
import { db, makeUser, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

/**
 * Emails sent while handling a request link to the site's own address (SITE_URL) when it's set, never to the host the
 * request happened to come to: a host routed to the Worker by mistake (or by someone's DNS record) can't get a real
 * sign-in link pointing at itself.
 */
const SITE = "https://stomp.test";
const EVIL = "https://evil.example.net";
const withSite = { ...env, SITE_URL: SITE } as Env;
/** As in production: DEV_MODE off, emails go to a fake mailer. */
const live = () => {
  const { sent, mailer } = fakeMailer();
  return { sent, env: liveEnv(mailer, { SITE_URL: SITE }) };
};
const linkIn = (m: { text?: string }) => m.text ?? "";

describe("links in emails sent during a request", () => {
  it("sign-in links go to SITE_URL when it's set, and to the request's own origin only without it", async () => {
    const { sent, env: prod } = live();
    await requestLogin(prod, `${uniqueHandle("ln")}@example.com`, undefined, EVIL);
    expect(linkIn(sent[0]!)).toContain(`${SITE}/auth/verify?token=`);
    expect(linkIn(sent[0]!)).not.toContain(EVIL);
    const { sent: sent2, mailer } = fakeMailer();
    await requestLogin(liveEnv(mailer, { SITE_URL: "" }), `${uniqueHandle("ln")}@example.com`, undefined, EVIL);
    expect(linkIn(sent2[0]!)).toContain(`${EVIL}/auth/verify?token=`);
  });

  it("in local dev (DEV_MODE) links stay on the request's own origin, even with SITE_URL set to the live site", async () => {
    expect((await requestLogin(withSite, `${uniqueHandle("ln")}@example.com`, undefined, "http://localhost:5173")).devLink).toMatch(/^http:\/\/localhost:5173\/auth\/verify\?token=/);
  });

  it("from another host through the Worker too", async () => {
    const { sent, env: prod } = live();
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${EVIL}/api/auth/request`, { method: "POST", headers: { "content-type": "application/json", origin: EVIL }, body: JSON.stringify({ email: `${uniqueHandle("ln")}@example.com` }) }) as Request<unknown, IncomingRequestCfProperties>,
      prod,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(linkIn(sent[0]!)).toContain(`${SITE}/auth/verify`);
    expect(linkIn(sent[0]!)).not.toContain(EVIL);
  });

  it("invites and subscription confirmations do the same", async () => {
    const { sent, env: prod } = live();
    const owner = await makeUser();
    const page = await svc.createPage(db(), owner, uniqueHandle("ln"));
    await invitePerson(prod, page.id, owner, { email: `${uniqueHandle("inv")}@example.com`, role: "editor" }, EVIL);
    const open = { ...(await svc.getPageById(db(), page.id)), allowSubscribe: true };
    await subscribe(prod, open, `${uniqueHandle("fan")}@example.com`, "web", EVIL);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const m of sent) {
      expect(linkIn(m)).toContain(`${SITE}/`);
      expect(linkIn(m)).not.toContain(EVIL);
    }
  });
});
