import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { claimIdempotency, IDEMPOTENCY_RUNNING_MS, IDEMPOTENCY_TTL_MS, pruneIdempotency } from "../../src/worker/services/idempotency";
import { db, makeUser } from "../helpers";

const claim = (userId: string, key: string, fingerprint = "f1", now?: number, scope = "key:k1") => claimIdempotency(db(), { userId, scope, key, fingerprint, now });

describe("Idempotency-Key claims", () => {
  it("are claimed once, then replay the answer that was kept", async () => {
    const userId = await makeUser();
    const first = await claim(userId, "k1");
    if (!first.claimed) throw new Error("expected a claim");
    await first.done(201, '{"id":"b1"}');
    expect(await claim(userId, "k1")).toEqual({ claimed: false, replay: { status: 201, body: '{"id":"b1"}' } });
  });

  it("refuse the same key for another request, and one still running", async () => {
    const userId = await makeUser();
    const first = await claim(userId, "k1");
    expect(first.claimed).toBe(true);
    expect(await claim(userId, "k1")).toEqual({ claimed: false, conflict: "running" });
    expect(await claim(userId, "k1", "f2")).toEqual({ claimed: false, conflict: "mismatch" });
  });

  it("are given back when the request failed, so a retry runs again", async () => {
    const userId = await makeUser();
    const first = await claim(userId, "k1");
    if (!first.claimed) throw new Error("expected a claim");
    await first.release();
    expect((await claim(userId, "k1")).claimed).toBe(true);
  });

  it("belong to one person, and to one of their keys or apps", async () => {
    const [a, b] = [await makeUser(), await makeUser()];
    expect((await claim(a, "shared")).claimed).toBe(true);
    expect((await claim(b, "shared")).claimed).toBe(true);
    expect((await claim(a, "shared", "f1", undefined, "oauth:g1")).claimed).toBe(true);
  });

  it("are cleared when the request that claimed one never saved its answer", async () => {
    const userId = await makeUser();
    expect((await claim(userId, "k1", "f1", Date.now() - IDEMPOTENCY_RUNNING_MS - 1000)).claimed).toBe(true);
    expect((await claim(userId, "k1")).claimed).toBe(true);
    expect((await claim(userId, "k2", "f1", Date.now() - 1000)).claimed).toBe(true);
    expect(await claim(userId, "k2")).toEqual({ claimed: false, conflict: "running" });
  });

  it("last a day", async () => {
    const userId = await makeUser();
    const old = Date.now() - IDEMPOTENCY_TTL_MS - 3_600_000;
    const first = await claim(userId, "k1", "f1", old);
    if (!first.claimed) throw new Error("expected a claim");
    await first.done(201, "{}");
    expect((await claim(userId, "k1", "f2")).claimed).toBe(true);

    const stale = await claim(userId, "k2", "f1", old);
    if (!stale.claimed) throw new Error("expected a claim");
    await stale.done(201, "{}");
    const fresh = await claim(userId, "k3");
    if (!fresh.claimed) throw new Error("expected a claim");
    await pruneIdempotency(db());
    const left = (await env.DB.prepare("SELECT count(*) AS n FROM api_idempotency WHERE user_id = ?").bind(userId).first<{ n: number }>())!.n;
    expect(left).toBe(2);
  });

  it("keep at most a megabyte of an answer", async () => {
    const userId = await makeUser();
    const first = await claim(userId, "big");
    if (!first.claimed) throw new Error("expected a claim");
    await first.done(200, "x".repeat(1_000_001));
    expect(await claim(userId, "big")).toEqual({ claimed: false, replay: { status: 200, body: '{"ok":true}' } });
  });
});
