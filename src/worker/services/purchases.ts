/**
 * The purchases library (/purchases): a buyer sees everything they bought with an email address, from every stomp.to
 * seller, after proving the address is theirs with a six-digit code sent to it.
 *
 * - Asking for a code answers the same whatever the address, and a code is only sent to an address some order was paid
 *   with (paid, refunded, disputed or lost; never a checkout that was abandoned or whose payment failed). Only a hash of
 *   the code is kept, salted with the address; it works for 15 minutes and for 5 tries. An address gets 3 codes an hour.
 * - The right code opens a library session for 24 hours: a random token in a cookie on /purchases, its hash here.
 * - Neither the address nor the token ever goes in an address bar.
 */
import { randomToken, sha256Hex, sixDigits } from "../auth/crypto";
import { getDb } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { orderDownloads, type OrderRow, type OrderSnapshot, takenDownIn } from "./checkout";
import { sendMail } from "./mail";
import { boughtWhat, purchaseCodeMail } from "./orderMail";
import { storeRead } from "./store";
import { emailSchema } from "./visitors";
import { linkOrigin } from "../origin";

export const CODE_MINUTES = 15;
const CODE_MS = CODE_MINUTES * 60_000;
export const CODES_PER_HOUR = 3;
export const TRIES_PER_CODE = 5;
export const SESSION_SECONDS = 24 * 60 * 60;
/** The library's cookie: the session's token, only for /purchases. */
export const PURCHASES_COOKIE = "stomp_purchases";

export const CODE_SENT = "If you've bought anything with that email, a code is on its way.";
export const WRONG_CODE = "That code isn't right, or it has expired. Check the email, or ask for a new code.";

/** A buyer's address as orders keep it (lowercase), or a plain refusal. */
export const buyerEmail = (raw: string) => emailSchema.parse(raw);

/** A code's hash, salted with the address it was sent to. */
const codeHash = (email: string, code: string) => sha256Hex(`stomp-purchases:${email}:${code}`);

export { sixDigits };

/** Orders that count as bought: everything but a checkout still open (or abandoned) and a payment that failed. */
const BOUGHT = "status NOT IN ('open', 'failed')";

/**
 * Sends a library code to `email` if some order was paid with it, at most CODES_PER_HOUR an hour. The caller answers
 * CODE_SENT whatever happens here (run it after the answer, so how long it takes says nothing either). Returns the code
 * only in DEV_MODE, where no email goes.
 */
export async function requestCode(env: Env, email: string, origin: string, now = Date.now()): Promise<{ devCode?: string }> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const bought = await env.DB.prepare(`SELECT 1 AS yes FROM orders WHERE buyer_email = ? AND ${BOUGHT} LIMIT 1`).bind(email).first();
  if (!bought) return {};
  const code = sixDigits();
  // One statement: two requests at once can't both slip under the hourly limit.
  const saved = await env.DB.prepare(
    `INSERT INTO purchase_codes (email, code_hash, expires_at, tries, created_at)
     SELECT ?, ?, ?, 0, ? WHERE (SELECT COUNT(*) FROM purchase_codes WHERE email = ? AND created_at > ?) < ?
     ON CONFLICT (email, code_hash) DO UPDATE SET expires_at = excluded.expires_at, tries = 0, created_at = excluded.created_at
     RETURNING email`,
  )
    .bind(email, await codeHash(email, code), now + CODE_MS, now, email, now - 3_600_000, CODES_PER_HOUR)
    .first();
  if (!saved) return {};
  if (env.DEV_MODE === "1") return { devCode: code };
  await sendMail(env, purchaseCodeMail({ to: email, code, minutes: CODE_MINUTES, origin }));
  return {};
}

/**
 * Checks a code for `email`. Every try counts against each of the address's live codes (one statement, so tries at
 * once can't get past TRIES_PER_CODE); the right one opens a session and kills the address's codes. Returns the
 * session's token for the cookie.
 */
export async function checkCode(env: Env, email: string, rawCode: string, now = Date.now()): Promise<string> {
  const code = rawCode.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(code)) throw new ServiceError("invalid_input", WRONG_CODE);
  const { results } = await env.DB.prepare(`UPDATE purchase_codes SET tries = tries + 1 WHERE email = ? AND expires_at > ? AND tries < ? RETURNING code_hash`)
    .bind(email, now, TRIES_PER_CODE)
    .all<{ code_hash: string }>();
  const hash = await codeHash(email, code);
  if (!results.some((r) => r.code_hash === hash)) throw new ServiceError("invalid_input", WRONG_CODE);
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("UPDATE purchase_codes SET tries = ? WHERE email = ?").bind(TRIES_PER_CODE, email),
    env.DB.prepare("INSERT INTO purchase_sessions (token_hash, email, expires_at) VALUES (?, ?, ?)").bind(await sha256Hex(token), email, now + SESSION_SECONDS * 1000),
  ]);
  return token;
}

/** The address a library cookie opens, if its session is still on. */
export async function sessionEmail(env: Env, token: string | undefined, now = Date.now()): Promise<string | null> {
  if (!token || token.length > 100) return null;
  const row = await env.DB.prepare("SELECT email FROM purchase_sessions WHERE token_hash = ? AND expires_at > ?").bind(await sha256Hex(token), now).first<{ email: string }>();
  return row?.email ?? null;
}

/** Signing out: the session goes. */
export async function endSession(env: Env, token: string | undefined): Promise<void> {
  if (token && token.length <= 100) await env.DB.prepare("DELETE FROM purchase_sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
}

/** One purchase, as the library shows it. */
export type Purchase = {
  id: string;
  /** The seller's name and handle; null once their page is gone. */
  /** The seller's page, while it's up; `messages` is whether they take messages there. */
  seller: { name: string; handle: string; messages: boolean } | null;
  what: string;
  createdAt: number;
  amountCents: number;
  status: OrderRow["status"];
  /** Links to the files, while the downloads work. */
  files: { name: string; size: number; url: string }[];
  /** A call's, a service's or a tip's note from the seller (paid orders). */
  notes: string[];
  physical: boolean;
  shippedAt: number | null;
  /** Set once the seller's page closed: downloads work until then. */
  keepUntil: number | null;
  /** It (or its order bump) was taken down for breaking stomp.to's rules: its downloads and note are gone. */
  takenDown: boolean;
};

/** Everything `email` bought, from every seller, newest first. */
export async function purchasesOf(env: Env, email: string, now = Date.now()): Promise<Purchase[]> {
  const { results } = await env.DB.prepare(
    `SELECT o.id, o.token, o.product_json, o.bump_block_id, o.amount_cents, o.status, o.shipped_at, o.keep_until, o.created_at, p.handle, p.display_name, p.allow_messages
     FROM orders o LEFT JOIN pages p ON p.id = o.page_id WHERE o.buyer_email = ? AND o.${BOUGHT} ORDER BY o.created_at DESC, o.id DESC LIMIT 500`,
  )
    .bind(email)
    .all<{
      id: string;
      token: string;
      product_json: string;
      bump_block_id: string | null;
      amount_cents: number;
      status: OrderRow["status"];
      shipped_at: number | null;
      keep_until: number | null;
      created_at: number;
      handle: string | null;
      display_name: string | null;
      allow_messages: number | null;
    }>();
  const db = getDb(env.DB);
  return Promise.all(
    results.map(async (r) => {
      const s = JSON.parse(r.product_json) as OrderSnapshot;
      const paid = r.status === "paid";
      const on = paid && (r.keep_until === null || r.keep_until > now);
      const files = on ? (await orderDownloads(db, { id: r.id, productJson: r.product_json, bumpBlockId: r.bump_block_id })).map((f) => ({ name: f.name, size: f.size, url: `/d/${r.token}/${f.fileId}` })) : [];
      // A product taken down for breaking the rules keeps no note either.
      const notes = paid
        ? [
            !s.takenDown && (s.kind === "service" || s.kind === "tip") ? s.serviceNote : null,
            s.bump && !s.bump.takenDown && (s.bump.kind === "service" || s.bump.kind === "tip") ? s.bump.serviceNote : null,
          ].filter((n): n is string => !!n?.trim())
        : [];
      return {
        id: r.id,
        seller: r.handle ? { name: r.display_name || r.handle, handle: r.handle, messages: r.allow_messages === 1 } : null,
        what: boughtWhat(s),
        createdAt: r.created_at,
        amountCents: r.amount_cents,
        status: r.status,
        files,
        notes,
        physical: s.kind === "physical" || s.bump?.kind === "physical",
        shippedAt: r.shipped_at,
        keepUntil: r.keep_until,
        takenDown: takenDownIn(s),
      };
    }),
  );
}

/** The daily housekeeping: codes past their hour, and sessions past their day. Nothing to do before migration 0008. */
export async function cleanupPurchases(env: Env, now = Date.now()): Promise<{ codes: number; sessions: number }> {
  return storeRead(
    async () => {
      const [codes, sessions] = await env.DB.batch([
        env.DB.prepare("DELETE FROM purchase_codes WHERE created_at < ?").bind(now - 2 * 3_600_000),
        env.DB.prepare("DELETE FROM purchase_sessions WHERE expires_at < ?").bind(now),
      ]);
      return { codes: codes!.meta.changes, sessions: sessions!.meta.changes };
    },
    { codes: 0, sessions: 0 },
  );
}
