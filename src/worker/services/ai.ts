import { z } from "zod";
import { churchLink } from "../../shared/church";
import { toEmbed } from "../../shared/embeds";
import { LIMITS, urlSchema } from "../../shared/schema";
import { PRESET_IDS, type PresetId, THEME_PRESETS } from "../../shared/themes";
import type { Db } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import * as svc from "./pages";
import { CAPS, refundUsage, takeUsage } from "./usage";

/** The slice of the Workers AI binding we use; tests pass a fake. */
export type AiLike = { run(model: string, input: Record<string, unknown>): Promise<unknown> };
export const aiOf = (env: Env): AiLike | null => (env.AI ? (env.AI as unknown as AiLike) : null);

/** Workers AI models: a 70B model drafts pages (about 35 neurons each, measured); an 8B model writes weekly summaries (about 3). */
export const DRAFT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const SUMMARY_MODEL = "@cf/meta/llama-3.1-8b-instruct-fp8-fast";

export const descriptionSchema = z.string().trim().min(10, "Describe your page in a sentence or two.").max(1000, "Keep it under 1,000 characters.");

const draftSchema = z.object({
  displayName: z.string().max(LIMITS.displayName).optional().catch(undefined),
  bio: z.string().max(LIMITS.bio).optional().catch(undefined),
  theme: z.enum(PRESET_IDS).optional().catch(undefined),
  socials: z.array(z.string().max(2048)).max(15).catch([]),
  blocks: z
    .array(
      z.object({
        type: z.enum(["link", "header", "embed"]),
        title: z.string().max(LIMITS.title).optional(),
        text: z.string().max(LIMITS.title).optional(),
        url: z.string().max(2048).optional(),
      }),
    )
    .max(25)
    .catch([]),
});
export type Draft = z.infer<typeof draftSchema>;

const JSON_SCHEMA = {
  type: "object",
  properties: {
    displayName: { type: "string", description: "The person's or brand's name, if given." },
    bio: { type: "string", description: "One short first-person line, under 160 characters." },
    theme: { type: "string", enum: [...PRESET_IDS] },
    socials: { type: "array", items: { type: "string" }, description: "Social profile URLs." },
    blocks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["link", "header", "embed"] },
          title: { type: "string" },
          text: { type: "string" },
          url: { type: "string" },
        },
        required: ["type"],
      },
    },
  },
  required: ["socials", "blocks"],
};

const SYSTEM = `You turn a creator's description of their link-in-bio page into JSON for stomp.to.
Rules:
- Use only links, domains, email addresses and @handles that appear in the description. Never invent a URL, domain or handle.
- A handle on a named platform becomes that platform's profile URL: instagram.com/NAME, tiktok.com/@NAME, youtube.com/@NAME, x.com/NAME, twitch.tv/NAME, github.com/NAME, linkedin.com/in/NAME, threads.net/@NAME, facebook.com/NAME, pinterest.com/NAME, snapchat.com/add/NAME, bsky.app/profile/NAME.
- Social profiles go in "socials". Everything else becomes a "link" block with a short button title (under 40 characters), in the order the description gives.
- A specific YouTube video or Spotify track, album, playlist or podcast the person wants to play on the page becomes an "embed" block with its url.
- Add a "header" block (with "text") only where the description groups links.
- Set displayName and bio only if the description gives or clearly implies them. The bio is one plain first-person line.
- Set theme to one of ${PRESET_IDS.join(", ")} only if the description mentions a look, mood or colors.
Reply with the JSON object only.`;

function parseJson(output: unknown): unknown {
  const response = (output as { response?: unknown } | null)?.response ?? output;
  if (response && typeof response === "object") return response;
  if (typeof response !== "string") return null;
  const start = response.indexOf("{");
  const end = response.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(response.slice(start, end + 1));
  } catch {
    return null;
  }
}

export async function draftPage(ai: AiLike, description: string): Promise<Draft> {
  let output: unknown;
  try {
    output = await ai.run(DRAFT_MODEL, {
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: description },
      ],
      response_format: { type: "json_schema", json_schema: JSON_SCHEMA },
      max_tokens: 900,
      temperature: 0.2,
    });
  } catch (e) {
    console.error("Workers AI draft failed", e);
    throw new ServiceError("ai_failed");
  }
  const parsed = draftSchema.safeParse(parseJson(output));
  if (!parsed.success) throw new ServiceError("ai_failed");
  return parsed.data;
}

/**
 * True when a URL is backed by the description: its domain, a path segment (a handle or video id) or
 * the email address appears there. This drops links the model made up.
 */
export function isGrounded(url: string, description: string): boolean {
  const text = description.toLowerCase();
  if (url.startsWith("mailto:")) return text.includes(url.slice(7).toLowerCase());
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (text.includes(host)) return true;
  const tokens = [...parsed.pathname.split("/"), ...parsed.searchParams.values()].map((s) => decodeURIComponent(s).replace(/^@/, "").toLowerCase()).filter((s) => s.length >= 3);
  return tokens.some((t) => text.includes(t));
}

/** Sites whose profile URLs have no "@" (instagram.com/name), though models often write one. */
const NO_AT_HOSTS = new Set(["instagram.com", "x.com", "twitter.com", "github.com", "twitch.tv", "facebook.com", "pinterest.com", "linkedin.com", "snapchat.com"]);

export function fixProfileUrl(url: string): string {
  try {
    const u = new URL(url);
    if (!NO_AT_HOSTS.has(u.hostname.replace(/^www\./, ""))) return url;
    u.pathname = u.pathname.replace(/^\/@/, "/");
    return u.toString();
  } catch {
    return url;
  }
}

export type DraftResult = { page: svc.PageView; added: { blocks: number; socials: number }; skipped: string[] };

/**
 * Adds a draft to the page: socials, then blocks at the bottom in order; name, bio and theme when the draft has them.
 * It's one bulk add (pages.ts): the draft's words take one AI check, and the page is written once.
 */
export async function applyDraft(db: Db, pageId: string, draft: Draft, description: string): Promise<DraftResult> {
  const grounded = (raw: string | undefined): string | null => {
    if (!raw) return null;
    const url = urlSchema.safeParse(raw);
    return url.success && isGrounded(url.data, description) ? fixProfileUrl(url.data) : null;
  };

  const profile: { displayName?: string; bio?: string } = {};
  if (draft.displayName?.trim()) profile.displayName = draft.displayName.trim();
  if (draft.bio?.trim()) profile.bio = draft.bio.trim();

  // What each social and block adds: a link that was made up, or a header left empty, adds nothing.
  const socials = draft.socials.map((raw) => grounded(raw));
  const blocks = draft.blocks.map((b): svc.BulkBlock | null => {
    if (b.type === "header") return b.text?.trim() ? { type: "header", text: b.text.trim() } : null;
    const url = grounded(b.url);
    if (!url) return null;
    if (b.type === "embed" && toEmbed(url)) return { type: "embed", url };
    return { type: "link", title: (b.title?.trim() || churchLink(url)?.title || new URL(url).hostname).slice(0, LIMITS.title), url };
  });

  // One bulk add: the draft's words in one AI check, its links looked up side by side, and one write. A refused name
  // or bio refuses the draft (nothing is added); a refused social or block is skipped and the rest still go on.
  const bulk = await svc.prepareBulk(db, pageId, {
    ...((profile.displayName || profile.bio) && { profile }),
    ...(draft.theme && { theme: THEME_PRESETS[draft.theme as PresetId] }),
    socials: socials.filter((url) => url !== null),
    blocks: blocks.filter((b) => b !== null),
    position: "bottom",
  });
  const page = await bulk.write();

  // Counted and listed in the draft's order: socials, then blocks. A made-up link is skipped; an empty header isn't listed.
  const added = { blocks: 0, socials: 0 };
  const skipped: string[] = [];
  const socialOutcomes = bulk.socials.values();
  draft.socials.forEach((raw, i) => {
    if (socials[i] && socialOutcomes.next().value?.ok) added.socials++;
    else if (raw) skipped.push(raw);
  });
  const blockOutcomes = bulk.blocks.values();
  draft.blocks.forEach((b, i) => {
    if (blocks[i] && blockOutcomes.next().value?.ok) added.blocks++;
    else if (b.url && (blocks[i] || b.type !== "header")) skipped.push(b.url);
  });
  return { page, added, skipped };
}

/** The whole "describe your page" flow, with per-user and total daily caps that keep Workers AI in its free tier. */
export async function buildFromDescription(env: Env, db: Db, userId: string, pageId: string, rawDescription: string): Promise<DraftResult> {
  const description = descriptionSchema.parse(rawDescription);
  const ai = aiOf(env);
  if (!ai) throw new ServiceError("ai_unavailable");
  if (!(await takeUsage(db, `ai:build:${userId}`, CAPS.aiBuildsPerUser))) {
    throw new ServiceError("rate_limited", `You can build with AI ${CAPS.aiBuildsPerUser} times a day. Try again tomorrow.`);
  }
  if (!(await takeUsage(db, "ai:build", CAPS.aiBuildsTotal))) {
    await refundUsage(db, `ai:build:${userId}`);
    throw new ServiceError("ai_unavailable", "AI drafts are busy today. Try again tomorrow, or add links by hand.");
  }
  try {
    return await applyDraft(db, pageId, await draftPage(ai, description), description);
  } catch (e) {
    // The user's own allowance comes back; the total stays spent, since the model may already have run.
    await refundUsage(db, `ai:build:${userId}`);
    throw e;
  }
}
