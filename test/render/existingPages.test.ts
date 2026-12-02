import { jsx } from "hono/jsx";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ContactCard } from "../../src/shared/contact";
import { type Theme, THEME_PRESETS, withBackdrop, withHeaderImage } from "../../src/shared/themes";
import { renderDocument } from "../../src/worker/render/chrome";
import { ProfilePage } from "../../src/worker/render/profile";
import { setMediaBase } from "../../src/worker/services/media";
import type { BlockView, PageView } from "../../src/worker/services/pages";
import { type StoredSettings, toSettingsView } from "../../src/worker/services/settings";

/**
 * The golden render of existing pages. Every page here is built by hand with fixed ids, links and dates, and rendered
 * the way routes/public.tsx renders a profile (the same wrapper, its CSS inline, through prettyHtml). The snapshots
 * were taken from main before the digital business card work (d97a902) and are never updated: new card features must
 * leave every page that doesn't use them byte-identical. If one of these fails, the change altered how existing pages
 * look. Fix the change, not the snapshot.
 */

/** The moment every page is rendered at, so dates that depend on "now" (next weekly times, countdowns) never move. */
const NOW = Date.UTC(2026, 10, 30, 15, 0, 0);
const ORIGIN = "https://stomp.to";
const HANDLE = "anaruiz";

beforeAll(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  setMediaBase({ DEV_MODE: "1" });
});
afterAll(() => {
  vi.useRealTimers();
});

/**
 * Renders a page exactly as GET /:handle does (routes/respond.tsx `html`) on the core alone (no site options, so no
 * feeds in the <head>), with Turnstile off unless a key is given. The snapshots were taken with the hosted site's
 * changelog feed in the <head>; that one line per page is the only thing taken out of them since.
 */
function render(page: PageView, siteKey: string | null = null): string {
  const node = jsx(ProfilePage, { page, origin: ORIGIN, preview: false, visitorCountry: "US", visitor: { country: "US", device: "ios", languages: ["en-US", "en"] } });
  return renderDocument({}, siteKey, node);
}

const always = (id: string) => ({ id, visible: true, startsAt: null, endsAt: null, spotlight: false, animation: null });

const link = (id: string, title: string, url: string, imageUrl: string | null = null): BlockView => ({ ...always(id), type: "link", title, url, imageUrl, layout: "button", locked: false, rules: [] });

/**
 * A contact card as existing pages have it: the Save contact button. layout, swap and logoUrl are the values pages
 * saved before the Full card existed read back as (the Button look, no swap, no logo); before those fields existed
 * the page ignored them.
 */
const contact = (id: string, card: Partial<ContactCard>, photoUrl: string | null = null, schedule: { startsAt?: string; endsAt?: string } = {}): BlockView =>
  ({
    ...always(id),
    ...schedule,
    type: "contact",
    card: { name: "Ana Ruiz", phone: null, email: null, company: "", jobTitle: "", website: null, address: "", times: null, ...card },
    photoUrl,
    layout: "button",
    swap: false,
    logoUrl: null,
  }) as BlockView;

function page(overrides: Partial<PageView> & { stored?: StoredSettings } = {}): PageView {
  const { stored, ...rest } = overrides;
  return {
    id: "page-golden",
    handle: HANDLE,
    displayName: "Ana Ruiz",
    bio: "Brand designer in Orlando. Coffee first, then logos.",
    avatarUrl: "/media/avatars/page-golden/ana.webp",
    theme: THEME_PRESETS.clean,
    showBadge: true,
    allowSubscribe: false,
    allowMessages: false,
    socials: [
      { id: "s-ig", platform: "instagram", url: "https://www.instagram.com/anaruiz" },
      { id: "s-yt", platform: "youtube", url: "https://www.youtube.com/@anaruiz" },
    ],
    blocks: [],
    settings: toSettingsView(stored ?? {}),
    updatedAt: Date.UTC(2026, 10, 1, 12, 0, 0),
    ...rest,
  };
}

/** Every block type at its defaults, in one page. */
const EVERY_BLOCK: BlockView[] = [
  link("b-link", "My portfolio", "https://anaruiz.design/work"),
  { ...always("b-header"), type: "header", text: "Latest" },
  { ...always("b-yt"), type: "embed", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
  { ...always("b-spotify"), type: "embed", url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC" },
  {
    ...always("b-music"),
    type: "music",
    kind: "track",
    title: "Golden Hour",
    artist: "Ana Ruiz",
    coverUrl: "/media/covers/page-golden/golden-hour.webp",
    links: [
      { service: "spotify", url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC" },
      { service: "appleMusic", url: "https://music.apple.com/us/album/golden-hour/1234567890?i=1234567891" },
    ],
    releaseAt: null,
    remindersSent: 0,
  },
  {
    ...always("b-music-one"),
    type: "music",
    kind: "album",
    title: "Blue Season",
    artist: "Ana Ruiz",
    coverUrl: null,
    links: [{ service: "spotify", url: "https://open.spotify.com/album/1DFixLWuPkv3KT3TnV35m3" }],
    releaseAt: null,
    remindersSent: 0,
  },
  {
    ...always("b-app"),
    type: "app",
    title: "Sketchbook",
    iconUrl: "/media/covers/page-golden/sketchbook.png",
    appStore: "https://apps.apple.com/us/app/id1234567890",
    googlePlay: "https://play.google.com/store/apps/details?id=com.example.sketchbook",
  },
  {
    ...always("b-posts"),
    type: "posts",
    title: "",
    urls: ["https://www.instagram.com/p/C0abcdEFGhi/", "https://www.tiktok.com/@anaruiz/video/7301234567890123456"],
    layout: "carousel",
    thumbs: [null, null],
  },
  {
    ...always("b-grid"),
    type: "posts",
    title: "On Instagram",
    urls: ["https://www.instagram.com/p/C0abcdEFGhi/", "https://www.instagram.com/reel/C1abcdEFGhi/", "https://www.tiktok.com/@anaruiz/video/7301234567890123456"],
    layout: "grid",
    thumbs: ["/media/thumbs/page-golden/post-1.webp", null, null],
  },
  {
    ...always("b-faq"),
    type: "faq",
    title: "",
    items: [
      { q: "Do you take new clients?", a: "Yes, from January. Send me a message." },
      { q: "Where are you based?", a: "Orlando, Florida." },
    ],
  },
  {
    ...always("b-gallery"),
    type: "gallery",
    title: "",
    images: [
      { id: "g1.webp", url: "/media/gallery/page-golden/g1.webp", alt: "A logo sketch", w: 1200, h: 1500 },
      { id: "g2.webp", url: "/media/gallery/page-golden/g2.webp", alt: "", w: 1200, h: 1500 },
    ],
  },
  {
    ...always("b-gallery-one"),
    type: "gallery",
    title: "Studio",
    images: [{ id: "g3.webp", url: "/media/gallery/page-golden/g3.webp", alt: "The studio", w: 1600, h: 900 }],
  },
  {
    ...always("b-book"),
    type: "book",
    title: "Logo Design Love",
    author: "David Airey",
    isbn: "9780321985200",
    coverUrl: "/media/covers/page-golden/book.jpg",
    stores: [
      { store: "amazon", url: "https://www.amazon.com/dp/0321985206" },
      { store: "bookshop", url: "https://bookshop.org/a/0/9780321985200" },
      { store: "library", url: "https://www.worldcat.org/isbn/9780321985200" },
    ],
  },
  {
    ...always("b-feed"),
    type: "feed",
    kind: "rss",
    source: "https://anaruiz.design/feed.xml",
    name: "Ana's notes",
    title: "",
    count: 3,
    items: [
      { title: "Why your logo needs a small version", url: "https://anaruiz.design/notes/small-logos", date: Date.UTC(2026, 10, 20), imageUrl: "/media/thumbs/page-golden/note-1.webp", videoId: null },
      { title: "Picking two fonts", url: "https://anaruiz.design/notes/two-fonts", date: Date.UTC(2026, 10, 2), imageUrl: null, videoId: null },
      { title: "A brand in a week", url: "https://anaruiz.design/notes/a-week", date: null, imageUrl: null, videoId: null },
    ],
    checkedAt: Date.UTC(2026, 10, 30, 14, 0, 0),
    failing: false,
    channel: false,
    hideShorts: false,
  },
  {
    ...always("b-ytfeed"),
    type: "feed",
    kind: "youtube",
    source: "https://www.youtube.com/@anaruiz",
    name: "Ana Ruiz",
    title: "Videos",
    count: 3,
    items: [
      { title: "Logo speedrun", url: "https://www.youtube.com/watch?v=abcdefghijk", date: Date.UTC(2026, 10, 25), imageUrl: null, videoId: "abcdefghijk" },
      { title: "Studio tour", url: "https://www.youtube.com/watch?v=bcdefghijkl", date: Date.UTC(2026, 10, 18), imageUrl: null, videoId: "bcdefghijkl" },
    ],
    checkedAt: Date.UTC(2026, 10, 30, 14, 0, 0),
    failing: false,
    channel: true,
    hideShorts: false,
  },
  {
    ...always("b-shop"),
    type: "shop",
    title: "",
    store: "https://shop.anaruiz.design",
    name: "Ana's shop",
    layout: "grid",
    picks: [],
    items: [
      { handle: "sticker-pack", title: "Sticker pack", url: "https://shop.anaruiz.design/products/sticker-pack", price: "$8.00", compareAt: null, soldOut: false, imageUrl: "/media/thumbs/page-golden/shop-1.webp" },
      { handle: "print", title: "Risograph print", url: "https://shop.anaruiz.design/products/print", price: "$24.00", compareAt: "$30.00", soldOut: true, imageUrl: null },
    ],
    failing: false,
  },
  contact("b-contact", { email: "ana@anaruiz.design", website: `https://stomp.to/${HANDLE}` }),
  {
    ...always("b-product"),
    type: "product",
    images: [{ id: "p1.webp", url: "/media/gallery/page-golden/p1.webp", alt: "The guide's cover", w: 800, h: 800 }],
    kind: "download",
    title: "Brand starter guide",
    description: "Twelve pages on picking colors and fonts.",
    slug: "brand-starter-guide",
    currency: "usd",
    priceCents: 1200,
    price: "$12.00",
    pwyw: null,
    suggested: [],
    compareAtCents: null,
    compareAt: null,
    files: [{ id: "f1", name: "guide.pdf", size: 120000, type: "application/pdf" }],
    quantity: null,
    sold: null,
    soldOut: false,
    bumpBlockId: null,
    question: null,
    serviceNote: null,
    shippingCents: null,
    shipping: null,
    ready: true,
    takenDown: false,
  },
];

/** A short page for the theme and header fixtures: links, a section, a FAQ, and (unless left out) a contact card. */
const SHORT: BlockView[] = [
  link("b-1", "Book a call", "https://cal.com/anaruiz"),
  { ...always("b-2"), type: "header", text: "Work" },
  link("b-3", "Case study: Northwind", "https://anaruiz.design/northwind", "/media/thumbs/page-golden/northwind.webp"),
  contact("b-4", { email: "ana@anaruiz.design", phone: "+14075550100" }),
];

const theme = (t: Theme, header?: Partial<NonNullable<Theme["header"]>>): Theme => (header ? { ...t, header: { layout: "classic", shape: "circle", ...header } } : t);

const FIXTURES: Record<string, { page: PageView; siteKey?: string }> = {
  "every-block": { page: page({ blocks: EVERY_BLOCK, allowSubscribe: true, allowMessages: true }) },

  // The contact card in each shape it can have today, first on the page under the classic header.
  "contact-phone-only": { page: page({ blocks: [contact("c-1", { phone: "+14075550100" }), link("c-2", "Portfolio", "https://anaruiz.design")] }) },
  "contact-email-website-verified": {
    page: page({
      blocks: [contact("c-1", { email: "ana@acme.example", website: "https://acme.example", company: "Acme Co", jobTitle: "Sales Director" }), link("c-2", "Portfolio", "https://anaruiz.design")],
      stored: { verified: { kind: "website", url: "https://acme.example", at: Date.UTC(2026, 9, 1) } },
    }),
  },
  "contact-address-times": {
    page: page({
      displayName: "Cedar Hill Church",
      bio: "A church family in Columbus, Ohio.",
      blocks: [
        contact("c-1", {
          name: "Cedar Hill Church",
          phone: "+16145550142",
          address: "Cedar Hill Rd, Columbus, OH",
          times: {
            title: "Service times",
            timeZone: "America/New_York",
            entries: [
              { day: 0, start: "09:00", label: "Traditional" },
              { day: 0, start: "11:00", end: "12:15", label: "Contemporary" },
              { day: 3, start: "18:30", label: "Youth" },
            ],
          },
        }),
        link("c-2", "Give", "https://give.tithe.ly/"),
      ],
    }),
  },
  "contact-photo": {
    page: page({
      blocks: [
        contact("c-1", { phone: "+14075550100", email: "ana@acme.example", company: "Acme Co", jobTitle: "Sales Director", website: "https://acme.example", address: "Orlando, FL" }, "/media/thumbs/page-golden/contact.jpg"),
      ],
    }),
  },
  // Scheduled for later: not live, so the page shows no card.
  "contact-scheduled-later": {
    page: page({
      blocks: [contact("c-1", { email: "ana@acme.example" }, null, { startsAt: "2026-12-05T14:00:00.000Z" }), { ...always("c-2"), spotlight: true, type: "link", title: "Spotlight", url: "https://anaruiz.design", imageUrl: null, layout: "button", locked: false, rules: [] }],
    }),
  },

  // One theme from each family in the theme browser.
  "theme-minimal-paper": { page: page({ theme: THEME_PRESETS.paper, blocks: SHORT }) },
  "theme-bold-sunset": { page: page({ theme: THEME_PRESETS.sunset, blocks: SHORT }) },
  "theme-soft-peach": { page: page({ theme: THEME_PRESETS.peach, blocks: SHORT }) },
  "theme-dark-midnight": { page: page({ theme: THEME_PRESETS.midnight, blocks: SHORT }) },
  "theme-seasonal-harvest": { page: page({ theme: THEME_PRESETS.harvest, blocks: SHORT }) },
  "theme-backdrop-photo": { page: page({ theme: withBackdrop(THEME_PRESETS.noir, { kind: "image", imageKey: "covers/page-golden/backdrop.jpg" }), blocks: SHORT }) },

  // Header layouts, and the header extras that keep the header as it is (a logo, a video photo).
  "header-classic-rounded": { page: page({ theme: theme(THEME_PRESETS.clean, { shape: "rounded" }), blocks: SHORT }) },
  "header-hero": { page: page({ theme: theme(THEME_PRESETS.ocean, { layout: "hero" }), blocks: [contact("h-1", { phone: "+14075550100" }), ...SHORT.slice(0, 3)] }) },
  "header-banner": { page: page({ theme: theme(THEME_PRESETS.forest, { layout: "banner", shape: "arch", coverKey: "covers/page-golden/cover.webp" }), blocks: [contact("h-1", { phone: "+14075550100" }), ...SHORT.slice(0, 3)] }) },
  "header-logo": {
    page: page({
      theme: withHeaderImage(THEME_PRESETS.slate, "logoKey", "covers/page-golden/logo.png", { w: 600, h: 200 }),
      blocks: [contact("h-1", { phone: "+14075550100" }), ...SHORT.slice(0, 3)],
      stored: { verified: { kind: "website", url: "https://acme.example", at: Date.UTC(2026, 9, 1) } },
    }),
  },
  "header-video-photo": { page: page({ theme: theme(THEME_PRESETS.lavender, { videoKey: "motion/page-golden/me.mp4" }), blocks: [contact("h-1", { phone: "+14075550100" }), ...SHORT.slice(0, 3)] }) },

  // No contact card at all, no photo, no bio, no badge.
  "no-contact-card": {
    page: page({ avatarUrl: null, bio: "", showBadge: false, socials: [], theme: THEME_PRESETS.monochrome, blocks: SHORT.slice(0, 3) }),
  },

  // Visitor forms with the Turnstile check on: the sign-up box with a phone, messages, and a release reminder.
  "forms-turnstile": {
    siteKey: "0x4AAAAAAAgoldenTestKey",
    page: page({
      allowSubscribe: true,
      allowMessages: true,
      stored: { askPhone: true },
      blocks: [
        {
          ...always("f-1"),
          type: "music",
          kind: "track",
          title: "Next Single",
          artist: "Ana Ruiz",
          coverUrl: null,
          links: [{ service: "spotify", url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC" }],
          releaseAt: "2026-12-20T18:00:00.000Z",
          remindersSent: 0,
        },
        contact("f-2", { email: "ana@acme.example" }),
      ],
    }),
  },
};

describe("existing pages render exactly as they did before the business card work", () => {
  it("renders at a fixed moment, so nothing in the snapshots depends on today's date", () => {
    expect(Date.now()).toBe(NOW);
    expect(new Date().toISOString()).toBe("2026-11-30T15:00:00.000Z");
  });

  for (const [name, { page, siteKey }] of Object.entries(FIXTURES)) {
    it(name, () => {
      expect(render(page, siteKey ?? null)).toMatchSnapshot();
    });
  }

  it("renders the same page the same way every time", () => {
    for (const { page, siteKey } of Object.values(FIXTURES)) expect(render(page, siteKey ?? null)).toBe(render(page, siteKey ?? null));
  });
});
