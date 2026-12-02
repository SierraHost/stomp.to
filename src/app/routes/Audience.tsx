import { useEffect, useState } from "react";
import { CONTACT_LIMITS } from "../../shared/contacts";
import { api, ApiError, type ContactList, type Mutate, type PageView, type VisitorMessage, type Visitors } from "../api";
import { ContactsView } from "../components/ContactsView";
import { Sheet, useDrawerFlag, useIsDesktop } from "../components/overlay";
import { Button, Card, SectionHeader, Segmented, Toggle, UiIcon, useToast } from "../components/ui";
import { navigate, query } from "../router";
import type { SectionProps } from "../Workspace";
import { KitCard } from "../components/KitCard";
import { ConnectionsCard } from "../components/ConnectionsCard";

type View = "subscribers" | "messages" | "contacts" | "signup";
const VIEWS: { value: View; label: string }[] = [
  { value: "subscribers", label: "Subscribers" },
  { value: "messages", label: "Messages" },
  { value: "contacts", label: "Contacts" },
  { value: "signup", label: "Sign-up box" },
];
/** A link to the Contacts view (?view=contacts, from a swap's email) opens it. */
const linkedView = () => (query(location.search, "view") === "contacts" ? "contacts" : null);

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" });

/** The Audience section: subscribers, messages from visitors (and their AI), and the sign-up box. */
export function Audience({ page, mutate }: SectionProps) {
  const desktop = useIsDesktop();
  const [data, setData] = useState<Visitors | null>(null);
  const [contacts, setContacts] = useState<ContactList | null | Error>(null);
  const [view, setView] = useState<View>(() => linkedView() ?? "subscribers");
  const [subsOpen, setSubsOpen] = useDrawerFlag("audience-subscribers");
  const [msgsOpen, setMsgsOpen] = useDrawerFlag("audience-messages");
  const [contactsOpen, setContactsOpen] = useDrawerFlag("audience-contacts");
  const [signupOpen, setSignupOpen] = useDrawerFlag("audience-signup");

  useEffect(() => {
    let current = true;
    api.visitors().then(
      (v) => current && setData(v),
      () => {},
    );
    setContacts(null);
    api.contacts().then(
      (c) => current && setContacts(c),
      (e) => current && setContacts(new Error(e instanceof ApiError ? e.message : "Couldn't load your contacts. Check your connection.")),
    );
    return () => {
      current = false;
    };
  }, [page.id]);

  // Opened from a link to Contacts: phones open its sheet; the link's ?view goes away either way.
  useEffect(() => {
    if (!linkedView()) return;
    navigate(location.pathname, true);
    if (!desktop) setContactsOpen(true);
  }, []); // Once, when the section opens.

  /** A message's sender, added to Contacts with the message as the note. */
  const addFromMessage = async (m: VisitorMessage) => {
    const added = await api.addContact({ name: m.fromName, email: m.fromEmail, note: m.message.slice(0, CONTACT_LIMITS.note), source: "message" });
    setContacts((c) => (c && !(c instanceof Error) ? { ...c, contacts: [added, ...c.contacts] } : c));
  };

  const switches = page.allowSubscribe && page.allowMessages ? "Both on" : page.allowSubscribe ? "Email on" : page.allowMessages ? "Messages on" : "Off";
  const contactCount = contacts instanceof Error ? "" : contacts ? (contacts.contacts.length ? String(contacts.contacts.length) : "None yet") : "…";
  const body = (v: View) =>
    v === "subscribers" ? (
      <SubscribersView data={data} />
    ) : v === "messages" ? (
      <MessagesView data={data} onAdd={addFromMessage} />
    ) : v === "contacts" ? (
      <ContactsView data={contacts} setData={setContacts} />
    ) : (
      <SignupView page={page} mutate={mutate} />
    );

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5">
      <SectionHeader title="Audience" description="People who signed up for updates, wrote to you or swapped contacts, their AI assistants, and your media kit for brands." />
      {desktop ? (
        <>
          <div className="w-[34rem]">
            <Segmented label="Audience" value={view} onChange={setView} options={VIEWS} />
          </div>
          <Card>{body(view)}</Card>
        </>
      ) : (
        <>
          <ul className="divide-y divide-black/5 overflow-hidden rounded-3xl bg-white ring-1 ring-black/5">
            <ListRow label="Subscribers" value={data ? String(data.subscribers.confirmed) : "…"} onClick={() => setSubsOpen(true)} />
            <ListRow label="Messages" value={data ? (data.messages[0] ? `Latest ${day(data.messages[0].createdAt)}` : "None yet") : "…"} onClick={() => setMsgsOpen(true)} />
            <ListRow label="Contacts" value={contactCount} onClick={() => setContactsOpen(true)} />
            <ListRow label="Sign-up box" value={switches} onClick={() => setSignupOpen(true)} />
          </ul>
          {subsOpen && <Sheet title="Subscribers" onDone={() => setSubsOpen(false)}>{body("subscribers")}</Sheet>}
          {msgsOpen && <Sheet title="Messages" onDone={() => setMsgsOpen(false)}>{body("messages")}</Sheet>}
          {contactsOpen && <Sheet title="Contacts" onDone={() => setContactsOpen(false)}>{body("contacts")}</Sheet>}
          {signupOpen && <Sheet title="Sign-up box" onDone={() => setSignupOpen(false)}>{body("signup")}</Sheet>}
        </>
      )}
      <KitCard page={page} mutate={mutate} />
      {/* Last: it appears once its list loads, and nothing under it should jump. */}
      <ConnectionsCard />
    </div>
  );
}

function ListRow({ label, value, onClick }: { label: string; value: string; onClick: () => void }) {
  return (
    <li>
      <button type="button" onClick={onClick} className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-neutral-50">
        <span className="flex-1 text-[15px] font-semibold">{label}</span>
        <span className="text-sm text-neutral-500">{value}</span>
        <UiIcon name="chevronRight" className="size-4 shrink-0 text-neutral-400" />
      </button>
    </li>
  );
}

function SubscribersView({ data }: { data: Visitors | null }) {
  return (
    <div className="grid gap-4">
      <div>
        <div className="text-4xl font-extrabold tabular-nums tracking-tight">{data?.subscribers.confirmed ?? "…"}</div>
        <div className="text-sm text-neutral-500">
          subscribers{data?.subscribers.pending ? ` · ${data.subscribers.pending} waiting to confirm` : ""}
        </div>
      </div>
      <p className="text-sm text-neutral-600">People sign up with the “Get updates” box on your page and confirm by email. You send updates yourself, from any email tool.</p>
      <a href="/api/page/subscribers.csv" className="inline-flex h-11 items-center gap-2 justify-self-start rounded-full bg-neutral-950 px-5 text-sm font-semibold text-white hover:bg-neutral-800">
        <UiIcon name="download" className="size-4" /> Download CSV
      </a>
    </div>
  );
}

function MessagesView({ data, onAdd }: { data: Visitors | null; onAdd: (m: VisitorMessage) => Promise<void> }) {
  const toast = useToast();
  const [added, setAdded] = useState<Set<string>>(new Set());
  const add = async (m: VisitorMessage) => {
    try {
      await onAdd(m);
      setAdded((s) => new Set(s).add(m.id));
      toast(`${m.fromName} added to contacts`);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "Couldn't add them. Check your connection.", "error");
    }
  };
  if (!data) return <p className="text-sm text-neutral-500">Loading…</p>;
  if (data.messages.length === 0) return <p className="text-sm text-neutral-500">No messages yet. When someone, or their AI, writes to you from your page, it shows here and comes to your email.</p>;
  return (
    <div className="grid gap-3">
      <p className="text-sm text-neutral-500">Messages also come to your email. Reply there to answer; your address stays private until you do.</p>
      <ul className="flex flex-col gap-2">
        {data.messages.map((m) => (
          <li key={m.id} className="rounded-2xl bg-neutral-50 px-4 py-3 text-sm ring-1 ring-black/5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <a href={`mailto:${m.fromEmail}`} className="font-semibold hover:underline">
                {m.fromName}
              </a>
              <span className="text-xs text-neutral-500">
                {day(m.createdAt)}
                {m.via === "mcp" && " · via AI"}
              </span>
            </div>
            <p className="mt-1 whitespace-pre-line break-words text-neutral-700">{m.message}</p>
            <Button variant="secondary" size="sm" className="mt-2 bg-white ring-1 ring-black/10" disabled={added.has(m.id)} onClick={() => void add(m)}>
              <UiIcon name={added.has(m.id) ? "check" : "plus"} className="size-4" /> {added.has(m.id) ? "Added to contacts" : "Add to contacts"}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SignupView({ page, mutate }: { page: PageView; mutate: Mutate }) {
  return (
    <div className="divide-y divide-black/5">
      <SwitchRow
        title="Email sign-up"
        description="A “Get updates” box on your page. People confirm by email; you send updates yourself."
        checked={page.allowSubscribe}
        onChange={(v) => void mutate(() => api.setVisitors({ allowSubscribe: v }), v ? "Sign-up is on" : "Sign-up is off")}
      />
      {page.settings.ready && page.allowSubscribe && (
        <SwitchRow
          title="Also ask for a phone number"
          description="Optional for visitors. They tick a box agreeing to get texts from you, and the exact words are saved with each number. stomp.to never sends texts; numbers are in your CSV."
          checked={page.settings.askPhone}
          onChange={(v) => void mutate(() => api.updateSettings({ askPhone: v }), v ? "Phone numbers on" : "Phone numbers off")}
        />
      )}
      <SwitchRow
        title="Messages"
        description="A “Send a message” link. Messages come to your email; reply to answer. Your address stays private."
        checked={page.allowMessages}
        onChange={(v) => void mutate(() => api.setVisitors({ allowMessages: v }), v ? "Messages are on" : "Messages are off")}
      />
    </div>
  );
}

function SwitchRow({ title, description, checked, onChange }: { title: string; description: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
      <div>
        <div className="text-[15px] font-semibold">{title}</div>
        <div className="text-sm text-neutral-500">{description}</div>
      </div>
      <Toggle checked={checked} onChange={onChange} label={title} />
    </div>
  );
}
