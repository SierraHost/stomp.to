import { z } from "zod";

/**
 * The media kit: a page at stomp.to/<handle>/kit (and a PDF of it) for brands: a short pitch, audience
 * numbers, past partners, rates and how to get in touch. Stored with the page settings.
 */
export const KIT_SECTIONS = ["stats", "partners", "rates", "contact"] as const;
export type KitSection = (typeof KIT_SECTIONS)[number];
export const KIT_SECTION_NAMES: Record<KitSection, string> = { stats: "Audience", partners: "Past partners", rates: "Rates", contact: "Contact" };

export const KIT_LIMITS = { headline: 80, about: 600, stats: 8, statLabel: 40, statValue: 20, partners: 20, partner: 60, rates: 12, rateItem: 80, ratePrice: 30, contact: 200 } as const;

export type Kit = {
  /** Public at /<handle>/kit, with a "Work with me" link on the page. */
  on: boolean;
  headline: string;
  /** The pitch; the page's bio stands in when it's empty. */
  about: string;
  stats: { label: string; value: string }[];
  /** Adds visits and link taps on stomp.to over the last 30 days. */
  showPageStats: boolean;
  partners: string[];
  rates: { item: string; price: string }[];
  /** An email address or a link; empty uses the page's message form when messages are on. */
  contact: string;
  order: KitSection[];
};

export const EMPTY_KIT: Kit = { on: false, headline: "", about: "", stats: [], showPageStats: true, partners: [], rates: [], contact: "", order: [...KIT_SECTIONS] };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const isKitEmail = (v: string) => EMAIL.test(v);
const text = (max: number, what: string) => z.string().trim().max(max, `Keep ${what} to ${max} characters.`);

export const kitPatchSchema = z.object({
  on: z.boolean().optional(),
  headline: text(KIT_LIMITS.headline, "the headline").optional(),
  about: text(KIT_LIMITS.about, "the pitch").optional(),
  stats: z
    .array(z.object({ label: text(KIT_LIMITS.statLabel, "each label").min(1, "Give each number a label."), value: text(KIT_LIMITS.statValue, "each number").min(1, "Fill in each number.") }))
    .max(KIT_LIMITS.stats, `Up to ${KIT_LIMITS.stats} numbers.`)
    .optional(),
  showPageStats: z.boolean().optional(),
  partners: z.array(text(KIT_LIMITS.partner, "each partner").min(1)).max(KIT_LIMITS.partners, `Up to ${KIT_LIMITS.partners} partners.`).optional(),
  rates: z
    .array(z.object({ item: text(KIT_LIMITS.rateItem, "each rate").min(1, "Name each rate."), price: text(KIT_LIMITS.ratePrice, "each price").min(1, "Give each rate a price.") }))
    .max(KIT_LIMITS.rates, `Up to ${KIT_LIMITS.rates} rates.`)
    .optional(),
  contact: text(KIT_LIMITS.contact, "the contact")
    .refine((v) => v === "" || isKitEmail(v) || /^https:\/\/\S+$/i.test(v), "Use an email address or an https:// link.")
    .optional(),
  order: z
    .array(z.enum(KIT_SECTIONS))
    .refine((o) => o.length === KIT_SECTIONS.length && new Set(o).size === o.length, "List each section once.")
    .optional(),
});
export type KitPatch = z.infer<typeof kitPatchSchema>;

/** A stored kit (possibly partial or from an older version) with every field filled in. */
export function fullKit(stored: Partial<Kit> | undefined): Kit {
  const k = { ...EMPTY_KIT, ...(stored ?? {}) };
  const order = Array.isArray(k.order) ? k.order.filter((s): s is KitSection => (KIT_SECTIONS as readonly string[]).includes(s)) : [];
  return { ...k, order: [...new Set([...order, ...KIT_SECTIONS])] };
}

export const applyKitPatch = (kit: Kit, patch: KitPatch): Kit => fullKit({ ...kit, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
