import { AUDIENCE_INFO, AUDIENCE_KINDS, type AudienceKind, type ConnectionScope } from "../../shared/connections";
import { cx } from "./ui";

export type MailchimpChoice = { sends: AudienceKind[]; optIn: boolean; scope?: ConnectionScope; pageIds?: string[] };
/** The pages one Mailchimp connection could cover: the viewer's, as owner or admin, with the one being edited first. */
export type PageChoices = { current: { id: string; handle: string }; others: { id: string; handle: string }[]; fixedScope?: boolean; takenOff?: ReadonlySet<string> };

/** "subscribers", "subscribers and swaps", "subscribers, swaps and contacts": who a connection sends, in words. */
export function sendsInWords(sends: AudienceKind[]): string {
  const words = AUDIENCE_KINDS.filter((k) => sends.includes(k)).map((k) => AUDIENCE_INFO[k].short);
  return words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * What a Mailchimp connection gets: who to send, and what Mailchimp does with people who didn't sign up for the
 * newsletter. Used when adding one and in "Change".
 */
export function MailchimpChoices({ value, onChange, pages }: { value: MailchimpChoice; onChange: (v: MailchimpChoice) => void; pages?: PageChoices | null }) {
  const others = value.sends.some((k) => k !== "subscribers");
  const toggle = (k: AudienceKind, on: boolean) => onChange({ ...value, sends: AUDIENCE_KINDS.filter((x) => (x === k ? on : value.sends.includes(x))) });
  return (
    <div className="grid gap-4">
      <fieldset className="grid gap-1">
        <legend className="mb-1.5 text-sm font-semibold">Who to send</legend>
        {AUDIENCE_KINDS.map((k) => (
          <label key={k} className="flex min-h-11 items-start gap-3 py-1">
            <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-neutral-950" checked={value.sends.includes(k)} onChange={(e) => toggle(k, e.target.checked)} />
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-semibold">{AUDIENCE_INFO[k].label}</span>
              <span className="block text-xs text-neutral-500">{AUDIENCE_INFO[k].help}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {others && (
        <fieldset className="grid gap-1">
          <legend className="mb-1.5 text-sm font-semibold">People who didn't sign up for your newsletter</legend>
          {[
            { optIn: false, text: "Add them as non-subscribed contacts. Mailchimp won't send them your newsletter." },
            { optIn: true, text: "Have Mailchimp email them to ask if they'd like to subscribe." },
          ].map((o) => (
            <label key={String(o.optIn)} className="flex min-h-11 items-start gap-3 py-1">
              <input type="radio" name="mailchimp-opt-in" className="mt-0.5 size-5 shrink-0 accent-neutral-950" checked={value.optIn === o.optIn} onChange={() => onChange({ ...value, optIn: o.optIn })} />
              <span className="min-w-0 flex-1 text-[15px]">{o.text}</span>
            </label>
          ))}
          <p className="text-xs text-neutral-500">Mailchimp counts non-subscribed contacts toward most plans.</p>
        </fieldset>
      )}
      {pages && pages.others.length > 0 && <WhichPages value={value} onChange={onChange} pages={pages} />}
    </div>
  );
}

/**
 * Which pages a Mailchimp connection covers: only this one, every page the viewer owns or helps run as an admin, now
 * and later, or chosen ones (this one always included). A connection made for one page stays on it (fixedScope).
 */
function WhichPages({ value, onChange, pages }: { value: MailchimpChoice; onChange: (v: MailchimpChoice) => void; pages: PageChoices }) {
  const scope = value.scope ?? "page";
  const picked = new Set([pages.current.id, ...(value.pageIds ?? [])]);
  const options: { scope: ConnectionScope; text: string }[] = [
    ...(pages.fixedScope ? [] : [{ scope: "page" as const, text: `Only @${pages.current.handle}` }]),
    { scope: "all", text: "All pages I manage, now and later" },
    { scope: "pages", text: "Choose pages" },
  ];
  return (
    <fieldset className="grid gap-1">
      <legend className="mb-1.5 text-sm font-semibold">Which pages</legend>
      {options.map((o) => (
        <label key={o.scope} className="flex min-h-11 items-start gap-3 py-1">
          <input
            type="radio"
            name="mailchimp-pages"
            className="mt-0.5 size-5 shrink-0 accent-neutral-950"
            checked={scope === o.scope}
            onChange={() => onChange({ ...value, scope: o.scope, pageIds: o.scope === "pages" ? [...picked] : undefined })}
          />
          <span className="min-w-0 flex-1 break-words text-[15px]">{o.text}</span>
        </label>
      ))}
      {scope === "pages" && (
        <div className="grid gap-1 pl-8">
          {[pages.current, ...pages.others].map((p) => {
            // An admin there took it off: only they can add it back.
            const off = !!pages.takenOff?.has(p.id);
            return (
              <label key={p.id} className={cx("flex min-h-11 items-center gap-3", off && "opacity-60")}>
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-neutral-950"
                  checked={!off && picked.has(p.id)}
                  disabled={off || p.id === pages.current.id}
                  onChange={(e) => onChange({ ...value, pageIds: [...picked].filter((id) => id !== p.id).concat(e.target.checked ? [p.id] : []) })}
                />
                <span className="min-w-0 flex-1">
                  <span className="block break-all text-[15px]">@{p.handle}</span>
                  {off && <span className="block text-xs text-neutral-500">Taken off by an admin there</span>}
                </span>
              </label>
            );
          })}
        </div>
      )}
      {scope !== "page" && (
        <p className="break-words text-xs text-neutral-500">
          {`Each person is tagged with their page and how they came: ${location.host}/${pages.current.handle} for subscribers, ${location.host}/${pages.current.handle} swap for a swap, and so on.`}
        </p>
      )}
    </fieldset>
  );
}
