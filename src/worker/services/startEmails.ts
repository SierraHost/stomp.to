/**
 * Getting-started emails: people who signed up but haven't put anything on a page get up to nine short emails over
 * their first 30 days, each with one way to get going. The sequence stops for good the moment they add something to a
 * page, and with one click on the unsubscribe link. People who joined to help with someone else's page never get them.
 *
 * Runs from the hourly cron. It sends only once a mailing address is set (MAILING_ADDRESS), which US law (CAN-SPAM)
 * requires in emails like these. When it falls behind (say the cron was down), it sends the latest email that's due
 * and skips the older ones, so nobody gets a burst. Three emails point at the site's own pages (examples, selling,
 * sign-ups: options.ts links); where the site has no such page, that email is skipped (and selling's while the store is off).
 * The site may word the one about themes its own way (options.ts pitch.designEmail).
 */
import { and, asc, count, eq, gte, lte } from "drizzle-orm";
import { randomToken } from "../auth/crypto";
import { type Db, getDb } from "../db/client";
import { blocks, pageMembers, pages, startEmails, users } from "../db/schema";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import type { SiteLinks, SiteOptions, SitePitch } from "../options";
import { creditStartEmail, newTracker } from "./emailLog";
import { feeClause, type SellingTerms, sellingTerms } from "./fees";
import { emailHtml, sendMail } from "./mail";
import { storeEnabled } from "./store";

const DAY = 86_400_000;

/** Days after sign-up. The first is 24 hours in; the last, day 30, ends the sequence. */
export const START_EMAIL_DAYS = [1, 3, 7, 10, 15, 18, 21, 25, 30] as const;

/** A ceiling per hourly run, so one run never sends a flood. */
const MAX_PER_RUN = 200;

type Who = { handle: string | null };
type StartEmail = { subject: string; paragraphs: string[]; button: string; path: string };
/**
 * What the emails can point at: the site's host (for page addresses), its own pages, and what selling costs (null with
 * the store off); and how the site words the email about themes, if it does.
 */
type Site = { host: string; pages: Pick<SiteLinks, "examples" | "selling" | "signups">; selling: SellingTerms | null; design?: SitePitch["designEmail"] };

/** The site's pages an email can point at: paths on the site only, since the email's click link only leads there. */
const emailPages = (links: SiteLinks): Site["pages"] => {
  const path = (l: string | undefined) => (l?.startsWith("/") && !l.startsWith("//") && !/[?#]/.test(l) ? l : undefined);
  return { examples: path(links.examples), selling: path(links.selling), signups: path(links.signups) };
};

/**
 * The nine emails, in order. `handle` is the page they made, or null if they never picked a name. Null for an email
 * this site can't send (it has no page for it to point at).
 */
function startEmail(step: number, { handle }: Who, site: Site): StartEmail | null {
  const page = handle ? `${site.host}/${handle}` : null;
  const ways = [
    "• Paste your Linktree link, and your links, photo and colors come over.",
    "• Describe what you do in a sentence, and AI drafts the page.",
    "• Or ask ChatGPT or Claude to build it for you.",
  ].join("\n");
  switch (step) {
    case 1:
      return page
        ? {
            subject: `${page} is one paste away`,
            paragraphs: [`You made ${page} yesterday, but there's nothing on it yet. Any of these takes about a minute:`, ways],
            button: "Finish my page",
            path: "/edit",
          }
        : {
            subject: "Your stomp.to name is waiting",
            paragraphs: ["You signed up for stomp.to yesterday but haven't picked your name yet. Pick it, then fill your page in about a minute:", ways],
            button: "Pick my name",
            path: "/edit",
          };
    case 2:
      return {
        subject: "Let your AI build your page",
        paragraphs: [
          "stomp.to works inside ChatGPT, Claude and other AI apps. Connect it once, then tell it what you want, like: “Make my link in bio with my Instagram, my shop and my newest video.”",
          "It builds the page, and you can keep changing it the same way.",
        ],
        button: "Connect your AI",
        path: "/connect",
      };
    case 3:
      if (!site.pages.examples) return null;
      return {
        subject: "See pages like yours",
        paragraphs: [
          "Not sure what to put on your page? We made example pages for musicians, influencers, churches, food creators, course creators and online sellers, with what each one uses most and how to set it up.",
        ],
        button: "See example pages",
        path: site.pages.examples,
      };
    case 4:
      return {
        subject: "Moving from Linktree takes one paste",
        paragraphs: [
          "If you already have a Linktree, paste its link into stomp.to. Your links, sections, link images, social icons, name, bio, photo and colors come over, and you can change anything after.",
        ],
        button: "Import my Linktree",
        path: "/edit",
      };
    case 5:
      return {
        ...(site.design ?? {
          subject: "Make your page look like you",
          paragraphs: [
            "Pick a theme, a font and a background for your page. Each one changes the whole look in a tap, and you can switch any time.",
            "Stats, email sign-ups and your own QR code are there too, when you're ready.",
          ],
        }),
        button: "Pick a theme",
        path: "/edit/design",
      };
    case 6:
      return {
        subject: "Start with three links",
        paragraphs: [
          page
            ? `Your page doesn't have to be finished to be useful. Add the three links people ask you for most, put ${page} in your bio, and add the rest later.`
            : "Your page doesn't have to be finished to be useful. Pick your name, add the three links people ask you for most, put it in your bio, and add the rest later.",
        ],
        button: page ? "Add a link" : "Pick my name",
        path: "/edit",
      };
    case 7:
      if (!site.pages.selling || !site.selling) return null;
      return {
        subject: "Sell from your page",
        paragraphs: [
          "If you're in the US, you can sell from your stomp.to page: downloads, calls and services, things you ship, or a tip jar.",
          `Buyers pay on Stripe's checkout and the money goes to your own Stripe account. ${feeClause(site.selling)}.`,
        ],
        button: "See how selling works",
        path: site.pages.selling,
      };
    case 8:
      if (!site.pages.signups) return null;
      return {
        subject: "Collect emails from your fans",
        paragraphs: [
          "Your stomp.to page can collect email sign-ups and send them to Mailchimp, Kit, beehiiv or Google Sheets. Fans can also send you private messages from your page.",
        ],
        button: "See sign-ups and messages",
        path: site.pages.signups,
      };
    default:
      return page
        ? {
            subject: `Last reminder about ${page}`,
            paragraphs: [
              "This is the last email about getting started. Your page stays yours: sign in any time and fill it in a minute with your Linktree, a sentence about what you do, or your AI.",
            ],
            button: "Open my page",
            path: "/edit",
          }
        : {
            subject: "Last reminder from stomp.to",
            paragraphs: ["This is the last email about getting started. Your account stays open: sign in any time, pick your name and fill your page in a minute."],
            button: "Pick my name",
            path: "/edit",
          };
  }
}

export const startEmailsOffUrl = (origin: string, userId: string, token: string) =>
  `${origin}/start-emails/off?u=${encodeURIComponent(userId)}&t=${encodeURIComponent(token)}`;

/** Whether someone has put anything on a page they own, or joined to help with someone else's page. */
async function hasStarted(db: Db, userId: string): Promise<boolean> {
  const [helper] = await db.select({ n: count() }).from(pageMembers).where(eq(pageMembers.userId, userId));
  if ((helper?.n ?? 0) > 0) return true;
  const [built] = await db.select({ n: count() }).from(blocks).innerJoin(pages, eq(pages.id, blocks.pageId)).where(eq(pages.userId, userId));
  return (built?.n ?? 0) > 0;
}

/**
 * Hourly: sends each new account the getting-started email that's due, if it hasn't started its page. `origin` is the
 * site's address (SITE_URL); `site` gives its own pages (links) and its wording (pitch), from options.ts.
 */
export async function runStartEmails(env: Env, now: number, origin: string, site: Pick<SiteOptions, "links" | "pitch"> = {}): Promise<{ sent: number; stopped: number; skipped?: string }> {
  const address = env.MAILING_ADDRESS?.trim();
  if (!address) return { sent: 0, stopped: 0, skipped: "no MAILING_ADDRESS set" };
  const db = getDb(env.DB);
  const about: Site = { host: new URL(origin).host, pages: emailPages(site.links ?? {}), selling: storeEnabled(env) ? sellingTerms(env) : null, design: site.pitch?.designEmail };
  const last = START_EMAIL_DAYS.length;
  const rows = await db
    .select({ userId: users.id, email: users.email, createdAt: users.createdAt, sent: startEmails.sent, optedOut: startEmails.optedOut, token: startEmails.token })
    .from(users)
    .leftJoin(startEmails, eq(startEmails.userId, users.id))
    .where(and(gte(users.createdAt, now - (START_EMAIL_DAYS[last - 1]! + 1) * DAY), lte(users.createdAt, now - START_EMAIL_DAYS[0] * DAY)))
    .orderBy(asc(users.createdAt))
    .limit(MAX_PER_RUN * 5);

  let sent = 0;
  let stopped = 0;
  for (const row of rows) {
    if (sent >= MAX_PER_RUN) break;
    const already = row.sent ?? 0;
    if (row.optedOut || already >= last) continue;
    const due = START_EMAIL_DAYS.filter((d) => row.createdAt + d * DAY <= now).length;
    if (due <= already) continue;
    const token = row.token ?? randomToken();
    if (await hasStarted(db, row.userId)) {
      // They've got going: the sequence is over for good, even if the page is emptied later.
      await db.insert(startEmails).values({ userId: row.userId, sent: last, token }).onConflictDoUpdate({ target: startEmails.userId, set: { sent: last } });
      // The email log on /admin credits the last getting-started email they got.
      if (already > 0) await creditStartEmail(db, row.userId, now);
      stopped++;
      continue;
    }
    const [owned] = await db.select({ handle: pages.handle }).from(pages).where(eq(pages.userId, row.userId)).orderBy(asc(pages.createdAt)).limit(1);
    const mail = startEmail(due, { handle: owned?.handle ?? null }, about);
    if (!mail) {
      // Nothing for this site to say on this day: the email counts as gone, and the next one comes on its day.
      await db
        .insert(startEmails)
        .values({ userId: row.userId, sent: due, token })
        .onConflictDoUpdate({ target: startEmails.userId, set: { sent: due } });
      continue;
    }
    const off = startEmailsOffUrl(origin, row.userId, token);
    // The button and its text link go through a click link, and a 1px image counts opens (services/emailLog.ts).
    const tracker = newTracker(origin);
    const url = tracker.link(`${mail.path}?from=start-${due}`);
    const footer = `You're getting this because you signed up for stomp.to and haven't added anything to your page yet. These stop as soon as you do. Stop them now: ${off}\n\n${address}`;
    try {
      const delivered = await sendMail(env, {
        kind: `start-${due}`,
        userId: row.userId,
        trackId: tracker.id,
        from: "team",
        to: row.email,
        subject: mail.subject,
        text: `${mail.paragraphs.join("\n\n")}\n\n${mail.button}: ${url}\n\n${footer}`,
        html: emailHtml({ title: mail.subject, paragraphs: mail.paragraphs, button: { label: mail.button, url }, footer, pixel: tracker.pixel }),
        headers: { "List-Unsubscribe": `<${off}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      });
      if (!delivered) continue;
      await db
        .insert(startEmails)
        .values({ userId: row.userId, sent: due, lastSentAt: now, token })
        .onConflictDoUpdate({ target: startEmails.userId, set: { sent: due, lastSentAt: now } });
      sent++;
    } catch (e) {
      console.error("Getting-started email failed", row.userId, e);
    }
  }
  return { sent, stopped };
}

/** The unsubscribe link: proves who it is with the token from the email, and stops the sequence for good. */
export async function stopStartEmails(db: Db, userId: string, token: string): Promise<void> {
  const row = token ? await db.query.startEmails.findFirst({ where: eq(startEmails.userId, userId) }) : undefined;
  if (!row || row.token !== token) throw new ServiceError("not_found", "That link isn't valid.");
  await db.update(startEmails).set({ optedOut: true }).where(eq(startEmails.userId, userId));
}
