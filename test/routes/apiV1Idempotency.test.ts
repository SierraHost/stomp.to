import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { json, makeKey, owner, v1 } from "../api";
import { call, uniqueHandle } from "../helpers";

const exists = async (handle: string) => (await call(`/${handle}/profile.json`)).status === 200;
const post = (key: string, handle: string, idem?: string) => v1("/pages", key, { method: "POST", json: { handle }, headers: idem ? { "idempotency-key": idem } : {} });

describe("Idempotency-Key on REST API writes", () => {
  it("runs a write once, and answers a retry with the same answer", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie);
    const handle = uniqueHandle("idem");
    const first = await post(key, handle, "k1");
    const again = await post(key, handle, "k1");
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(again.headers.get("cache-control")).toBe("no-store");
    expect(await again.json()).toEqual(await first.json());
    expect(await exists(handle)).toBe(true);
  });

  it("refuses the same key for a different request", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie);
    expect((await post(key, uniqueHandle("idem"), "k2")).status).toBe(201);
    const other = await post(key, uniqueHandle("idem"), "k2");
    expect(other.status).toBe(409);
    expect(await json(other)).toEqual({ error: "conflict", message: "That Idempotency-Key was already used for a different request." });
  });

  it("makes one page when two tries arrive at once", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie);
    const handle = uniqueHandle("idem");
    const both = await Promise.all([post(key, handle, "k3"), post(key, handle, "k3")]);
    for (const res of both) expect([201, 409]).toContain(res.status);
    expect(both.some((r) => r.status === 201)).toBe(true);
    const conflict = both.find((r) => r.status === 409);
    if (conflict) expect((await json(conflict)).message).toBe("A request with this Idempotency-Key is still running. Try again in a moment.");
    const pages = (await json<{ data: { handle: string }[] }>(await v1("/pages", key))).data.filter((p) => p.handle === handle);
    expect(pages).toHaveLength(1);
  });

  it("replays a refusal, and checks the key's shape", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie);
    const bad = await post(key, "-", "k4");
    expect(bad.status).toBe(400);
    const again = await post(key, "-", "k4");
    expect(again.status).toBe(400);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    const long = await post(key, uniqueHandle("idem"), "x".repeat(301));
    expect(long.status).toBe(400);
    expect(await json(long)).toEqual({ error: "invalid_input", message: "Idempotency-Key must be 1 to 255 visible characters." });
  });

  it("runs writes without the header each time, and ignores it on reads", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie);
    const handle = uniqueHandle("idem");
    expect((await post(key, handle)).status).toBe(201);
    expect((await post(key, handle)).status).toBe(409);
    const read = await v1("/pages", key, { headers: { "idempotency-key": "x".repeat(400) } });
    expect(read.status).toBe(200);
    expect(read.headers.get("idempotent-replayed")).toBeNull();
  });
});

describe("Idempotency-Key answers", () => {
  it("belong to the key that sent them", async () => {
    const o = await owner();
    const [first, second] = [await makeKey(o.cookie), await makeKey(o.cookie)];
    const handle = uniqueHandle("idem");
    expect((await post(first, handle, "k9")).status).toBe(201);
    // Another key's request runs on its own: here, the handle is taken.
    expect((await post(second, handle, "k9")).status).toBe(409);
  });

  it("are kept sealed, since one may hold a webhook's signing secret", async () => {
    const o = await owner();
    const key = await makeKey(o.cookie);
    const made = await v1(`/pages/@${o.handle}/webhooks`, key, { method: "POST", json: { url: "https://hooks.example.com/idem", events: ["order.paid"] }, headers: { "idempotency-key": "hook-1" } });
    expect(made.status).toBe(201);
    const { secret } = (await made.json()) as { secret: string };
    const rows = (await env.DB.prepare("SELECT body FROM api_idempotency WHERE user_id = ?").bind(o.userId).all<{ body: string }>()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).not.toContain(secret);
    const again = await v1(`/pages/@${o.handle}/webhooks`, key, { method: "POST", json: { url: "https://hooks.example.com/idem", events: ["order.paid"] }, headers: { "idempotency-key": "hook-1" } });
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(((await again.json()) as { secret: string }).secret).toBe(secret);
  });
});
