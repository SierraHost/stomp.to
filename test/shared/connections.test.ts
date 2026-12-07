import { describe, expect, it } from "vitest";
import { AUDIENCE_INFO, AUDIENCE_KINDS, connectionInputSchema, connectionOptionsSchema } from "../../src/shared/connections";

const mailchimp = { kind: "mailchimp", values: { apiKey: "abc-us21", listId: "l1" } };
const kit = { kind: "kit", values: { apiKey: "k" } };
const firstMessage = (r: { success: boolean; error?: { issues: { message: string }[] } }) => r.error?.issues[0]?.message;

describe("what a connection sends", () => {
  it("takes who to send, the opt-in choice and the pages on a Mailchimp connection", () => {
    const r = connectionInputSchema.safeParse({ ...mailchimp, sends: ["swaps"], optIn: true, scope: "pages", pageIds: ["p1"] });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ sends: ["swaps"], optIn: true, scope: "pages", pageIds: ["p1"] });
  });

  it("needs someone to send", () => {
    expect(firstMessage(connectionInputSchema.safeParse({ ...mailchimp, sends: [] }))).toBe("Choose who to send.");
    expect(firstMessage(connectionOptionsSchema.safeParse({ sends: [] }))).toBe("Choose who to send.");
  });

  it("keeps contacts, message senders and several pages to Mailchimp for now", () => {
    expect(firstMessage(connectionInputSchema.safeParse({ ...kit, sends: ["swaps"] }))).toBe("Only Mailchimp can get contacts and message senders for now.");
    expect(connectionInputSchema.safeParse({ ...kit, sends: ["subscribers"] }).success).toBe(true);
    expect(firstMessage(connectionInputSchema.safeParse({ ...kit, scope: "all" }))).toBe("Only Mailchimp connections can cover several pages for now.");
    expect(connectionInputSchema.safeParse({ ...kit, scope: "page" }).success).toBe(true);
  });

  it("needs a page when choosing pages", () => {
    expect(firstMessage(connectionInputSchema.safeParse({ ...mailchimp, scope: "pages" }))).toBe("Choose at least one page.");
    expect(firstMessage(connectionInputSchema.safeParse({ ...mailchimp, scope: "pages", pageIds: [] }))).toBe("Choose at least one page.");
  });

  it("reads a connection made the old way as it always was", () => {
    const r = connectionInputSchema.safeParse(mailchimp);
    expect(r.success).toBe(true);
    expect(r.data?.sends).toBeUndefined();
    expect(r.data?.scope).toBeUndefined();
  });

  it("tags each kind, keeping subscribers' tag as it was", () => {
    expect(AUDIENCE_KINDS).toEqual(["subscribers", "swaps", "contacts", "messages"]);
    expect(AUDIENCE_INFO.subscribers.tag).toBe("stomp.to");
    expect(AUDIENCE_INFO.swaps.tag).toBe("stomp.to swap");
    expect(AUDIENCE_INFO.contacts.tag).toBe("stomp.to contact");
    expect(AUDIENCE_INFO.messages.tag).toBe("stomp.to message");
  });
});
