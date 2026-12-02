import { useEffect, useState } from "react";
import { CONNECTION_INFO, CONNECTION_KINDS, type ConnectionKind, type ConnectionView, MAX_CONNECTIONS, SHEETS_SCRIPT } from "../../shared/connections";
import { api, ApiError } from "../api";
import { Sheet, useDrawerFlag } from "./overlay";
import { Button, Card, CopyButton, cx, inputClass, useToast } from "./ui";

const ago = (ms: number) => {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 2) return "just now";
  if (min < 60) return `${min} minutes ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} hour${h === 1 ? "" : "s"} ago` : `${Math.round(h / 24)} days ago`;
};

/**
 * Where new confirmed subscribers go: Mailchimp, Kit, beehiiv, Klaviyo, Flodesk, Google Sheets or a
 * webhook. Each row shows whether the last delivery worked, with Test and Remove.
 */
export function ConnectionsCard() {
  const [state, setState] = useState<{ ready: boolean; connections: ConnectionView[] } | null>(null);
  const [open, setOpen] = useDrawerFlag("audience-connect");
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const load = () => api.connections().then(setState, () => setState({ ready: false, connections: [] }));
  useEffect(() => void load(), []);
  if (!state?.ready) return null;

  const run = async (id: string, what: "test" | "remove") => {
    setBusy(id);
    try {
      if (what === "test") {
        const c = await api.testConnection(id);
        toast(c.lastError && c.lastErrorAt && (!c.lastOkAt || c.lastErrorAt > c.lastOkAt) ? c.lastError : "It works", c.lastError && c.lastErrorAt && (!c.lastOkAt || c.lastErrorAt > c.lastOkAt) ? "error" : undefined);
      } else {
        await api.removeConnection(id);
        toast("Connection removed");
      }
      await load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "That didn't work.", "error");
    }
    setBusy(null);
  };

  return (
    <Card title="Send new subscribers to…" description="When someone confirms their email, we add them to your newsletter tool or spreadsheet. If a tool is down, we try again for a day.">
      <ul className="grid gap-2">
        {state.connections.map((c) => {
          const failing = c.lastError && c.lastErrorAt && (!c.lastOkAt || c.lastErrorAt > c.lastOkAt);
          return (
            <li key={c.id} className="flex flex-wrap items-center gap-3 rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{c.label}</div>
                <div className={cx("text-xs", failing ? "font-semibold text-red-700" : "text-neutral-500")}>
                  {failing ? `${c.lastError} (${ago(c.lastErrorAt!)})` : c.lastOkAt ? `Working · last checked ${ago(c.lastOkAt)}` : "Not used yet"}
                </div>
              </div>
              <div className="flex gap-1.5">
                <Button type="button" size="sm" variant="secondary" disabled={busy === c.id} onClick={() => void run(c.id, "test")}>
                  {busy === c.id ? "…" : "Test"}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy === c.id} onClick={() => void run(c.id, "remove")}>
                  Remove
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      {state.connections.length < MAX_CONNECTIONS && (
        <Button type="button" className="mt-3" onClick={() => setOpen(true)}>
          Add a connection
        </Button>
      )}
      {open && (
        <Sheet title="Add a connection" onDone={() => setOpen(false)}>
          <AddConnection
            onAdded={() => {
              void load();
            }}
            onClose={() => setOpen(false)}
          />
        </Sheet>
      )}
    </Card>
  );
}

function AddConnection({ onAdded, onClose }: { onAdded: () => void; onClose: () => void }) {
  const [kind, setKind] = useState<ConnectionKind | null>(null);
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
          const r = await api.addConnection({ kind, values });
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
      <p className="text-xs text-neutral-500">Keys are encrypted and only used to add subscribers. We check them with {info.name} before saving.</p>
      {error && <p className="text-sm font-semibold text-red-600">{error}</p>}
      <Button type="submit" size="lg" disabled={busy}>
        {busy ? "Checking…" : "Connect"}
      </Button>
    </form>
  );
}
