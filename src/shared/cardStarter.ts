import { z } from "zod";
import { phoneProblem, toE164 } from "./phone";
import { LIMITS } from "./schema";

/**
 * The business card starter: one short form (or one MCP call) that makes a page a digital business card. Only the
 * name is required, plus one way to reach the person: a phone number, an email or a website. The contact card checks
 * each field (services/contactCards.ts); this only checks what the form must have.
 */

const text = (max: number) => z.string().trim().max(max).optional();

export const CARD_REACH = "Add a phone number, email or website, so people can reach you.";

export const cardStarterSchema = z
  .object({
    name: z.string({ error: "Add your name." }).trim().min(1, "Add your name.").max(LIMITS.title),
    jobTitle: text(LIMITS.title),
    company: text(LIMITS.title),
    phone: text(40),
    /** The country code for a phone number typed without one, like "+44" ("+1" if left out, as on the contact card). */
    dialCode: text(5),
    email: text(254),
    website: text(2048),
  })
  .refine((v) => !!(v.phone || v.email || v.website), { message: CARD_REACH })
  // A number the card can't use is refused here, before anything else runs: in the form, and on the server.
  .superRefine((v, ctx) => {
    if (v.phone && !toE164(v.dialCode || "+1", v.phone)) ctx.addIssue({ code: "custom", message: phoneProblem(v.phone), path: ["phone"] });
  });

export type CardStarterRequest = z.input<typeof cardStarterSchema>;
