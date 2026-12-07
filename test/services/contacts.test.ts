import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import {
  addContact, type ContactView, contactsCsv, contactsVcf, listContacts, liveContactTag, removeContact, setContactTag, updateContact,
} from "../../src/worker/services/contacts";
import * as svc from "../../src/worker/services/pages";
import { readSettings } from "../../src/worker/services/settings";
import { makeUser, uniqueHandle } from "../helpers";

const db = () => getDb(env.DB);

async function newPage() {
  const owner = await makeUser();
  return svc.createPage(db(), owner, uniqueHandle("ct"));
}

describe("contacts", () => {
  it("keeps up to the plan's number of contacts a page, and more with Pro", async () => {
    const few = { ...env, PLAN_LIMITS: '{"free":{"contacts":3}}' };
    const [free, pro] = [await newPage(), await newPage()];
    await env.DB.prepare("INSERT INTO pro_plans (page_id, customer_id, subscription_id, status, current_period_end) VALUES (?, 'cus_ct', 'sub_ct', 'active', ?)").bind(pro.id, Date.now() + 86_400_000).run();
    for (const p of [free, pro]) for (let i = 0; i < 3; i++) await addContact(few, p.id, { name: `Fan ${i}`, email: `fan${i}@example.com` }, "manual");
    await expect(addContact(few, free.id, { name: "One More", email: "more@example.com" }, "manual")).rejects.toMatchObject({
      code: "limit_reached",
      message: "A page keeps up to 3 contacts. Export and delete some to add more. Pro allows 10,000.",
    });
    expect((await addContact(few, pro.id, { name: "One More", email: "more@example.com" }, "manual")).name).toBe("One More");
  });

  it("adds, lists, updates and removes a contact, and keeps pages apart", async () => {
    const a = await newPage();
    const b = await newPage();
    const added = await addContact(env, a.id, { name: " Jordan Lee ", email: "Jordan@Acme.Example", phone: "(503) 555-0123", company: "Acme Co", jobTitle: "Sales" }, "manual");
    expect(added).toMatchObject({ name: "Jordan Lee", email: "jordan@acme.example", phone: "+15035550123", company: "Acme Co", jobTitle: "Sales", source: "manual", tag: null });
    await addContact(env, b.id, { name: "Someone Else", email: "else@example.com" }, "manual");

    expect((await listContacts(db(), a.id)).map((c) => c.name)).toEqual(["Jordan Lee"]);
    const updated = await updateContact(db(), a.id, added.id, { note: "Met at SXSW", phone: "07700 900123", dialCode: "+44", company: "" });
    expect(updated).toMatchObject({ note: "Met at SXSW", phone: "+447700900123", company: null, email: "jordan@acme.example" });

    // Page B can't read, change or delete page A's contact.
    await expect(updateContact(db(), b.id, added.id, { note: "x" })).rejects.toMatchObject({ code: "not_found" });
    await expect(removeContact(db(), b.id, added.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await listContacts(db(), b.id)).map((c) => c.name)).toEqual(["Someone Else"]);

    await removeContact(db(), a.id, added.id);
    expect(await listContacts(db(), a.id)).toEqual([]);
  });

  it("lists newest first, and filters by search, tag and since", async () => {
    const p = await newPage();
    await addContact(env, p.id, { name: "Old Friend", email: "old@example.com", tag: "Family" }, "manual", { now: 1_000 });
    await addContact(env, p.id, { name: "Priya Shah", email: "priya@northwind.example", company: "Northwind", tag: "SXSW" }, "manual", { now: 2_000 });
    await addContact(env, p.id, { name: "Sam Ortiz", phone: "503 555 0199", company: "Plumbing 100% Pros" }, "manual", { now: 3_000 });
    expect((await listContacts(db(), p.id)).map((c) => c.name)).toEqual(["Sam Ortiz", "Priya Shah", "Old Friend"]);
    expect((await listContacts(db(), p.id, { search: "north" })).map((c) => c.name)).toEqual(["Priya Shah"]);
    expect((await listContacts(db(), p.id, { search: "PRIYA@" })).map((c) => c.name)).toEqual(["Priya Shah"]);
    expect((await listContacts(db(), p.id, { search: "100%" })).map((c) => c.name)).toEqual(["Sam Ortiz"]);
    expect((await listContacts(db(), p.id, { search: "sxsw" })).map((c) => c.name)).toEqual(["Priya Shah"]);
    expect((await listContacts(db(), p.id, { tag: "sxsw" })).map((c) => c.name)).toEqual(["Priya Shah"]);
    expect((await listContacts(db(), p.id, { since: 2_000 })).map((c) => c.name)).toEqual(["Sam Ortiz", "Priya Shah"]);
  });

  it("tags new contacts with the day's tag until it runs out, unless they have their own", async () => {
    const p = await newPage();
    const now = Date.now();
    await setContactTag(db(), p.id, " SXSW ", now + 60_000);
    expect(liveContactTag((await readSettings(db(), p.id)).stored, now)).toBe("SXSW");
    expect((await addContact(env, p.id, { name: "In time", email: "a@example.com" }, "swap", { now })).tag).toBe("SXSW");
    expect((await addContact(env, p.id, { name: "Own tag", email: "b@example.com", tag: "VIP" }, "swap", { now })).tag).toBe("VIP");
    expect((await addContact(env, p.id, { name: "Too late", email: "c@example.com" }, "swap", { now: now + 60_001 })).tag).toBeNull();
    expect(liveContactTag((await readSettings(db(), p.id)).stored, now + 60_001)).toBeNull();

    await setContactTag(db(), p.id, null, null);
    expect((await readSettings(db(), p.id)).stored.contactTag).toBeUndefined();
    await expect(setContactTag(db(), p.id, "Old", now - 1)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("needs an email or phone for a swap, but a scan or a contact added by hand can be just a name", async () => {
    const p = await newPage();
    await expect(addContact(env, p.id, { name: "No Way To Reach" }, "swap")).rejects.toThrow("Add an email address or a phone number.");
    await expect(addContact(env, p.id, { name: "No Way To Reach" }, "mcp")).rejects.toThrow("Add an email address or a phone number.");
    expect((await addContact(env, p.id, { name: "Badge 4471" }, "scan", { sourceDetail: "EVT-4471" })).sourceDetail).toBe("EVT-4471");
    expect((await addContact(env, p.id, { name: "Just A Name" }, "manual")).source).toBe("manual");
    await expect(addContact(env, p.id, { name: "", email: "x@example.com" }, "manual")).rejects.toThrow();
    await expect(addContact(env, p.id, { name: "Bad Email", email: "not-an-email" }, "manual")).rejects.toThrow("Enter a valid email address.");
    await expect(addContact(env, p.id, { name: "Bad Phone", phone: "call me" }, "manual")).rejects.toThrow("phone number");
  });

  it("exports CSV that spreadsheets read as text, with no formulas", () => {
    const row = (over: Partial<ContactView>): ContactView => ({
      id: "x", name: "A", email: null, phone: null, company: null, jobTitle: null, website: null, note: null, tag: null, source: "manual", sourceDetail: null, createdAt: Date.UTC(2026, 10, 30), updatedAt: 0, ...over,
    });
    const csv = contactsCsv([
      row({ name: "Lee, Jordan", company: 'The "Best" Co', note: "line one\nline two", phone: "+15035550123" }),
      row({ name: "=HYPERLINK(\"http://evil\")", company: "+1 Co", jobTitle: "-boss", tag: "@home", source: "swap" }),
    ]);
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("Name,Email,Phone,Company,Job title,Website,Note,Tag,Source,Added");
    expect(csv).toContain('"Lee, Jordan",,+15035550123,"The ""Best"" Co",,,"line one\nline two",,added by you,2026-11-30');
    expect(csv).toContain("\"'=HYPERLINK(\"\"http://evil\"\")\",,,'+1 Co,'-boss,,,'@home,swapped,2026-11-30");
  });

  it("keeps phone numbers as numbers in the CSV, while a note that looks like a formula still gets a '", () => {
    const csv = contactsCsv([
      { id: "x", name: "Sam Ortiz", email: null, phone: "+15035550100", company: null, jobTitle: null, website: null, note: "=cmd|' /C calc'!A0", tag: "+1 Expo", source: "scan", sourceDetail: null, createdAt: Date.UTC(2026, 10, 30), updatedAt: 0 },
    ]);
    const cells = csv.split("\r\n")[1]!.split(",");
    expect(cells[2]).toBe("+15035550100");
    expect(cells[6]).toBe("'=cmd|' /C calc'!A0");
    expect(cells[7]).toBe("'+1 Expo");
  });

  it("exports one .vcf with a card per contact", async () => {
    const p = await newPage();
    await addContact(env, p.id, { name: "Jordan Lee", email: "jordan@acme.example", note: "Met at SXSW", tag: "SXSW" }, "manual");
    await addContact(env, p.id, { name: "Priya Shah", phone: "503 555 0123", company: "Northwind", website: "northwind.example" }, "manual");
    const vcf = contactsVcf(await listContacts(db(), p.id));
    expect(vcf.match(/BEGIN:VCARD/g)).toHaveLength(2);
    expect(vcf.match(/END:VCARD/g)).toHaveLength(2);
    expect(vcf).toContain("FN:Jordan Lee");
    expect(vcf).toContain("NOTE:Met at SXSW");
    expect(vcf).toContain("CATEGORIES:SXSW");
    expect(vcf).toContain("TEL;TYPE=CELL:+15035550123");
    expect(vcf).toContain("URL:https://northwind.example/");
  });
});
