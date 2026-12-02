import type { Env } from "../env";
import { logEmail } from "../services/emailLog";
import { senders } from "../services/mail";

export const NEVER_SHARE = "Never share this code. stomp.to will never ask you for it.";

/**
 * Sends the sign-in email through Cloudflare Email Sending (the EMAIL binding), from the site's login sender
 * (EMAIL_FROM_LOGIN, services/mail.ts): the link, and the six-digit code for finishing on another device (in the subject
 * too, so it can be read off a notification). Returns false when the binding or the sender's address is missing; errors
 * from the service are thrown with a `code`.
 */
export async function sendLoginEmail(env: Env, to: string, link: string, code?: string): Promise<boolean> {
  const from = senders(env).login;
  if (!env.EMAIL || !from.email) return false;
  const note = code
    ? "The link and the code work once and expire in 15 minutes. If you didn't ask for them, ignore this email."
    : "This link works once and expires in 15 minutes. If you didn't ask for it, ignore this email.";
  await env.EMAIL.send({
    from,
    to,
    subject: code ? `Your stomp.to sign-in code: ${code}` : "Your stomp.to sign-in link",
    text: code ? `Sign in to stomp.to:\n\n${link}\n\nOr type this code where you asked to sign in: ${code}\n\n${NEVER_SHARE}\n\n${note}` : `Sign in to stomp.to:\n\n${link}\n\n${note}`,
    html: `<div style="font-family:system-ui,sans-serif;max-width:420px;margin:auto;padding:24px">
<h1 style="font-size:20px">Sign in to stomp.to</h1>
<p><a href="${link}" style="display:inline-block;background:#111;color:#fff;padding:12px 20px;border-radius:999px;text-decoration:none;font-weight:600">Sign in</a></p>
${code ? `<p style="margin:24px 0 4px">Or type this code where you asked to sign in:</p>\n<p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:0;font-family:ui-monospace,Menlo,monospace">${code}</p>\n<p style="margin:12px 0 0;font-weight:600">${NEVER_SHARE}</p>\n` : ""}<p style="color:#666;font-size:13px">${note}</p></div>`,
  });
  await logEmail(env, { kind: "sign-in", to, subject: code ? "Your stomp.to sign-in code" : "Your stomp.to sign-in link" });
  return true;
}
