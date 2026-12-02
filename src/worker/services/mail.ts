import type { Env } from "../env";
import { later } from "../later";
import { logEmail } from "./emailLog";

/** The site's public contact address (CONTACT_EMAIL): reports are emailed to it, and pages show it. Null when it isn't set. */
export const contactEmail = (env: Pick<Env, "CONTACT_EMAIL">): string | null => env.CONTACT_EMAIL?.trim() || null;

/**
 * The site's two senders (each must be on the EMAIL binding's allowed_sender_addresses):
 * - "login": sign-in links, subscription confirmations, relayed visitor messages. EMAIL_FROM_LOGIN, else EMAIL_FROM.
 * - "team": Monday summaries, abuse reports, the store's emails to buyers, the getting-started emails: replies reach a
 *   person. EMAIL_FROM, else CONTACT_EMAIL.
 */
export type Sender = "login" | "team";

/** Where each sender's emails come from, under the product's name. "" when nothing is set: sendMail sends nothing then. */
export function senders(env: Pick<Env, "EMAIL_FROM" | "EMAIL_FROM_LOGIN" | "CONTACT_EMAIL">): Record<Sender, { name: string; email: string }> {
  const team = env.EMAIL_FROM?.trim() || contactEmail(env) || "";
  const login = env.EMAIL_FROM_LOGIN?.trim() || team;
  return { login: { name: "stomp.to", email: login }, team: { name: "stomp.to", email: team } };
}

/** Who an email is from: one of the site's senders, under the product's name or one of its own ("Sam via stomp.to"). */
export type From = Sender | { sender: Sender; name: string };

const fromAddress = (env: Env, from: From): EmailAddress => {
  const address = senders(env)[typeof from === "string" ? from : from.sender];
  return typeof from === "string" ? address : { name: from.name, email: address.email };
};

export type Mail = {
  /** What this email is, for the email log on /admin (services/emailLog.ts), like "weekly" or "purchase-code". */
  kind: string;
  /** The account it went to, when it went to one. */
  userId?: string | null;
  /** Set for tracked emails (their opens and clicks are counted): the id from newTracker. */
  trackId?: string;
  from: From;
  to: string;
  replyTo?: string | EmailAddress;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
};

/** One line, no control characters: safe for subjects and display names. */
export const oneLine = (s: string, max = 120) =>
  s
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** Whether sendMail really sends: not in DEV_MODE (local dev and tests), and not without an EMAIL binding. */
export const mailOn = (env: Env): env is Env & { EMAIL: SendEmail } => !!env.EMAIL && env.DEV_MODE !== "1";

/**
 * Hands a message to Cloudflare Email Sending. Returns false without sending when mail is off (mailOn) or its sender has
 * no address (senders); errors from the service are thrown with a `code`. The caller doesn't wait for the email log
 * line (later.ts).
 */
export async function sendMail(env: Env, mail: Mail): Promise<boolean> {
  if (!mailOn(env)) return false;
  const from = fromAddress(env, mail.from);
  if (!from.email) {
    console.warn(`No address to send the ${mail.kind} email from: set EMAIL_FROM or CONTACT_EMAIL.`);
    return false;
  }
  await env.EMAIL.send({
    from,
    to: mail.to,
    subject: oneLine(mail.subject, 200),
    text: mail.text,
    html: mail.html,
    ...(mail.replyTo && { replyTo: typeof mail.replyTo === "string" ? mail.replyTo : { email: mail.replyTo.email, name: oneLine(mail.replyTo.name, 80) } }),
    ...(mail.headers && { headers: mail.headers }),
  });
  await later(`Logging the ${mail.kind} email`, () => logEmail(env, mail));
  return true;
}

type EmailLink = { label: string; url: string };

/**
 * A small, consistent HTML email: heading, paragraphs (plain text, escaped), an optional list of links (downloads,
 * say), more paragraphs after them, an optional button and a footer (with a link at its end, if given).
 */
export function emailHtml(opts: {
  title: string;
  paragraphs: string[];
  links?: EmailLink[];
  after?: string[];
  button?: EmailLink;
  footer?: string;
  footerLink?: EmailLink;
  /** A tracked email's open pixel (newTracker). */
  pixel?: string;
}): string {
  const p = (t: string) => `<p style="margin:0 0 14px;line-height:1.5;white-space:pre-line">${escapeHtml(t)}</p>`;
  const a = (l: EmailLink, style = "color:#111") => `<a href="${escapeHtml(l.url)}" style="${style}">${escapeHtml(l.label)}</a>`;
  const links = opts.links?.length ? `<ul style="margin:0 0 14px;padding-left:20px;line-height:1.8">${opts.links.map((l) => `<li>${a(l)}</li>`).join("")}</ul>\n` : "";
  const button = opts.button
    ? `<p style="margin:20px 0">${a(opts.button, "display:inline-block;background:#111;color:#fff;padding:12px 20px;border-radius:999px;text-decoration:none;font-weight:600")}</p>`
    : "";
  const footerText = [opts.footer ? escapeHtml(opts.footer) : "", opts.footerLink ? a(opts.footerLink, "color:#666") : ""].filter(Boolean).join(" ");
  const footer = footerText ? `<p style="color:#666;font-size:13px;line-height:1.5;white-space:pre-line">${footerText}</p>` : "";
  return `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto;padding:24px;color:#111">
<h1 style="font-size:20px;margin:0 0 16px">${escapeHtml(opts.title)}</h1>
${opts.paragraphs.map(p).join("\n")}${links}${(opts.after ?? []).map(p).join("\n")}${button}${footer}${opts.pixel ? `<img src="${escapeHtml(opts.pixel)}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">` : ""}</div>`;
}
