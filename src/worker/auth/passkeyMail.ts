/**
 * Emails about passkeys and "Require passkeys", so a change someone else made with access to an email account doesn't
 * go unnoticed:
 * - the account holder, when a passkey is added to or removed from their account;
 * - a page's owner and admins, when "Require passkeys" is turned on or off, and when someone who manages a page that
 *   requires passkeys adds their first passkey (the one way in that only takes an email).
 * Like every email, none are sent in DEV_MODE (services/mail.ts).
 */
import { eq } from "drizzle-orm";
import { type Db, getDb } from "../db/client";
import { pages, users } from "../db/schema";
import type { Env } from "../env";
import { contactEmail, emailHtml, sendMail } from "../services/mail";
import { hostOf, linkOrigin } from "../origin";
import { listPeople } from "../services/members";
import { passkeyPages } from "./passkeys";

/** The page's owner and admins (the people who can change who manages it and how they sign in). */
export async function pageGuardians(db: Db, pageId: string): Promise<{ userId: string; email: string }[]> {
  const { people } = await listPeople(db, pageId);
  return people.filter((p) => p.role !== "editor").map((p) => ({ userId: p.userId, email: p.email }));
}

const accountLink = (origin: string) => `${origin}/edit/settings/account`;

function send(env: Env, kind: string, to: string, subject: string, paragraphs: string[], button: { label: string; url: string }) {
  return sendMail(env, {
    kind,
    from: "login",
    to,
    subject,
    text: `${paragraphs.join("\n\n")}\n\n${button.label}: ${button.url}`,
    html: emailHtml({ title: subject, paragraphs, button }),
  });
}

export function sendPasskeyAddedMail(env: Env, to: string, name: string, origin: string): Promise<boolean> {
  return send(
    env,
    "passkey-added",
    to,
    "A passkey was added to your stomp.to account",
    [`A passkey (${name}) was just added to your stomp.to account. It can sign in to your account.`, "If that wasn't you, remove it in Settings → Account, then check who can get into this email account."],
    { label: "Open Settings → Account", url: accountLink(origin) },
  );
}

export function sendPasskeyRemovedMail(env: Env, to: string, name: string, origin: string): Promise<boolean> {
  return send(
    env,
    "passkey-removed",
    to,
    "A passkey was removed from your stomp.to account",
    [
      `The passkey "${name}" was just removed from your stomp.to account. It can't sign in any more.`,
      `If that wasn't you, sign in and check your passkeys in Settings → Account${contactEmail(env) ? `, then email ${contactEmail(env)}` : ""}.`,
    ],
    { label: "Open Settings → Account", url: accountLink(origin) },
  );
}

const pageName = async (db: Db, pageId: string, origin: string) => {
  const page = await db.query.pages.findFirst({ columns: { handle: true }, where: eq(pages.id, pageId) });
  return page ? `${hostOf(origin)}/${page.handle}` : "your page";
};

/** "Require passkeys" was turned on or off: tells the page's owner and admins. Returns how many emails went. */
export async function notifyRequirePasskeyChanged(env: Env, pageId: string, by: string, on: boolean, origin: string): Promise<number> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const db = getDb(env.DB);
  const name = await pageName(db, pageId, origin);
  let sent = 0;
  for (const g of await pageGuardians(db, pageId)) {
    const paragraphs = on
      ? [`${by} turned on "Require passkeys" for ${name}. Everyone who manages it now signs in with a passkey: Face ID, Touch ID or their device's screen lock.`]
      : [`${by} turned off "Require passkeys" for ${name}. People who manage it can sign in with an email link or code again.`];
    paragraphs.push("If that wasn't expected, check the page's settings and who can get into that person's email.");
    if (await send(env, "passkeys-required", g.email, `"Require passkeys" was turned ${on ? "on" : "off"} for ${name}`, paragraphs, { label: "Open the page's settings", url: `${origin}/edit/settings/passkeys` })) sent++;
  }
  return sent;
}

/**
 * Someone added their first passkey: for each page they manage that requires passkeys, tells its owner and admins (but
 * not the person themselves, who gets sendPasskeyAddedMail). Returns how many emails went.
 */
export async function notifyFirstPasskey(env: Env, userId: string, origin: string): Promise<number> {
  // Links in its emails go to the site's own address, never to whatever host the request came to.
  origin = linkOrigin(env, origin);
  const db = getDb(env.DB);
  const who = (await db.query.users.findFirst({ columns: { email: true }, where: eq(users.id, userId) }))?.email ?? "Someone";
  let sent = 0;
  for (const page of await passkeyPages(db, userId)) {
    for (const g of await pageGuardians(db, page.pageId)) {
      if (g.userId === userId) continue;
      const paragraphs = [
        `${who}, who helps manage ${hostOf(origin)}/${page.handle}, just added their first passkey after signing in by email. With it they can open the page, which requires passkeys.`,
        "If you didn't expect that, remove them in Settings → People and ask them to check their email account.",
      ];
      if (await send(env, "passkey-helper", g.email, `${who} added a passkey to manage ${hostOf(origin)}/${page.handle}`, paragraphs, { label: "Open People", url: `${origin}/edit/settings/people` })) sent++;
    }
  }
  return sent;
}
