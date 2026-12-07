import { describe, expect, it } from "vitest";
import type { ApiKeyView } from "../../src/worker/services/apiKeys";
import type { PageView } from "../../src/worker/services/pages";
import { call, signIn, uniqueHandle } from "../helpers";

type KeysAnswer = { ready: boolean; keys: ApiKeyView[]; passkeySession: boolean; pages: { id: string; handle: string; name: string; role: string; requiresPasskey: boolean }[] };

describe("API keys in Settings", () => {
  it("are for people who are signed in, never for a key itself", async () => {
    expect((await call("/api/account/keys")).status).toBe(401);
    const cookie = await signIn();
    const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("keys") } })).json()) as PageView;
    const made = await call("/api/account/keys", { method: "POST", cookie, json: { name: "Zap", access: "write", pages: [page.id] } });
    const { secret } = (await made.json()) as { secret: string };
    expect((await call("/api/account/keys", { headers: { authorization: `Bearer ${secret}` } })).status).toBe(401);
  });

  it("are made, listed with the pages they can reach, and revoked", async () => {
    const cookie = await signIn();
    const handle = uniqueHandle("keys");
    const page = (await (await call("/api/page", { method: "POST", cookie, json: { handle } })).json()) as PageView;
    const made = await call("/api/account/keys", { method: "POST", cookie, json: { name: "Zap", access: "read", pages: [page.id] } });
    expect(made.status).toBe(200);
    const { key, secret } = (await made.json()) as { key: ApiKeyView; secret: string };
    expect(secret).toMatch(/^stomp_sk_/);

    const list = (await (await call("/api/account/keys", { cookie })).json()) as KeysAnswer;
    expect(list).toMatchObject({ ready: true, passkeySession: false, pages: [{ id: page.id, handle, name: handle, role: "owner", requiresPasskey: false }] });
    expect(list.keys.map((k) => k.id)).toEqual([key.id]);
    expect(JSON.stringify(list)).not.toContain(secret);

    expect((await call(`/api/account/keys/${key.id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect(((await (await call("/api/account/keys", { cookie })).json()) as KeysAnswer).keys).toEqual([]);
    expect((await call(`/api/account/keys/${key.id}`, { method: "DELETE", cookie })).status).toBe(404);
  });
});
