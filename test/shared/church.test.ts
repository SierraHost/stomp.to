import { describe, expect, it } from "vitest";
import { CHURCH_ICONS, churchLink, fundSlug, givingOptions, linkIcon, parseGiftAmount, readGiving, withGiving } from "../../src/shared/church";
import { suggestForPaste } from "../../src/shared/paste";
import { GENERIC_ICONS, PLATFORMS } from "../../src/shared/platforms";

describe("churchLink", () => {
  it.each([
    // Planning Center's Church Center
    ["https://grace.churchcenter.com/giving", "Planning Center", "give", "Give"],
    ["grace.churchcenter.com/giving/to/new-building?default_amount=100", "Planning Center", "give", "Give"],
    ["https://grace.churchcenter.com/groups", "Planning Center", "groups", "Join a group"],
    ["https://grace.churchcenter.com/groups/small-groups/young-adults", "Planning Center", "groups", "Join the group"],
    ["https://grace.churchcenter.com/registrations/events", "Planning Center", "events", "Events"],
    ["https://grace.churchcenter.com/registrations/events/1234567", "Planning Center", "events", "Register"],
    ["https://grace.churchcenter.com/calendar", "Planning Center", "events", "Events"],
    ["https://grace.churchcenter.com/people/forms/98765", "Planning Center", "forms", "Sign up"],
    ["https://grace.churchcenter.com/episodes/445566", "Planning Center", "sermons", "Sermon"],
    ["https://grace.churchcenter.com/channels/123", "Planning Center", "sermons", "Sermons"],
    ["https://grace.churchcenter.com/", "Planning Center", "church", "Get connected"],
    // Pushpay
    ["https://pushpay.com/g/gracechurch", "Pushpay", "give", "Give"],
    ["https://www.pushpay.com/g/gracechurch?a=10&fnd=Missions", "Pushpay", "give", "Give"],
    // Tithe.ly
    ["https://tithe.ly/give?c=123456", "Tithe.ly", "give", "Give"],
    ["https://tithe.ly/give_new/www/#/tithely/give-one-time/123456", "Tithe.ly", "give", "Give"],
    ["https://give.tithe.ly/?formId=abc", "Tithe.ly", "give", "Give"],
    // Subsplash
    ["https://subspla.sh/q4x7m2k", "Subsplash", "app", "Open in our app"],
    ["https://grace.subspla.sh/x1y2z3", "Subsplash", "app", "Open in our app"],
    ["https://subsplash.com/gracechurch/give", "Subsplash", "give", "Give"],
    ["https://subsplash.com/u/-7QXKWB/media/mi/+abc123", "Subsplash", "sermons", "Sermons"],
    ["https://subsplash.com/gracechurch/app", "Subsplash", "app", "Get our app"],
    ["https://podcasts.subsplash.com/83kzq04/podcast", "Subsplash", "sermons", "Sermons"],
    // Breeze
    ["https://grace.breezechms.com/give/online", "Breeze", "give", "Give"],
    ["https://grace.breezechms.com/form/abc123", "Breeze", "forms", "Sign up"],
    ["https://grace.breezechms.com/events", "Breeze", "events", "Events"],
    ["https://grace.breezechms.com/", "Breeze", "church", "Get connected"],
    // Realm
    ["https://onrealm.org/GraceChurch/-/give/now", "Realm", "give", "Give"],
    ["https://onrealm.org/GraceChurch/Registrations/Register/abc", "Realm", "events", "Register"],
    ["https://onrealm.org/GraceChurch/-/form/abc", "Realm", "forms", "Sign up"],
    ["https://onrealm.org/GivingTree/-/calendar", "Realm", "events", "Events"],
    ["https://onrealm.org/GraceChurch", "Realm", "church", "Get connected"],
    // YouVersion
    ["https://www.bible.com/bible/111/JHN.3.16.NIV", "YouVersion", "bible", "Read the Bible"],
    ["https://www.bible.com/reading-plans/1-bible-in-one-year", "YouVersion", "bible", "Reading plan"],
    ["https://www.bible.com/es/reading-plans/17-the-essential-jesus", "YouVersion", "bible", "Reading plan"],
    ["https://www.bible.com/events/1234", "YouVersion", "events", "Events"],
    ["https://www.bible.com/verse-of-the-day", "YouVersion", "bible", "Verse of the day"],
    ["https://www.bible.com/app", "YouVersion", "app", "Get the Bible App"],
    ["https://www.youversion.com/", "YouVersion", "bible", "Read the Bible"],
  ])("%s → %s %s %j", (url, platform, kind, title) => {
    expect(churchLink(url)).toEqual({ platform, kind, title });
  });

  it.each([
    "https://notchurchcenter.com/giving",
    "https://churchcenter.com/giving",
    "https://churchcenter.com.example.org/giving",
    "https://js.churchcenter.com/modal/v1",
    "https://notpushpay.com/g/gracechurch",
    "https://pushpay.com.example.org/g/gracechurch",
    "https://pushpay.com/",
    "https://pushpay.com/pricing",
    "https://get.tithe.ly/giving",
    "https://tithe.ly/pricing",
    "https://nottithe.ly/give",
    "https://subsplash.com/pricing",
    "https://www.subsplash.com/blog/podcasts",
    "https://subsplash.com/",
    "https://notsubspla.sh/x",
    "https://app.breezechms.com/api",
    "https://breezechms.com.example.org/give/online",
    "https://onrealm.org/",
    "https://notonrealm.org/GraceChurch/give",
    "https://notbible.com/bible/111/JHN.3.16",
    "https://bible.com.example.org/reading-plans/1",
    "https://gracechurch.example/give",
    "https://instagram.com/gracechurch",
    "hi@gracechurch.example",
    "not a link",
  ])("%s isn't a church platform link", (url) => {
    expect(churchLink(url)).toBeNull();
  });

  it("gives church links a stroked icon by what they do, and leaves other links alone", () => {
    expect(linkIcon("https://grace.churchcenter.com/giving")).toBe(GENERIC_ICONS.heart);
    expect(linkIcon("https://grace.churchcenter.com/groups")).toBe(GENERIC_ICONS.people);
    expect(linkIcon("https://grace.churchcenter.com/calendar")).toBe(GENERIC_ICONS.calendar);
    expect(linkIcon("https://www.bible.com/bible/111/JHN.3.16")).toBe(GENERIC_ICONS.book);
    expect(Object.values(CHURCH_ICONS).every((icon) => icon.stroke)).toBe(true);
    expect(linkIcon("https://instagram.com/grace")).toBe(PLATFORMS.find((p) => p.id === "instagram")!.icon);
    expect(linkIcon("https://gracechurch.example/")).toBeNull();
  });

  it("aren't social-icon platforms", () => {
    const hosts = PLATFORMS.flatMap((p) => p.hosts);
    for (const h of ["churchcenter.com", "pushpay.com", "tithe.ly", "subsplash.com", "breezechms.com", "onrealm.org", "bible.com", "youversion.com"]) expect(hosts).not.toContain(h);
  });

  it("become plain link buttons when pasted", () => {
    expect(suggestForPaste("grace.churchcenter.com/giving")).toMatchObject({ primary: "link", also: [] });
    expect(suggestForPaste("pushpay.com/g/gracechurch")).toMatchObject({ primary: "link", also: [] });
    // A podcast feed is still a feed.
    expect(suggestForPaste("https://podcasts.subsplash.com/83kzq04/podcast.rss")).toMatchObject({ primary: "feed" });
  });
});

describe("gift options", () => {
  it("only Planning Center and Pushpay giving pages have them", () => {
    expect(givingOptions("https://grace.churchcenter.com/giving")).toEqual({ platform: "Planning Center", fund: true, amount: true, recurring: "recurring" });
    expect(givingOptions("https://grace.churchcenter.com/giving/to/missions")).toMatchObject({ platform: "Planning Center" });
    expect(givingOptions("https://pushpay.com/g/gracechurch")).toEqual({ platform: "Pushpay", fund: true, amount: true, recurring: "monthly" });
    for (const url of [
      "https://grace.churchcenter.com/groups",
      "https://grace.churchcenter.com/giving/profile",
      "https://pushpay.com/g/",
      "https://pushpay.com/g/gracechurch/extra",
      "https://tithe.ly/give?c=123",
      "https://subsplash.com/gracechurch/give",
      "https://grace.breezechms.com/give/online",
      "https://onrealm.org/GraceChurch/-/give/now",
      "https://notchurchcenter.com/giving",
      "https://gracechurch.example/give",
    ]) {
      expect(givingOptions(url), url).toBeNull();
      expect(readGiving(url), url).toBeNull();
      expect(withGiving(url, { fund: "x", amount: 5, recurring: true }), url).toBe(url);
    }
  });

  it("writes Planning Center's fund path, default_amount and recurring", () => {
    const url = withGiving("https://grace.churchcenter.com/giving", { fund: "New Building", amount: 100, recurring: true });
    expect(url).toBe("https://grace.churchcenter.com/giving/to/new-building?default_amount=100&recurring=true");
    expect(readGiving(url)).toEqual({ fund: "new-building", amount: 100, recurring: true, frequency: null });
    // Clearing goes back to the plain giving page.
    expect(withGiving(url, { fund: "", amount: null, recurring: false })).toBe("https://grace.churchcenter.com/giving");
  });

  it("writes Pushpay's fnd, a and r, and keeps a frequency the link already has", () => {
    const url = withGiving("https://pushpay.com/g/gracechurch", { fund: "Building fund", amount: 25.5, recurring: true });
    expect(url).toBe("https://pushpay.com/g/gracechurch?fnd=Building+fund&a=25.50&r=Monthly");
    expect(readGiving(url)).toEqual({ fund: "Building fund", amount: 25.5, recurring: true, frequency: "Monthly" });
    const weekly = "https://pushpay.com/g/gracechurch?r=Weekly";
    expect(readGiving(weekly)).toMatchObject({ recurring: true, frequency: "Weekly" });
    expect(withGiving(weekly, { recurring: true })).toBe(weekly);
    expect(withGiving(weekly, { recurring: false })).toBe("https://pushpay.com/g/gracechurch");
    expect(readGiving("https://pushpay.com/g/gracechurch?r=No")).toMatchObject({ recurring: false, frequency: null });
  });

  it("round-trips, and leaves other parts of the link alone", () => {
    for (const base of ["https://grace.churchcenter.com/giving?open-in-church-center-modal=true", "https://pushpay.com/g/gracechurch?fndv=Lock"]) {
      const set = withGiving(base, { fund: "missions", amount: 40, recurring: true });
      expect(readGiving(set)).toMatchObject({ fund: "missions", amount: 40, recurring: true });
      expect(set).toContain(base.includes("pushpay") ? "fndv=Lock" : "open-in-church-center-modal=true");
      // Changing one option keeps the others.
      expect(readGiving(withGiving(set, { amount: 60 }))).toMatchObject({ fund: "missions", amount: 60, recurring: true });
      expect(withGiving(withGiving(set, { fund: "", amount: null, recurring: false }), {})).toBe(new URL(base).toString());
    }
  });

  it("ignores amounts that aren't positive numbers", () => {
    expect(readGiving("https://grace.churchcenter.com/giving?default_amount=abc")).toMatchObject({ amount: null });
    expect(readGiving("https://pushpay.com/g/gracechurch?a=-5")).toMatchObject({ amount: null });
    expect(withGiving("https://pushpay.com/g/gracechurch?a=10", { amount: 0 })).toBe("https://pushpay.com/g/gracechurch");
    expect(withGiving("https://pushpay.com/g/gracechurch", { amount: 12.346 })).toBe("https://pushpay.com/g/gracechurch?a=12.35");
  });

  it.each([
    ["", null],
    ["25", 25],
    ["$25.50", 25.5],
    ["1,000", 1000],
    ["0", "bad"],
    ["25.555", "bad"],
    ["twenty", "bad"],
    ["-5", "bad"],
    ["9999999", "bad"],
  ])("parses the amount %j as %j", (text, expected) => {
    expect(parseGiftAmount(text)).toBe(expected);
  });

  it("turns a fund name into its Church Center link name", () => {
    expect(fundSlug("  New Building!  ")).toBe("new-building");
    expect(fundSlug("Misiones Año 2026")).toBe("misiones-año-2026");
    expect(fundSlug("")).toBe("");
  });
});
