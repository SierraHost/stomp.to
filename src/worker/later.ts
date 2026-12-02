import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Work nobody waits for: an email, its line in the email log, a flag for review.
 *
 * index.ts runs every request and cron run inside `withWaitUntil`, so a service can reach that run's waitUntil
 * without it being passed down through every call (a content check, say, is built once and used by every request).
 * `later` starts the work, hands it to that waitUntil and returns at once, so the answer doesn't wait for it. Nobody
 * is left to tell if the work fails then, so the failure is logged.
 *
 * With no run around it (a test or script calling a service directly, or a cron run started without a context),
 * `later` simply awaits the work. It still happens, in order, and its errors reach the caller as they always did.
 * That's why tests that call a service directly see its emails and rows as soon as it returns.
 */
type WaitUntil = { waitUntil(work: Promise<unknown>): void };

const current = new AsyncLocalStorage<WaitUntil>();

/** Runs `run` so that `later` inside it hands work to `ctx`. Without a ctx, `later` awaits instead. */
export function withWaitUntil<T>(ctx: WaitUntil | undefined, run: () => T): T {
  return ctx ? current.run(ctx, run) : run();
}

/** Starts `work` without waiting for it when a request or cron run can keep it going, and awaits it otherwise. `what` names it in the log. */
export async function later(what: string, work: () => Promise<unknown>): Promise<void> {
  const ctx = current.getStore();
  if (!ctx) {
    await work();
    return;
  }
  ctx.waitUntil(
    Promise.resolve()
      .then(work)
      .catch((e: unknown) => console.error(`${what} failed after the answer: ${String(e)}`)),
  );
}
