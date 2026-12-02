import { env } from "cloudflare:test";
import type { Env } from "../src/worker/env";

/** Records sent emails instead of sending them. */
export function fakeMailer() {
  const sent: EmailMessageBuilder[] = [];
  const mailer = {
    async send(message: EmailMessageBuilder) {
      sent.push(message);
      return { messageId: `m-${sent.length}` };
    },
  } as SendEmail;
  return { sent, mailer };
}

/** The test env with email "on" as in production: a fake mailer and DEV_MODE off. */
export function liveEnv(mailer: SendEmail, extra: Partial<Env> = {}): Env {
  return { ...env, DEV_MODE: undefined, EMAIL: mailer, ...extra } as Env;
}
