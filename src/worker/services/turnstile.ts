import type { Env } from "../env";
import { ServiceError } from "../errors";

/**
 * Cloudflare Turnstile: a quiet "is this a person?" check on sign-in and the visitor forms on public pages. The widget
 * is Managed, shown only when Cloudflare is unsure (render/turnstile.tsx on our pages, components/TurnstileWidget.tsx
 * in the editor), and every token is checked here with Siteverify before the form does anything.
 *
 * - Off until both keys are set (TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY): no widget, no check.
 * - A token Siteverify turns down (missing, expired, used twice, from another form or site) is refused.
 * - When Siteverify can't be reached or has a problem of its own, the form goes through and we log it: the honeypot
 *   and rate limits still apply, and an outage at Cloudflare never locks people out.
 *
 * MCP endpoints, the signed-in editor API and Stripe webhooks are never checked: agents and servers can't solve it.
 */

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** The hidden field the widget adds to a form. */
export const TURNSTILE_FIELD = "cf-turnstile-response";
/** What a visitor sees when their token is turned down. */
export const NOT_HUMAN = "We couldn't check that you're a person. Please try again.";

/** Each protected form has its own action, so a token from one can't be spent on another. */
export type TurnstileAction = "login" | "subscribe" | "remind" | "message" | "report" | "purchases" | "purchases-code" | "buy" | "swap";

/** Siteverify answers in well under a second; past this the visitor would notice, so we let the form through. */
const TIMEOUT_MS = 4000;
/** Siteverify's limit; anything longer can't be a token. */
const MAX_TOKEN = 2048;
/** Cloudflare's dummy secrets for testing (always pass, always fail, already spent): they report example.com and no action. */
const TEST_SECRET = /^[123]x0{30,}AA$/;

let turnstileFetcher: typeof fetch | undefined;
/** Tests answer Siteverify with a fake; undefined restores the network. */
export function setTurnstileFetcher(f: typeof fetch | undefined) {
  turnstileFetcher = f;
}

type Keys = Pick<Env, "TURNSTILE_SITE_KEY" | "TURNSTILE_SECRET_KEY">;

/** The public site key for the widget, or null while Turnstile is off (either key missing). */
export function turnstileSiteKey(env: Keys): string | null {
  const site = env.TURNSTILE_SITE_KEY?.trim();
  return site && env.TURNSTILE_SECRET_KEY?.trim() ? site : null;
}

/**
 * - "off": Turnstile isn't set up, nothing was checked.
 * - "passed": Siteverify vouched for the token, for this action and hostname.
 * - "unchecked": Siteverify couldn't answer (down, slow, or our secret is wrong); the form goes through.
 * - "failed": the token was missing or turned down.
 */
export type TurnstileOutcome = "off" | "passed" | "unchecked" | "failed";

type SiteverifyAnswer = { success?: boolean; "error-codes"?: string[]; action?: string; hostname?: string };

/** Problems on Cloudflare's side or ours, not the visitor's: the form goes through. */
const NOT_THE_VISITOR = new Set(["internal-error", "missing-input-secret", "invalid-input-secret"]);

/**
 * Checks a Turnstile token with Siteverify. `action` and `hostname`, when given, must match what the widget reported,
 * so a token made for another form, or on another site with our public key, is refused. A missing token still goes to
 * Siteverify: if Cloudflare is down the widget couldn't have made one, and the form should go through.
 */
export async function verifyTurnstile(env: Keys, token: unknown, ip: string | null, action?: TurnstileAction, hostname?: string): Promise<TurnstileOutcome> {
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  if (!turnstileSiteKey(env) || !secret) return "off";
  const response = typeof token === "string" ? token : "";
  if (response.length > MAX_TOKEN) return refused(action, "token too long");
  const body = new URLSearchParams({ secret, response });
  if (ip) body.set("remoteip", ip);
  let answer: SiteverifyAnswer;
  try {
    const res = await (turnstileFetcher ?? fetch)(SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    answer = (await res.json()) as SiteverifyAnswer;
  } catch (e) {
    console.error(`Turnstile: Siteverify didn't answer (${e instanceof Error ? e.message : String(e)}); letting the ${action ?? ""} form through.`);
    return "unchecked";
  }
  const codes = Array.isArray(answer["error-codes"]) ? answer["error-codes"] : [];
  if (answer.success !== true) {
    const ours = codes.filter((code) => NOT_THE_VISITOR.has(code));
    if (ours.length) {
      console.error(`Turnstile: Siteverify had a problem (${ours.join(", ")}); letting the ${action ?? ""} form through. Check TURNSTILE_SECRET_KEY.`);
      return "unchecked";
    }
    return refused(action, codes.join(", ") || "no reason given");
  }
  // Cloudflare's test secrets vouch for any dummy token, as example.com and without an action.
  if (TEST_SECRET.test(secret)) return "passed";
  if (action && answer.action !== action) return refused(action, answer.action ? `made for the ${answer.action} form` : "made without an action");
  if (hostname && answer.hostname !== hostname) return refused(action, `made on ${answer.hostname || "(no host)"}`);
  return "passed";
}

/**
 * Every turned-down token goes to the log, with the form and Siteverify's reason (never the token or the visitor's IP),
 * so real people being turned away show up: many "timeout-or-duplicate" or "invalid-input-response" lines from one
 * form would mean the widget or this check is wrong, not that there are more bots.
 */
function refused(action: TurnstileAction | undefined, reason: string): "failed" {
  console.warn(`Turnstile: turned down the ${action ?? "(unnamed)"} form: ${reason}.`);
  return "failed";
}

/** True unless the token was turned down: the check for a request to one of our own pages or the sign-in API. */
export async function isHuman(env: Keys, token: unknown, req: Request, action: TurnstileAction): Promise<boolean> {
  const outcome = await verifyTurnstile(env, token, req.headers.get("cf-connecting-ip"), action, new URL(req.url).hostname);
  return outcome !== "failed";
}

/** isHuman for JSON APIs: throws not_human (403) when the token was turned down. */
export async function assertHuman(env: Keys, token: unknown, req: Request, action: TurnstileAction): Promise<void> {
  if (!(await isHuman(env, token, req, action))) throw new ServiceError("not_human");
}
