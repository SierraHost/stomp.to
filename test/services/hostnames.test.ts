import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { lookupDns, setDnsFetch, setDnsLookup } from "../../src/worker/services/dns";
import { customHostnames, domainsConfig, HostnameError, setHostnamesFetch } from "../../src/worker/services/hostnames";
import { DOMAIN_VARS, fakeCloudflare, type FakeCloudflare, offlineCloudflareFetch } from "../fixtures/cloudflare";
import { fakeDns } from "../fixtures/dns";

const on = (extra: Partial<Env> = {}) => ({ ...env, ...DOMAIN_VARS, ...extra }) as Env;

let fake: FakeCloudflare;
beforeEach(() => {
  fake = fakeCloudflare();
  setHostnamesFetch(fake.fetch);
});
afterEach(() => {
  setHostnamesFetch(offlineCloudflareFetch);
  setDnsFetch(undefined);
  setDnsLookup(fakeDns());
  vi.restoreAllMocks();
});

const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

describe("domainsConfig", () => {
  it("is on only with the zone, the token, the target and the site's address", () => {
    expect(domainsConfig(on())).toEqual({ zoneId: "zone_test", token: "cf_test_token", target: "domains.example.com", site: "https://stomp.test" });
    for (const name of Object.keys(DOMAIN_VARS)) expect(domainsConfig(on({ [name]: "" })), name).toBeNull();
    expect(domainsConfig(env as Env)).toBeNull();
    expect(customHostnames(env as Env)).toBeNull();
  });

  it("takes the target in any case, without dots at its ends, and refuses one that isn't a host name", () => {
    expect(domainsConfig(on({ CUSTOM_DOMAINS_TARGET: " .Domains.Example.COM. " }))?.target).toBe("domains.example.com");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(domainsConfig(on({ CUSTOM_DOMAINS_TARGET: "https://domains.example.com/" }))).toBeNull();
    expect(domainsConfig(on({ CUSTOM_DOMAINS_TARGET: "localhost" }))).toBeNull();
  });
});

describe("Cloudflare's custom hostnames", () => {
  it("creates a hostname in the zone with the token, for an HTTP-checked certificate", async () => {
    const created = await customHostnames(on())!.create("www.client.org");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ method: "POST", path: "/client/v4/zones/zone_test/custom_hostnames", auth: "Bearer cf_test_token" });
    expect(fake.calls[0]!.body).toMatchObject({ hostname: "www.client.org", ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } } });
    expect(created).toMatchObject({ hostname: "www.client.org", active: false, status: "pending" });
    expect(created.id).toBeTruthy();
  });

  it("reads, finds and removes it", async () => {
    const hostnames = customHostnames(on())!;
    const { id } = await hostnames.create("www.client.org");
    fake.activate("www.client.org");
    expect(await hostnames.get(id)).toMatchObject({ id, active: true, status: "active", sslStatus: "active", errors: [] });
    expect((await hostnames.find("www.client.org"))?.id).toBe(id);
    expect(await hostnames.find("links.client.org")).toBeNull();
    expect(await hostnames.get("missing")).toBeNull();
    await hostnames.remove(id);
    expect(fake.hostnames.size).toBe(0);
    await expect(hostnames.remove("missing")).resolves.toBeUndefined();
  });

  it("is active only when the hostname and its certificate both are, and gives Cloudflare's errors", async () => {
    const hostnames = customHostnames(on())!;
    const { id } = await hostnames.create("www.client.org");
    fake.setStatus("www.client.org", "active");
    expect(await hostnames.get(id)).toMatchObject({ active: false, status: "active", sslStatus: "initializing" });
    fake.setStatus("www.client.org", "pending", ["custom hostname does not CNAME to this zone."]);
    expect((await hostnames.get(id))?.errors).toEqual(["custom hostname does not CNAME to this zone."]);
  });

  it("says what went wrong: taken, invalid or unavailable", async () => {
    const hostnames = customHostnames(on())!;
    await hostnames.create("www.client.org");
    const taken = await refusal(hostnames.create("www.client.org"));
    expect(taken).toBeInstanceOf(HostnameError);
    expect(taken).toMatchObject({ code: "taken" });
    fake.refuse("bad.client.org", "That hostname isn't allowed.");
    expect(await refusal(hostnames.create("bad.client.org"))).toMatchObject({ code: "invalid", message: "That hostname isn't allowed." });
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.down = true;
    expect(await refusal(hostnames.create("links.client.org"))).toMatchObject({ code: "unavailable" });
    expect(await refusal(hostnames.get("x"))).toMatchObject({ code: "unavailable" });
    setHostnamesFetch(async () => {
      throw new TypeError("network down");
    });
    expect(await refusal(hostnames.create("links.client.org"))).toMatchObject({ code: "unavailable" });
  });

  it("blames our API token, not the domain, when Cloudflare refuses it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const hostnames = customHostnames(on())!;
    const plain = { code: "unavailable", tokenRefused: true, message: "Custom domains aren't working right now. Try again later." };
    // As Cloudflare answered a wrong token live: 400, code 9106.
    fake.tokenRefused = { status: 400, code: 9106, message: "Authentication failed (status: 400)" };
    const wrong = await refusal(hostnames.create("www.client.org"));
    expect(wrong).toBeInstanceOf(HostnameError);
    expect(wrong).toMatchObject(plain);
    const said = error.mock.calls.flat().map(String).join(" ");
    expect(said).toContain("zone_test");
    expect(said).toContain("refused the API token (400, code 9106)");
    expect(said).not.toContain("cf_test_token");
    expect(said).not.toContain("Authentication failed");
    // A token without the zone's permission: 403, code 9109.
    fake.tokenRefused = { status: 403, code: 9109, message: "Unauthorized to access requested resource" };
    expect(await refusal(hostnames.create("www.client.org"))).toMatchObject(plain);
    expect(await refusal(hostnames.find("www.client.org"))).toMatchObject(plain);
    expect(await refusal(hostnames.get("cfh_1"))).toMatchObject(plain);
    expect(await refusal(hostnames.remove("cfh_1"))).toMatchObject(plain);
    // Every one of Cloudflare's codes for a refused token, at any status; and 401 or 403 with any code, or none.
    for (const code of [6003, 6111, 9103, 9106, 9109, 10000, 10001]) {
      fake.tokenRefused = { status: 400, code, message: "Refused" };
      expect(await refusal(hostnames.create("www.client.org")), String(code)).toMatchObject(plain);
    }
    for (const status of [401, 403]) {
      fake.tokenRefused = { status, message: "Refused" };
      expect(await refusal(hostnames.create("www.client.org")), String(status)).toMatchObject(plain);
    }
    expect(fake.hostnames.size).toBe(0);
    // Other refusals are still the domain's or Cloudflare's.
    fake.tokenRefused = null;
    fake.refuse("bad.client.org", "That hostname isn't allowed.");
    expect(await refusal(hostnames.create("bad.client.org"))).toMatchObject({ code: "invalid", tokenRefused: false });
    fake.down = true;
    expect(await refusal(hostnames.create("links.client.org"))).toMatchObject({ code: "unavailable", tokenRefused: false });
  });

  it("never logs the token", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    fake.down = true;
    await refusal(customHostnames(on())!.create("www.client.org"));
    expect(error).toHaveBeenCalled();
    expect(error.mock.calls.flat().map(String).join(" ")).not.toContain("cf_test_token");
    expect(error.mock.calls.flat().map(String).join(" ")).toContain("zone_test");
  });
});

describe("DNS lookups", () => {
  it("asks DNS over HTTPS, in lowercase without the trailing dot", async () => {
    setDnsLookup(undefined);
    const asked: string[] = [];
    setDnsFetch(async (input, init) => {
      const url = new URL(String(input));
      asked.push(`${url.searchParams.get("type")} ${url.searchParams.get("name")} ${new Headers(init?.headers).get("accept")}`);
      const type = url.searchParams.get("type");
      return Response.json(
        type === "CNAME"
          ? { Status: 0, Answer: [{ name: "www.client.org.", type: 5, TTL: 300, data: "K7F3Q9X2AB.domains.example.com." }] }
          : { Status: 0, Answer: [{ name: "client.org.", type: 2, TTL: 300, data: "NS1.DOMAINCONTROL.COM." }, { name: "client.org.", type: 2, TTL: 300, data: "ns2.domaincontrol.com." }] },
      );
    });
    expect(await lookupDns("www.client.org", "CNAME")).toEqual(["k7f3q9x2ab.domains.example.com"]);
    expect(await lookupDns("client.org", "NS")).toEqual(["ns1.domaincontrol.com", "ns2.domaincontrol.com"]);
    expect(asked[0]).toBe("CNAME www.client.org application/dns-json");
  });

  it("gives no records for a name that has none, and null when the resolver couldn't answer", async () => {
    setDnsLookup(undefined);
    setDnsFetch(async () => Response.json({ Status: 3 }));
    expect(await lookupDns("www.client.org", "CNAME")).toEqual([]);
    setDnsFetch(async () => Response.json({ Status: 2 }));
    expect(await lookupDns("www.client.org", "CNAME")).toBeNull();
    setDnsFetch(async () => new Response("down", { status: 500 }));
    expect(await lookupDns("www.client.org", "CNAME")).toBeNull();
    setDnsFetch(async () => {
      throw new TypeError("network down");
    });
    expect(await lookupDns("www.client.org", "CNAME")).toBeNull();
  });

  it("answers nothing in tests unless a test says otherwise", async () => {
    expect(await lookupDns("www.client.org", "CNAME")).toEqual([]);
    setDnsLookup(fakeDns({ "CNAME www.client.org": ["abc.domains.example.com."] }));
    expect(await lookupDns("WWW.client.org", "CNAME")).toEqual(["abc.domains.example.com"]);
  });
});
