import { useEffect, useState } from "react";
import { type BackfillView, CONNECTION_INFO, CONNECTION_KINDS, type ConnectionKind, type ConnectionView, SHEETS_SCRIPT } from "../../shared/connections";
import { api, ApiError } from "../api";
import { type MailchimpChoice, MailchimpChoices, type PageChoices, sendsInWords } from "./MailchimpChoices";
import { Confirm, Sheet, useDrawerFlag } from "./overlay";
import { Button, Card, CopyButton, cx, inputClass, useToast } from "./ui";

const ago = (ms: number) => {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 2) return "just now";
  if (min < 60) return `${min} minutes ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} hour${h === 1 ? "" : "s"} ago` : `${Math.round(h / 24)} days ago`;
};

type State = { ready: boolean; connections: ConnectionView[]; removed: ConnectionView[]; limit: number; counted: number; contactsReady: boolean };

const longDate = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric" });
const failing = (c: ConnectionView) => !!c.lastError && !!c.lastErrorAt && (!c.lastOkAt || c.lastErrorAt > c.lastOkAt);

/** How sending everyone so far is going, in a line. */
function runLine(b: BackfillView): string {
  const n = (x: number) => x.toLocaleString("en-US");
  if (b.status === "running") return `Sending everyone so far: ${n(b.done)} of ${n(b.total)}`;
  if (b.status === "done") return `Sent everyone so far on ${longDate(b.finishedAt ?? b.startedAt)}: ${n(b.added)} added, ${n(b.existing)} already there, ${n(b.refused)} Mailchimp didn't take.`;
  return `Sending everyone so far stopped: ${b.error ?? "Mailchimp didn't answer."}`;
}

/**
 * Where new people go: Mailchimp, Kit, beehiiv, Klaviyo, Flodesk, Google Sheets or a webhook. Each row shows whether
 * the last delivery worked, with Test and Remove; a Mailchimp row also says who it sends, and can change that and send
 * everyone so far. While a run is going, the list reloads every 10 seconds (each load moves it along).
 */
export function ConnectionsCard() {
  const [state, setState] = useState<State | null>(null);
  const [open, setOpen] = useDrawerFlag("audience-connect");
  const [changing, setChanging] = useState<ConnectionView | null>(null);
  const [sendAll, setSendAll] = useDrawerFlag("audience-send-all");
  const [sendAllFor, setSendAllFor] = useState<ConnectionView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pages, setPages] = useState<PageChoices | null>(null);
  const toast = useToast();
  // The pages a Mailchimp connection could cover: the ones this person owns or helps run as an admin.
  useEffect(() => {
    void api.me().then(
      (me) => {
        if (!me.page) return;
        const current = { id: me.page.id, handle: me.page.handle };
        setPages({ current, others: me.pages.filter((p) => p.id !== current.id && (p.role === "owner" || p.role === "admin")).map((p) => ({ id: p.id, handle: p.handle })) });
      },
      () => {},
    );
  }, []);
  const load = () => api.connections().then(setState, () => setState({ ready: false, connections: [], removed: [], limit: 0, counted: 0, contactsReady: false }));
  useEffect(() => void load(), []);
  const running = !!state?.connections.some((c) => c.backfill?.status === "running");
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [running]);
  if (!state?.ready) return null;

  const run = async (c: ConnectionView, what: "test" | "remove" | "send-all" | "restore") => {
    setBusy(c.id);
    try {
      if (what === "test") {
        const t = await api.testConnection(c.id);
        toast(failing(t) ? t.lastError! : "It works", failing(t) ? "error" : undefined);
      } else if (what === "send-all") {
        await api.sendAll(c.id);
        toast("Sending everyone so far");
      } else if (what === "restore") {
        await api.restoreConnection(c.id);
        toast("Added back to this page");
      } else {
        const { removedFrom } = await api.removeConnection(c.id);
        toast(removedFrom === "page" ? "Removed from this page" : "Connection removed");
      }
      await load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "That didn't work.", "error");
    }
    setBusy(null);
  };

  return (
    <Card
      title="Send new people to…"
      description="When someone confirms their email, we add them to your newsletter tool or spreadsheet. Mailchimp can also get your contact swaps, the contacts you add and the people who message you. If a tool is down, we try again for a day."
    >
      <ul className="grid gap-2">
        {state.connections.map((c) => {
          const down = failing(c);
          const mailchimp = c.kind === "mailchimp";
          const working = mailchimp
            ? `Sends ${sendsInWords(c.sends)}${c.pages ? ` · covers ${c.pages} pages` : ""}${c.addedBy ? ` · added by ${c.addedBy}` : ""}`
            : c.lastOkAt
              ? `Working · last checked ${ago(c.lastOkAt)}`
              : "Not used yet";
          const canSendAll = mailchimp && c.canEdit && state.contactsReady;
          return (
            <li key={c.id} className="grid grid-cols-1 gap-2 rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
              <div className="flex flex-wrap items-center gap-3">
                {/* basis-48: on a narrow phone the buttons drop below the words, instead of squeezing them into a sliver. */}
                <div className="min-w-0 grow basis-48">
                  <div className="truncate text-sm font-semibold">{c.label}</div>
                  <div className={cx("break-words text-xs", down ? "font-semibold text-red-700" : "text-neutral-500")}>{down ? `${c.lastError} (${ago(c.lastErrorAt!)})` : working}</div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button type="button" size="sm" variant="secondary" disabled={busy === c.id} onClick={() => void run(c, "test")}>
                    {busy === c.id ? "…" : "Test"}
                  </Button>
                  {mailchimp && c.canEdit && state.contactsReady && (
                    <Button type="button" size="sm" variant="secondary" disabled={busy === c.id} onClick={() => setChanging(c)}>
                      Change
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="ghost" disabled={busy === c.id} onClick={() => void run(c, "remove")}>
                    {c.addedBy ? "Remove from this page" : "Remove"}
                  </Button>
                </div>
              </div>
              {!!c.removedFrom?.length && (
                <div className="break-words text-xs text-neutral-600">
                  {`Taken off ${c.removedFrom.map((p) => `@${p.handle}`).join(", ")} by an admin there. Only they can add it back.`}
                </div>
              )}
              {c.backfill && (
                <div className={cx("break-words text-xs", c.backfill.status === "failed" ? "font-semibold text-red-700" : "text-neutral-600")} aria-live="polite">
                  {runLine(c.backfill)}
                </div>
              )}
              {canSendAll && c.backfill?.status !== "running" && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="justify-self-start"
                  disabled={busy === c.id}
                  onClick={() => {
                    setSendAllFor(c);
                    setSendAll(true);
                  }}
                >
                  {c.backfill?.status === "failed" ? "Try again" : "Send everyone so far"}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {state.removed.length > 0 && (
        <ul className="mt-3 grid gap-2">
          {state.removed.map((c) => (
            <li key={c.id} className="grid grid-cols-1 gap-2 rounded-2xl px-4 py-3 ring-1 ring-black/10">
              <div className="flex flex-wrap items-center gap-3">
                {/* basis-48: on a narrow phone the buttons drop below the words, instead of squeezing them into a sliver. */}
                <div className="min-w-0 grow basis-48">
                  <div className="truncate text-sm font-semibold text-neutral-600">{c.label}</div>
                  <div className="break-words text-xs text-neutral-500">{`Taken off this page${c.addedBy ? ` · added by ${c.addedBy}` : ""}`}</div>
                </div>
                <Button type="button" size="sm" variant="secondary" disabled={busy === c.id} onClick={() => void run(c, "restore")}>
                  Add back
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {state.counted < state.limit && (
        <Button type="button" className="mt-3" onClick={() => setOpen(true)}>
          Add a connection
        </Button>
      )}
      {open && (
        <Sheet title="Add a connection" onDone={() => setOpen(false)}>
          <AddConnection
            contactsReady={state.contactsReady}
            pages={pages}
            onAdded={() => {
              void load();
            }}
            onClose={() => setOpen(false)}
          />
        </Sheet>
      )}
      {changing && (
        <Sheet title={changing.label} onDone={() => setChanging(null)}>
          <ChangeConnection
            connection={changing}
            pages={pages}
            onSaved={() => {
              setChanging(null);
              void load();
            }}
          />
        </Sheet>
      )}
      <Confirm
        name="send-all"
        open={sendAll && !!sendAllFor}
        setOpen={setSendAll}
        title="Send everyone so far"
        action="Send everyone"
        onConfirm={() => sendAllFor && void run(sendAllFor, "send-all")}
      >
        {sendAllFor &&
          `We'll send the ${sendsInWords(sendAllFor.sends)} you already have to ${sendAllFor.label}. People already in that audience keep their status; we only add tags. Big lists take a while, and it keeps going if you close this page.`}
      </Confirm>
    </Card>
  );
}

/** Who a Mailchimp connection sends, and whether Mailchimp asks first: changed in place. */
function ChangeConnection({ connection, pages, onSaved }: { connection: ConnectionView; pages: PageChoices | null; onSaved: () => void }) {
  const severalPages = connection.scope !== "page";
  const [choice, setChoice] = useState<MailchimpChoice>({ sends: connection.sends, optIn: connection.optIn, ...(severalPages && { scope: connection.scope, pageIds: connection.pageIds ?? undefined }) });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="grid gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await api.updateConnection(connection.id, choice);
          onSaved();
        } catch (err) {
          setError(err instanceof ApiError ? err.message : "That didn't work. Try again.");
        }
        setBusy(false);
      }}
    >
      <MailchimpChoices
        value={choice}
        onChange={setChoice}
        pages={severalPages && pages ? { ...pages, fixedScope: true, takenOff: new Set((connection.removedFrom ?? []).map((p) => p.id)) } : null}
      />
      {error && <p className="text-sm font-semibold text-red-600">{error}</p>}
      <Button type="submit" size="lg" disabled={busy || !choice.sends.length}>
        {busy ? "Saving…" : "Save"}
      </Button>
    </form>
  );
}

function AddConnection({ contactsReady, pages, onAdded, onClose }: { contactsReady: boolean; pages: PageChoices | null; onAdded: () => void; onClose: () => void }) {
  const [kind, setKind] = useState<ConnectionKind | null>(null);
  const [choice, setChoice] = useState<MailchimpChoice>({ sends: ["subscribers"], optIn: false });
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);

  if (secret) {
    return (
      <div className="grid gap-3">
        <p className="text-sm">Connected. This is your signing secret: we send an HMAC-SHA256 of each request body with it, in the X-Stomp-Signature header. It's shown only now.</p>
        <div className="flex items-center gap-2 rounded-xl bg-neutral-50 p-3 font-mono text-xs ring-1 ring-black/5">
          <span className="min-w-0 flex-1 break-all">{secret}</span>
          <CopyButton text={secret} />
        </div>
        <Button type="button" onClick={onClose}>
          Done
        </Button>
      </div>
    );
  }

  if (!kind) {
    return (
      <div className="grid grid-cols-2 gap-2">
        {CONNECTION_KINDS.map((k) => (
          <button key={k} type="button" onClick={() => setKind(k)} className="flex min-h-24 flex-col gap-1 rounded-2xl bg-white p-3 text-left ring-1 ring-black/10 transition hover:ring-black/30">
            <span className="text-[15px] font-bold">{CONNECTION_INFO[k].name}</span>
            <span className="text-xs leading-snug text-neutral-500">{CONNECTION_INFO[k].blurb}</span>
          </button>
        ))}
      </div>
    );
  }

  const info = CONNECTION_INFO[kind];
  return (
    <form
      className="grid gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const r = await api.addConnection({ kind, values, ...(kind === "mailchimp" && contactsReady && choice) });
          onAdded();
          if (r.signingSecret) setSecret(r.signingSecret);
          else onClose();
        } catch (err) {
          setError(err instanceof ApiError ? err.message : "That didn't work. Check the details and try again.");
        }
        setBusy(false);
      }}
    >
      <button type="button" onClick={() => setKind(null)} className="justify-self-start text-sm font-semibold text-neutral-500 hover:text-neutral-950">
        ← All tools
      </button>
      <h3 className="text-lg font-bold">{info.name}</h3>
      {kind === "sheets" && (
        <ol className="grid list-decimal gap-1.5 pl-5 text-sm text-neutral-700">
          <li>Open your Google Sheet, then Extensions → Apps Script.</li>
          <li>Replace the code with this, and save:</li>
          <li className="list-none">
            <div className="relative rounded-xl bg-neutral-950 p-3 pr-20 font-mono text-[11px] leading-relaxed text-white">
              <pre className="whitespace-pre-wrap">{SHEETS_SCRIPT}</pre>
              <CopyButton text={SHEETS_SCRIPT} className="absolute right-2 top-2" />
            </div>
          </li>
          <li>Deploy → New deployment → Web app. Execute as: Me. Who has access: Anyone. Deploy and allow access.</li>
          <li>Copy the web app URL and paste it below. We check that it answers before saving; rows start with your next subscriber.</li>
        </ol>
      )}
      {info.fields.map((f) => (
        <label key={f.key} className="grid gap-1 text-sm font-semibold">
          {f.label}
          {f.optional && <span className="text-xs font-normal text-neutral-500">Optional</span>}
          <input
            className={inputClass}
            type={f.secret ? "password" : "text"}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={f.placeholder}
            required={!f.optional}
            value={values[f.key] ?? ""}
            onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
          />
          <span className="text-xs font-normal text-neutral-500">{f.help}</span>
        </label>
      ))}
      {kind === "mailchimp" && contactsReady && <MailchimpChoices value={choice} onChange={setChoice} pages={pages} />}
      <p className="text-xs text-neutral-500">Keys are encrypted and only used to add the people you choose. We check them with {info.name} before saving.</p>
      {error && <p className="text-sm font-semibold text-red-600">{error}</p>}
      <Button type="submit" size="lg" disabled={busy || (kind === "mailchimp" && !choice.sends.length)}>
        {busy ? "Checking…" : "Connect"}
      </Button>
    </form>
  );
}
