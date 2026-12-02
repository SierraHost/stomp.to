import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import type { Env } from "../../src/worker/env";
import { type AiLike, applyDraft, buildFromDescription, DRAFT_MODEL, draftPage, fixProfileUrl, isGrounded } from "../../src/worker/services/ai";
import { setContentChecker, TEXT_REFUSED } from "../../src/worker/services/guard";
import * as svc from "../../src/worker/services/pages";
import { CAPS } from "../../src/worker/services/usage";
import { countRoundTrips, countTextChecks, fakeChecker } from "../fixtures/checker";
import { makeUser, uniqueHandle } from "../helpers";

const db = () => getDb(env.DB);

function fakeAi(response: unknown) {
  const calls: { model: string; input: Record<string, unknown> }[] = [];
  const ai: AiLike = {
    async run(model, input) {
      calls.push({ model, input });
      if (response instanceof Error) throw response;
      return { response };
    },
  };
  return { ai, calls };
}

const DESCRIPTION = "I'm Maya, a ceramic artist. Shop at maya.shop, YouTube @mayamakes, Instagram @maya.makes, newsletter at maya.substack.com. Sunset colors.";

const DRAFT = {
  displayName: "Maya",
  bio: "Ceramic artist making slow, useful things.",
  theme: "sunset",
  // Shaped like real llama-3.3-70b output: bare domains, and Instagram with an @.
  socials: ["youtube.com/@mayamakes", "instagram.com/@maya.makes", "https://tiktok.com/@madeup"],
  blocks: [
    { type: "link", title: "Shop", url: "maya.shop" },
    { type: "header", text: "Read" },
    { type: "link", title: "Newsletter", url: "https://maya.substack.com" },
    { type: "link", title: "Invented", url: "https://not-in-the-description.example/" },
  ],
};

async function newPage() {
  const userId = await makeUser();
  return { userId, page: await svc.createPage(db(), userId, uniqueHandle("ai")) };
}

describe("isGrounded", () => {
  it("keeps URLs whose domain, handle or address is in the description", () => {
    expect(isGrounded("https://maya.shop/", DESCRIPTION)).toBe(true);
    expect(isGrounded("https://www.instagram.com/maya.makes", DESCRIPTION)).toBe(true);
    expect(isGrounded("https://youtube.com/@mayamakes", DESCRIPTION)).toBe(true);
    expect(isGrounded("mailto:hi@maya.shop", "email me at hi@maya.shop")).toBe(true);
    expect(isGrounded("https://tiktok.com/@madeup", DESCRIPTION)).toBe(false);
    expect(isGrounded("https://example.com/", DESCRIPTION)).toBe(false);
    expect(isGrounded("not a url", DESCRIPTION)).toBe(false);
  });
});

describe("fixProfileUrl", () => {
  it("drops the @ the model adds on sites that don't use it, and keeps it where they do", () => {
    expect(fixProfileUrl("https://instagram.com/@maya.makes")).toBe("https://instagram.com/maya.makes");
    expect(fixProfileUrl("https://www.x.com/@maya")).toBe("https://www.x.com/maya");
    expect(fixProfileUrl("https://youtube.com/@mayamakes")).toBe("https://youtube.com/@mayamakes");
    expect(fixProfileUrl("https://tiktok.com/@maya")).toBe("https://tiktok.com/@maya");
  });
});

describe("draftPage", () => {
  it("asks the 70B model for schema-shaped JSON and parses it", async () => {
    const { ai, calls } = fakeAi(DRAFT);
    const draft = await draftPage(ai, DESCRIPTION);
    expect(calls[0]!.model).toBe(DRAFT_MODEL);
    expect(calls[0]!.input.response_format).toMatchObject({ type: "json_schema" });
    expect(draft.displayName).toBe("Maya");
    expect(draft.blocks).toHaveLength(4);
  });

  it("finds the JSON inside a chatty text reply", async () => {
    const { ai } = fakeAi(`Sure! Here you go:\n${JSON.stringify(DRAFT)}\nEnjoy.`);
    expect((await draftPage(ai, DESCRIPTION)).theme).toBe("sunset");
  });

  it("drops a bad theme instead of failing, and fails on non-JSON", async () => {
    expect((await draftPage(fakeAi({ ...DRAFT, theme: "rainbow" }).ai, DESCRIPTION)).theme).toBeUndefined();
    await expect(draftPage(fakeAi("I can't help with that.").ai, DESCRIPTION)).rejects.toMatchObject({ code: "ai_failed" });
    await expect(draftPage(fakeAi(new Error("capacity")).ai, DESCRIPTION)).rejects.toMatchObject({ code: "ai_failed" });
  });
});

describe("applyDraft", () => {
  it("adds grounded socials and blocks in order, sets name, bio and theme, and reports what it skipped", async () => {
    const { page } = await newPage();
    const draft = await draftPage(fakeAi(DRAFT).ai, DESCRIPTION);
    const { page: after, added, skipped } = await applyDraft(db(), page.id, draft, DESCRIPTION);
    expect(added).toEqual({ blocks: 3, socials: 2 });
    expect(skipped.sort()).toEqual(["https://not-in-the-description.example/", "https://tiktok.com/@madeup"]);
    expect(after.displayName).toBe("Maya");
    expect(after.bio).toBe("Ceramic artist making slow, useful things.");
    expect(after.theme.preset).toBe("sunset");
    expect(after.blocks.map((b) => (b.type === "header" ? `# ${b.text}` : b.type === "link" ? b.title : b.type === "embed" ? b.url : "title" in b ? b.title : b.type))).toEqual(["Shop", "# Read", "Newsletter"]);
    expect(after.socials.map((s) => s.platform).sort()).toEqual(["instagram", "youtube"]);
    expect(after.socials.find((s) => s.platform === "instagram")!.url).toBe("https://instagram.com/maya.makes");
  });
});

describe("applyDraft, all at once", () => {
  const sites = Array.from({ length: 25 }, (_, i) => `site${i}.example`);
  const profiles = ["instagram.com/maya", "tiktok.com/@maya", "youtube.com/@maya", "x.com/maya", "twitch.tv/maya", "github.com/maya", "linkedin.com/in/maya", "threads.net/@maya", "facebook.com/maya", "pinterest.com/maya", "snapchat.com/add/maya", "bsky.app/profile/maya", "soundcloud.com/maya", "patreon.com/maya", "ko-fi.com/maya"];
  const description = `I'm Maya. ${sites.join(" ")} ${profiles.join(" ")}`;
  const full = (blocks: { type: string; title?: string; text?: string; url?: string }[]) => ({ displayName: "Maya", bio: "I make pots.", theme: "sunset", socials: profiles.map((p) => `https://${p}`), blocks });
  const links = sites.map((s, i) => (i % 5 ? { type: "link", title: `Link ${i}`, url: `https://${s}` } : { type: "header", text: `Part ${i}` }));
  afterEach(() => setContentChecker(fakeChecker));

  it("checks a 25-block draft's words in one AI check, and writes the page once", async () => {
    const { page } = await newPage();
    const checks = countTextChecks();
    const counted = countRoundTrips(env.DB);
    const draft = await draftPage(fakeAi(full(links)).ai, description);
    const { page: after, added, skipped } = await applyDraft(counted.db, page.id, draft, description);
    expect(added).toEqual({ blocks: 25, socials: 15 });
    expect(skipped).toEqual([]);
    expect(checks.texts).toHaveLength(1);
    // One read before, one write, and one read of the page after (it was about 200 trips, one block at a time).
    expect(counted.trips).toBeLessThanOrEqual(5);
    expect(after).toMatchObject({ displayName: "Maya", bio: "I make pots." });
    expect(after.theme.preset).toBe("sunset");
    expect(after.blocks.map((b) => (b.type === "link" ? b.title : b.type === "header" ? `# ${b.text}` : b.type))).toEqual(links.map((b) => b.title ?? `# ${b.text}`));
  });

  it("skips a block whose words are refused, and adds the rest", async () => {
    const { page } = await newPage();
    const blocks = [
      { type: "link", title: "Shop", url: "https://site0.example" },
      { type: "link", title: "unsafe-test", url: "https://site1.example" },
      { type: "header", text: "unsafe-test too" },
      { type: "link", title: "Read", url: "https://site2.example" },
    ];
    const { page: after, added, skipped } = await applyDraft(db(), page.id, await draftPage(fakeAi(full(blocks)).ai, description), description);
    expect(added).toEqual({ blocks: 2, socials: 15 });
    expect(skipped).toEqual(["https://site1.example"]);
    expect(after.blocks.map((b) => (b.type === "link" ? b.title : b.type))).toEqual(["Shop", "Read"]);
  });

  it("adds nothing when the name or bio is refused", async () => {
    const { page } = await newPage();
    const draft = await draftPage(fakeAi({ ...full(links), bio: "unsafe-test" }).ai, description);
    await expect(applyDraft(db(), page.id, draft, description)).rejects.toMatchObject({ code: "content_blocked", message: TEXT_REFUSED });
    const after = await svc.getPageById(db(), page.id);
    expect(after.blocks).toEqual([]);
    expect(after.socials).toEqual([]);
    expect(after.displayName).toBe(page.displayName);
  });
});

describe("buildFromDescription", () => {
  it(`allows ${CAPS.aiBuildsPerUser} drafts per user per day`, async () => {
    const { userId, page } = await newPage();
    const { ai } = fakeAi({ socials: [], blocks: [{ type: "header", text: "Hi" }] });
    const e = { ...env, AI: ai as unknown as Ai } as Env;
    for (let i = 0; i < CAPS.aiBuildsPerUser; i++) await buildFromDescription(e, db(), userId, page.id, DESCRIPTION);
    await expect(buildFromDescription(e, db(), userId, page.id, DESCRIPTION)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("gives the user's draft back when the model fails", async () => {
    const { userId, page } = await newPage();
    const failing = { ...env, AI: fakeAi("nope").ai as unknown as Ai } as Env;
    for (let i = 0; i < CAPS.aiBuildsPerUser + 2; i++) {
      await expect(buildFromDescription(failing, db(), userId, page.id, DESCRIPTION)).rejects.toMatchObject({ code: "ai_failed" });
    }
    const working = { ...env, AI: fakeAi({ socials: [], blocks: [] }).ai as unknown as Ai } as Env;
    await expect(buildFromDescription(working, db(), userId, page.id, DESCRIPTION)).resolves.toBeTruthy();
  });

  it("explains when there is no AI binding or the description is too short", async () => {
    const { userId, page } = await newPage();
    await expect(buildFromDescription({ ...env, AI: undefined } as Env, db(), userId, page.id, DESCRIPTION)).rejects.toMatchObject({ code: "ai_unavailable" });
    await expect(buildFromDescription(env, db(), userId, page.id, "hi")).rejects.toThrow(/sentence or two/);
  });
});
