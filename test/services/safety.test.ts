import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import * as svc from "../../src/worker/services/pages";
import { ADULT_LINK, checkLink } from "../../src/worker/services/safety";
import { call, makeUser, signIn, uniqueHandle } from "../helpers";

const db = () => getDb(env.DB);
const newPage = async () => svc.createPage(db(), await makeUser(), uniqueHandle("safe"));
const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148" };

describe("link safety", () => {
  it("refuses malware links and executables everywhere links come in", async () => {
    const page = await newPage();
    await expect(svc.addBlock(db(), page.id, { type: "link", title: "Free stuff", url: "https://get.malware.test/" }, "top")).rejects.toMatchObject({ code: "content_blocked" });
    await expect(svc.addSocial(db(), page.id, "https://evil.malware.test/me")).rejects.toMatchObject({ code: "content_blocked" });
    expect(await checkLink("https://example.com/setup.exe")).toBe("malicious");
    expect(await checkLink("mailto:hi@example.com")).toBe("ok");
    const withLink = await svc.addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" }, "top");
    await expect(svc.updateBlock(db(), page.id, withLink.blocks[0]!.id, { url: "https://x.malware.test/" })).rejects.toMatchObject({ code: "content_blocked" });
  });

  it("refuses hateful text in names, bios, titles and headers", async () => {
    const page = await newPage();
    await expect(svc.updateProfile(db(), page.id, { bio: "proud b4dw0rd hater" })).rejects.toMatchObject({ code: "content_blocked" });
    await expect(svc.addBlock(db(), page.id, { type: "header", text: "Bad slogan" }, "top")).rejects.toMatchObject({ code: "content_blocked" });
  });

  it("refuses adult links everywhere links come in: stomp.to is PG-13", async () => {
    const page = await newPage();
    await expect(svc.addBlock(db(), page.id, { type: "link", title: "My other page", url: "https://me.adult.test/" }, "top")).rejects.toMatchObject({
      code: "content_blocked",
      message: ADULT_LINK,
    });
    await expect(svc.addSocial(db(), page.id, "https://me.adult.test/profile")).rejects.toMatchObject({ code: "content_blocked" });
    const withLink = await svc.addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" }, "top");
    await expect(svc.updateBlock(db(), page.id, withLink.blocks[0]!.id, { url: "https://x.adult.test/" })).rejects.toMatchObject({ code: "content_blocked" });
  });

  it("drops bad items from bulk imports instead of failing", async () => {
    const page = await newPage();
    const result = await svc.appendContent(
      db(),
      page.id,
      {
        blocks: [
          { type: "link", title: "Good", url: "https://good.example.com/" },
          { type: "link", title: "Bad", url: "https://bad.malware.test/" },
          { type: "link", title: "Adult", url: "https://site.adult.test/" },
          { type: "header", text: "zzz" },
        ],
        socials: ["https://adult.adult.test/me"],
      },
      false,
    );
    expect(result.added.blocks).toBe(1);
    expect(result.added.socials).toBe(0);
    expect(result.skipped).toBe(4);
  });
});

describe("no 18+ pages", () => {
  it("has no age gate and no sensitive flag anywhere", async () => {
    let page = await newPage();
    page = await svc.addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" }, "top");
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain("shop.example.com");
    expect(html).not.toContain("content for adults");
    const json = (await (await call(`/${page.handle}/profile.json`)).json()) as Record<string, unknown>;
    expect(json).not.toHaveProperty("sensitive");
    const cookie = await signIn();
    expect((await call("/api/page/sensitive", { method: "PUT", cookie, json: { on: true } })).status).toBe(404);
  });
});
