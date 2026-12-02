import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("www host", () => {
  it("permanently redirects www to the bare domain, keeping path and query", async () => {
    const res = await exports.default.fetch(new Request("https://www.stomp.test/alice?ref=bio", { redirect: "manual" }));
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://stomp.test/alice?ref=bio");
  });
});
