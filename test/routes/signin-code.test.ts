import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CODE_TRIES_PER_DAY, consumeLoginCode, requestLogin, TOO_MANY_CODES, TOO_MANY_FROM_HERE, WRONG_CODE } from "../../src/worker/auth/login";
import { NEVER_SHARE } from "../../src/worker/auth/email";
import { usageCounters } from "../../src/worker/db/schema";
import { today } from "../../src/worker/services/usage";
import { CAPS } from "../../src/worker/services/usage";
import { db } from "../helpers";
import { call, ORIGIN } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";

type Requested = { ok?: boolean; code?: boolean; devLink?: string; devCode?: string; error?: string };

async function request(email: string, next?: string) {
  const res = await call("/api/auth/request", { method: "POST", json: { email, next } });
  return { res, body: (await res.json()) as Requested };
}

function typeCode(email: string, code: string, headers: Record<string, string> = {}) {
  return call("/api/auth/code", { method: "POST", json: { email, code }, headers });
}

const fresh = () => `code${crypto.randomUUID()}@example.com`;
const wrongOf = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

describe("the six-digit sign-in code", () => {
  it("comes with every link, and the same answer for any address", async () => {
    const a = await request(fresh());
    const b = await request("someone.who.never.signed.up@example.com");
    expect(a.res.status).toBe(200);
    expect(Object.keys(a.body).sort()).toEqual(Object.keys(b.body).sort());
    expect(a.body.code).toBe(true);
    expect(a.body.devCode).toMatch(/^\d{6}$/);
  });

  it("signs in where it's typed, and goes where the sign-in was headed", async () => {
    const email = fresh();
    const { body } = await request(email, "/edit/settings");
    const res = await typeCode(email.toUpperCase(), ` ${body.devCode!.slice(0, 3)} ${body.devCode!.slice(3)} `);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, next: "/edit/settings" });
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^stomp_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Secure/i);
    const me = await call("/api/me", { cookie: cookie.split(";")[0] });
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe(email);
  });

  it("dies after 5 wrong tries, even for the right code, while the link still works", async () => {
    const email = fresh();
    const { body } = await request(email);
    for (let i = 0; i < 5; i++) {
      const wrong = await typeCode(email, wrongOf(body.devCode!));
      expect(wrong.status).toBe(400);
      expect(((await wrong.json()) as { message: string }).message).toBe(WRONG_CODE);
    }
    expect((await typeCode(email, body.devCode!)).status).toBe(400);
    const token = new URL(body.devLink!).searchParams.get("token")!;
    const verify = await call("/auth/verify", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString() });
    expect(verify.headers.get("location")).toBe("/edit");
  });

  it("counts each try against every live code of the address", async () => {
    const email = fresh();
    const first = (await request(email)).body.devCode!;
    const second = (await request(email)).body.devCode!;
    const wrong = ["000000", "111111", "222222", "333333", "444444", "555555", "666666", "777777"].filter((c) => c !== first && c !== second).slice(0, 5);
    for (const c of wrong) expect((await typeCode(email, c)).status).toBe(400);
    expect((await typeCode(email, first)).status).toBe(400);
    expect((await typeCode(email, second)).status).toBe(400);
  });

  it(`gives an address ${CODE_TRIES_PER_DAY} code checks a day in all, while its links keep working`, async () => {
    const email = fresh();
    const sent = [];
    for (let i = 0; i < 5; i++) sent.push((await request(email)).body);
    const codes = new Set(sent.map((b) => b.devCode!));
    const wrong = [...Array(20).keys()].map((n) => String(n).padStart(6, "0")).filter((c) => !codes.has(c));
    // Each guess is checked against all 5 live codes: 4 guesses use the day's 20 checks.
    for (const c of wrong.slice(0, 4)) expect((await typeCode(email, c)).status).toBe(400);
    const capped = await typeCode(email, sent[0]!.devCode!);
    expect(capped.status).toBe(429);
    expect(((await capped.json()) as { message: string }).message).toBe(TOO_MANY_CODES);
    const token = new URL(sent[0]!.devLink!).searchParams.get("token")!;
    const verify = await call("/auth/verify", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString() });
    expect(verify.headers.get("location")).toBe("/edit");
  });

  it(`gives one IP address ${CAPS.wrongCodesPerIp} wrong codes a day, across every email`, async () => {
    const ip = `198.51.100.${Math.floor(Math.random() * 250)}`;
    await db().insert(usageCounters).values({ key: `wrong-codes:${ip}`, day: today(), count: CAPS.wrongCodesPerIp - 1 }).onConflictDoNothing();
    const email = fresh();
    const { devCode } = await requestLogin(env, email, undefined, ORIGIN);
    await expect(consumeLoginCode(env, email, wrongOf(devCode!), Date.now(), ip)).rejects.toThrow(WRONG_CODE);
    await expect(consumeLoginCode(env, email, devCode!, Date.now(), ip)).rejects.toThrow(TOO_MANY_FROM_HERE);
    // Another address isn't held up.
    await expect(consumeLoginCode(env, email, devCode!, Date.now(), "203.0.113.200")).resolves.toMatchObject({ next: "/edit" });
  });

  it("can't be outrun: requests at once still get 5 emails an hour", async () => {
    const email = fresh();
    const statuses = await Promise.all([...Array(8)].map(() => request(email).then((r) => r.res.status)));
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
  });

  it("works once, and not after its link was used (or the other way round)", async () => {
    const email = fresh();
    const one = (await request(email)).body;
    expect((await typeCode(email, one.devCode!)).status).toBe(200);
    expect((await typeCode(email, one.devCode!)).status).toBe(400);
    const token = new URL(one.devLink!).searchParams.get("token")!;
    const verify = await call("/auth/verify", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString() });
    expect(verify.headers.get("location")).toBe("/login?error=invalid");

    const two = (await request(email)).body;
    const token2 = new URL(two.devLink!).searchParams.get("token")!;
    await call("/auth/verify", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: token2 }).toString() });
    expect((await typeCode(email, two.devCode!)).status).toBe(400);
  });

  it("expires with its link after 15 minutes", async () => {
    const email = fresh();
    const { devCode } = await requestLogin(env, email, undefined, ORIGIN);
    await expect(consumeLoginCode(env, email, devCode!, Date.now() + 16 * 60_000)).rejects.toThrow(WRONG_CODE);
    await expect(consumeLoginCode(env, email, devCode!)).resolves.toMatchObject({ next: "/edit" });
  });

  it("only works for the address it was sent to, and refuses junk without counting it", async () => {
    const email = fresh();
    const { body } = await request(email);
    expect((await typeCode(fresh(), body.devCode!)).status).toBe(400);
    for (const junk of ["12345", "abcdef", "1234567"]) expect((await typeCode(email, junk)).status).toBe(400);
    expect((await typeCode(email, body.devCode!)).status).toBe(200);
  });

  it("refuses cross-site tries", async () => {
    const email = fresh();
    const { body } = await request(email);
    expect((await typeCode(email, body.devCode!, { origin: "https://evil.example" })).status).toBe(401);
    expect((await typeCode(email, body.devCode!, { "sec-fetch-site": "cross-site" })).status).toBe(401);
  });

  it("is rate limited per IP", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await typeCode(fresh(), "123456", { "cf-connecting-ip": "203.0.113.44" })).status);
    expect(statuses.at(-1)).toBe(429);
  });

  it("is in the email: subject, text and HTML", async () => {
    const { sent, mailer } = fakeMailer();
    const email = fresh();
    await requestLogin(liveEnv(mailer), email, undefined, ORIGIN);
    const message = sent[0]!;
    const code = /code: (\d{6})/.exec(message.subject)![1]!;
    expect(message.text).toContain(`Or type this code where you asked to sign in: ${code}`);
    expect(message.html).toContain(`>${code}</p>`);
    expect(message.text).toContain(NEVER_SHARE);
    expect(message.html).toContain(NEVER_SHARE);
    expect(message.text).toMatch(/https:\/\/stomp\.test\/auth\/verify\?token=/);
    await expect(consumeLoginCode(env, email, code)).resolves.toMatchObject({ next: "/edit" });
  });
});
