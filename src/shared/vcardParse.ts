import type { ContactDraft } from "./contacts";
import { toE164 } from "./phone";

/**
 * Reads the contact files and codes people share: vCards (2.1, 3.0 and 4.0, from phones, card apps and QR codes) and
 * MECARD QR codes. The first phone, email and website are kept; the rest, and an address or department, go in the
 * note, since a contact here has one of each. Phones are put in E.164 when they can be (+1 for numbers without a
 * country code), and kept as written when they can't.
 */

export type ParsedContact = Pick<ContactDraft, "name" | "email" | "phone" | "company" | "jobTitle" | "website" | "note">;

const phoneOf = (raw: string) => {
  const typed = raw.trim().replace(/^tel:/i, "");
  return toE164("+1", typed.replace(/[^\d+().\s-]/g, "")) ?? (typed || null);
};

/** Fills in the first of each, and notes the others. */
function collect() {
  const out: ParsedContact = { name: "", email: null, phone: null, company: null, jobTitle: null, website: null, note: null };
  const notes: string[] = [];
  const extra: string[] = [];
  return {
    out,
    phone(raw: string) {
      const p = phoneOf(raw);
      if (!p) return;
      if (!out.phone) out.phone = p;
      else if (p !== out.phone) extra.push(`Other phone: ${p}`);
    },
    email(raw: string) {
      const e = raw.trim().replace(/^mailto:/i, "").toLowerCase();
      if (!e) return;
      if (!out.email) out.email = e;
      else if (e !== out.email) extra.push(`Other email: ${e}`);
    },
    website(raw: string) {
      const w = raw.trim();
      if (!w) return;
      if (!out.website) out.website = w;
      else if (w !== out.website) extra.push(`Other website: ${w}`);
    },
    note: (line: string) => line.trim() && notes.push(line.trim()),
    done(): ParsedContact {
      const all = [...notes, ...extra];
      out.note = all.length ? all.join("\n") : null;
      out.name = out.name.replace(/\s+/g, " ").trim();
      return out;
    },
  };
}

/** Quoted-printable (=C3=AB) bytes, read in the property's charset (UTF-8 unless it says otherwise). */
function fromQuotedPrintable(value: string, charset: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const hex = value.slice(i + 1, i + 3);
    if (value[i] === "=" && /^[0-9A-F]{2}$/i.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else bytes.push(value.charCodeAt(i) & 0xff);
  }
  try {
    return new TextDecoder(charset || "utf-8").decode(new Uint8Array(bytes));
  } catch {
    return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
  }
}

/** vCard text escapes: \n, \, \; and \\. */
const unescape = (v: string) => v.replace(/\\([nN,;:\\])/g, (_, ch: string) => (ch === "n" || ch === "N" ? "\n" : ch));

/** Splits a structured value (N, ORG, ADR) on its unescaped semicolons. */
const parts = (v: string) => v.split(/(?<!\\);/).map((p) => unescape(p).trim());

/** The logical lines of a vCard: folded lines joined, and quoted-printable soft line breaks too. */
function logicalLines(text: string): string[] {
  const raw = text.replace(/\r\n?/g, "\n").split("\n");
  const lines: string[] = [];
  for (const line of raw) {
    const last = lines.length - 1;
    if (/^[ \t]/.test(line) && last >= 0) lines[last] += line.slice(1);
    else if (last >= 0 && /ENCODING=QUOTED-PRINTABLE/i.test(lines[last]!.split(":")[0]!) && lines[last]!.endsWith("=")) lines[last] = lines[last]!.slice(0, -1) + line;
    else lines.push(line);
  }
  return lines.filter((l) => l.trim());
}

export function parseVcard(text: string): ParsedContact {
  const c = collect();
  let structured = "";
  for (const line of logicalLines(text)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const [nameWithGroup = "", ...params] = line.slice(0, colon).split(";");
    const name = nameWithGroup.replace(/^[^.]*\./, "").toUpperCase();
    const param = (key: string) => params.find((p) => p.toUpperCase().startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
    let value = line.slice(colon + 1);
    if (/quoted-printable/i.test(param("ENCODING")) || params.some((p) => p.toUpperCase() === "QUOTED-PRINTABLE")) value = fromQuotedPrintable(value, param("CHARSET"));
    switch (name) {
      case "FN":
        c.out.name = unescape(value).trim();
        break;
      case "N": {
        const [family = "", given = "", middle = "", prefix = "", suffix = ""] = parts(value);
        structured = [prefix, given, middle, family, suffix].filter(Boolean).join(" ");
        break;
      }
      case "ORG": {
        const [org = "", ...units] = parts(value);
        if (org) c.out.company = org;
        if (units.filter(Boolean).length) c.note(`Department: ${units.filter(Boolean).join(", ")}`);
        break;
      }
      case "TITLE":
        c.out.jobTitle = unescape(value).trim() || null;
        break;
      case "TEL":
        c.phone(unescape(value));
        break;
      case "EMAIL":
        c.email(unescape(value));
        break;
      case "URL":
        c.website(unescape(value));
        break;
      case "NOTE":
        c.note(unescape(value));
        break;
      case "ADR": {
        const address = parts(value).filter(Boolean).join(", ");
        if (address) c.note(`Address: ${address}`);
        break;
      }
    }
  }
  if (!c.out.name.trim()) c.out.name = structured;
  return c.done();
}

/** MECARD:N:Lee,Jordan;TEL:...;EMAIL:...;; (fields split on unescaped semicolons, \; \: \, \\ escaped). */
export function parseMecard(text: string): ParsedContact {
  const c = collect();
  const body = text.trim().replace(/^MECARD:/i, "");
  for (const field of body.split(/(?<!\\);/)) {
    const colon = field.indexOf(":");
    if (colon < 0) continue;
    const key = field.slice(0, colon).trim().toUpperCase();
    const value = field.slice(colon + 1).replace(/\\([;:,\\])/g, "$1").trim();
    if (!value) continue;
    if (key === "N") {
      // Family name first, then the given name after a comma.
      const [family = "", given = ""] = value.split(",").map((s) => s.trim());
      c.out.name = [given, family].filter(Boolean).join(" ");
    } else if (key === "ORG") c.out.company = value;
    else if (key === "TITLE") c.out.jobTitle = value;
    else if (key === "TEL") c.phone(value);
    else if (key === "EMAIL") c.email(value);
    else if (key === "URL") c.website(value);
    else if (key === "NOTE") c.note(value);
    else if (key === "ADR") c.note(`Address: ${value}`);
  }
  return c.done();
}
