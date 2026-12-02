import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sendLoginEmail } from "../../src/worker/auth/email";

function fakeMailer(failure?: Error) {
  const sent: EmailMessageBuilder[] = [];
  const mailer = {
    async send(message: EmailMessageBuilder) {
      if (failure) throw failure;
      sent.push(message);
      return { messageId: "m-1" };
    },
  } as SendEmail;
  return { sent, mailer };
}

const LINK = "https://stomp.to/auth/verify?token=abc";

describe("sendLoginEmail (Cloudflare Email Sending)", () => {
  it("returns false when there is no email binding", async () => {
    expect(await sendLoginEmail({ ...env, EMAIL: undefined }, "a@b.co", LINK)).toBe(false);
  });

  it("sends the sign-in link from login@example.com", async () => {
    const { sent, mailer } = fakeMailer();
    expect(await sendLoginEmail({ ...env, EMAIL: mailer }, "a@b.co", LINK)).toBe(true);
    expect(sent).toHaveLength(1);
    const message = sent[0]!;
    expect(message.from).toEqual({ name: "stomp.to", email: "login@example.com" });
    expect(message.to).toBe("a@b.co");
    expect(message.subject).toBe("Your stomp.to sign-in link");
    expect(message.text).toContain(LINK);
    expect(message.html).toContain(`href="${LINK}"`);
  });

  it("adds the six-digit code to the subject, text and HTML when there is one", async () => {
    const { sent, mailer } = fakeMailer();
    await sendLoginEmail({ ...env, EMAIL: mailer }, "a@b.co", LINK, "042917");
    const message = sent[0]!;
    expect(message.subject).toBe("Your stomp.to sign-in code: 042917");
    expect(message.text).toContain(LINK);
    expect(message.text).toContain("042917");
    expect(message.html).toContain(`href="${LINK}"`);
    expect(message.html).toContain("042917");
    expect(message.text).toContain("Never share this code. stomp.to will never ask you for it.");
  });

  it("passes on errors from the email service", async () => {
    const { mailer } = fakeMailer(Object.assign(new Error("not ready"), { code: "E_EMAIL_SENDING_NOT_READY" }));
    await expect(sendLoginEmail({ ...env, EMAIL: mailer }, "a@b.co", LINK)).rejects.toThrow("not ready");
  });
});
