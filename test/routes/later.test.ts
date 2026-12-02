import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { emailLog, reports } from "../../src/worker/db/schema";
import type { Env } from "../../src/worker/env";
import worker from "../../src/worker/index";
import { later, withWaitUntil } from "../../src/worker/later";
import { workersAiChecker } from "../../src/worker/services/guard";
import * as svc from "../../src/worker/services/pages";
import { listSubscribers } from "../../src/worker/services/visitors";
import { db, makeUser, ORIGIN, uniqueHandle } from "../helpers";
import { liveEnv } from "../mail";

/** A fake mailer that holds every email until `release()`, so a test can tell whether the answer waited for it. */
function heldMailer() {
  const sent: EmailMessageBuilder[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const mailer = {
    async send(message: EmailMessageBuilder) {
      await held;
      sent.push(message);
      return { messageId: `m-${sent.length}` };
    },
  } as SendEmail;
  return { sent, mailer, release };
}

/**
 * Posts a visitor's form to the Worker's own entry (index.ts), as a request arrives in production. An answer that
 * waits for the held email never comes, so that fails here after a few seconds instead of hanging.
 */
function post(e: Env, ctx: ExecutionContext, path: string, fields: Record<string, string>): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  }) as Request<unknown, IncomingRequestCfProperties>;
  return Promise.race([
    worker.fetch(request, e, ctx),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("The answer waited for the email")), 3000)),
  ]);
}

const decode = (html: string) => html.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

async function ownedPage() {
  const ownerEmail = `${uniqueHandle("owner")}@example.com`;
  const page = await svc.createPage(db(), await makeUser(ownerEmail), uniqueHandle("later"));
  return { page, ownerEmail };
}

describe("later", () => {
  it("awaits the work when there's no request around it, and passes its error on", async () => {
    let done = false;
    await later("Test work", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      done = true;
    });
    expect(done).toBe(true);
    await expect(later("Test work", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  });

  it("inside a request, hands the work to waitUntil and returns first; a failure is only logged", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ctx = createExecutionContext();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let done = false;
      await withWaitUntil(ctx, async () => {
        await later("Test work", async () => {
          await held;
          done = true;
        });
        await later("Failing work", async () => Promise.reject(new Error("boom")));
      });
      expect(done).toBe(false);
      release();
      await waitOnExecutionContext(ctx);
      expect(done).toBe(true);
      expect(errors).toHaveBeenCalledWith("Failing work failed after the answer: Error: boom");
    } finally {
      errors.mockRestore();
    }
  });

  it("still flags a content check that couldn't run when the flag goes to the request's waitUntil", async () => {
    const pageId = uniqueHandle("flagged");
    const checker = workersAiChecker({ DB: env.DB, AI: { run: async () => ({ response: "hmm" }) } } as unknown as Env)!;
    const ctx = createExecutionContext();
    expect(await withWaitUntil(ctx, () => checker.text(pageId, "something odd"))).toBe("unchecked");
    await waitOnExecutionContext(ctx);
    const flags = await db().select().from(reports).where(eq(reports.handle, `page:${pageId}`));
    expect(flags.map((f) => f.details)).toEqual(["Text (unclear answer): something odd"]);
  });
});

describe("visitor forms answer before their email goes", () => {
  it("a message is stored and answered at once; the owner's email and its log line follow", async () => {
    const { page, ownerEmail } = await ownedPage();
    const { sent, mailer, release } = heldMailer();
    const ctx = createExecutionContext();
    const res = await post(liveEnv(mailer), ctx, `/${page.handle}/message`, { fromName: "Sam", fromEmail: "sam@example.com", message: "Commissions open?" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Message sent");
    expect(sent).toHaveLength(0);
    release();
    await waitOnExecutionContext(ctx);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ownerEmail, subject: "Sam sent you a message on stomp.to" });
    expect(await db().select({ kind: emailLog.kind }).from(emailLog).where(eq(emailLog.to, ownerEmail))).toEqual([{ kind: "visitor-message" }]);
  });

  it("a subscription is answered once its confirm email is sent, so a failed send can be tried again; the log line follows", async () => {
    const { page } = await ownedPage();
    const { sent, mailer, release } = heldMailer();
    release();
    const ctx = createExecutionContext();
    const res = await post(liveEnv(mailer), ctx, `/${page.handle}/subscribe`, { email: "fan@example.com" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Almost there");
    expect(await listSubscribers(db(), page.id)).toMatchObject([{ email: "fan@example.com", status: "pending" }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "fan@example.com", subject: `Confirm your subscription to ${page.handle}` });
    await waitOnExecutionContext(ctx);
    expect(await db().select({ kind: emailLog.kind }).from(emailLog).where(eq(emailLog.to, "fan@example.com"))).toEqual([{ kind: "subscribe-confirm" }]);
  });

  it("a swap still says the owner will get an email, decided before it's sent", async () => {
    const { page: blank, ownerEmail } = await ownedPage();
    let page = await svc.addBlock(db(), blank.id, { type: "contact", name: "Ana Ruiz", email: "ana@acme.example" });
    page = await svc.updateBlock(db(), page.id, page.blocks.find((b) => b.type === "contact")!.id, { swap: true });
    const { sent, mailer, release } = heldMailer();
    const ctx = createExecutionContext();
    const res = await post(liveEnv(mailer), ctx, `/${page.handle}/swap`, { name: "Jordan Lee", email: "jordan@example.com" });
    expect(res.status).toBe(200);
    expect(decode(await res.text())).toContain("Sent to Ana. They'll get your details by email.");
    expect(sent).toHaveLength(0);
    release();
    await waitOnExecutionContext(ctx);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ownerEmail, subject: "Jordan Lee swapped contacts with you" });
  });
});
