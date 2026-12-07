import { useEffect, useState } from "react";
import {
  VERIFY_SNIPPET, WEBHOOK_EVENT_INFO, WEBHOOK_EVENTS, WEBHOOK_PAUSE_AFTER, WEBHOOK_RETRY_DAYS, type WebhookDeliveryView, type WebhookEndpointView, type WebhookEvent,
} from "../../shared/webhooks";
import { api, ApiError, type WebhooksState } from "../api";
import { Sheet, useDrawerFlag } from "./overlay";
import { Button, Card, CopyButton, cx, inputClass, useToast } from "./ui";

const n = (x: number) => x.toLocaleString("en-US");
const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;

const ago = (ms: number) => {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 2) return "just now";
  if (min < 60) return `${min} minutes ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} hour${h === 1 ? "" : "s"} ago` : `${Math.round(h / 24)} days ago`;
};

/** How an endpoint is doing, in one line. */
function endpointStatus(e: WebhookEndpointView): { text: string; bad: boolean } {
  if (e.pausedAt) return { text: `Paused after ${WEBHOOK_PAUSE_AFTER} failed deliveries`, bad: true };
  if (e.lastError && e.lastErrorAt && (!e.lastOkAt || e.lastErrorAt > e.lastOkAt)) return { text: `${e.lastError} (${ago(e.lastErrorAt)})`, bad: true };
  if (e.lastOkAt) return { text: `Working · last sent ${ago(e.lastOkAt)}`, bad: false };
  return { text: "Nothing sent yet", bad: false };
}

const eventLabel = (event: string) => (event in WEBHOOK_EVENT_INFO ? WEBHOOK_EVENT_INFO[event as WebhookEvent].label : event === "webhook.test" ? "Test" : event);

/** How one delivery went, in one line. */
function deliveryStatus(d: WebhookDeliveryView): { text: string; bad: boolean } {
  if (d.status === "sent") return { text: `${d.statusCode ?? "Sent"} · ${ago(d.lastTryAt ?? d.createdAt)}`, bad: false };
  if (d.status === "held") return { text: "Waiting: over today's limit", bad: false };
  if (d.status === "failed") return { text: `Failed: ${d.error ?? "it didn't work"}`, bad: true };
  return d.attempts > 0 ? { text: `Trying again: ${d.error ?? "it didn't work"}`, bad: true } : { text: "Sending…", bad: false };
}

/** The events as checkboxes. */
function EventPicker({ value, onChange }: { value: WebhookEvent[]; onChange: (events: WebhookEvent[]) => void }) {
  return (
    <fieldset className="grid gap-1">
      <legend className="mb-1 text-sm font-semibold">Events</legend>
      {WEBHOOK_EVENTS.map((e) => (
        <label key={e} className="flex min-h-11 items-start gap-3 rounded-xl px-1 py-1.5">
          <input
            type="checkbox"
            className="mt-1 size-4 shrink-0"
            checked={value.includes(e)}
            onChange={(ev) => onChange(ev.target.checked ? WEBHOOK_EVENTS.filter((x) => x === e || value.includes(x)) : value.filter((x) => x !== e))}
          />
          <span className="min-w-0">
            <span className="block text-[15px] font-semibold">{WEBHOOK_EVENT_INFO[e].label}</span>
            <span className="block text-sm text-neutral-500">{WEBHOOK_EVENT_INFO[e].help}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/**
 * Settings → Webhooks (owners and admins): the page's endpoints with how each is doing, and a sheet to add one, change
 * its events, send a test, turn it back on and see its recent deliveries.
 */
export function WebhooksScreen({ pageId }: { pageId: string }) {
  const [state, setState] = useState<WebhooksState | Error | null>(null);
  const [adding, setAdding] = useDrawerFlag("webhook-add");
  const [sheetOpen, setSheetOpen] = useDrawerFlag("webhook");
  const [selected, setSelected] = useState<string | null>(null);
  const load = () => api.webhooks().then(setState, (e) => setState(e instanceof ApiError ? e : new Error("Couldn't load this page's webhooks.")));
  useEffect(() => {
    setState(null);
    void load();
  }, [pageId]);

  const open = state && !(state instanceof Error) ? state.endpoints.find((e) => e.id === selected) : undefined;
  return (
    <Card
      title="Webhooks"
      description={`We send this page's events to addresses you choose, signed so you can check they came from us. If one is down, we try again for ${WEBHOOK_RETRY_DAYS} days.`}
    >
      {state instanceof Error ? (
        <p className="text-sm text-red-700">{state.message}</p>
      ) : !state ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : !state.ready ? (
        <p className="text-sm text-neutral-500">Webhooks are almost ready.</p>
      ) : (
        <>
          {state.endpoints.length > 0 && (
            <ul className="grid grid-cols-1 gap-2">
              {state.endpoints.map((e) => {
                const s = endpointStatus(e);
                return (
                  // min-w-0: a long address is cut short with "…" instead of widening the list past a phone's screen.
                  <li key={e.id} className="min-w-0">
                    <button
                      type="button"
                      onClick={() => {
                        setSelected(e.id);
                        setSheetOpen(true);
                      }}
                      className="flex w-full min-w-0 flex-col gap-0.5 rounded-2xl bg-neutral-50 px-4 py-3 text-left ring-1 ring-black/5 hover:bg-neutral-100"
                    >
                      <span className="block w-full truncate text-sm font-semibold">{e.url}</span>
                      <span className={cx("block text-xs", s.bad ? "font-semibold text-red-700" : "text-neutral-500")}>{s.text}</span>
                      <span className="block w-full truncate text-xs text-neutral-500">Added by {e.addedBy}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="mt-3 text-sm text-neutral-500">
            {n(state.endpoints.length)} of {plural(state.limit, "webhook")} · {n(state.deliveries.today)} of {plural(state.deliveries.limit, "delivery", "deliveries")} today
          </p>
          {state.endpoints.length < state.limit && (
            <Button type="button" className="mt-3" onClick={() => setAdding(true)}>
              Add a webhook
            </Button>
          )}
        </>
      )}
      {adding && (
        <Sheet title="Add a webhook" onDone={() => setAdding(false)}>
          <AddWebhook onAdded={() => void load()} onClose={() => setAdding(false)} />
        </Sheet>
      )}
      {sheetOpen && open && (
        <Sheet title="Webhook" onDone={() => setSheetOpen(false)}>
          <EndpointSheet
            endpoint={open}
            onChanged={() => void load()}
            onRemoved={() => {
              setSheetOpen(false);
              void load();
            }}
          />
        </Sheet>
      )}
    </Card>
  );
}

function AddWebhook({ onAdded, onClose }: { onAdded: () => void; onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<WebhookEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);

  if (secret) {
    return (
      <div className="grid gap-4">
        <p className="text-sm">This is your signing secret. It's shown only now.</p>
        <div className="flex items-center gap-2 rounded-xl bg-neutral-50 p-3 font-mono text-xs ring-1 ring-black/5">
          <span className="min-w-0 flex-1 break-all">{secret}</span>
          <CopyButton text={secret} />
        </div>
        <div className="grid gap-2">
          <h3 className="text-[15px] font-bold">Check each request</h3>
          <p className="text-sm text-neutral-600">
            Each request has an X-Stomp-Timestamp header and an X-Stomp-Signature header: sha256= and an HMAC-SHA256 of the timestamp, a dot and the body, made with your secret.
            This checks both, in Node:
          </p>
          <div className="relative rounded-xl bg-neutral-950 p-3 pr-20 font-mono text-[11px] leading-relaxed text-white">
            <pre className="whitespace-pre-wrap break-all">{VERIFY_SNIPPET}</pre>
            <CopyButton text={VERIFY_SNIPPET} className="absolute right-2 top-2" />
          </div>
        </div>
        <Button type="button" onClick={onClose}>
          Done
        </Button>
      </div>
    );
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const r = await api.addWebhook({ url: url.trim(), events });
          onAdded();
          setSecret(r.signingSecret);
        } catch (err) {
          setError(err instanceof ApiError ? err.message : "That didn't work. Check the address and try again.");
        }
        setBusy(false);
      }}
    >
      <label className="grid gap-1 text-sm font-semibold">
        Address
        <input
          className={inputClass}
          type="url"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="https://hooks.example.com/stomp"
          required
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <span className="text-xs font-normal text-neutral-500">Your server's https address, or a Zapier or Make webhook URL. We don't send anything until there's an event, or you send a test.</span>
      </label>
      <EventPicker value={events} onChange={setEvents} />
      {error && <p className="text-sm font-semibold text-red-600">{error}</p>}
      <Button type="submit" size="lg" disabled={busy || !events.length || !url.trim()}>
        {busy ? "Adding…" : "Add webhook"}
      </Button>
    </form>
  );
}

function EndpointSheet({ endpoint, onChanged, onRemoved }: { endpoint: WebhookEndpointView; onChanged: () => void; onRemoved: () => void }) {
  const toast = useToast();
  const [events, setEvents] = useState<WebhookEvent[]>(endpoint.events);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<WebhookDeliveryView[] | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const loadLog = () => api.webhookDeliveries(endpoint.id).then((r) => setLog(r.deliveries), () => setLog([]));
  useEffect(() => void loadLog(), [endpoint.id]);
  const s = endpointStatus(endpoint);
  const changed = events.length !== endpoint.events.length || events.some((e) => !endpoint.events.includes(e));

  const act = async (what: string, run: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await run();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "That didn't work.", "error");
    }
    setBusy(null);
  };

  return (
    <div className="grid gap-5">
      <div className="grid gap-1">
        <p className="break-all text-sm font-semibold">{endpoint.url}</p>
        <p className={cx("text-sm", s.bad ? "font-semibold text-red-700" : "text-neutral-500")}>{s.text}</p>
        <p className="break-all text-sm text-neutral-500">Added by {endpoint.addedBy}. It belongs to the page, so it keeps sending if they leave.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="secondary"
          disabled={!!busy}
          onClick={() =>
            void act("test", async () => {
              const d = await api.testWebhook(endpoint.id);
              toast(d.status === "sent" ? `Test sent. It answered ${d.statusCode}.` : (d.error ?? "The test didn't go through."), d.status === "sent" ? undefined : "error");
              await loadLog();
            })
          }
        >
          {busy === "test" ? "Sending…" : "Send a test"}
        </Button>
        {endpoint.pausedAt && (
          <Button
            type="button"
            disabled={!!busy}
            onClick={() =>
              void act("resume", async () => {
                await api.updateWebhook(endpoint.id, { paused: false });
                toast("Turned back on");
                onChanged();
              })
            }
          >
            Turn back on
          </Button>
        )}
      </div>
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void act("events", async () => {
            await api.updateWebhook(endpoint.id, { events });
            toast("Saved");
            onChanged();
          });
        }}
      >
        <EventPicker value={events} onChange={setEvents} />
        <Button type="submit" disabled={!!busy || !events.length || !changed} className="justify-self-start">
          Save
        </Button>
      </form>
      <section className="grid gap-2">
        <h3 className="text-[15px] font-bold">Recent deliveries</h3>
        {!log ? (
          <p className="text-sm text-neutral-500">Loading…</p>
        ) : !log.length ? (
          <p className="text-sm text-neutral-500">Nothing sent yet.</p>
        ) : (
          <ul className="grid gap-1.5">
            {log.map((d) => {
              const ds = deliveryStatus(d);
              return (
                <li key={d.id} className="flex flex-wrap items-baseline justify-between gap-x-3 rounded-xl bg-neutral-50 px-3 py-2 ring-1 ring-black/5">
                  <span className="text-sm font-semibold">{eventLabel(d.event)}</span>
                  <span className={cx("min-w-0 break-words text-xs", ds.bad ? "text-red-700" : "text-neutral-500")}>{ds.text}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {confirmRemove ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">Remove this webhook? Nothing more goes to it.</span>
          <Button type="button" variant="secondary" disabled={!!busy} onClick={() => setConfirmRemove(false)}>
            Keep it
          </Button>
          <Button
            type="button"
            disabled={!!busy}
            onClick={() =>
              void act("remove", async () => {
                await api.removeWebhook(endpoint.id);
                toast("Webhook removed");
                onRemoved();
              })
            }
          >
            Remove
          </Button>
        </div>
      ) : (
        <Button type="button" variant="ghost" className="justify-self-start" onClick={() => setConfirmRemove(true)}>
          Remove webhook
        </Button>
      )}
    </div>
  );
}
