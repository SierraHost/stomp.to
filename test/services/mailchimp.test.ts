import { describe, expect, it } from "vitest";
import { CONTACT_TAGS, memberStatus, nameMerge, pageTag, subscriberHash } from "../../src/worker/services/mailchimp";

describe("Mailchimp helpers", () => {
  it("finds a member by the MD5 of their lowercase email, as Mailchimp does", async () => {
    expect(await subscriberHash("Fan@Example.com")).toBe("b0215f672117e282a7b3bbcbb8157ba1");
    expect(await subscriberHash("fan@example.com")).toBe("b0215f672117e282a7b3bbcbb8157ba1");
  });

  it("adds only subscribers as subscribed", () => {
    expect(memberStatus("subscribers", false)).toBe("subscribed");
    expect(memberStatus("subscribers", true)).toBe("subscribed");
    expect(memberStatus("swaps", false)).toBe("transactional");
    expect(memberStatus("swaps", true)).toBe("pending");
    expect(memberStatus("contacts", false)).toBe("transactional");
    expect(memberStatus("messages", true)).toBe("pending");
  });

  it("splits a name into the audience's name fields", () => {
    expect(nameMerge("Sam Lee Jr", ["FNAME", "LNAME"])).toEqual({ FNAME: "Sam", LNAME: "Lee Jr" });
    expect(nameMerge("Sam Lee", ["FNAME"])).toEqual({ FNAME: "Sam Lee" });
    expect(nameMerge("Sam", ["FNAME", "LNAME"])).toEqual({ FNAME: "Sam" });
    expect(nameMerge("  ", ["FNAME", "LNAME"])).toBeUndefined();
    expect(nameMerge(null, ["FNAME", "LNAME"])).toBeUndefined();
    expect(nameMerge("Sam Lee", [])).toBeUndefined();
    expect(nameMerge("Sam Lee", ["LNAME"])).toEqual({ LNAME: "Lee" });
  });

  it("tags a page's subscribers with its address, and everyone else with the address and their kind", () => {
    expect(pageTag("stomp.to/maya", "subscribers")).toBe("stomp.to/maya");
    expect(pageTag("stomp.to/maya", "swaps")).toBe("stomp.to/maya swap");
    expect(pageTag("stomp.to/maya", "contacts")).toBe("stomp.to/maya contact");
    expect(pageTag("stomp.to/maya", "messages")).toBe("stomp.to/maya message");
  });

  it("knows our tags for people who didn't subscribe", () => {
    expect([...CONTACT_TAGS].sort()).toEqual(["stomp.to contact", "stomp.to message", "stomp.to swap"]);
  });
});
