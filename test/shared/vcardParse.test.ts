import { describe, expect, it } from "vitest";
import { parseMecard, parseVcard } from "../../src/shared/vcardParse";

describe("parseVcard", () => {
  it("reads a minimal vCard 3.0", () => {
    const card = ["BEGIN:VCARD", "VERSION:3.0", "N:Lee;Jordan;;;", "FN:Jordan Lee", "ORG:Acme Co", "TITLE:Sales Director", "TEL;TYPE=CELL:(503) 555-0123", "EMAIL;TYPE=INTERNET:jordan@acme.example", "URL:https://acme.example", "END:VCARD"].join("\r\n");
    expect(parseVcard(card)).toEqual({ name: "Jordan Lee", company: "Acme Co", jobTitle: "Sales Director", phone: "+15035550123", email: "jordan@acme.example", website: "https://acme.example", note: null });
  });

  it("reads a vCard 4.0 with a tel: URI and no FN fallback problems", () => {
    const card = ["BEGIN:VCARD", "VERSION:4.0", "N:Shah;Priya;;Dr.;", "TEL;VALUE=uri;TYPE=work:tel:+44-7700-900123", "EMAIL:priya@northwind.example", "END:VCARD"].join("\n");
    expect(parseVcard(card)).toMatchObject({ name: "Dr. Priya Shah", phone: "+447700900123", email: "priya@northwind.example" });
  });

  it("joins folded lines", () => {
    const card = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Maximiliana Alessandra\r\n  Bartholomew\r\nNOTE:Met at the booth\\, wants\r\n\t a demo\r\nEND:VCARD\r\n";
    expect(parseVcard(card)).toMatchObject({ name: "Maximiliana Alessandra Bartholomew", note: "Met at the booth, wants a demo" });
  });

  it("decodes quoted-printable UTF-8 names, with soft line breaks", () => {
    const card = [
      "BEGIN:VCARD",
      "VERSION:2.1",
      "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;Zo=C3=AB;;;",
      "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Zo=C3=AB M=C3=BC=",
      "ller",
      "END:VCARD",
    ].join("\r\n");
    expect(parseVcard(card).name).toBe("Zoë Müller");
  });

  it("keeps the first phone and email and puts the rest in the note", () => {
    const card = ["BEGIN:VCARD", "VERSION:3.0", "FN:Sam Ortiz", "TEL;TYPE=WORK:503 555 0100", "TEL;TYPE=HOME:503 555 0199", "EMAIL:sam@work.example", "item1.EMAIL:sam@home.example", "NOTE:Plumber", "END:VCARD"].join("\r\n");
    const c = parseVcard(card);
    expect(c.phone).toBe("+15035550100");
    expect(c.email).toBe("sam@work.example");
    expect(c.note).toBe("Plumber\nOther phone: +15035550199\nOther email: sam@home.example");
  });

  it("reads ORG with a department, and an address into the note", () => {
    const card = ["BEGIN:VCARD", "VERSION:3.0", "FN:Ana Ruiz", "ORG:Acme Co;Sales;EMEA", "ADR;TYPE=WORK:;;1 Main St;Orlando;FL;32801;USA", "END:VCARD"].join("\r\n");
    expect(parseVcard(card)).toMatchObject({ company: "Acme Co", note: "Department: Sales, EMEA\nAddress: 1 Main St, Orlando, FL, 32801, USA" });
  });
});

describe("parseMecard", () => {
  it("reads fields, the reversed name and escaped semicolons", () => {
    const code = "MECARD:N:Lee,Jordan;ORG:Smith\\; Sons;TEL:5035550123;TEL:5035550199;EMAIL:jordan@acme.example;URL:https\\://acme.example;NOTE:Booth 12\\: the big one;;";
    expect(parseMecard(code)).toEqual({ name: "Jordan Lee", company: "Smith; Sons", phone: "+15035550123", email: "jordan@acme.example", website: "https://acme.example", jobTitle: null, note: "Booth 12: the big one\nOther phone: +15035550199" });
  });
});
