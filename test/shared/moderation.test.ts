import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { validateHandle } from "../../src/shared/handles";
import { blockedTextReason, CORE_RULES, isReservedHandle, moderationRules, setModerationRules } from "../../src/shared/moderation";
import { createApp } from "../../src/worker/app";
import wranglerConfig from "../../wrangler.jsonc?raw";
import { TEST_RULES } from "../fixtures/moderation";

/** The top-level files and folders in public/, which Cloudflare serves as they are. */
const PUBLIC_FILES = Object.keys(import.meta.glob("../../public/*")).map((p) => p.replace("../../public/", ""));
const PUBLIC_FOLDERS = [...new Set(Object.keys(import.meta.glob("../../public/*/**")).map((p) => p.split("/")[3]!))];
/** The paths the Worker leaves to the static files: the "!/…" entries of assets.run_worker_first. */
const SKIPS_WORKER = new Set([...wranglerConfig.matchAll(/"!\/([^"*]+?)(\/\*)?"/g)].map((m) => m[1]!));

const looksLikeHandle = (s: string) => /^[a-z0-9][a-z0-9._]{1,28}[a-z0-9]$/.test(s) && !s.includes("..");

// The core's own rules, plus the made-up words test/setup.ts installs. A site's rules are tested with the site.
afterEach(() => setModerationRules(TEST_RULES));

describe("protected handles", () => {
  it("reserves every top-level route of the core, so no page can shadow one", () => {
    const segments = new Set(
      createApp()
        .routes.map((r) => r.path.split("/")[1] ?? "")
        .filter((s) => s && !s.startsWith(":") && s !== "*"),
    );
    // Includes routes added later: a new route that could be a handle makes this test fail until it's reserved.
    for (const s of segments) if (looksLikeHandle(s)) expect(validateHandle(s), `/${s} must be reserved`).toMatchObject({ ok: false });
    expect(segments.size).toBeGreaterThan(10);
  });

  it("serves every file in public/ before the Worker, and reserves the names a page could take", () => {
    // A file the Worker answers first is a 404 in production (favicon.ico was, until icons came in).
    expect(PUBLIC_FILES).toEqual(expect.arrayContaining(["favicon.ico", "favicon.svg", "icon-48.png", "icon-192.png", "icon-512.png", "site.webmanifest"]));
    for (const name of [...PUBLIC_FILES, ...PUBLIC_FOLDERS]) {
      expect(SKIPS_WORKER.has(name), `run_worker_first must skip /${name}`).toBe(true);
      if (looksLikeHandle(name)) expect(validateHandle(name), `/${name} must be reserved`).toMatchObject({ ok: false });
    }
  });

  it.each(["stripe", "purchases", "d"])("reserves the store's address /%s", (h) => {
    expect(isReservedHandle(h)).toBe(true);
    expect(validateHandle(h).ok).toBe(false);
  });

  it.each(["login", "admin", "administrator", "support", "settings", "api", "mcp", "edit"])("reserves %s", (h) => expect(validateHandle(h).ok).toBe(false));

  // A site's own pages (its links option points at some) can't be taken by a page first, on any copy of the core.
  it.each(["terms", "privacy", "guidelines", "guides", "help", "features", "pricing", "legal", "about", "support", "docs", "security", "status", "blog", "changelog", "faq"])(
    "reserves the legal or help word %s",
    (h) => expect(isReservedHandle(h)).toBe(true),
  );

  it.each(["support.team", "admin_1", "official.jane", "verified.bob"])("blocks %s, which looks official", (h) =>
    expect(validateHandle(h)).toMatchObject({ ok: false, reason: expect.stringMatching(/official/) }),
  );

  it.each(["fuckyou", "big_slut"])("blocks the vulgar handle %s", (h) => expect(validateHandle(h)).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't allowed/) }));

  it.each(["supporter", "adminton", "teamwork.studio", "dickens.fan", "jane.doe", "raccoon.art", "spicy.kitchen"])("allows the ordinary handle %s", (h) =>
    expect(validateHandle(h).ok).toBe(true),
  );
});

describe("a site's rules", () => {
  it("add to the core's, and setting none goes back to the core's alone", () => {
    expect(validateHandle("acme").ok).toBe(true);
    setModerationRules({ reservedHandles: ["acme"], officialHandles: [/^acme/], handleWords: ["grumpy"] });
    expect(validateHandle("acme")).toMatchObject({ ok: false, reason: "That handle is reserved." });
    expect(validateHandle("acme.help")).toMatchObject({ ok: false, reason: expect.stringMatching(/official/) });
    expect(validateHandle("grumpy.cat").ok).toBe(false);
    expect(validateHandle("login").ok).toBe(false);
    expect(validateHandle("admin_1").ok).toBe(false);
    expect(moderationRules().reservedHandles).toEqual(expect.arrayContaining(CORE_RULES.reservedHandles));
    setModerationRules();
    expect(validateHandle("acme").ok).toBe(true);
    expect(moderationRules().reservedHandles).toEqual(CORE_RULES.reservedHandles);
  });

  it("check page text for whole words with letter swaps, phrases with or without spaces, and words as typed", () => {
    expect(blockedTextReason("A rotten apple")).toBeNull();
    setModerationRules({ words: ["rotten"], phrases: ["badslogan"], exactWords: ["zzz"] });
    for (const t of ["A rotten apple", "A R0TT3N apple", "bad slogan!", "b a d s l o g a n", "zzz club"]) expect(blockedTextReason(t), t).toMatch(/Community Guidelines/);
    for (const t of ["Rottenberg bakery", "zz top", "Sleepy zzzz", ""]) expect(blockedTextReason(t), t).toBeNull();
    // Page-text words are off limits in handles too.
    expect(validateHandle("rotten.apple").ok).toBe(false);
    expect(validateHandle("zzz.club").ok).toBe(false);
  });

  it("belong to the app built with them: two apps in one isolate keep their own, and building one changes nothing else", async () => {
    const acme = createApp({ moderation: { rules: { reservedHandles: ["acmeco"] } } });
    const plain = createApp();
    // Built, but outside its requests the default rules still apply.
    expect(validateHandle("acmeco").ok).toBe(true);
    const title = async (app: ReturnType<typeof createApp>) => /<title>([^<]*)<\/title>/.exec(await (await app.request("https://links.example/acmeco", {}, env)).text())?.[1];
    expect(await title(acme)).toBe("Page not found | stomp.to");
    expect(await title(plain)).toBe("links.example/acmeco is available");
    expect(await title(acme)).toBe("Page not found | stomp.to");
    expect(validateHandle("acmeco").ok).toBe(true);
  });

  it("the core alone keeps no word list for page text (the AI check reads it)", () => {
    setModerationRules();
    expect(CORE_RULES.words).toEqual([]);
    expect(blockedTextReason("Anything at all")).toBeNull();
  });
});
