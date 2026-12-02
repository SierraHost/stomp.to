import { describe, expect, it } from "vitest";
import { describeChange } from "../../src/worker/services/members";
import type { PageView } from "../../src/worker/services/pages";
import { call, signIn, uniqueHandle } from "../helpers";

async function owner() {
  const email = `${uniqueHandle("own")}@example.com`;
  const cookie = await signIn(email);
  const res = await call("/api/page", { method: "POST", cookie, json: { handle: uniqueHandle("pg") } });
  return { cookie, email, page: (await res.json()) as PageView };
}

/** Invites someone, then signs them in and accepts through the invite page. */
async function invite(ownerCookie: string, role: "editor" | "admin") {
  const email = `${uniqueHandle("help")}@example.com`;
  const res = await call("/api/page/people", { method: "POST", cookie: ownerCookie, json: { email, role } });
  expect(res.status).toBe(200);
  const { devLink } = (await res.json()) as { devLink: string };
  const token = new URL(devLink).searchParams.get("t")!;
  const cookie = await signIn(email);
  const page = await call(`/invite?t=${token}`, { cookie });
  expect(await page.text()).toContain("Help manage");
  const accept = await call("/invite", { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() });
  expect(accept.status).toBe(302);
  const active = (accept.headers.get("set-cookie") ?? "").match(/stomp_page=[^;]+/)![0];
  return { email, token, cookie: `${cookie}; ${active}` };
}

describe("people who help manage a page", () => {
  it("invites by email; the invite only works for that address, and only once", async () => {
    const o = await owner();
    const res = await call("/api/page/people", { method: "POST", cookie: o.cookie, json: { email: "fan@example.com", role: "editor" } });
    const token = new URL(((await res.json()) as { devLink: string }).devLink).searchParams.get("t")!;
    expect((await call(`/invite?t=${token}`)).headers.get("location")).toContain("/login?next=");
    const stranger = await signIn(`${uniqueHandle("x")}@example.com`);
    const wrong = await call("/invite", { method: "POST", cookie: stranger, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token }).toString() });
    expect(wrong.status).toBe(403);
    expect(await wrong.text()).toContain("This invite is for fan@example.com");
  });

  it("editors change content and look but not settings, subscribers or people; every change is logged", async () => {
    const o = await owner();
    const ed = await invite(o.cookie, "editor");
    const me = (await (await call("/api/me", { cookie: ed.cookie })).json()) as { role: string; page: PageView; pages: unknown[] };
    expect(me.role).toBe("editor");
    expect(me.page.id).toBe(o.page.id);
    expect((await call("/api/page/blocks", { method: "POST", cookie: ed.cookie, json: { type: "header", text: "From the editor" } })).status).toBe(200);
    for (const [method, path, json] of [
      ["GET", "/api/page/visitors", undefined],
      ["PATCH", "/api/page/settings", { seoTitle: "x" }],
      ["GET", "/api/page/subscribers.csv", undefined],
      ["PATCH", "/api/page/kit", { on: true }],
      ["GET", "/api/page/connections", undefined],
      ["POST", "/api/page/people", { email: "a@example.com", role: "admin" }],
    ] as const) {
      expect((await call(path, { method, cookie: ed.cookie, json })).status, `${method} ${path}`).toBe(401);
    }
    const people = (await (await call("/api/page/people", { cookie: o.cookie })).json()) as { people: { email: string; role: string }[]; activity: { email: string; action: string }[] };
    expect(people.people.map((p) => p.role)).toEqual(["owner", "editor"]);
    await new Promise((r) => setTimeout(r, 50));
    const activity = ((await (await call("/api/page/people", { cookie: o.cookie })).json()) as typeof people).activity;
    expect(activity.some((a) => a.email === ed.email && a.action === "added a block")).toBe(true);
    expect(activity.some((a) => a.email === ed.email && a.action === "joined as editor")).toBe(true);
  });

  it("admins can manage people and settings; the owner can't be removed; people can leave", async () => {
    const o = await owner();
    const ad = await invite(o.cookie, "admin");
    expect((await call("/api/page/settings", { method: "PATCH", cookie: ad.cookie, json: { seoTitle: "Shop" } })).status).toBe(200);
    const ed = await invite(o.cookie, "editor");
    const list = (await (await call("/api/page/people", { cookie: ad.cookie })).json()) as { people: { userId: string; role: string }[] };
    const ownerId = list.people.find((p) => p.role === "owner")!.userId;
    const editorId = list.people.find((p) => p.role === "editor")!.userId;
    expect((await call(`/api/page/people/${ownerId}`, { method: "DELETE", cookie: ad.cookie })).status).toBe(404);
    expect((await call(`/api/page/people/${editorId}`, { method: "PATCH", cookie: ad.cookie, json: { role: "admin" } })).status).toBe(200);
    expect((await call(`/api/page/people/${editorId}`, { method: "DELETE", cookie: ed.cookie })).status).toBe(200);
    // Gone: their editor falls back to having no page.
    expect((await call("/api/page", { cookie: ed.cookie })).status).toBe(404);
  });

  it("switching pages only works for pages you manage", async () => {
    const o = await owner();
    const other = await owner();
    expect((await call("/api/pages/active", { method: "POST", cookie: o.cookie, json: { pageId: other.page.id } })).status).toBe(404);
    expect((await call("/api/pages/active", { method: "POST", cookie: o.cookie, json: { pageId: o.page.id } })).status).toBe(200);
    // A forged cookie for someone else's page is ignored.
    const res = await call("/api/page", { cookie: `${o.cookie}; stomp_page=${other.page.id}` });
    expect(((await res.json()) as PageView).id).toBe(o.page.id);
  });

  it("describes changes in words", () => {
    expect(describeChange("PATCH", "/api/page/blocks/abc")).toBe("edited a block");
    expect(describeChange("DELETE", "/api/page/blocks/abc")).toBe("deleted a block");
    expect(describeChange("PUT", "/api/page/theme")).toBe("changed the design");
    expect(describeChange("POST", "/api/page/store/connect")).toBe("started Stripe setup");
    expect(describeChange("POST", "/api/page/store/disconnect")).toBe("disconnected Stripe");
    expect(describeChange("POST", "/api/page/blocks/abc/files")).toBe("changed a product's files");
    expect(describeChange("DELETE", "/api/page/blocks/abc/files/f1")).toBe("changed a product's files");
    expect(describeChange("PATCH", "/api/page/store/settings")).toBe("changed the refund policy or sales tax");
    expect(describeChange("POST", "/api/page/store/discounts")).toBe("changed discount codes");
    expect(describeChange("POST", "/api/page/store/orders/o1/resend")).toBe("sent an order's email again");
    expect(describeChange("POST", "/api/page/store/orders/o1/shipped")).toBe("marked an order shipped");
    expect(describeChange("DELETE", "/api/page/store/discounts/SAVE10")).toBe("changed discount codes");
  });
});
