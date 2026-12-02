import { useEffect, useRef, useState } from "react";
import { LIMITS } from "../../shared/schema";
import { DIAL_CODES } from "../../shared/phone";
import { type ChurchPart, type ChurchStarterRequest, SUGGESTED_QUESTIONS } from "../../shared/starters";
import { api, ApiError, type PageView, type StartResult } from "../api";
import { FaqFields, filledFaqs, type QA, type TimeRow, TimesFields, timesFromRows } from "./blockPanels";
import { Drawer } from "./overlay";
import { Button, Card, inputClass, UiIcon, useToast } from "./ui";

/** On an empty page: offers to build a church's page from one short form. */
export function ChurchCard({ onStart }: { onStart: () => void }) {
  return (
    <Card
      className="bg-[linear-gradient(135deg,#fff1df,#ffffff_60%)]"
      title="Church or ministry?"
      description="Fill in your address, service times, giving page, sermons and the rest you have. We build your page from what you fill in."
    >
      <Button onClick={onStart}>
        <UiIcon name="plus" className="size-4" /> Start a church page
      </Button>
    </Card>
  );
}

type Fields = Required<Pick<ChurchStarterRequest, "address" | "phone" | "email" | "website" | "giveUrl" | "planVisitUrl" | "liveUrl" | "sermonsUrl" | "eventsUrl" | "groupsUrl" | "prayerUrl" | "appUrl">>;
const EMPTY: Fields = { address: "", phone: "", email: "", website: "", giveUrl: "", planVisitUrl: "", liveUrl: "", sermonsUrl: "", eventsUrl: "", groupsUrl: "", prayerUrl: "", appUrl: "" };

/** The links, in the order they go on the page, with a hint for each. */
const LINKS: { key: keyof Fields; label: string; hint: string }[] = [
  { key: "giveUrl", label: "Give", hint: "Your online giving page. It goes first, highlighted." },
  { key: "planVisitUrl", label: "Plan a visit", hint: "A page for first-time visitors." },
  { key: "liveUrl", label: "Watch live", hint: "Where your services stream live." },
  { key: "sermonsUrl", label: "Sermons", hint: "A YouTube channel or playlist, or your sermon podcast. The newest one shows and updates by itself." },
  { key: "eventsUrl", label: "Events", hint: "Your events or sign-up page." },
  { key: "groupsUrl", label: "Groups", hint: "Where people join a small group." },
  { key: "prayerUrl", label: "Prayer requests", hint: "A prayer request form." },
  { key: "appUrl", label: "App", hint: "Your app on the App Store or Google Play." },
];

/** Everything typed into the form. Kept in the drawer, so closing it by accident (a swipe, Back) keeps it. */
type Draft = { fields: Fields; dial: string; faqs: QA[]; times: Times };
/** Weekly service times as the form holds them; the time zone starts as the browser's. */
type Times = { title: string; zone: string; rows: TimeRow[] };
const noTimes = (): Times => ({ title: "", zone: Intl.DateTimeFormat().resolvedOptions().timeZone, rows: [] });
// The country code starts as +1, like the contact sheet's.
const emptyDraft = (): Draft => ({ fields: EMPTY, dial: "+1", faqs: [], times: noTimes() });

/** The link field behind each part that is one link. */
const LINK_PARTS: [ChurchPart, keyof Fields][] = [
  ["give", "giveUrl"],
  ["planVisit", "planVisitUrl"],
  ["live", "liveUrl"],
  ["sermons", "sermonsUrl"],
  ["events", "eventsUrl"],
  ["groups", "groupsUrl"],
  ["prayer", "prayerUrl"],
  ["app", "appUrl"],
];

/** After a build, only what was left out stays in the form, so it can be fixed and tried again. */
function keepLeftOut(d: Draft, left: Set<ChurchPart>): Draft {
  const blank = emptyDraft();
  const fields = { ...blank.fields };
  for (const [part, key] of LINK_PARTS) if (left.has(part)) fields[key] = d.fields[key];
  if (left.has("contact")) for (const key of ["address", "phone", "email", "website"] as const) fields[key] = d.fields[key];
  return { fields, dial: left.has("contact") ? d.dial : blank.dial, times: left.has("contact") ? d.times : blank.times, faqs: left.has("faq") ? d.faqs : [] };
}

/** What the form sends: only filled fields, complete questions and times with a start. */
function requestOf(d: Draft): ChurchStarterRequest | null {
  const given = Object.fromEntries(Object.entries(d.fields).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v)) as Partial<Fields>;
  const pairs = filledFaqs(d.faqs).map((f) => ({ question: f.q, answer: f.a }));
  const times = timesFromRows(d.times.title, d.times.zone, d.times.rows);
  if (!Object.keys(given).length && !pairs.length && !times) return null;
  return { ...given, ...(given.phone && { dialCode: d.dial }), ...(times && { times }), ...(pairs.length && { faqs: pairs }) };
}

/** "Start a church page": the form, then what was added and what was left out and why. */
export function ChurchStarterDrawer({ open, onClose, apply }: { open: boolean; onClose: () => void; apply: (page: PageView) => void }) {
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [result, setResult] = useState<StartResult | null>(null);
  // A build keeps going when the drawer closes; this state lives here so it can't be started twice meanwhile.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  const isOpen = useRef(open);
  isOpen.current = open;
  const toast = useToast();
  useEffect(() => {
    if (!open) setResult(null);
  }, [open]);

  async function build() {
    const request = requestOf(draft);
    if (!request || running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      const r = await api.startChurch(request);
      apply(r.page);
      setDraft((d) => keepLeftOut(d, new Set(r.skipped.map((x) => x.part))));
      setResult(r);
      if (!isOpen.current) toast(`Added ${r.added.length} ${r.added.length === 1 ? "block" : "blocks"} to your page`);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Couldn't build that. Check your connection.";
      setError(message);
      if (!isOpen.current) toast(message, "error");
      // It stopped partway: show the blocks that did go on.
      if (err instanceof ApiError && err.code === "stopped") void api.me().then((me) => me.page && apply(me.page)).catch(() => {});
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <Drawer label="Start a church page" open={open} onClose={onClose} desktop="modal" wide>
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-bold tracking-tight">{result ? "Your church page" : "Start a church page"}</h2>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
        {result ? (
          <Summary result={result} onDone={onClose} onRetry={() => setResult(null)} />
        ) : (
          <ChurchForm draft={draft} setDraft={setDraft} busy={busy} error={error} ready={requestOf(draft) !== null} onSubmit={() => void build()} />
        )}
      </div>
    </Drawer>
  );
}

type FormProps = { draft: Draft; setDraft: React.Dispatch<React.SetStateAction<Draft>>; busy: boolean; error: string | null; ready: boolean; onSubmit: () => void };

function ChurchForm({ draft, setDraft, busy, error, ready, onSubmit }: FormProps) {
  const { fields, faqs, times } = draft;
  const setFields = (patch: Partial<Fields>) => setDraft((d) => ({ ...d, fields: { ...d.fields, ...patch } }));
  const setTimes = (patch: Partial<Times>) => setDraft((d) => ({ ...d, times: { ...d.times, ...patch } }));
  const setFaqs = (next: QA[] | ((list: QA[]) => QA[])) => setDraft((d) => ({ ...d, faqs: typeof next === "function" ? next(d.faqs) : next }));
  const asked = new Set(faqs.map((f) => f.q.trim()));

  const input = (key: keyof Fields, label: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input className={inputClass} value={fields[key]} onChange={(e) => setFields({ [key]: e.target.value })} aria-label={label} {...extra} />
  );
  const url = { inputMode: "url" as const, autoCapitalize: "none", spellCheck: false, maxLength: 2048 };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="flex flex-col gap-6"
    >
      <p className="text-sm text-neutral-500">Fill in what you have and leave the rest blank. Only what you type goes on the page, and you can change anything after.</p>

      <section className="grid gap-2">
        <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-500">Where to find you</h3>
        <p className="text-sm text-neutral-500">These go on a Save contact button, so visitors can add your church to their phone.</p>
        {input("address", "Address", { placeholder: "Address, on one line", maxLength: 200, autoComplete: "street-address" })}
        <div className="grid grid-cols-[6.5rem_1fr] gap-2">
          <select className={inputClass} value={draft.dial} onChange={(e) => setDraft((d) => ({ ...d, dial: e.target.value }))} aria-label="Country code">
            {DIAL_CODES.map(([cc, code]) => (
              <option key={cc} value={code}>
                {cc} {code}
              </option>
            ))}
          </select>
          {input("phone", "Phone", { placeholder: "Phone", type: "tel", inputMode: "tel", maxLength: 40 })}
        </div>
        {input("email", "Email", { placeholder: "Email", type: "email", maxLength: 254, autoCapitalize: "none" })}
        {input("website", "Website", { placeholder: "Website (leave blank to use this page)", ...url })}
      </section>

      <section className="grid gap-3">
        <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-500">Service times</h3>
        <p className="text-sm text-neutral-500">Add one row per service. They show on the contact card, with your address.</p>
        <TimesFields
          title={times.title}
          setTitle={(title) => setTimes({ title })}
          zone={times.zone}
          setZone={(zone) => setTimes({ zone })}
          rows={times.rows}
          setRows={(rows) => setTimes({ rows })}
        />
      </section>

      <section className="grid gap-3">
        <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-500">Links</h3>
        {LINKS.map((l) => (
          <label key={l.key} className="grid gap-1">
            <span className="text-sm font-semibold">{l.label}</span>
            {input(l.key, l.label, { placeholder: "Paste the link", ...url })}
            <span className="text-xs text-neutral-500">{l.hint}</span>
          </label>
        ))}
      </section>

      <section className="grid gap-2">
        <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-500">Questions visitors ask</h3>
        <p className="text-sm text-neutral-500">Pick a question to start with, or write your own. Write the answers yourself; questions without one are left out.</p>
        {SUGGESTED_QUESTIONS.some((q) => !asked.has(q)) && (
          <div className="flex flex-wrap gap-2">
            {SUGGESTED_QUESTIONS.filter((q) => !asked.has(q)).map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => setFaqs((list) => [...list.filter((f) => f.q.trim() || f.a.trim()), { q, a: "" }].slice(0, LIMITS.faqItems))}
                className="min-h-9 rounded-full bg-neutral-100 px-3 text-sm font-semibold hover:bg-neutral-200"
              >
                + {q}
              </button>
            ))}
          </div>
        )}
        <FaqFields faqs={faqs} onChange={setFaqs} />
      </section>

      {error && (
        <p role="alert" className="rounded-xl bg-red-50 px-3.5 py-2.5 text-sm font-semibold text-red-700">
          {error}
        </p>
      )}
      <Button type="submit" size="lg" disabled={busy || !ready}>
        {busy ? "Building… reading your links" : "Build the page"}
      </Button>
    </form>
  );
}

function Summary({ result, onDone, onRetry }: { result: StartResult; onDone: () => void; onRetry: () => void }) {
  const { added, skipped } = result;
  // The form was just replaced by this summary: move focus here, so screen readers read it.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <div className="flex flex-col gap-5">
      <section className="grid gap-2">
        <h3 ref={heading} tabIndex={-1} className="text-sm font-bold outline-none">
          Added {added.length} {added.length === 1 ? "block" : "blocks"}, top to bottom
        </h3>
        <ul className="grid gap-1.5">
          {added.map((a) => (
            <li key={a} className="flex items-start gap-2 text-sm">
              <UiIcon name="check" className="mt-0.5 size-4 shrink-0 text-green-700" />
              {a}
            </li>
          ))}
        </ul>
      </section>
      {skipped.length > 0 && (
        <section className="grid gap-2">
          <h3 className="text-sm font-bold">Left out</h3>
          <ul className="grid gap-2">
            {skipped.map((s) => (
              <li key={`${s.what}:${s.reason}`} className="flex items-start gap-2 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-950">
                <UiIcon name="x" className="mt-0.5 size-4 shrink-0" />
                <span>
                  <b>{s.what}:</b> {s.reason}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-neutral-500">The form keeps what was left out. Fix it and build again (it goes on top of your page), or add it later from Add.</p>
        </section>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="lg" className="flex-1" onClick={onDone}>
          Done
        </Button>
        {skipped.length > 0 && (
          <Button size="lg" variant="secondary" className="flex-1" onClick={onRetry}>
            Fix what was left out
          </Button>
        )}
      </div>
    </div>
  );
}
