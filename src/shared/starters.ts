import { z } from "zod";
import { LIMITS } from "./schema";

/**
 * Starter pages: one form (or one MCP call) that builds a useful page from existing blocks. The church starter
 * takes only facts the church gives; anything left blank is left off the page (services/starters.ts).
 */

const text = (max: number) => z.string().trim().max(max).optional();
const link = z.string().trim().max(2048).optional();
/**
 * Weekly service times for the contact card. Only their shape is checked here: the days, times and time zone are
 * checked with the card (weeklyTimesSchema in shared/schema.ts), so a mistake there leaves out just the card.
 */
const serviceTimes = z.object({
  title: z.string().max(200).optional(),
  timeZone: z.string().max(64),
  entries: z
    .array(z.object({ day: z.number(), start: z.string().max(5), end: z.string().max(5).nullable().optional(), label: z.string().max(200).optional() }))
    .max(50),
});

export const churchStarterSchema = z.object({
  /** The contact card: an address on one line, a phone number, an email and the church's website. */
  address: text(200),
  phone: text(40),
  /** The country code for a phone number typed without one, like "+44" ("+1" if left out, as on the contact card). */
  dialCode: text(5),
  email: text(254),
  /** Left out, the card links the page itself; "" means no website. */
  website: link,
  /** Weekly service times, shown on the contact card. No entries means none. */
  times: serviceTimes.nullable().optional(),
  giveUrl: link,
  planVisitUrl: link,
  liveUrl: link,
  /** A YouTube channel or playlist, or a podcast or RSS feed. */
  sermonsUrl: link,
  eventsUrl: link,
  groupsUrl: link,
  prayerUrl: link,
  /** The church's app on the App Store or Google Play. */
  appUrl: link,
  /** Only pairs with both a question and an answer go on the page. */
  faqs: z
    .array(z.object({ question: z.string().trim().max(LIMITS.faqQuestion), answer: z.string().trim().max(LIMITS.faqAnswer) }))
    .max(LIMITS.faqItems)
    .optional(),
});
export type ChurchStarter = z.infer<typeof churchStarterSchema>;
export type ChurchStarterRequest = z.input<typeof churchStarterSchema>;

/** Questions the form offers to start the FAQ with. Only the church writes the answers. */
export const SUGGESTED_QUESTIONS = ["What should I wear?", "Is there something for kids?", "Where do I park?"] as const;

/** The parts of a church page, each from its own fields (so a form can keep what wasn't added). */
export type ChurchPart = "give" | "contact" | "planVisit" | "live" | "sermons" | "events" | "groups" | "prayer" | "app" | "faq";

/** What a starter did: the blocks it added, in page order, and what it left out and why. */
export type StarterResult<Page> = { page: Page; added: string[]; skipped: { what: string; reason: string; part: ChurchPart }[] };
