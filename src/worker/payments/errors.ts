import { ServiceError } from "../errors";
import { cutIds } from "./stripe/ids";

/**
 * A call to the payment provider that failed. Adapters throw this for their SDK's errors, so business code never
 * sees a provider's own error types. The message is safe to log: the adapter cuts ids that open something (a
 * checkout's id opens the thank-you page) to their kind.
 */
export class PaymentError extends Error {
  /** Whether trying again later can work: the provider didn't answer, can't yet, or was busy with the same request. */
  readonly retryable: boolean;

  constructor(message: string, opts: { retryable: boolean; cause?: unknown }) {
    super(message, { cause: opts.cause });
    this.name = "PaymentError";
    this.retryable = opts.retryable;
  }
}

/**
 * An error as the log shows it: a provider's failure as its adapter wrote it, anything else as it is, and either way
 * with the provider's object ids cut to their kind (Stripe's, the only provider so far: payments/index.ts).
 */
export function logged(e: unknown): string {
  return cutIds(e instanceof PaymentError ? e.message : String(e));
}

/**
 * How both webhooks end (sellers' events in services/orders.ts, platform billing's in billing/): a provider call that
 * failed in a way sending the event again could fix throws ServiceError("not_ready"), so the route answers 503 and the
 * provider sends it again; a call the provider refused for good is logged and the event dropped (200). Anything else
 * isn't the provider's and is thrown as it is.
 */
export async function webhookWork(provider: string, event: { id: string; name: string }, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e) {
    const failed = e instanceof PaymentError ? e : e instanceof ServiceError && e.cause instanceof PaymentError ? e.cause : null;
    if (!failed) throw e;
    // A call made here hasn't been logged yet (checkout's calls log their own).
    if (failed === e) console.error(`${provider} webhook ${event.name} (${event.id}): a ${provider} call failed: ${logged(failed)}`);
    if (failed.retryable) throw new ServiceError("not_ready", `${provider} didn't answer. Send the event again.`);
    console.warn(`${provider} webhook ${event.name} (${event.id}) skipped: ${provider} refused it.`);
  }
}
