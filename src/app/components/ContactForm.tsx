import { useId } from "react";
import { phoneLabel } from "../../shared/contact";
import { CONTACT_LIMITS } from "../../shared/contacts";
import { DIAL_CODES } from "../../shared/phone";
import type { ContactInput } from "../api";
import { inputClass } from "./ui";

/** Every field of a contact as typed: "" is blank. The phone goes with its country code. */
export type ContactFields = Required<ContactInput>;

export const EMPTY_CONTACT: ContactFields = { name: "", email: "", phone: "", dialCode: "+1", company: "", jobTitle: "", website: "", note: "", tag: "" };

type Stored = { name: string; email: string | null; phone: string | null; company: string | null; jobTitle: string | null; website: string | null; note: string | null; tag?: string | null };

/** A saved contact (or a scan's draft) as form fields: a US number shows as (503) 555-0123, others keep their +. */
export function fieldsOf(c: Stored): ContactFields {
  const dial = c.phone && !c.phone.startsWith("+1") ? (DIAL_CODES.find(([, code]) => c.phone!.startsWith(code))?.[1] ?? "+1") : "+1";
  return {
    name: c.name,
    email: c.email ?? "",
    phone: c.phone ? phoneLabel(c.phone) : "",
    dialCode: dial,
    company: c.company ?? "",
    jobTitle: c.jobTitle ?? "",
    website: c.website ?? "",
    note: c.note ?? "",
    tag: c.tag ?? "",
  };
}

/** What Save sends: the fields as typed, trimmed; "" clears one. */
export const inputOf = (f: ContactFields): ContactInput => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim()])) as ContactInput;

/** True when the fields differ (what Save sends). */
export const changed = (a: ContactFields, b: ContactFields) => (Object.keys(a) as (keyof ContactFields)[]).some((k) => a[k].trim() !== b[k].trim());

/**
 * One form for a contact: the contact sheet, Add, and a scan's review. Controlled: `value` in, every change out.
 * `sourceLabel` says where it came from ("From blinq.me/jordanlee", "Swapped on Nov 30").
 */
export function ContactForm({ value, onChange, sourceLabel }: { value: ContactFields; onChange: (v: ContactFields) => void; sourceLabel?: string }) {
  const id = useId();
  const set = <K extends keyof ContactFields>(k: K, v: ContactFields[K]) => onChange({ ...value, [k]: v });
  const field = (k: Exclude<keyof ContactFields, "dialCode" | "note" | "phone">, label: string, attrs: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="grid min-w-0 gap-1 text-xs font-semibold text-neutral-600">
      {label}
      <input className={inputClass} value={value[k]} onChange={(e) => set(k, e.target.value)} maxLength={k === "email" ? 254 : k === "website" ? 2048 : CONTACT_LIMITS.short} {...attrs} />
    </label>
  );
  return (
    <div className="grid gap-3">
      {sourceLabel && <p className="break-words text-sm text-neutral-500">{sourceLabel}</p>}
      {field("name", "Name", { required: true, autoComplete: "off", maxLength: CONTACT_LIMITS.name })}
      <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-end gap-2">
        <label className="grid gap-1 text-xs font-semibold text-neutral-600" htmlFor={`${id}-dial`}>
          Country
          <select id={`${id}-dial`} className={inputClass} value={value.dialCode} onChange={(e) => set("dialCode", e.target.value)} aria-label="Country code">
            {DIAL_CODES.map(([cc, code]) => (
              <option key={cc} value={code}>
                {cc} {code}
              </option>
            ))}
          </select>
        </label>
        <label className="grid min-w-0 gap-1 text-xs font-semibold text-neutral-600">
          Phone
          <input className={inputClass} type="tel" inputMode="tel" value={value.phone} onChange={(e) => set("phone", e.target.value)} maxLength={40} autoComplete="off" />
        </label>
      </div>
      {field("email", "Email", { type: "email", inputMode: "email", autoCapitalize: "none", autoComplete: "off" })}
      <div className="grid gap-3 sm:grid-cols-2">
        {field("company", "Company")}
        {field("jobTitle", "Job title")}
      </div>
      {field("website", "Website", { inputMode: "url", autoCapitalize: "none", placeholder: "acme.co" })}
      {field("tag", "Tag", { placeholder: "An event, like SXSW" })}
      <label className="grid gap-1 text-xs font-semibold text-neutral-600">
        Note
        <textarea className={`${inputClass} min-h-24 resize-y`} value={value.note} onChange={(e) => set("note", e.target.value)} maxLength={CONTACT_LIMITS.note} placeholder="Where you met, or what to talk about" />
      </label>
    </div>
  );
}
