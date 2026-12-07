import { describe, expect, it } from "vitest";
import { VERIFY_SNIPPET, WEBHOOK_EVENT_INFO, WEBHOOK_EVENTS, webhookInputSchema, webhookPatchSchema, webhookUrlSchema } from "../../src/shared/webhooks";

/** The first problem zod finds, as the editor and the API show it. */
const problem = (schema: { safeParse(v: unknown): { success: boolean; error?: { issues: { message: string }[] } } }, value: unknown) => schema.safeParse(value).error?.issues[0]?.message;

describe("a webhook's address", () => {
  it("takes an https address on a domain, with or without a query and the default port", () => {
    expect(webhookUrlSchema.parse("https://hooks.example.com/abc?x=1")).toBe("https://hooks.example.com/abc?x=1");
    expect(webhookUrlSchema.safeParse("https://hooks.example.com:443/a").success).toBe(true);
    expect(webhookUrlSchema.parse("  https://hooks.example.com/a  ")).toBe("https://hooks.example.com/a");
  });

  it("refuses what isn't https", () => {
    expect(problem(webhookUrlSchema, "http://hooks.example.com/")).toBe("Use an https:// address.");
    expect(problem(webhookUrlSchema, "hooks.example.com/a")).toBe("Enter the full address, starting with https://");
  });

  it("refuses localhost, IP addresses and names without a domain", () => {
    for (const url of ["https://localhost/x", "https://localhost./x", "https://intranet/x", "https://intranet./x", "https://192.168.0.10/x", "https://[::1]/x", "https://app.localhost/x", "https://0x7f.1/x"]) {
      expect(problem(webhookUrlSchema, url), url).toBe("Use your server's domain name, not an IP address or localhost.");
    }
  });

  it("refuses a user name and password, a port, and an address over 400 characters", () => {
    expect(problem(webhookUrlSchema, "https://user:pw@hooks.example.com/")).toBe("Leave the user name and password out of the address.");
    expect(problem(webhookUrlSchema, "https://hooks.example.com:3000/")).toBe("Leave the port out of the address.");
    const long = `https://hooks.example.com/${"a".repeat(401 - "https://hooks.example.com/".length)}`;
    expect(long).toHaveLength(401);
    expect(problem(webhookUrlSchema, long)).toBe("Keep the address to 400 characters.");
    expect(webhookUrlSchema.safeParse(long.slice(0, 400)).success).toBe(true);
  });
});

describe("a new webhook", () => {
  const url = "https://hooks.example.com/a";

  it("needs at least one event, from the list, each once", () => {
    expect(problem(webhookInputSchema, { url, events: [] })).toBe("Pick at least one event.");
    expect(webhookInputSchema.parse({ url, events: ["order.paid", "order.paid"] }).events).toEqual(["order.paid"]);
    expect(webhookInputSchema.safeParse({ url, events: ["order.shipped"] }).success).toBe(false);
    expect(webhookInputSchema.parse({ url, events: [...WEBHOOK_EVENTS] }).events).toEqual([...WEBHOOK_EVENTS]);
  });

  it("names every event in words", () => {
    expect(Object.keys(WEBHOOK_EVENT_INFO).sort()).toEqual([...WEBHOOK_EVENTS].sort());
    expect(WEBHOOK_EVENT_INFO["order.paid"].label).toBe("New sale");
  });
});

describe("changing a webhook", () => {
  it("changes its events or turns it back on, and nothing else", () => {
    expect(() => webhookPatchSchema.parse({})).toThrow();
    expect(() => webhookPatchSchema.parse({ paused: true })).toThrow();
    expect(webhookPatchSchema.parse({ paused: false })).toEqual({ paused: false });
    expect(webhookPatchSchema.parse({ events: ["page.changed"] })).toEqual({ events: ["page.changed"] });
  });
});

describe("the verification example", () => {
  it("checks the timestamp and the signature in constant time", () => {
    for (const s of ["x-stomp-timestamp", "x-stomp-signature", "timingSafeEqual", "300"]) expect(VERIFY_SNIPPET).toContain(s);
  });
});
