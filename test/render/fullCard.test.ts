import { jsx } from "hono/jsx";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ContactCard } from "../../src/shared/contact";
import { type Theme, THEME_PRESETS, withBackdrop, withHeaderImage } from "../../src/shared/themes";
import type { WeeklyTimes } from "../../src/shared/times";
import { cardCss } from "../../src/worker/render/css";
import { prettyHtml } from "../../src/worker/render/pretty";
import { ProfilePage } from "../../src/worker/render/profile";
import { renderWithHumanCheck } from "../../src/worker/render/turnstile";
import { setMediaBase } from "../../src/worker/services/media";
import type { BlockView, PageView } from "../../src/worker/services/pages";
import { type StoredSettings, toSettingsView } from "../../src/worker/services/settings";

/**
 * The Full card look of a contact card, its header merge, and Swap contacts on the page. Pages are built by hand and
 * rendered the way GET /:handle renders them (test/render/existingPages.test.ts does the same for pages without them).
 */

const NOW = Date.UTC(2026, 10, 30, 15, 0, 0);
const HANDLE = "anaruiz";

beforeAll(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  setMediaBase({ DEV_MODE: "1" });
});
afterAll(() => {
  vi.useRealTimers();
});

function render(page: PageView): string {
  const node = jsx(ProfilePage, { page, origin: "https://stomp.to", preview: false, visitorCountry: "US", visitor: { country: "US", device: "ios", languages: ["en-US"] } });
  return prettyHtml("<!doctype html>" + renderWithHumanCheck(null, node));
}

const always = (id: string) => ({ id, visible: true, startsAt: null, endsAt: null, spotlight: false, animation: null });
const link = (id: string, title: string, url: string): BlockView => ({ ...always(id), type: "link", title, url, imageUrl: null, layout: "button", locked: false, rules: [] });

const FULL: Partial<ContactCard> = {
  name: "Ana Ruiz",
  phone: "+14075550100",
  email: "ana@acme.example",
  company: "Acme Co",
  jobTitle: "Sales Director",
  website: "https://acme.example/",
  address: "Orlando, FL",
};

type Look = { layout?: "button" | "card"; swap?: boolean; logoUrl?: string | null; photoUrl?: string | null; startsAt?: string };
const contact = (id: string, card: Partial<ContactCard>, look: Look = {}): BlockView =>
  ({
    ...always(id),
    ...(look.startsAt && { startsAt: look.startsAt }),
    type: "contact",
    card: { name: "Ana Ruiz", phone: null, email: null, company: "", jobTitle: "", website: null, address: "", times: null, ...card },
    photoUrl: look.photoUrl ?? null,
    layout: look.layout ?? "button",
    swap: look.swap ?? false,
    logoUrl: look.logoUrl ?? null,
  }) as BlockView;

function page(overrides: Partial<PageView> & { stored?: StoredSettings } = {}): PageView {
  const { stored, ...rest } = overrides;
  return {
    id: "page-card",
    handle: HANDLE,
    displayName: "Ana's Studio",
    bio: "Brand designer in Orlando.",
    avatarUrl: "/media/avatars/page-card/ana.webp",
    theme: THEME_PRESETS.clean,
    showBadge: true,
    allowSubscribe: false,
    allowMessages: false,
    socials: [{ id: "s-ig", platform: "instagram", url: "https://www.instagram.com/anaruiz" }],
    blocks: [],
    settings: toSettingsView(stored ?? {}),
    updatedAt: Date.UTC(2026, 10, 1, 12, 0, 0),
    ...rest,
  };
}

const header = (t: Theme, h: Partial<NonNullable<Theme["header"]>>): Theme => ({ ...t, header: { layout: "classic", shape: "circle", ...h } });
const count = (html: string, re: RegExp) => [...html.matchAll(re)].length;
const styles = (html: string) => [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
const verified: StoredSettings = { verified: { kind: "website", url: "https://acme.example", at: Date.UTC(2026, 9, 1) } };

describe("the Full card", () => {
  it("shows every way to reach the owner, and a role line from the job title and company", () => {
    const html = render(page({ blocks: [link("l-1", "Portfolio", "https://anaruiz.design"), contact("c-1", FULL, { layout: "card" })] }));
    expect(html).toMatch(/<li class="contact ccard">/);
    expect(html).toContain("Sales Director · Acme Co");
    expect(html).toContain("(407) 555-0100");
    expect(html).toContain('href="tel:+14075550100"');
    expect(html).toContain('href="sms:+14075550100"');
    expect(html).toContain('href="mailto:ana@acme.example"');
    expect(html).toContain('href="https://acme.example/"');
    expect(html).toContain(">acme.example<");
    expect(html).toContain('href="https://www.google.com/maps/search/?api=1&amp;query=Orlando%2C%20FL"');
    expect(html).toContain('class="ccard-head"');
    expect(html).toContain('class="ccard-rows"');
    expect(html).toContain('class="ccard-actions"');
  });

  it("leaves out rows for details the card doesn't have", () => {
    const html = render(page({ blocks: [link("l-1", "Portfolio", "https://anaruiz.design"), contact("c-1", { email: "ana@acme.example" }, { layout: "card" })] }));
    expect(html).toContain('href="mailto:ana@acme.example"');
    expect(html).not.toContain("tel:");
    expect(html).not.toContain("google.com/maps");
    expect(html).not.toContain('class="ccard-role"');
  });

  it("keeps Save contact as it was (the contact file, its click count and the in-app sheet), with the logo when set", () => {
    const html = render(page({ blocks: [link("l-1", "Portfolio", "https://anaruiz.design"), contact("c-1", FULL, { layout: "card", logoUrl: "/media/thumbs/page-card/logo.png" })] }));
    expect(html).toMatch(/<img class="ccard-logo" src="\/media\/thumbs\/page-card\/logo\.png"/);
    expect(html).toMatch(new RegExp(`<a class="csave" href="/${HANDLE}/contact\\.vcf" data-b="c-1" data-contact="true">`));
    expect(html).toContain('id="contact-sheet"');
    expect(render(page({ blocks: [contact("c-1", FULL, { layout: "card" })] }))).not.toContain('<img class="ccard-logo"');
  });

  it("shows weekly times inside the card, with the address once", () => {
    const times: WeeklyTimes = { title: "Opening hours", timeZone: "America/New_York", entries: [{ day: 1, start: "09:00", end: "17:00" }] };
    const html = render(page({ blocks: [link("l-1", "Menu", "https://acme.example/menu"), contact("c-1", { ...FULL, times }, { layout: "card" })] }));
    const card = html.slice(html.indexOf('class="contact ccard"'), html.indexOf('class="ccard-actions"'));
    expect(card).toContain("Opening hours");
    expect(card).toContain("Monday");
    expect(count(card, />Orlando, FL</g)).toBe(1);
  });

  it("adds the card's CSS only to pages that have a Full card or swap", () => {
    expect(styles(render(page({ blocks: [contact("c-1", FULL, { layout: "card" })] })))).toContain(".ccard");
    expect(styles(render(page({ blocks: [contact("c-1", FULL, { swap: true })] })))).toContain(".swapask");
    const plain = render(page({ blocks: [contact("c-1", FULL)] }));
    expect(plain).not.toMatch(/ccard|swapask/);
    // A hidden Full card doesn't bring its CSS either.
    const hidden = { ...contact("c-1", FULL, { layout: "card" }), visible: false } as BlockView;
    expect(render(page({ blocks: [hidden, link("l-1", "Portfolio", "https://anaruiz.design")] }))).not.toMatch(/ccard|swapask/);
  });
});

describe("a Full card first on the page takes the header's place", () => {
  const merged = (overrides: Partial<PageView> & { stored?: StoredSettings } = {}) =>
    render(page({ blocks: [contact("c-1", FULL, { layout: "card" }), link("l-1", "Portfolio", "https://anaruiz.design")], stored: verified, ...overrides }));

  it("puts the card's name in the page's only heading, with the verified check, and no second photo", () => {
    const html = merged();
    expect(count(html, /<h1[\s>]/g)).toBe(1);
    expect(html).toMatch(/<h1 class="ccard-name">\s*Ana Ruiz\s*<button class="vcheck"/);
    expect(html).toContain('id="verified"');
    expect(html).not.toContain('class="avatar');
    expect(html).not.toContain("Ana's Studio</h1>");
    // The header's photo comes along on the card when the card has none of its own.
    expect(html).toMatch(/<img class="ccard-photo" src="\/media\/avatars\/page-card\/ana\.webp"/);
  });

  it("shows the card's own photo when it has one", () => {
    expect(merged({ blocks: [contact("c-1", FULL, { layout: "card", photoUrl: "/media/thumbs/page-card/card.jpg" })] })).toMatch(/<img class="ccard-photo" src="\/media\/thumbs\/page-card\/card\.jpg"/);
  });

  it("keeps the bio and social icons, after the card", () => {
    const html = merged();
    const at = (s: string) => html.indexOf(s);
    expect(at('class="contact ccard lead"')).toBeGreaterThan(-1);
    expect(at('class="contact ccard lead"')).toBeLessThan(at('<p class="bio">'));
    expect(at('<p class="bio">')).toBeLessThan(at('<ul class="socials">'));
    expect(at('<ul class="socials">')).toBeLessThan(at('<ul class="blocks">'));
    // The card isn't drawn a second time in the list.
    expect(count(html, /class="contact ccard/g)).toBe(1);
    expect(html).toContain("Portfolio");
  });

  it("works with nothing else on the page", () => {
    const html = render(page({ blocks: [contact("c-1", FULL, { layout: "card" })] }));
    expect(count(html, /<h1[\s>]/g)).toBe(1);
    expect(html).not.toContain('<ul class="blocks">');
  });

  const normalHeader = (html: string) => {
    expect(html).toMatch(/class="avatar/);
    expect(count(html, /<h1[\s>]/g)).toBe(1);
    expect(html).not.toContain('<h1 class="ccard-name"');
    expect(html).not.toContain("ccard lead");
  };

  it("leaves the header alone with the hero layout", () => {
    const html = merged({ theme: header(THEME_PRESETS.ocean, { layout: "hero" }) });
    expect(html).toContain('class="hero-img"');
    expect(html).toContain('<li class="contact ccard">');
    expect(count(html, /<h1[\s>]/g)).toBe(1);
    expect(html).toMatch(/<h1>\s*Ana&#39;s Studio/);
  });

  it("leaves the header alone with the banner layout", () => {
    normalHeader(merged({ theme: header(THEME_PRESETS.forest, { layout: "banner", coverKey: "covers/page-card/cover.webp" }) }));
  });

  it("leaves the header alone with a logo instead of the name", () => {
    const html = merged({ theme: withHeaderImage(THEME_PRESETS.slate, "logoKey", "covers/page-card/logo.png", { w: 600, h: 200 }) });
    expect(html).toContain('<h1 class="has-logo">');
    expect(html).toContain('<li class="contact ccard">');
  });

  it("leaves the header alone with a video profile photo", () => {
    normalHeader(merged({ theme: header(THEME_PRESETS.lavender, { videoKey: "motion/page-card/me.mp4" }) }));
  });

  it("leaves the header alone when the card isn't first", () => {
    const html = render(page({ blocks: [link("l-1", "Portfolio", "https://anaruiz.design"), contact("c-1", FULL, { layout: "card" })], stored: verified }));
    normalHeader(html);
    expect(html).toContain('<li class="contact ccard">');
    // A spotlight link goes first, so the card isn't first either.
    normalHeader(render(page({ blocks: [contact("c-1", FULL, { layout: "card" }), { ...link("l-1", "New", "https://anaruiz.design"), spotlight: true } as BlockView] })));
  });

  it("leaves the header alone when the card is scheduled and not showing yet", () => {
    const html = render(page({ blocks: [contact("c-1", FULL, { layout: "card", startsAt: "2026-12-05T14:00:00.000Z" }), link("l-1", "Portfolio", "https://anaruiz.design")] }));
    normalHeader(html);
    expect(html).not.toContain("ccard");
  });

  it("leaves a Button look card where it is", () => {
    normalHeader(render(page({ blocks: [contact("c-1", FULL), link("l-1", "Portfolio", "https://anaruiz.design")] })));
  });
});

describe("Swap contacts on the page", () => {
  it("adds Swap contacts beside Save contact in the Full card, with the prompt", () => {
    const html = render(page({ blocks: [link("l-1", "Portfolio", "https://anaruiz.design"), contact("c-1", FULL, { layout: "card", swap: true })] }));
    const actions = html.slice(html.indexOf('class="ccard-actions"'));
    expect(actions).toMatch(new RegExp(`<a class="swap" href="/${HANDLE}/swap">`));
    expect(html).toMatch(/<dialog class="swapask[^"]*"/);
    expect(html).toContain("Swap contacts with Ana?");
    expect(html).toMatch(new RegExp(`<dialog class="swapask[\\s\\S]*href="/${HANDLE}/swap"[\\s\\S]*Not now[\\s\\S]*</dialog>`));
  });

  it("adds it to the Button look too, keeping Save contact as it was", () => {
    const html = render(page({ blocks: [contact("c-1", FULL, { swap: true })] }));
    expect(html).toMatch(new RegExp(`<a class="link" href="/${HANDLE}/contact\\.vcf" data-b="c-1" data-contact="true">`));
    expect(html).toMatch(new RegExp(`<a class="link swap" href="/${HANDLE}/swap">`));
    expect(html).toMatch(/<dialog class="swapask/);
  });

  it("asks once the visitor comes back from saving the contact, and not in Instagram's or TikTok's browser", () => {
    const html = render(page({ blocks: [contact("c-1", FULL, { swap: true })] }));
    const scripts = [...html.matchAll(/<script(?![^>]*(?:src=|ld\+json))[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
    expect(scripts).toContain("dialog.swapask");
    expect(scripts).toContain("a[data-contact]");
    expect(scripts).toContain("visibilitychange");
    expect(scripts).toContain("sessionStorage");
    expect(scripts).toContain("Instagram");
    expect(scripts).not.toContain(":///");
  });

  it("shows neither the button, the prompt nor its script with swap off", () => {
    for (const look of [{ layout: "card" as const }, {}]) {
      const html = render(page({ blocks: [contact("c-1", FULL, look)] }));
      expect(html).not.toContain(`/${HANDLE}/swap`);
      expect(html).not.toMatch(/<dialog class="swapask/);
      expect(html).not.toContain("Swap contacts");
    }
  });
});

describe("the card's CSS", () => {
  const themes: [string, Theme][] = [
    ["clean", THEME_PRESETS.clean],
    ["paper (outline)", THEME_PRESETS.paper],
    ["midnight (glass)", THEME_PRESETS.midnight],
    ["monochrome (hard shadow)", THEME_PRESETS.monochrome],
    ["photo background", withBackdrop(THEME_PRESETS.noir, { kind: "image", imageKey: "covers/page-card/bg.jpg" })],
  ];

  it("gives the logo a fixed box, so the name doesn't move when it loads", () => {
    const css = cardCss(THEME_PRESETS.clean);
    const logo = css.match(/\.ccard-logo\{[^}]*\}/)?.[0] ?? "";
    expect(logo).toMatch(/width:\d+px/);
    expect(logo).toMatch(/height:\d+px/);
    expect(logo).toContain("object-fit:contain");
  });

  it("only adds rules for its own class names", () => {
    for (const [name, theme] of themes) {
      const selectors = cardCss(theme)
        .replace(/@media[^{]*\{/g, "")
        .match(/(^|\})\s*[^{}@]+\{/g)!
        .map((s) => s.replace(/^\}?\s*/, "").replace(/\{$/, ""));
      for (const sel of selectors) for (const part of sel.split(",")) expect(part, `${name}: ${part}`).toMatch(/\.(ccard|csave|swap|swapask)/);
    }
  });
});
