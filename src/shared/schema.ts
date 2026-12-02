import { z } from "zod";
import { APP_SOURCES, detectAppStore } from "./apps";
import { AMAZON_TAG, BOOKSHOP_ID } from "./books";
import { linkRuleSchema, MAX_RULES } from "./personalize";
import { EMBED_SOURCES, isSocialPost, MAX_POSTS, POST_SOURCES, toEmbed } from "./embeds";
import { detectMusicService, MUSIC_SOURCES } from "./music";
import { canonicalTimeZone, type Day, HHMM, normalizeTimes, TIME_ZONE_HINT, TIMES_LIMITS } from "./times";
import { normalizeUrl } from "./urls";

/**
 * How a link with an image shows: a button with a small image, a big card with the image on top, or a swipeable card
 * (cards next to each other share one swipeable row; one on its own shows as a big card).
 */
export const LINK_LAYOUTS = ["button", "card", "swipe"] as const;
export type LinkLayout = (typeof LINK_LAYOUTS)[number];
/**
 * How a contact card shows: the Save contact button, or the whole card on the page (photo, name, role, logo, each way
 * to reach the owner). A card saved without one is the button.
 */
export const CONTACT_LAYOUTS = ["button", "card"] as const;
export type ContactLayout = (typeof CONTACT_LAYOUTS)[number];
/** Short looping animations that draw the eye to one link or music button. */
export const LINK_ANIMATIONS = ["pulse", "wobble", "glow", "bounce"] as const;
export type LinkAnimation = (typeof LINK_ANIMATIONS)[number];

export const LIMITS = {
  blocks: 100,
  socials: 30,
  bio: 160,
  displayName: 50,
  title: 100,
  musicLinks: 12,
  /** FAQs and galleries: Linktree's paid plans have no cap here, so ours is set high enough not to matter. */
  faqItems: 100,
  faqQuestion: 200,
  faqAnswer: 1500,
  galleryImages: 100,
  altText: 200,
  /** Products (the store): their long description, checkout question, note for buyers, link and images. */
  productDescription: 5000,
  productQuestion: 200,
  serviceNote: 2000,
  productSlug: 60,
  productImages: 4,
} as const;

/**
 * Gallery photos the editor sends in one request (and 20 MB at most in all). The server checks them side by side and
 * adds them with one write, in order.
 */
export const GALLERY_PHOTOS_PER_UPLOAD = 4;

/** What a product sells: a download, a call or service, something shipped, or a tip. */
export const PRODUCT_KINDS = ["download", "service", "physical", "tip"] as const;
export type ProductKind = (typeof PRODUCT_KINDS)[number];

/** A paid amount in US cents: Stripe's 50-cent minimum up to $9,999.99. */
const paidCents = z.number().int("Use whole cents.").min(50, "Paid prices start at $0.50.").max(999_999, "Prices go up to $9,999.99.");
/** Pay what you want: the smallest amount, and up to three amounts to suggest. */
export const pwywSchema = z.object({ minCents: paidCents, suggestedCents: z.array(paidCents).max(3, "Suggest up to 3 amounts.").default([]) });
/** The product's link on the page (stomp.to/<handle>/p/<slug>). */
export const productSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(LIMITS.productSlug, `Keep the link to ${LIMITS.productSlug} characters.`)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, "Use letters, numbers and dashes for the link.");
const productDescription = z.string().trim().max(LIMITS.productDescription, `Keep the description to ${LIMITS.productDescription} characters.`);
const productQuestion = z.string().trim().max(LIMITS.productQuestion, `Keep the question to ${LIMITS.productQuestion} characters.`);
const serviceNote = z.string().trim().max(LIMITS.serviceNote, `Keep the note to ${LIMITS.serviceNote} characters.`);
const productQuantity = z.number().int("Use a whole number.").positive("Use a number above 0.").max(1_000_000);
const shippingCents = z.number().int("Use whole cents.").min(0).max(999_999, "Shipping goes up to $9,999.99.");
const productBlockId = z.string().trim().min(1).max(64);

export const urlSchema = z
  .string()
  .max(2048)
  .transform((value, ctx) => {
    const url = normalizeUrl(value);
    if (!url) {
      ctx.addIssue({ code: "custom", message: "Enter a web address (https://…) or an email address." });
      return z.NEVER;
    }
    return url;
  });

const title = z.string().trim().min(1, "Add a title.").max(LIMITS.title);

/** A moment, with its time zone ("2026-12-01T18:00:00-08:00" or "…Z"), stored as UTC. */
const moment = z.iso
  .datetime({ offset: true, error: "Use a date and time with a time zone, like 2026-12-01T18:00:00-08:00." })
  .transform((s) => new Date(s).toISOString());

/** When a block shows: from startsAt, until endsAt. Either can be left out; null clears it. */
const scheduleFields = { startsAt: moment.nullable().optional(), endsAt: moment.nullable().optional() };
const spotlightField = { spotlight: z.boolean().optional() };

const endsAfterStart = (b: { startsAt?: string | null; endsAt?: string | null }) => !b.startsAt || !b.endsAt || b.endsAt > b.startsAt;
const ENDS_AFTER_START = { message: "The end has to be after the start.", path: ["endsAt"] };

export const linkDataSchema = z.object({ title, url: urlSchema });
export const headerDataSchema = z.object({ text: title });
export const embedDataSchema = z.object({
  url: urlSchema.refine((u) => toEmbed(u) !== null, `Paste a ${EMBED_SOURCES} link.`),
});
const artistSchema = z.string().trim().min(1, "Add the artist.").max(LIMITS.title);
export const musicUrlSchema = urlSchema.refine((u) => detectMusicService(u) !== null, `Paste a ${MUSIC_SOURCES} link.`);
export const musicLinksSchema = z
  .array(z.object({ url: urlSchema.refine((u) => detectMusicService(u) !== null, "That isn't a streaming service we know.") }))
  .max(LIMITS.musicLinks)
  .transform((links) => links.map((l) => ({ service: detectMusicService(l.url)!.id, url: l.url })));

/** A swipeable row of up to six Instagram posts or reels and TikTok videos, optionally with a title. */
export const postUrlsSchema = z
  .array(urlSchema.refine(isSocialPost, `Paste an ${POST_SOURCES} link (full links, not short ones).`))
  .min(1, "Add at least one post.")
  .max(MAX_POSTS, `A row holds up to ${MAX_POSTS} posts.`);
const postsTitle = z.string().trim().max(LIMITS.title);
/** How a row of posts shows: a swipeable row, a 3-column grid like a profile, or one big post. */
export const POST_LAYOUTS = ["carousel", "grid", "single"] as const;
export type PostLayout = (typeof POST_LAYOUTS)[number];

/** Questions and answers for an FAQ block, in order. */
export const faqItemsSchema = z
  .array(
    z.object({
      q: z.string().trim().min(1, "Write the question.").max(LIMITS.faqQuestion),
      a: z.string().trim().min(1, "Write the answer.").max(LIMITS.faqAnswer),
    }),
  )
  .min(1, "Add at least one question.")
  .max(LIMITS.faqItems, `An FAQ holds up to ${LIMITS.faqItems} questions.`);

/** A gallery's images to keep, in order, with alt text. Leaving an image out deletes it. */
export const galleryImagesSchema = z
  .array(z.object({ id: z.string().min(1).max(64), alt: z.string().trim().max(LIMITS.altText).default("") }))
  .max(LIMITS.galleryImages);

/** A link to an app's page on the App Store or Google Play. */
export const appUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((u) => detectAppStore(u) !== null, `Paste a link to the app on the ${APP_SOURCES}.`);

const shopPicks = z.array(z.string().trim().min(1).max(512)).max(12, "Pick up to 12 products.");
const contactPhone = z.string().trim().max(40);
const dialCode = z.string().trim().max(5);
const contactEmail = z.string().trim().max(254);
const contactWebsite = z.union([z.literal(""), urlSchema]);
const contactAddress = z.string().trim().max(200);

const clockTime = z.string().trim().regex(HHMM, 'Use 24-hour times, like "09:30" or "18:00".');
/** One weekly time: the day (0 is Sunday), a 24-hour start, and optionally an end and a label. */
export const timeEntrySchema = z
  .object({
    day: z.int("Pick a day from 0 (Sunday) to 6 (Saturday).").min(0, "Pick a day from 0 (Sunday) to 6 (Saturday).").max(6, "Pick a day from 0 (Sunday) to 6 (Saturday)."),
    start: clockTime,
    end: z.union([z.literal(""), clockTime]).nullable().optional(),
    label: z.string().trim().max(TIMES_LIMITS.label, `Keep each label to ${TIMES_LIMITS.label} characters.`).optional(),
  })
  .refine((e) => !e.end || e.end !== e.start, { message: "The end time has to be different from the start.", path: ["end"] })
  .transform((e) => ({ day: e.day as Day, start: e.start, ...(e.end && { end: e.end }), ...(e.label && { label: e.label }) }));

/**
 * Weekly times on a contact card (service times, or opening hours), in one IANA time zone. An end before the
 * start runs past midnight. No entries means no times, so this parses to null.
 */
export const weeklyTimesSchema = z
  .object({
    title: z.string().trim().max(TIMES_LIMITS.title, `Keep the title to ${TIMES_LIMITS.title} characters.`).optional(),
    timeZone: z.string().trim().max(64).refine((zone) => canonicalTimeZone(zone) !== null, TIME_ZONE_HINT),
    entries: z.array(timeEntrySchema).max(TIMES_LIMITS.entries, `Add up to ${TIMES_LIMITS.entries} times.`),
  })
  .transform(normalizeTimes);

export const blockInputSchema = z
  .discriminatedUnion("type", [
    linkDataSchema.extend({ type: z.literal("link"), ...scheduleFields, ...spotlightField }),
    headerDataSchema.extend({ type: z.literal("header"), ...scheduleFields }),
    embedDataSchema.extend({ type: z.literal("embed"), ...scheduleFields }),
    // A song or album from a link, or an upcoming release with no link yet: its name, artist and release
    // date. Before that date the button counts down and fans can ask for one reminder email (services/releases.ts).
    z.object({
      type: z.literal("music"),
      url: musicUrlSchema.optional(),
      title: title.optional(),
      artist: artistSchema.optional(),
      kind: z.enum(["track", "album"]).default("track"),
      releaseAt: moment.optional(),
      ...scheduleFields,
      ...spotlightField,
    }),
    // A book: a store link, an ISBN or a title; the Worker looks it up (see services/books.ts).
    z.object({ type: z.literal("book"), url: z.string().trim().min(1, "Paste a link to the book, or its ISBN or title.").max(2048), ...scheduleFields, ...spotlightField }),
    z.object({ type: z.literal("posts"), title: postsTitle.default(""), urls: postUrlsSchema, layout: z.enum(POST_LAYOUTS).default("carousel"), ...scheduleFields }),
    z.object({ type: z.literal("faq"), title: postsTitle.default(""), items: faqItemsSchema, ...scheduleFields }),
    // The newest posts of a feed, or uploads of a YouTube channel; the Worker finds and reads it.
    z.object({ type: z.literal("feed"), url: urlSchema, count: z.union([z.literal(1), z.literal(3), z.literal(5)]).optional(), title: postsTitle.default(""), hideShorts: z.boolean().optional(), ...scheduleFields }),
    // Images are added after the gallery exists (uploads, or downloads from links).
    z.object({ type: z.literal("gallery"), title: postsTitle.default(""), ...scheduleFields }),
    // The name and icon come from the store; the other store's link is optional.
    z.object({ type: z.literal("app"), url: appUrlSchema, otherUrl: appUrlSchema.optional(), ...scheduleFields }),
    // Products from a Shopify store: picked ones (handles or product links), or the newest when none are.
    z.object({
      type: z.literal("shop"),
      url: z.string().trim().min(1, "Paste your store's address, like mystore.com.").max(2048),
      picks: shopPicks.default([]),
      title: postsTitle.default(""),
      layout: z.enum(["grid", "carousel"]).default("grid"),
      ...scheduleFields,
    }),
    // A "Save contact" button: visitors get a vCard for their phone's contacts (services/contactCards.ts checks
    // the phone number and email). Left out, the name is the page's and the website is the page's own link;
    // website "" means none.
    z.object({
      type: z.literal("contact"),
      name: postsTitle.optional(),
      phone: contactPhone.optional(),
      dialCode: dialCode.optional(),
      email: contactEmail.optional(),
      company: postsTitle.optional(),
      jobTitle: postsTitle.optional(),
      website: contactWebsite.optional(),
      address: contactAddress.optional(),
      /** Service times or opening hours; an empty list (or null) means none. */
      times: weeklyTimesSchema.nullable().optional(),
      /** The Save contact button (left out) or the Full card. */
      layout: z.enum(CONTACT_LAYOUTS).optional(),
      /** Visitors who save the card can send theirs back. Left out, it's off; only the business card starter turns it on. */
      swap: z.boolean().optional(),
      ...scheduleFields,
    }),
    // Something to sell (services/products.ts checks the rules for each kind). No price is free; pay what you want
    // replaces the price. Images and files are uploaded once the product exists.
    z.object({
      type: z.literal("product"),
      kind: z.enum(PRODUCT_KINDS),
      title,
      description: productDescription.default(""),
      priceCents: paidCents.nullable().optional(),
      pwyw: pwywSchema.optional(),
      /** The price before a sale, shown struck through. */
      compareAtCents: paidCents.optional(),
      quantity: productQuantity.optional(),
      /** One other product on the page, offered at checkout. */
      bumpBlockId: productBlockId.optional(),
      /** Asked at checkout. */
      question: productQuestion.optional(),
      /** Calls, services and tips: what the buyer reads after paying (instructions, a booking link, a thank-you). */
      serviceNote: serviceNote.optional(),
      /** Physical products: a flat shipping price (0 is free shipping). */
      shippingCents: shippingCents.optional(),
      /** Made from the title when left out. */
      slug: productSlugSchema.optional(),
      ...scheduleFields,
      ...spotlightField,
    }),
  ])
  .refine(endsAfterStart, ENDS_AFTER_START)
  .refine((b) => b.type !== "music" || !!b.url || (!!b.title && !!b.artist && !!b.releaseAt), {
    message: "Paste a link to the song or album, or add its title, artist and release date.",
    path: ["url"],
  });

export const blockPatchSchema = z
  .object({
    visible: z.boolean().optional(),
    title: title.optional(),
    url: urlSchema.optional(),
    text: title.optional(),
    /** Music buttons: the artist's name. */
    artist: artistSchema.optional(),
    /** Music buttons: the release date. Before it the button counts down and takes reminders; null removes it. */
    releaseAt: moment.nullable().optional(),
    /** Music buttons: the full list of streaming links (replaces the old list). */
    links: musicLinksSchema.optional(),
    /** Rows of posts: every post link, in order (replaces the old list). */
    urls: postUrlsSchema.optional(),
    /** Feeds: how many items show (YouTube 1 or 3, feeds 3 or 5). */
    feedCount: z.union([z.literal(1), z.literal(3), z.literal(5)]).optional(),
    /** YouTube channel feeds: leave out Shorts. */
    hideShorts: z.boolean().optional(),
    /** Rows of posts: carousel, grid or single. */
    postsLayout: z.enum(POST_LAYOUTS).optional(),
    /** Rows of posts, FAQs, galleries and feeds: the title above them ("" removes it). */
    rowTitle: postsTitle.optional(),
    /** FAQs: every question and answer, in order (replaces the old list). */
    faqs: faqItemsSchema.optional(),
    /** Galleries: the images to keep, in order, with alt text. */
    images: galleryImagesSchema.optional(),
    /**
     * Links with an image: a normal button with the image beside the title, or a big card with the image on top.
     * Contact cards: "button" (Save contact) or "card" (the Full card); they have no "swipe" (services/contactCards.ts).
     */
    layout: z.enum(LINK_LAYOUTS).optional(),
    /** App buttons: the App Store and Google Play links (null removes one; one has to stay). */
    appStore: appUrlSchema.nullable().optional(),
    googlePlay: appUrlSchema.nullable().optional(),
    /** Links: send some visitors elsewhere by country, device or language (the full list; [] removes them). */
    rules: z.array(linkRuleSchema(urlSchema, title)).max(MAX_RULES, `Up to ${MAX_RULES} rules on a link.`).optional(),
    /** Links: a code visitors type to open it (the address stays hidden until then); null removes the lock. */
    lockCode: z.string().trim().min(3, "Use at least 3 characters for the code.").max(64, "Keep the code to 64 characters.").nullable().optional(),
    /** Shop blocks: the products to show, in order (handles or product links); [] shows the newest. */
    shopPicks: shopPicks.optional(),
    /** Contact cards (their name is `title`): null or "" clears a field; a phone number, email or website has to stay. */
    phone: contactPhone.nullable().optional(),
    /** Contact cards: the country code for a phone number typed without one ("+1" if left out). */
    dialCode: dialCode.optional(),
    email: contactEmail.nullable().optional(),
    company: postsTitle.optional(),
    jobTitle: postsTitle.optional(),
    website: contactWebsite.nullable().optional(),
    address: contactAddress.optional(),
    /** Contact cards: every weekly time (replaces the old ones); null or an empty list removes them. */
    times: weeklyTimesSchema.nullable().optional(),
    /** Contact cards: visitors who save the card can send theirs back. */
    swap: z.boolean().optional(),
    /** Links and music buttons: a looping animation, or null for none. */
    animation: z.enum(LINK_ANIMATIONS).nullable().optional(),
    /**
     * Products. Editors may change only the title, description, images, question and placement; the rest (price,
     * pay what you want, sale price, quantity, order bump, shipping, kind, link and note for buyers) is for the
     * owner and admins. null removes an optional field; a price of null makes the product free.
     */
    description: productDescription.optional(),
    question: productQuestion.nullable().optional(),
    kind: z.enum(PRODUCT_KINDS).optional(),
    priceCents: paidCents.nullable().optional(),
    pwyw: pwywSchema.nullable().optional(),
    compareAtCents: paidCents.nullable().optional(),
    quantity: productQuantity.nullable().optional(),
    bumpBlockId: productBlockId.nullable().optional(),
    shippingCents: shippingCents.nullable().optional(),
    serviceNote: serviceNote.nullable().optional(),
    slug: productSlugSchema.optional(),
    ...scheduleFields,
    ...spotlightField,
  })
  .refine(endsAfterStart, ENDS_AFTER_START);

export const profileUpdateSchema = z.object({
  displayName: z.string().trim().max(LIMITS.displayName).optional(),
  bio: z.string().trim().max(LIMITS.bio).optional(),
});

export const socialInputSchema = z.object({ url: urlSchema });
export const reorderSchema = z.object({ ids: z.array(z.string().min(1)).max(200) });
export const handleInputSchema = z.object({ handle: z.string().min(1).max(64) });

export type BlockType = "link" | "header" | "embed" | "music" | "posts" | "faq" | "gallery" | "feed" | "book";
export type BlockInput = z.infer<typeof blockInputSchema>;
export type BlockPatch = z.infer<typeof blockPatchSchema>;
export type ProfileUpdate = z.infer<typeof profileUpdateSchema>;
/** Links, headers and embeds: blocks that need no lookup before they're stored (importers and AI drafts make these). */
/** Blocks that need nothing fetched to create (music and app buttons read their details from outside services). */
export type SimpleBlockInput = Exclude<BlockInput, { type: "music" | "app" | "feed" | "book" | "shop" | "product" }>;
/** What clients send (before parsing): music links are plain URLs, the service is worked out on the server. */
export type BlockPatchRequest = z.input<typeof blockPatchSchema>;
export type BlockInputRequest = z.input<typeof blockInputSchema>;

/** Meta Pixel IDs are 15 or 16 digits today; allow a little room either side. */
export const META_PIXEL_ID = /^\d{8,20}$/;
/** Google Analytics 4 measurement IDs: "G-" and letters or digits. */
export const GA4_ID = /^G-[A-Z0-9]{4,16}$/;

/** Search and sharing: the title and description search engines and social apps show for the page. */
export const SEO_LIMITS = { title: 70, description: 200 } as const;

/** UTM values: letters, digits, dots, dashes and underscores, as analytics tools expect. */
const utmValue = z
  .string()
  .trim()
  .min(1, "Fill in all three values.")
  .max(60, "Keep each value under 60 characters.")
  .regex(/^[\w.-]+$/, "Use letters, numbers, dots, dashes or underscores (no spaces).");

/** Page-wide settings. Each field is optional; null turns that setting off. */
export const settingsPatchSchema = z.object({
  /** Send every visitor to one link, optionally between two dates. */
  redirect: z
    .object({ url: urlSchema, ...scheduleFields })
    .refine(endsAfterStart, ENDS_AFTER_START)
    .nullable()
    .optional(),
  /** A passcode visitors type once per device to see the page. */
  passcode: z.string().trim().min(4, "Use at least 4 characters for the passcode.").max(64, "Keep the passcode to 64 characters.").nullable().optional(),
  seoTitle: z.string().trim().max(SEO_LIMITS.title, `Keep the title to ${SEO_LIMITS.title} characters.`).optional(),
  seoDescription: z.string().trim().max(SEO_LIMITS.description, `Keep the description to ${SEO_LIMITS.description} characters.`).optional(),
  /** UTM tags added to outgoing links when visitors tap them. */
  utm: z.object({ source: utmValue, medium: utmValue, campaign: utmValue }).nullable().optional(),
  /** The sign-up box also asks for a phone number, with consent to texts. */
  askPhone: z.boolean().optional(),
  /** Affiliate tags for book buttons ("" removes one). */
  amazonTag: z.string().trim().refine((v) => v === "" || AMAZON_TAG.test(v), "An Amazon Associates tag looks like yourname-20.").optional(),
  bookshopId: z.string().trim().refine((v) => v === "" || BOOKSHOP_ID.test(v), "Your Bookshop.org affiliate ID is a number.").optional(),
  /** Meta Pixel and Google Analytics 4 ("" removes one). They load only for visitors who accept the cookie banner. */
  metaPixelId: z.string().trim().refine((v) => v === "" || META_PIXEL_ID.test(v), "A Meta Pixel ID is a number, like 1234567890123456.").optional(),
  gaMeasurementId: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine((v) => v === "" || GA4_ID.test(v), "A Google Analytics ID starts with G-, like G-AB12CD34EF.")
    .optional(),
});
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
