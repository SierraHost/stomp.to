import { describe, expect, it } from "vitest";
import { vcard } from "../../src/shared/contact";
import { blockInputSchema, blockPatchSchema, weeklyTimesSchema } from "../../src/shared/schema";
import {
  canonicalTimeZone,
  dayTimes,
  formatRange,
  formatTime,
  groupByDay,
  nextOccurrence,
  normalizeTimes,
  publicTimes,
  readTimes,
  type TimeEntry,
  timesEvents,
  timesSummary,
  type WeeklyTimes,
  zoneName,
} from "../../src/shared/times";

const church: WeeklyTimes = {
  title: "Service times",
  timeZone: "America/Chicago",
  entries: [
    { day: 0, start: "09:00", label: "Traditional" },
    { day: 0, start: "11:00", end: "12:15", label: "Contemporary" },
    { day: 3, start: "19:00", label: "Bible study" },
  ],
};

const issues = (input: unknown) => {
  const r = weeklyTimesSchema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

describe("weekly times helpers", () => {
  it("accepts place-based IANA zones in any case, and UTC", () => {
    expect(canonicalTimeZone("America/Chicago")).toBe("America/Chicago");
    expect(canonicalTimeZone("america/chicago")).toBe("America/Chicago");
    expect(canonicalTimeZone("America/new_york")).toBe("America/New_York");
    expect(canonicalTimeZone(" Europe/London ")).toBe("Europe/London");
    expect(canonicalTimeZone("America/Argentina/Salta")).toBe("America/Argentina/Salta");
    expect(canonicalTimeZone("UTC")).toBe("UTC");
    expect(canonicalTimeZone("utc")).toBe("UTC");
    expect(canonicalTimeZone("Etc/UTC")).toBe("UTC");
  });

  it("refuses abbreviations, offsets, old aliases and made-up names", () => {
    // Intl takes "EST" as Panama (no daylight saving): a New York church would be an hour off all summer.
    for (const zone of ["EST", "PST", "CST", "MST", "HST", "EST5EDT", "GMT", "Etc/GMT", "Etc/GMT+5", "+05:00", "-0600", "US/Eastern", "Canada/Pacific", "Central", "Mars/Olympus", "America/Nowhere", ""]) {
      expect(canonicalTimeZone(zone), zone).toBeNull();
    }
  });

  it("accepts every zone the editor's picker offers", () => {
    const offered = Intl.supportedValuesOf("timeZone");
    expect(offered.length).toBeGreaterThan(300);
    expect(offered.filter((zone) => canonicalTimeZone(zone) === null)).toEqual([]);
  });

  it("names a zone the way people say it", () => {
    expect(zoneName("America/Chicago")).toBe("Central Time");
    expect(zoneName("America/New_York")).toBe("Eastern Time");
  });

  it("formats 24-hour times and ranges on a 12-hour clock", () => {
    expect(formatTime("09:00")).toBe("9:00 AM");
    expect(formatTime("00:15")).toBe("12:15 AM");
    expect(formatTime("12:00")).toBe("12:00 PM");
    expect(formatTime("18:30")).toBe("6:30 PM");
    expect(formatRange({ start: "09:00" })).toBe("9:00 AM");
    expect(formatRange({ start: "09:00", end: "10:15" })).toBe("9:00–10:15 AM");
    expect(formatRange({ start: "11:00", end: "12:15" })).toBe("11:00 AM–12:15 PM");
    expect(formatRange({ start: "22:00", end: "01:00" })).toBe("10:00 PM–1:00 AM");
    expect(formatRange({ start: "21:00", end: "20:00" })).toBe("9:00 PM–8:00 PM");
  });

  it("puts each day's times in words", () => {
    expect(dayTimes([{ day: 0, start: "09:00" }, { day: 0, start: "11:00" }])).toBe("9:00 and 11:00 AM");
    expect(dayTimes([{ day: 0, start: "08:00" }, { day: 0, start: "09:30" }, { day: 0, start: "11:00" }])).toBe("8:00, 9:30 and 11:00 AM");
    expect(dayTimes([{ day: 0, start: "09:00" }, { day: 0, start: "18:00" }])).toBe("9:00 AM and 6:00 PM");
    expect(dayTimes(church.entries.slice(0, 2))).toBe("9:00 AM (Traditional) and 11:00 AM–12:15 PM (Contemporary)");
  });

  it("sums up the week, sharing phrases between days with the same times", () => {
    expect(timesSummary(church)).toBe("Sundays 9:00 AM (Traditional) and 11:00 AM–12:15 PM (Contemporary); Wednesdays 7:00 PM (Bible study)");
    const shop: TimeEntry[] = [1, 2, 3, 4, 5].map((d) => ({ day: d as TimeEntry["day"], start: "09:00", end: "17:00" }));
    expect(timesSummary({ entries: [...shop, { day: 6, start: "10:00", end: "14:00" }] })).toBe("Monday to Friday 9:00 AM–5:00 PM; Saturdays 10:00 AM–2:00 PM");
    expect(timesSummary({ entries: [{ day: 0, start: "10:00" }, { day: 6, start: "17:00" }, { day: 3, start: "10:00" }] })).toBe("Sundays and Wednesdays 10:00 AM; Saturdays 5:00 PM");
  });

  it("groups by day in week order, Sunday first", () => {
    const days = groupByDay([{ day: 3, start: "19:00" }, { day: 0, start: "11:00" }, { day: 0, start: "09:00" }]);
    expect(days.map((d) => [d.name, d.entries.map((e) => e.start)])).toEqual([
      ["Sunday", ["09:00", "11:00"]],
      ["Wednesday", ["19:00"]],
    ]);
  });

  it("normalizes: default title, sorted, repeats and empty fields dropped, nothing left means null", () => {
    expect(normalizeTimes({ timeZone: "america/chicago", entries: [{ day: 3, start: "19:00", label: " " }, { day: 0, start: "09:00", end: "" }, { day: 0, start: "09:00" }] })).toEqual({
      title: "Service times",
      timeZone: "America/Chicago",
      entries: [{ day: 0, start: "09:00" }, { day: 3, start: "19:00" }],
    });
    expect(normalizeTimes({ title: "Hours", timeZone: "UTC", entries: [] })).toBeNull();
  });

  it("reads stored times defensively", () => {
    expect(readTimes(church)).toEqual(church);
    expect(readTimes(null)).toBeNull();
    expect(readTimes({ timeZone: "UTC", entries: "nope" })).toBeNull();
    expect(readTimes({ timeZone: "UTC", entries: [{ day: 9, start: "09:00" }, { day: 1, start: "9am" }] })).toBeNull();
    expect(readTimes({ timeZone: "UTC", entries: [{ day: 1, start: "09:00", end: "late", label: 4 }] })).toEqual({ title: "Service times", timeZone: "UTC", entries: [{ day: 1, start: "09:00" }] });
  });

  it("gives agents day names, the zone and a summary", () => {
    expect(publicTimes(church)).toEqual({
      title: "Service times",
      timeZone: "America/Chicago",
      timeZoneName: "Central Time",
      summary: "Sundays 9:00 AM (Traditional) and 11:00 AM–12:15 PM (Contemporary); Wednesdays 7:00 PM (Bible study)",
      entries: [
        { day: "Sunday", start: "09:00", label: "Traditional" },
        { day: "Sunday", start: "11:00", end: "12:15", label: "Contemporary" },
        { day: "Wednesday", start: "19:00", label: "Bible study" },
      ],
    });
  });

  it("finds the next time in the zone's own calendar, with the offset after a daylight saving change", () => {
    const sunday9 = { day: 0, start: "09:00" } as const;
    // Wednesday 7:00 AM in Chicago (daylight time); Sunday is after the clocks go back.
    expect(nextOccurrence(sunday9, "America/Chicago", new Date("2026-10-28T12:00:00Z"))).toEqual({ at: Date.parse("2026-11-01T15:00:00Z"), startDate: "2026-11-01T09:00:00-06:00" });
    // Friday noon (standard time); Sunday is after the clocks go forward.
    expect(nextOccurrence(sunday9, "America/Chicago", new Date("2026-03-06T18:00:00Z")).startDate).toBe("2026-03-08T09:00:00-05:00");
    // 2:30 doesn't happen that morning, so it's 3:30; 1:30 happens twice in autumn, so it's the first one.
    expect(nextOccurrence({ day: 0, start: "02:30" }, "America/Chicago", new Date("2026-03-06T18:00:00Z")).startDate).toBe("2026-03-08T03:30:00-05:00");
    expect(nextOccurrence({ day: 0, start: "01:30" }, "America/Chicago", new Date("2026-10-28T12:00:00Z")).startDate).toBe("2026-11-01T01:30:00-05:00");
    // Europe changes on a different Sunday, and London is +00:00 in winter.
    expect(nextOccurrence(sunday9, "Europe/London", new Date("2026-10-21T12:00:00Z")).startDate).toBe("2026-10-25T09:00:00+00:00");
    expect(nextOccurrence(sunday9, "Europe/London", new Date("2026-03-25T12:00:00Z")).startDate).toBe("2026-03-29T09:00:00+01:00");
    expect(nextOccurrence(sunday9, "UTC", new Date("2026-11-24T12:00:00Z")).startDate).toBe("2026-11-29T09:00:00+00:00");
  });

  it("finds the next time across midnight, by the zone's day rather than UTC's", () => {
    // Saturday 10:30 PM in Chicago is already Sunday in UTC: tonight's 11:00 PM is next, not one a week away.
    const lateSaturday = new Date("2026-11-29T04:30:00Z");
    expect(nextOccurrence({ day: 6, start: "23:00" }, "America/Chicago", lateSaturday).startDate).toBe("2026-11-28T23:00:00-06:00");
    expect(nextOccurrence({ day: 0, start: "09:00" }, "America/Chicago", lateSaturday).startDate).toBe("2026-11-29T09:00:00-06:00");
    // A time that ends after midnight ends the next day.
    expect(nextOccurrence({ day: 6, start: "22:45", end: "00:15" }, "America/Chicago", lateSaturday)).toMatchObject({ startDate: "2026-11-28T22:45:00-06:00", endDate: "2026-11-29T00:15:00-06:00" });
    // Wednesday 1:00 AM in Tokyo is still Tuesday in UTC: Tuesday's 11:00 PM has passed there.
    const earlyWednesday = new Date("2026-11-24T16:00:00Z");
    expect(nextOccurrence({ day: 2, start: "23:00" }, "Asia/Tokyo", earlyWednesday).startDate).toBe("2026-12-01T23:00:00+09:00");
    expect(nextOccurrence({ day: 3, start: "09:00", end: "10:00" }, "Asia/Tokyo", earlyWednesday)).toMatchObject({ startDate: "2026-11-25T09:00:00+09:00", endDate: "2026-11-25T10:00:00+09:00" });
  });

  it("counts a time starting this minute as next, and one already started as next week's", () => {
    const sundayTen = new Date("2026-11-29T16:00:00Z"); // 10:00 AM in Chicago
    expect(nextOccurrence({ day: 0, start: "10:00" }, "America/Chicago", sundayTen).startDate).toBe("2026-11-29T10:00:00-06:00");
    expect(nextOccurrence({ day: 0, start: "09:00" }, "America/Chicago", sundayTen).startDate).toBe("2026-12-06T09:00:00-06:00");
  });

  it("builds schema.org Events with weekly Schedules, one per label, dated by the next time", () => {
    const events = timesEvents(
      { title: "Mass times", timeZone: "America/Chicago", entries: [{ day: 0, start: "08:00", label: "Mass" }, { day: 0, start: "10:30", label: "Mass" }, { day: 6, start: "17:00", end: "18:00", label: "Mass" }, { day: 2, start: "22:30", end: "00:15" }, { day: 4, start: "22:30", end: "00:15" }] },
      // Tuesday noon in Chicago.
      { idPrefix: "https://stomp.to/grace#times", url: "https://stomp.to/grace", location: { "@id": "https://stomp.to/grace#place" }, organizer: { "@id": "https://stomp.to/grace#person" }, now: new Date("2026-11-24T18:00:00Z") },
    );
    expect(events).toEqual([
      {
        "@type": "Event",
        "@id": "https://stomp.to/grace#times-1",
        name: "Mass",
        url: "https://stomp.to/grace",
        // Saturday's Mass comes before Sunday's.
        startDate: "2026-11-28T17:00:00-06:00",
        endDate: "2026-11-28T18:00:00-06:00",
        eventSchedule: [
          { "@type": "Schedule", repeatFrequency: "P1W", byDay: ["https://schema.org/Sunday"], startTime: "08:00:00", scheduleTimezone: "America/Chicago" },
          { "@type": "Schedule", repeatFrequency: "P1W", byDay: ["https://schema.org/Sunday"], startTime: "10:30:00", scheduleTimezone: "America/Chicago" },
          { "@type": "Schedule", repeatFrequency: "P1W", byDay: ["https://schema.org/Saturday"], startTime: "17:00:00", endTime: "18:00:00", duration: "PT1H", scheduleTimezone: "America/Chicago" },
        ],
        location: { "@id": "https://stomp.to/grace#place" },
        organizer: { "@id": "https://stomp.to/grace#person" },
      },
      {
        "@type": "Event",
        "@id": "https://stomp.to/grace#times-2",
        name: "Mass times",
        url: "https://stomp.to/grace",
        startDate: "2026-11-24T22:30:00-06:00",
        endDate: "2026-11-25T00:15:00-06:00",
        // Same time on two days: one Schedule. Past midnight, so the duration says how long.
        eventSchedule: [{ "@type": "Schedule", repeatFrequency: "P1W", byDay: ["https://schema.org/Tuesday", "https://schema.org/Thursday"], startTime: "22:30:00", endTime: "00:15:00", duration: "PT1H45M", scheduleTimezone: "America/Chicago" }],
        location: { "@id": "https://stomp.to/grace#place" },
        organizer: { "@id": "https://stomp.to/grace#person" },
      },
    ]);
  });

  it("gives no Events for a zone it can't date correctly", () => {
    const at = { idPrefix: "https://stomp.to/grace#times", url: "https://stomp.to/grace", location: { "@id": "https://stomp.to/grace#place" }, now: new Date("2026-11-24T18:00:00Z") };
    expect(timesEvents({ ...church, timeZone: "EST" }, at)).toEqual([]);
    expect(timesEvents({ ...church, timeZone: "Nowhere/Land" }, at)).toEqual([]);
    expect(timesEvents(church, at)).toHaveLength(3);
  });

  it("puts the times in the contact file's notes", () => {
    const v = vcard({ name: "Grace Church", phone: null, email: null, company: "", jobTitle: "", website: null, address: "1 Main St, Austin, TX", times: church });
    expect(v.replace(/\r\n /g, "")).toContain("NOTE:Service times: Sundays 9:00 AM (Traditional) and 11:00 AM–12:15 PM (Contemporary)\\; Wednesdays 7:00 PM (Bible study) (Central Time)\r\n");
  });
});

describe("weekly times validation", () => {
  it("parses good times, filling in the title and the zone's spelling", () => {
    expect(weeklyTimesSchema.parse({ timeZone: "america/chicago", entries: [{ day: 0, start: "09:00", end: "10:00", label: " Early " }] })).toEqual({
      title: "Service times",
      timeZone: "America/Chicago",
      entries: [{ day: 0, start: "09:00", end: "10:00", label: "Early" }],
    });
  });

  it("treats an empty list as no times", () => {
    expect(weeklyTimesSchema.parse({ title: "Hours", timeZone: "UTC", entries: [] })).toBeNull();
  });

  it("refuses a bad day", () => {
    expect(issues({ timeZone: "UTC", entries: [{ day: 7, start: "09:00" }] })).toEqual(["Pick a day from 0 (Sunday) to 6 (Saturday)."]);
    expect(issues({ timeZone: "UTC", entries: [{ day: -1, start: "09:00" }] })).toEqual(["Pick a day from 0 (Sunday) to 6 (Saturday)."]);
    expect(issues({ timeZone: "UTC", entries: [{ day: 1.5, start: "09:00" }] })).toEqual(["Pick a day from 0 (Sunday) to 6 (Saturday)."]);
    expect(issues({ timeZone: "UTC", entries: [{ day: "Sunday", start: "09:00" }] })).toEqual(["Pick a day from 0 (Sunday) to 6 (Saturday)."]);
  });

  it("refuses a bad time", () => {
    for (const start of ["9:00", "24:00", "09:60", "9am", "09:00:00", ""]) {
      expect(issues({ timeZone: "UTC", entries: [{ day: 0, start }] }), start).toEqual(['Use 24-hour times, like "09:30" or "18:00".']);
    }
    expect(issues({ timeZone: "UTC", entries: [{ day: 0, start: "09:00", end: "5pm" }] })).toEqual(['Use 24-hour times, like "09:30" or "18:00".']);
    expect(issues({ timeZone: "UTC", entries: [{ day: 0, start: "09:00", end: "09:00" }] })).toEqual(["The end time has to be different from the start."]);
  });

  it("refuses a bad time zone, pointing to the place-based kind", () => {
    for (const timeZone of ["EST", "PST", "CST", "GMT", "Mars/Olympus", "+05:00", "Central", ""]) {
      expect(issues({ timeZone, entries: [{ day: 0, start: "09:00" }] }), timeZone).toEqual(["Use a place-based time zone, like America/New_York."]);
    }
    expect(weeklyTimesSchema.parse({ timeZone: "Etc/UTC", entries: [{ day: 0, start: "09:00" }] })?.timeZone).toBe("UTC");
  });

  it("refuses too many times, a long title or a long label", () => {
    const entries = Array.from({ length: 21 }, (_, i) => ({ day: i % 7, start: `${String(6 + Math.floor(i / 7)).padStart(2, "0")}:00` }));
    expect(issues({ timeZone: "UTC", entries })).toEqual(["Add up to 20 times."]);
    expect(weeklyTimesSchema.safeParse({ timeZone: "UTC", entries: entries.slice(0, 20) }).success).toBe(true);
    expect(issues({ title: "x".repeat(41), timeZone: "UTC", entries: [{ day: 0, start: "09:00" }] })).toEqual(["Keep the title to 40 characters."]);
    expect(issues({ timeZone: "UTC", entries: [{ day: 0, start: "09:00", label: "x".repeat(61) }] })).toEqual(["Keep each label to 60 characters."]);
  });

  it("is part of contact card inputs and edits", () => {
    const input = blockInputSchema.parse({ type: "contact", address: "1 Main St", times: { timeZone: "UTC", entries: [{ day: 0, start: "10:00" }] } });
    expect(input.type === "contact" && input.times).toEqual({ title: "Service times", timeZone: "UTC", entries: [{ day: 0, start: "10:00" }] });
    expect(blockPatchSchema.parse({ times: null }).times).toBeNull();
    expect(blockPatchSchema.parse({ times: { timeZone: "UTC", entries: [] } }).times).toBeNull();
    expect(blockPatchSchema.parse({}).times).toBeUndefined();
  });
});
