import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import { llmsTxt, publicProfile } from "../../src/worker/render/machine";
import * as svc from "../../src/worker/services/pages";
import { newRelease, pendingReminders, REMINDER_SAVED, remindMe, runDueReleases, setReleaseFetcher } from "../../src/worker/services/releases";
import { listSubscribers } from "../../src/worker/services/visitors";
import { call, makeUser, uniqueHandle } from "../helpers";
import { fakeMailer, liveEnv } from "../mail";
import { connect, text } from "../mcp/helpers";

const db = () => getDb(env.DB);
const ORIGIN = "https://stomp.test";
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const DEEZER_HIT = {
  data: [{ title: "Glass Garden", title_short: "Glass Garden", link: "https://www.deezer.com/track/42", artist: { name: "Maya" }, album: { cover_xl: "https://cdn.deezer.test/glass.jpg" } }],
};

/** Deezer finds the song; Apple and Spotify (no app in tests) don't. */
const deezerOnly: typeof fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("https://api.deezer.com/search")) return Response.json(DEEZER_HIT);
  if (url.startsWith("https://itunes.apple.com/search")) return Response.json({ results: [] });
  if (url.startsWith("https://cdn.deezer.test/")) return new Response(JPEG, { headers: { "content-type": "image/jpeg" } });
  return new Response("not found", { status: 404 });
};

afterEach(() => setReleaseFetcher(undefined));

async function pageWithRelease(releaseAt = inDays(3)) {
  const page = await svc.createPage(db(), await makeUser(), uniqueHandle("rel"));
  await svc.updateProfile(db(), page.id, { displayName: "Maya" });
  const input = { type: "music" as const, title: "Glass Garden", artist: "Maya", kind: "track" as const, releaseAt };
  const updated = await svc.addBlock(db(), page.id, { ...input, ...newRelease(input) });
  return { page: updated, block: updated.blocks[0] as Extract<svc.BlockView, { type: "music" }> };
}

/** Moves a release date into the past, as if release day had come. */
async function releaseNow(pageId: string, blockId: string) {
  const row = await env.DB.prepare("SELECT data_json FROM blocks WHERE id = ?").bind(blockId).first<{ data_json: string }>();
  const data = JSON.parse(row!.data_json);
  data.releaseAt = new Date(Date.now() - 60_000).toISOString();
  await env.DB.prepare("UPDATE blocks SET data_json = ? WHERE id = ? AND page_id = ?").bind(JSON.stringify(data), blockId, pageId).run();
}

describe("upcoming releases", () => {
  it("adds a release with no links yet, as long as its date is ahead", async () => {
    const { block } = await pageWithRelease();
    expect(block).toMatchObject({ type: "music", title: "Glass Garden", artist: "Maya", kind: "track", links: [], coverUrl: null, remindersSent: 0 });
    expect(block.releaseAt).not.toBeNull();

    const page = await svc.createPage(db(), await makeUser(), uniqueHandle("rel"));
    const past = { type: "music" as const, title: "Old", artist: "Maya", kind: "track" as const, releaseAt: inDays(-1) };
    await expect(svc.addBlock(db(), page.id, { ...past, ...newRelease(past) })).rejects.toThrow(/still ahead/);
  });

  it("needs a link once it's out, and keeps the artist editable", async () => {
    const { page, block } = await pageWithRelease();
    const renamed = await svc.updateBlock(db(), page.id, block.id, { artist: "Maya & Friends" });
    expect(renamed.blocks[0]).toMatchObject({ artist: "Maya & Friends" });
    await expect(svc.updateBlock(db(), page.id, block.id, { releaseAt: null })).rejects.toThrow(/at least one streaming link/);
    const withLink = await svc.updateBlock(db(), page.id, block.id, { links: [{ service: "spotify", url: "https://open.spotify.com/prerelease/abc" }] });
    expect(withLink.blocks[0]).toMatchObject({ links: [{ service: "spotify" }] });
    const normal = await svc.updateBlock(db(), page.id, block.id, { releaseAt: null });
    expect(normal.blocks[0]).toMatchObject({ releaseAt: null });
  });

  it("saves each address once, and only for releases still ahead", async () => {
    const { page, block } = await pageWithRelease();
    const { sent, mailer } = fakeMailer();
    await remindMe(liveEnv(mailer), page, block.id, " Fan@Example.com ", "web", ORIGIN);
    await remindMe(liveEnv(mailer), page, block.id, "fan@example.com", "mcp", ORIGIN);
    await remindMe(liveEnv(mailer), page, block.id, "other@example.com", "web", ORIGIN);
    expect(sent).toHaveLength(0);
    expect(await pendingReminders(db(), page.id)).toEqual({ ready: true, counts: { [block.id]: 2 } });

    await expect(remindMe(liveEnv(mailer), page, "nope", "fan@example.com", "web", ORIGIN)).rejects.toThrow(/isn't on this page/);
    await releaseNow(page.id, block.id);
    const later = await svc.getPageById(db(), page.id);
    await expect(remindMe(liveEnv(mailer), later, block.id, "late@example.com", "web", ORIGIN)).rejects.toThrow(/already out/);
  });

  it("can start a normal subscription at the same time (with its own confirmation)", async () => {
    const { page, block } = await pageWithRelease();
    const { sent, mailer } = fakeMailer();
    await remindMe(liveEnv(mailer), page, block.id, "fan@example.com", "web", ORIGIN, { alsoSubscribe: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("Confirm your subscription to Maya");
    expect((await listSubscribers(db(), page.id)).map((s) => s.email)).toEqual(["fan@example.com"]);
  });

  it("on release day, finds it on streaming services, emails everyone once and deletes their addresses", async () => {
    const { page, block } = await pageWithRelease();
    const { sent, mailer } = fakeMailer();
    for (const email of ["a@example.com", "b@example.com"]) await remindMe(liveEnv(mailer), page, block.id, email, "web", ORIGIN);

    // Not due yet: nothing happens to it (releases left due by other tests go out here).
    setReleaseFetcher(deezerOnly);
    await runDueReleases(liveEnv(mailer), ORIGIN);
    expect(await pendingReminders(db(), page.id)).toEqual({ ready: true, counts: { [block.id]: 2 } });
    sent.length = 0;

    await releaseNow(page.id, block.id);
    const run = await runDueReleases(liveEnv(mailer), ORIGIN);
    expect(run).toMatchObject({ sent: 2, matched: 1 });
    expect(sent.map((m) => m.to).sort()).toEqual(["a@example.com", "b@example.com"]);
    expect(sent[0]!.subject).toBe("Out now: Glass Garden by Maya");
    expect(sent[0]!.from).toEqual({ name: "stomp.to", email: "login@example.com" });
    expect(sent[0]!.text).toContain("Deezer: https://www.deezer.com/track/42");
    expect(sent[0]!.text).toContain(`${ORIGIN}/${page.handle}`);
    expect(sent[0]!.text).toContain("only email you'll get");

    const after = (await svc.getPageById(db(), page.id)).blocks[0];
    expect(after).toMatchObject({ links: [{ service: "deezer", url: "https://www.deezer.com/track/42" }], remindersSent: 2 });
    expect((after as { coverUrl: string | null }).coverUrl).toMatch(/^\/media\/covers\//);
    expect(await pendingReminders(db(), page.id)).toEqual({ ready: true, counts: {} });

    // Finished: the next run leaves it alone.
    expect((await runDueReleases(liveEnv(mailer), ORIGIN)).releases).toBe(0);
    expect(sent).toHaveLength(2);
  });

  it("still emails on release day when no service has it yet, and keeps looking", async () => {
    const { page, block } = await pageWithRelease();
    const { sent, mailer } = fakeMailer();
    await remindMe(liveEnv(mailer), page, block.id, "a@example.com", "web", ORIGIN);
    await releaseNow(page.id, block.id);
    setReleaseFetcher(async () => new Response("down", { status: 503 }));
    expect(await runDueReleases(liveEnv(mailer), ORIGIN)).toMatchObject({ sent: 1, matched: 0 });
    expect(sent[0]!.text).toContain(`Or open Maya's page: ${ORIGIN}/${page.handle}`);

    const hidden = await svc.updateBlock(db(), page.id, block.id, { visible: false, title: "Glass Garden" });
    expect(hidden.blocks[0]).toMatchObject({ visible: false, links: [] });

    setReleaseFetcher(deezerOnly);
    expect(await runDueReleases(liveEnv(mailer), ORIGIN)).toMatchObject({ sent: 0, matched: 1 });
    expect((await svc.getPageById(db(), page.id)).blocks[0]).toMatchObject({ links: [{ service: "deezer" }] });
  });
});

describe("upcoming releases for visitors", () => {
  const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148", "sec-fetch-site": "same-origin" };

  it("counts down on the page and takes reminders from the form", async () => {
    const { page, block } = await pageWithRelease();
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain("Remind me");
    expect(html).toContain("data-countdown");
    expect(html).toContain(`action="${ORIGIN}/${page.handle}/remind"`);
    expect(html).toContain("Also get updates from Maya");

    const res = await call(`/${page.handle}/remind`, {
      method: "POST",
      headers: { ...browser, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ block: block.id, email: "fan@example.com", website: "" }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(REMINDER_SAVED.replace("'", "&#39;").slice(0, 20));
    expect(await pendingReminders(db(), page.id)).toEqual({ ready: true, counts: { [block.id]: 1 } });
  });

  it("tells AI agents it's upcoming, and lets them ask for a reminder", async () => {
    const { page } = await pageWithRelease();
    const profile = publicProfile(page, ORIGIN);
    expect(profile.blocks[0]).toMatchObject({ type: "music", upcoming: true, title: "Glass Garden" });
    expect(profile.actions.remindMe).toBe(true);
    expect(llmsTxt(page, ORIGIN)).toContain("Upcoming song: Glass Garden by Maya, out");

    const client = await connect(`${ORIGIN}/${page.handle}/mcp`);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("remind_me");
    const out = text(await client.callTool({ name: "remind_me", arguments: { release: "Glass Garden by Maya", email: "fan@example.com" } }));
    expect(out).toContain("once, when Glass Garden is out");
    expect(await pendingReminders(db(), page.id)).toEqual({ ready: true, counts: { [page.blocks[0]!.id]: 1 } });
  });
});
