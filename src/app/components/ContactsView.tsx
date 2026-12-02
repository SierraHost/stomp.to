import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { phoneLabel } from "../../shared/contact";
import { SOURCE_LABELS } from "../../shared/contacts";
import { api, ApiError, type ContactList, type ContactView } from "../api";
import { closeOverlay, navigate, openOverlay, useLocation } from "../router";
import { changed, ContactForm, type ContactFields, EMPTY_CONTACT, fieldsOf, inputOf } from "./ContactForm";
import { ScanSheet } from "./ScanSheet";
import { Drawer } from "./overlay";
import { Button, cx, inputClass, UiIcon, useToast } from "./ui";

const DAY = 86_400_000;
const startOfDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
/** The end of today where the owner is: the day's tag lasts until then. */
const endOfToday = () => {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  return d.getTime();
};

/** "Today", "Yesterday", or a date (with the year when it isn't this one). */
export function dayLabel(ms: number, now = Date.now()): string {
  const day = startOfDay(ms);
  const today = startOfDay(now);
  if (day === today) return "Today";
  if (day === startOfDay(today - DAY / 2)) return "Yesterday";
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(!sameYear && { year: "numeric" }) });
}

/** Contacts grouped by the day they came in, newest first. */
function byDay(list: ContactView[]): { label: string; contacts: ContactView[] }[] {
  const groups: { label: string; contacts: ContactView[] }[] = [];
  for (const c of list) {
    const label = dayLabel(c.createdAt);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.contacts.push(c);
    else groups.push({ label, contacts: [c] });
  }
  return groups;
}

const matches = (c: ContactView, q: string) => [c.name, c.company, c.email, c.tag].some((v) => v?.toLowerCase().includes(q));

/** The open contact ("new" for Add, "scan" for Scan): kept in the history entry, so Back closes it and leaves the rest as it was. */
function useOpenContact(): [string | null, (id: string | null) => void] {
  const { path, search, state } = useLocation();
  const s = typeof state === "object" && state !== null ? (state as Record<string, unknown>) : {};
  const open = typeof s.contact === "string" ? s.contact : null;
  const set = (id: string | null) => {
    if (id && open) navigate(path + search, true, { ...s, contact: id });
    else if (id) openOverlay(undefined, { ...s, contact: id });
    else if (open) closeOverlay(path + search);
  };
  return [open, set];
}

/**
 * Audience → Contacts: the people the owner met (swaps, scans, added by hand, from messages or by AI), grouped by day,
 * with search, the day's tag, Scan, Add, Export, and a sheet per contact.
 */
export function ContactsView({ data, setData }: { data: ContactList | null | Error; setData: (d: ContactList) => void }) {
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [exporting, setExporting] = useState(false);
  const [openId, setOpenId] = useOpenContact();

  const list = data instanceof Error || !data ? [] : data.contacts;
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? list.filter((c) => matches(c, q)) : list;
  }, [list, search]);

  if (data instanceof Error) return <p className="text-sm text-neutral-500">{data.message}</p>;
  if (!data) return <p className="text-sm text-neutral-500">Loading…</p>;

  const open = openId === "new" || openId === "scan" ? null : (list.find((c) => c.id === openId) ?? null);
  const put = (c: ContactView) => setData({ ...data, contacts: [c, ...data.contacts.filter((x) => x.id !== c.id)].sort((a, b) => b.createdAt - a.createdAt) });

  return (
    <div className="grid min-w-0 gap-4">
      <p className="text-sm text-neutral-600">People you met: visitors who swapped contacts on your page, cards you scanned, and anyone you add.</p>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => setOpenId("scan")}>
          <UiIcon name="camera" className="size-4" /> Scan
        </Button>
        <Button variant="secondary" onClick={() => setOpenId("new")}>
          <UiIcon name="plus" className="size-4" /> Add
        </Button>
        <Button variant="secondary" aria-expanded={exporting} onClick={() => setExporting((v) => !v)} disabled={!list.length}>
          <UiIcon name="download" className="size-4" /> Export
        </Button>
      </div>
      {exporting && list.length > 0 && (
        <div className="flex flex-wrap gap-2 text-sm">
          <a href="/api/page/contacts.csv" className="inline-flex h-10 items-center rounded-full bg-neutral-100 px-4 font-semibold hover:bg-neutral-200">
            Spreadsheet (CSV)
          </a>
          <a href="/api/page/contacts.vcf" className="inline-flex h-10 items-center rounded-full bg-neutral-100 px-4 font-semibold hover:bg-neutral-200">
            Phone contacts (.vcf)
          </a>
        </div>
      )}
      <TagField tag={data.tag} onSaved={(tag) => setData({ ...data, tag })} />
      {list.length > 0 && (
        <label className="relative block">
          <span className="sr-only">Search contacts</span>
          <UiIcon name="search" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-neutral-400" />
          <input className={cx(inputClass, "pl-9")} type="search" placeholder="Search by name, company, email or tag" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
      )}
      {list.length === 0 ? (
        <p className="text-sm text-neutral-500">No contacts yet. Add someone you met, or turn on “Let people swap contacts” on your contact card so visitors can send you theirs.</p>
      ) : shown.length === 0 ? (
        <p className="text-sm text-neutral-500">No contacts match “{search.trim()}”.</p>
      ) : (
        <div className="grid gap-4">
          {byDay(shown).map((g) => (
            <section key={g.label} className="grid gap-1.5">
              <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-500">{g.label}</h3>
              <ul className="divide-y divide-black/5 overflow-hidden rounded-2xl bg-neutral-50 ring-1 ring-black/5">
                {g.contacts.map((c) => (
                  <li key={c.id}>
                    <button type="button" onClick={() => setOpenId(c.id)} className="flex min-h-12 w-full min-w-0 items-center gap-2 px-3.5 py-2.5 text-left hover:bg-neutral-100">
                      <span className="min-w-0 flex-1 truncate text-[15px]">
                        <span className="font-semibold">{c.name}</span>
                        {c.company && <span className="text-neutral-500"> · {c.company}</span>}
                      </span>
                      {c.tag && <span className="max-w-[30%] shrink-0 truncate rounded-full bg-white px-2 py-0.5 text-xs font-semibold text-neutral-700 ring-1 ring-black/10">{c.tag}</span>}
                      <span className="hidden shrink-0 text-xs text-neutral-500 sm:inline">{SOURCE_LABELS[c.source]}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      {openId === "scan" && (
        <ScanSheet
          onClose={() => setOpenId(null)}
          onSaved={(c) => {
            put(c);
            setOpenId(null);
          }}
        />
      )}
      {openId &&
        openId !== "scan" &&
        createPortal(
          <ContactDrawer
            key={openId}
            contact={open}
            onClose={() => setOpenId(null)}
            onSaved={(c, added) => {
              put(c);
              toast(added ? `${c.name} added` : "Saved");
              if (added) setOpenId(null);
            }}
            onDeleted={(id) => {
              setData({ ...data, contacts: data.contacts.filter((x) => x.id !== id) });
              toast("Contact deleted");
              setOpenId(null);
            }}
          />,
          document.body,
        )}
    </div>
  );
}

/** "Tag new contacts today": saved when the field loses focus or Enter is pressed; lasts until the end of today. */
function TagField({ tag, onSaved }: { tag: ContactList["tag"]; onSaved: (t: ContactList["tag"]) => void }) {
  const toast = useToast();
  const [value, setValue] = useState(tag?.tag ?? "");
  useEffect(() => setValue(tag?.tag ?? ""), [tag?.tag]);
  const save = async () => {
    const next = value.trim();
    if (next === (tag?.tag ?? "")) return;
    try {
      const r = await api.setContactTag(next || null, next ? endOfToday() : null);
      onSaved(r.tag);
      toast(next ? `New contacts today get “${next}”` : "Tag removed");
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "Couldn't save the tag. Check your connection.", "error");
    }
  };
  return (
    <label className="grid gap-1 text-sm font-semibold">
      Tag new contacts today
      <input
        className={inputClass}
        value={value}
        maxLength={100}
        placeholder="An event, like SXSW"
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
      />
      <span className="text-xs font-normal text-neutral-500">Swaps, scans and people you add get it until midnight.</span>
    </label>
  );
}

/** One contact (or Add, when `contact` is null): call, text, email or save them, edit any field, or delete. */
function ContactDrawer({ contact, onClose, onSaved, onDeleted }: { contact: ContactView | null; onClose: () => void; onSaved: (c: ContactView, added: boolean) => void; onDeleted: (id: string) => void }) {
  const toast = useToast();
  const start = contact ? fieldsOf(contact) : EMPTY_CONTACT;
  const [fields, setFields] = useState<ContactFields>(start);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const dirty = changed(fields, start);

  const save = async () => {
    if (!fields.name.trim()) return toast("Add their name.", "error");
    setBusy(true);
    try {
      onSaved(contact ? await api.updateContact(contact.id, inputOf(fields)) : await api.addContact(inputOf(fields)), !contact);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "Couldn't save. Check your connection and try again.", "error");
    }
    setBusy(false);
  };
  const remove = async () => {
    if (!contact) return;
    setBusy(true);
    try {
      await api.removeContact(contact.id);
      onDeleted(contact.id);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "Couldn't delete. Check your connection and try again.", "error");
      setBusy(false);
    }
  };

  const action = "inline-flex h-10 items-center gap-1.5 rounded-full bg-neutral-100 px-3.5 text-sm font-semibold hover:bg-neutral-200";
  const label = contact ? SOURCE_LABELS[contact.source] : "";
  const from = contact ? [`${label[0]!.toUpperCase()}${label.slice(1)}`, dayLabel(contact.createdAt), contact.sourceDetail].filter(Boolean).join(" · ") : undefined;

  return (
    <Drawer label={contact ? contact.name : "Add a contact"} open onClose={onClose} desktop="modal">
      <div className="grid gap-4">
        <div className="flex items-start justify-between gap-3">
          <h2 className="min-w-0 break-words text-lg font-bold tracking-tight">{contact ? contact.name : "Add a contact"}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="-mr-2 -mt-1 grid size-10 shrink-0 place-items-center rounded-full text-neutral-500 hover:bg-neutral-100">
            <UiIcon name="x" className="size-5" />
          </button>
        </div>
        {contact && (
          <div className="flex flex-wrap gap-2">
            {contact.phone && (
              <>
                <a className={action} href={`tel:${contact.phone}`} aria-label={`Call ${phoneLabel(contact.phone)}`}>
                  Call
                </a>
                <a className={action} href={`sms:${contact.phone}`}>
                  Text
                </a>
              </>
            )}
            {contact.email && (
              <a className={action} href={`mailto:${contact.email}`}>
                Email
              </a>
            )}
            <a className={action} href={api.contactVcfUrl(contact.id)}>
              <UiIcon name="download" className="size-4" /> Save to my phone
            </a>
          </div>
        )}
        <ContactForm value={fields} onChange={setFields} sourceLabel={from} />
        {confirming ? (
          <div className="grid gap-2 rounded-2xl bg-red-50 p-3">
            <p className="text-sm text-red-900">Delete {contact?.name}? This can't be undone.</p>
            <div className="flex flex-wrap gap-2">
              <Button className="bg-red-600 hover:bg-red-700" disabled={busy} onClick={() => void remove()}>
                Delete
              </Button>
              <Button variant="secondary" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button size="lg" disabled={busy || (!!contact && !dirty)} onClick={() => void save()}>
              {contact ? "Save" : "Add contact"}
            </Button>
            {contact && (
              <Button variant="danger" onClick={() => setConfirming(true)}>
                <UiIcon name="trash" className="size-4" /> Delete
              </Button>
            )}
          </div>
        )}
      </div>
    </Drawer>
  );
}
