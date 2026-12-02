import { z } from "zod";

/**
 * Personalized links: rules that send some visitors to a different address (and title), chosen on
 * the server from Cloudflare's country, the browser's device and its languages. First match wins.
 */
export const RULE_KINDS = ["country", "device", "language"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
export const DEVICES = ["ios", "android", "desktop"] as const;
export type Device = (typeof DEVICES)[number];
export const DEVICE_NAMES: Record<Device, string> = { ios: "iPhone or iPad", android: "Android", desktop: "Computer" };
export const MAX_RULES = 5;

export type LinkRule = { when: RuleKind; is: string[]; url: string; title?: string };
export type Visitor = { country: string; device: Device; languages: string[] };

const codes = (re: RegExp, what: string) =>
  z
    .array(z.string().trim())
    .min(1, `Pick at least one ${what}.`)
    .max(30)
    .transform((list) => [...new Set(list.map((c) => c.toLowerCase()))])
    .refine((list) => list.every((c) => re.test(c)), `Use ${what} codes like the examples.`);

export const linkRuleSchema = (url: z.ZodType<string>, title: z.ZodType<string>) =>
  z.discriminatedUnion("when", [
    z.object({ when: z.literal("country"), is: codes(/^[a-z]{2}$/, "country"), url, title: title.optional() }),
    z.object({ when: z.literal("device"), is: z.array(z.enum(DEVICES)).min(1, "Pick a device.").max(3), url, title: title.optional() }),
    z.object({ when: z.literal("language"), is: codes(/^[a-z]{2,3}$/, "language"), url, title: title.optional() }),
  ]);

/** The device from a User-Agent: iOS, Android, or a computer. */
export function deviceOf(userAgent: string): Device {
  if (/iphone|ipad|ipod/i.test(userAgent)) return "ios";
  if (/android/i.test(userAgent)) return "android";
  return "desktop";
}

/** Primary language codes from Accept-Language, most wanted first: "en-GB,fr;q=0.8" → ["en", "fr"]. */
export function languagesOf(acceptLanguage: string): string[] {
  return [
    ...new Set(
      acceptLanguage
        .split(",")
        .map((part) => {
          const [tag, q] = part.trim().split(";q=");
          return { lang: (tag ?? "").split("-")[0]!.toLowerCase(), q: q === undefined ? 1 : Number(q) };
        })
        .filter((l) => /^[a-z]{2,3}$/.test(l.lang) && l.q > 0)
        .sort((a, b) => b.q - a.q)
        .map((l) => l.lang),
    ),
  ];
}

/** The rule that fits this visitor, if any. Language rules match the visitor's first language only. */
export function matchRule(rules: LinkRule[] | undefined, v: Visitor | undefined): LinkRule | null {
  if (!rules?.length || !v) return null;
  return (
    rules.find((r) =>
      r.when === "country" ? r.is.includes(v.country.toLowerCase()) : r.when === "device" ? r.is.includes(v.device) : !!v.languages[0] && r.is.includes(v.languages[0]),
    ) ?? null
  );
}

/** A rule in plain words, for the editor and AI apps: "Visitors in GB, IE → shop.co.uk". */
export function describeRule(r: LinkRule): string {
  const who =
    r.when === "country" ? `Visitors in ${r.is.map((c) => c.toUpperCase()).join(", ")}` : r.when === "device" ? `Visitors on ${r.is.map((d) => DEVICE_NAMES[d as Device]).join(" or ")}` : `Visitors who read ${r.is.join(", ")}`;
  return `${who} → ${r.url.replace(/^https?:\/\/(www\.)?/, "")}${r.title ? ` ("${r.title}")` : ""}`;
}
