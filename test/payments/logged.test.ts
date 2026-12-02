import { describe, expect, it } from "vitest";
import { ServiceError } from "../../src/worker/errors";
import { logged, PaymentError } from "../../src/worker/payments";

describe("logged", () => {
  it("cuts provider ids out of every error, not only the provider's own", () => {
    expect(logged(new Error("No such checkout.session: cs_test_a1B2c3"))).toBe("Error: No such checkout.session: cs_…");
    expect(logged(new ServiceError("not_ready", "acct_123 and pi_456 failed"))).not.toMatch(/acct_123|pi_456/);
    expect(logged("refund re_9 of ch_8 failed")).toBe("refund re_… of ch_… failed");
    expect(logged(new PaymentError("invalid_request_error 404  No such customer: cus_X1", { retryable: false }))).toBe("invalid_request_error 404  No such customer: cus_…");
    // Already cut stays as it is; a free order's id isn't a provider's.
    expect(logged(new Error("cs_… and free_abc123"))).toBe("Error: cs_… and free_abc123");
  });
});
