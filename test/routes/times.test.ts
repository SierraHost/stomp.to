import { describe, expect, it } from "vitest";
import type { PageView } from "../../src/worker/services/pages";
import { call, signIn, uniqueHandle } from "../helpers";

const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" };
const TIMES = {
  timeZone: "America/Chicago",
  entries: [
    { day: 0, start: "11:00", end: "12:15", label: "Contemporary" },
    { day: 0, start: "09:00", label: "Traditional" },
    { day: 3, start: "19:00", label: "Bible study" },
  ],
};

type Node = Record<string, unknown> & { "@type": string; "@id"?: string };

/** A church page from the editor API: a contact card with only an address and service times. */
async function churchPage() {
  const cookie = await signIn();
  const handle = uniqueHandle("grace");
  await call("/api/page", { method: "POST", cookie, json: { handle } });
  await call("/api/page/profile", { method: "PATCH", cookie, json: { displayName: "Grace Church" } });
  const res = await call("/api/page/blocks", { method: "POST", cookie, json: { type: "contact", website: "", address: "1 Main St, Austin, TX", times: TIMES } });
  expect(res.status).toBe(200);
  const page = (await res.json()) as PageView;
  const card = page.blocks.find((b) => b.type === "contact");
  if (!card || card.type !== "contact") throw new Error("no card");
  return { cookie, handle, page, card };
}

const graphOf = (html: string) => (JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]!) as { "@context": string; "@graph": Node[] });

describe("weekly times on the contact card", () => {
  it("round-trips through the editor API: added, replaced, refused when wrong, removed", async () => {
    const { cookie, card } = await churchPage();
    expect(card.card.times).toEqual({
      title: "Service times",
      timeZone: "America/Chicago",
      entries: [
        { day: 0, start: "09:00", label: "Traditional" },
        { day: 0, start: "11:00", end: "12:15", label: "Contemporary" },
        { day: 3, start: "19:00", label: "Bible study" },
      ],
    });
    let res = await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { times: { title: "Hours", timeZone: "Europe/London", entries: [{ day: 1, start: "09:00", end: "17:00" }] } } });
    expect(res.status).toBe(200);
    const edited = ((await res.json()) as PageView).blocks.find((b) => b.id === card.id);
    expect(edited?.type === "contact" && edited.card.times).toEqual({ title: "Hours", timeZone: "Europe/London", entries: [{ day: 1, start: "09:00", end: "17:00" }] });

    res = await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { times: { timeZone: "Nowhere/Land", entries: [{ day: 1, start: "09:00" }] } } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("Use a place-based time zone, like America/New_York.");
    res = await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { times: { timeZone: "EST", entries: [{ day: 1, start: "09:00" }] } } });
    expect(res.status).toBe(400);

    res = await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { times: { timeZone: "UTC", entries: [] } } });
    const cleared = ((await res.json()) as PageView).blocks.find((b) => b.id === card.id);
    expect(cleared?.type === "contact" && cleared.card.times).toBeNull();
  });

  it("shows the times, the address and the zone on the page, above Save contact", async () => {
    const { handle } = await churchPage();
    const html = await (await call(`/${handle}`, { headers: browser })).text();
    const card = html.slice(html.indexOf('<li class="contact">'), html.indexOf("</li>", html.indexOf('class="times"')));
    expect(card).toContain('<p class="section">Service times</p>');
    expect(card).toMatch(/<dt>Sunday<\/dt>\s*<dd>\s*<span>\s*9:00 AM\s*<small>Traditional<\/small>\s*<\/span>\s*<span>\s*11:00 AM–12:15 PM\s*<small>Contemporary<\/small>/);
    expect(card).toMatch(/<dt>Wednesday<\/dt>\s*<dd>\s*<span>\s*7:00 PM\s*<small>Bible study<\/small>/);
    expect(card).toContain('<p class="where">1 Main St, Austin, TX</p>');
    expect(card).toContain("Times in Central Time");
    expect(html.indexOf('class="times"')).toBeLessThan(html.indexOf(`href="/${handle}/contact.vcf"`));
    expect(html).toContain("Save contact");
  });

  it("publishes the times as schema.org Events with weekly Schedules at the card's address", async () => {
    const { handle } = await churchPage();
    const ld = graphOf(await (await call(`/${handle}`, { headers: browser })).text());
    expect(ld["@context"]).toBe("https://schema.org");
    const url = `https://stomp.test/${handle}`;
    const person = ld["@graph"].find((n) => n["@type"] === "ProfilePage")!.mainEntity as Node;
    expect(person["@id"]).toBe(`${url}#person`);
    expect(ld["@graph"].find((n) => n["@type"] === "Place")).toEqual({ "@type": "Place", "@id": `${url}#place`, name: "Grace Church", address: "1 Main St, Austin, TX" });
    const events = ld["@graph"].filter((n) => n["@type"] === "Event");
    expect(events.map((e) => e.name)).toEqual(["Traditional", "Contemporary", "Bible study"]);
    expect(events[1]).toEqual({
      "@type": "Event",
      "@id": `${url}#times-2`,
      name: "Contemporary",
      url,
      // The next Sunday's service, dated when the page is rendered, in Chicago's offset that day.
      startDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T11:00:00-0[56]:00$/),
      endDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T12:15:00-0[56]:00$/),
      eventSchedule: [{ "@type": "Schedule", repeatFrequency: "P1W", byDay: ["https://schema.org/Sunday"], startTime: "11:00:00", endTime: "12:15:00", duration: "PT1H15M", scheduleTimezone: "America/Chicago" }],
      location: { "@id": `${url}#place` },
      organizer: { "@id": `${url}#person` },
    });
    // Every Event is dated: its next time, within the coming week, on the right day.
    for (const [e, weekday] of events.map((e, i) => [e, [0, 0, 3][i]] as const)) {
      const start = e.startDate as string;
      expect(new Date(`${start.slice(0, 10)}T00:00:00Z`).getUTCDay(), start).toBe(weekday);
      expect(Date.parse(start)).toBeGreaterThan(Date.now() - 2 * 60 * 1000);
      expect(Date.parse(start)).toBeLessThanOrEqual(Date.now() + 7 * 24 * 60 * 60 * 1000);
    }
    // Every reference points at a node in the graph.
    const ids = new Set(ld["@graph"].flatMap((n) => [n["@id"], (n.mainEntity as Node | undefined)?.["@id"]]).filter(Boolean));
    for (const e of events) {
      expect(ids.has((e.location as Node)["@id"])).toBe(true);
      expect(ids.has((e.organizer as Node)["@id"])).toBe(true);
    }
  });

  it("leaves Events out of the graph when the card has no address, but shows the times everywhere else", async () => {
    const { cookie, handle, card } = await churchPage();
    const res = await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { address: "" } });
    expect(res.status).toBe(200);
    const html = await (await call(`/${handle}`, { headers: browser })).text();
    // Search engines need a place (and a date) for an Event.
    expect(graphOf(html)["@graph"].some((n) => n["@type"] === "Event" || n["@type"] === "Place")).toBe(false);
    expect(html).toContain('class="times"');
    const json = (await (await call(`/${handle}/profile.json`)).json()) as { blocks: { type: string; times?: { title: string } }[] };
    expect(json.blocks.find((b) => b.type === "contact")?.times?.title).toBe("Service times");
    expect(await (await call(`/${handle}/llms.txt`)).text()).toContain("  - Service times (Central Time, America/Chicago): ");
  });

  it("escapes a script in the times title or a label, on the page and in the structured data", async () => {
    const { cookie, handle, card } = await churchPage();
    const title = "<script>alert(1)</script>";
    const label = "</script><script>alert(2)</script>";
    const res = await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { times: { title, timeZone: "America/Chicago", entries: [{ day: 0, start: "09:00" }, { day: 0, start: "11:00", label }] } } });
    expect(res.status).toBe(200);
    const html = await (await call(`/${handle}`, { headers: browser })).text();
    expect(html).not.toContain("<script>alert(");
    expect(html).not.toContain("</script><script>alert(2)");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;/script&gt;&lt;script&gt;alert(2)&lt;/script&gt;");
    // The JSON-LD still parses, with the text as typed.
    const events = graphOf(html)["@graph"].filter((n) => n["@type"] === "Event");
    expect(events.map((e) => e.name)).toEqual([title, label]);
  });

  it("leaves the graph and page alone when a card has no times, or is hidden", async () => {
    const { cookie, handle, card } = await churchPage();
    await call(`/api/page/blocks/${card.id}`, { method: "PATCH", cookie, json: { visible: false } });
    const html = await (await call(`/${handle}`, { headers: browser })).text();
    expect(graphOf(html)["@graph"].some((n) => n["@type"] === "Event" || n["@type"] === "Place")).toBe(false);
    expect(html).not.toContain('class="times"');
  });

  it("puts the times in profile.json, llms.txt and the contact file", async () => {
    const { handle } = await churchPage();
    const json = (await (await call(`/${handle}/profile.json`)).json()) as { blocks: { type: string }[] };
    expect(json.blocks.find((b) => b.type === "contact")).toMatchObject({
      address: "1 Main St, Austin, TX",
      times: {
        title: "Service times",
        timeZone: "America/Chicago",
        timeZoneName: "Central Time",
        summary: "Sundays 9:00 AM (Traditional) and 11:00 AM–12:15 PM (Contemporary); Wednesdays 7:00 PM (Bible study)",
        entries: [
          { day: "Sunday", start: "09:00", label: "Traditional" },
          { day: "Sunday", start: "11:00", end: "12:15", label: "Contemporary" },
          { day: "Wednesday", start: "19:00", label: "Bible study" },
        ],
      },
    });
    const llms = await (await call(`/${handle}/llms.txt`)).text();
    expect(llms).toContain("  - Address: 1 Main St, Austin, TX\n");
    expect(llms).toContain("  - Service times (Central Time, America/Chicago): Sundays 9:00 AM (Traditional) and 11:00 AM–12:15 PM (Contemporary); Wednesdays 7:00 PM (Bible study)\n");
    const vcf = (await (await call(`/${handle}/contact.vcf`, { headers: browser })).text()).replace(/\r\n /g, "");
    expect(vcf).toContain("FN:Grace Church\r\n");
    expect(vcf).toContain("ADR;TYPE=WORK:;;1 Main St\\, Austin\\, TX;;;;\r\n");
    expect(vcf).toContain("NOTE:Service times: Sundays 9:00 AM (Traditional) and 11:00 AM–12:15 PM (Contemporary)\\; Wednesdays 7:00 PM (Bible study) (Central Time)\r\n");
  });
});
