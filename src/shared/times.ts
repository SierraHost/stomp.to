/**
 * Weekly times on a contact card: a church's service times, or a shop's opening hours. They're stored on the
 * contact block as `times` (shared/schema.ts checks them). Days run 0 (Sunday) to 6 (Saturday); times are
 * 24-hour "HH:MM" in the card's own IANA time zone. A time with an end before its start runs past midnight.
 */

export type Day = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type TimeEntry = { day: Day; start: string; end?: string; label?: string };
export type WeeklyTimes = { title: string; timeZone: string; entries: TimeEntry[] };

export const TIMES_LIMITS = { title: 40, label: 60, entries: 20 } as const;
export const DEFAULT_TIMES_TITLE = "Service times";
export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
/** A 24-hour time, "00:00" to "23:59". */
export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Place-based IANA names: an area, then a city ("America/Chicago", "America/Argentina/Salta", "Europe/London").
 * Old aliases like "US/Eastern" and fixed offsets like "Etc/GMT+5" aren't in these areas.
 */
const PLACE_ZONE = /^(Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)(\/[A-Za-z0-9_-]+){1,2}$/i;
const UTC_ZONE = /^(Etc\/)?UTC$/i;

/** What to tell someone whose time zone was refused. */
export const TIME_ZONE_HINT = "Use a place-based time zone, like America/New_York.";

/**
 * The zone's IANA name as Intl spells it ("america/chicago" → "America/Chicago"), or null unless it's a place
 * or UTC ("Etc/UTC" too). Abbreviations and offsets are refused: Intl reads "EST" as Panama, which has no
 * daylight saving, so a New York church that sent it would be an hour off all summer. "GMT" would be wrong in
 * London all summer the same way.
 */
export function canonicalTimeZone(zone: string): string | null {
  const z = zone.trim();
  if (UTC_ZONE.test(z)) return "UTC";
  if (!PLACE_ZONE.test(z)) return null;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: z }).resolvedOptions().timeZone;
    return PLACE_ZONE.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/** A zone's everyday name, like "Central Time" (the same in summer and winter); the IANA name if Intl has none. */
export function zoneName(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" }).formatToParts(new Date());
    return parts.find((p) => p.type === "timeZoneName")?.value || timeZone;
  } catch {
    return timeZone;
  }
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const sameEntry = (a: TimeEntry, b: TimeEntry) => a.day === b.day && a.start === b.start && a.end === b.end && a.label === b.label;

/** In week order, Sunday first, then by start time. */
export function sortEntries(entries: TimeEntry[]): TimeEntry[] {
  return [...entries].sort((a, b) => a.day - b.day || minutes(a.start) - minutes(b.start) || (a.label ?? "").localeCompare(b.label ?? ""));
}

/**
 * Times ready to store: the title filled in, the zone's IANA spelling, entries sorted with empty ends and labels
 * dropped, and exact repeats removed. No entries means no times (null).
 */
export function normalizeTimes(t: { title?: string; timeZone: string; entries: TimeEntry[] }): WeeklyTimes | null {
  const entries: TimeEntry[] = [];
  for (const e of sortEntries(t.entries)) {
    const label = e.label?.trim();
    const clean: TimeEntry = { day: e.day, start: e.start, ...(e.end && e.end !== e.start && { end: e.end }), ...(label && { label }) };
    if (!entries.some((x) => sameEntry(x, clean))) entries.push(clean);
  }
  if (entries.length === 0) return null;
  return { title: t.title?.trim() || DEFAULT_TIMES_TITLE, timeZone: canonicalTimeZone(t.timeZone) ?? t.timeZone, entries };
}

/** Stored times, read back defensively from a block's JSON. Anything malformed is dropped. */
export function readTimes(raw: unknown): WeeklyTimes | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.timeZone !== "string" || !Array.isArray(r.entries)) return null;
  const entries = r.entries.flatMap((e): TimeEntry[] => {
    if (!e || typeof e !== "object") return [];
    const { day, start, end, label } = e as Record<string, unknown>;
    if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6 || typeof start !== "string" || !HHMM.test(start)) return [];
    return [{ day: day as Day, start, ...(typeof end === "string" && HHMM.test(end) && { end }), ...(typeof label === "string" && label && { label }) }];
  });
  if (entries.length === 0) return null;
  return { title: typeof r.title === "string" && r.title ? r.title : DEFAULT_TIMES_TITLE, timeZone: r.timeZone, entries: sortEntries(entries) };
}

/** The days that have times, in week order, each with its times. */
export function groupByDay(entries: TimeEntry[]): { day: Day; name: string; entries: TimeEntry[] }[] {
  const days: { day: Day; name: string; entries: TimeEntry[] }[] = [];
  for (const e of sortEntries(entries)) {
    const last = days[days.length - 1];
    if (last?.day === e.day) last.entries.push(e);
    else days.push({ day: e.day, name: DAY_NAMES[e.day], entries: [e] });
  }
  return days;
}

const isMorning = (hhmm: string) => Number(hhmm.slice(0, 2)) < 12;
const clock = (hhmm: string) => `${Number(hhmm.slice(0, 2)) % 12 || 12}:${hhmm.slice(3, 5)}`;

/** "09:00" → "9:00 AM", "13:30" → "1:30 PM", "00:15" → "12:15 AM". */
export function formatTime(hhmm: string): string {
  return `${clock(hhmm)} ${isMorning(hhmm) ? "AM" : "PM"}`;
}

/** "9:00 AM", "9:00–10:15 AM", "11:00 AM–12:15 PM", or past midnight "10:00 PM–1:00 AM". */
export function formatRange(e: { start: string; end?: string }): string {
  if (!e.end) return formatTime(e.start);
  const sameHalf = isMorning(e.start) === isMorning(e.end) && e.end > e.start;
  return `${sameHalf ? clock(e.start) : formatTime(e.start)}–${formatTime(e.end)}`;
}

const andList = (items: string[]) => (items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

/** One day's times in words: "9:00 and 11:00 AM", or "9:00 AM (Traditional) and 11:00 AM–12:15 PM (Contemporary)". */
export function dayTimes(entries: TimeEntry[]): string {
  const bare = entries.every((e) => !e.end && !e.label) && new Set(entries.map((e) => isMorning(e.start))).size === 1;
  if (bare) return andList([...entries.slice(0, -1).map((e) => clock(e.start)), formatTime(entries[entries.length - 1]!.start)]);
  return andList(entries.map((e) => `${formatRange(e)}${e.label ? ` (${e.label})` : ""}`));
}

/**
 * The whole week in one line: "Sundays 9:00 and 11:00 AM; Wednesdays 7:00 PM (Bible study)". Days with the
 * same times share a phrase: three or more days in a row read "Monday to Friday", others "Saturdays and Sundays".
 */
export function timesSummary(t: Pick<WeeklyTimes, "entries">): string {
  const days = groupByDay(t.entries).map((d) => ({ ...d, text: dayTimes(d.entries) }));
  const phrases: string[] = [];
  const done = new Set<number>();
  for (const d of days) {
    if (done.has(d.day)) continue;
    const same = days.filter((x) => x.text === d.text);
    for (const x of same) done.add(x.day);
    const run = same.length >= 3 && same.every((x, i) => i === 0 || x.day === same[i - 1]!.day + 1);
    const when = run ? `${same[0]!.name} to ${same[same.length - 1]!.name}` : andList(same.map((x) => `${x.name}s`));
    phrases.push(`${when} ${d.text}`);
  }
  return phrases.join("; ");
}

/** The times for a visitor's AI (profile.json, the visitor MCP): day names, the zone, and a summary. */
export function publicTimes(t: WeeklyTimes) {
  return {
    title: t.title,
    timeZone: t.timeZone,
    timeZoneName: zoneName(t.timeZone),
    summary: timesSummary(t),
    entries: t.entries.map((e) => ({ day: DAY_NAMES[e.day], start: e.start, ...(e.end && { end: e.end }), ...(e.label && { label: e.label }) })),
  };
}

/** ISO 8601 length, like "PT1H15M"; an end before the start runs past midnight. */
function duration(start: string, end: string): string {
  let m = minutes(end) - minutes(start);
  if (m <= 0) m += 24 * 60;
  return `PT${m >= 60 ? `${Math.floor(m / 60)}H` : ""}${m % 60 ? `${m % 60}M` : ""}`;
}

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
type Clock = (ms: number) => { y: number; m: number; d: number; minutes: number };

/** Reads a zone's wall clock at an instant: the date, and minutes since midnight. */
function wallClock(timeZone: string): Clock {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
  return (ms) => {
    const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return { y: Number(p.year), m: Number(p.month), d: Number(p.day), minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
  };
}

/** The zone's offset from UTC at an instant, in minutes (Chicago in July: -300). */
function offsetAt(clock: Clock, ms: number): number {
  const t = Math.floor(ms / MINUTE_MS) * MINUTE_MS;
  const w = clock(t);
  return (Date.UTC(w.y, w.m - 1, w.d, 0, w.minutes) - t) / MINUTE_MS;
}

/**
 * The instant a wall-clock time happens in a zone. In the hour clocks skip in spring it's an hour later
 * (2:30 becomes 3:30); in the hour they repeat in autumn it's the first one.
 */
function zonedInstant(clock: Clock, y: number, m: number, d: number, minutesOfDay: number): number {
  const wall = Date.UTC(y, m - 1, d, 0, minutesOfDay);
  const before = offsetAt(clock, wall - DAY_MS);
  const fits = [before, offsetAt(clock, wall + DAY_MS)].map((o) => wall - o * MINUTE_MS).filter((t) => offsetAt(clock, t) === (wall - t) / MINUTE_MS);
  return fits.length ? Math.min(...fits) : wall - before * MINUTE_MS;
}

/** An instant as the zone's local time with its offset: "2026-11-29T09:00:00-06:00". */
function zonedIso(clock: Clock, ms: number): string {
  const o = offsetAt(clock, ms);
  const hhmm = `${String(Math.floor(Math.abs(o) / 60)).padStart(2, "0")}:${String(Math.abs(o) % 60).padStart(2, "0")}`;
  return `${new Date(ms + o * MINUTE_MS).toISOString().slice(0, 19)}${o < 0 ? "-" : "+"}${hhmm}`;
}

/** Finds each weekly time's next start in the zone, at or after `now` (to the minute). */
function occurrences(timeZone: string, now: Date) {
  const clock = wallClock(timeZone);
  const from = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  const today = clock(from);
  const weekday = new Date(Date.UTC(today.y, today.m - 1, today.d)).getUTCDay();
  const at = (daysAhead: number, hhmm: string) => {
    const date = new Date(Date.UTC(today.y, today.m - 1, today.d + daysAhead));
    return zonedInstant(clock, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), minutes(hhmm));
  };
  return (e: Pick<TimeEntry, "day" | "start" | "end">): { at: number; startDate: string; endDate?: string } => {
    let ahead = (e.day - weekday + 7) % 7;
    if (at(ahead, e.start) < from) ahead += 7;
    const start = at(ahead, e.start);
    // An end before the start runs past midnight.
    const end = e.end ? at(ahead + (minutes(e.end) <= minutes(e.start) ? 1 : 0), e.end) : null;
    return { at: start, startDate: zonedIso(clock, start), ...(end !== null && end > start && { endDate: zonedIso(clock, end) }) };
  };
}

/**
 * When a weekly time next starts (and ends), at or after `now`, in the zone's own calendar and offset:
 * { startDate: "2026-11-29T09:00:00-06:00" }. After a daylight saving change it has the new offset.
 */
export function nextOccurrence(e: Pick<TimeEntry, "day" | "start" | "end">, timeZone: string, now: Date) {
  return occurrences(timeZone, now)(e);
}

/**
 * schema.org Events for the times: one per label (unlabeled times go under the title), each with a weekly
 * Schedule per start and end time (days with the same time share one) and a startDate, the next of its times
 * after `now`. Search engines need a date and a place for an Event, so `location` is required; it and
 * `organizer` are node references, like { "@id": "https://stomp.to/grace#place" }. A zone canonicalTimeZone
 * refuses gives no Events, since their dates would be wrong.
 */
export function timesEvents(t: WeeklyTimes, at: { idPrefix: string; url: string; location: Record<string, unknown>; organizer?: Record<string, unknown>; now: Date }): Record<string, unknown>[] {
  if (canonicalTimeZone(t.timeZone) === null) return [];
  const next = occurrences(t.timeZone, at.now);
  type Slot = { start: string; end?: string; days: Day[] };
  const byName = new Map<string, { slots: Map<string, Slot>; first: ReturnType<typeof next> }>();
  for (const e of t.entries) {
    const name = e.label || t.title;
    const when = next(e);
    const event = byName.get(name) ?? { slots: new Map<string, Slot>(), first: when };
    if (when.at < event.first.at) event.first = when;
    byName.set(name, event);
    const key = `${e.start}-${e.end ?? ""}`;
    const slot = event.slots.get(key) ?? { start: e.start, ...(e.end && { end: e.end }), days: [] };
    if (!slot.days.includes(e.day)) slot.days.push(e.day);
    event.slots.set(key, slot);
  }
  return [...byName].map(([name, { slots, first }], i) => ({
    "@type": "Event",
    "@id": `${at.idPrefix}-${i + 1}`,
    name,
    url: at.url,
    startDate: first.startDate,
    ...(first.endDate && { endDate: first.endDate }),
    eventSchedule: [...slots.values()].map((s) => ({
      "@type": "Schedule",
      repeatFrequency: "P1W",
      byDay: s.days.map((d) => `https://schema.org/${DAY_NAMES[d]}`),
      startTime: `${s.start}:00`,
      ...(s.end && { endTime: `${s.end}:00`, duration: duration(s.start, s.end) }),
      scheduleTimezone: t.timeZone,
    })),
    location: at.location,
    ...(at.organizer && { organizer: at.organizer }),
  }));
}
