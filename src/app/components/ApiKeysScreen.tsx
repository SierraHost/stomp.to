import { useEffect, useState } from "react";
import { api, ApiError, type ApiKeys, type ApiKeyView } from "../api";
import { Button, Card, CopyButton, cx, inputClass, Segmented, UiIcon, useToast } from "./ui";

const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
/** As many keys as one person can have (services/apiKeys.ts MAX_API_KEYS). */
const MAX_KEYS = 20;
const NAME_MAX = 60;

const day = (ms: number) => {
  const d = new Date(ms);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return "today";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
};

const reach = (k: ApiKeyView) => (k.pages === "all" ? "All your pages" : k.pages.length ? k.pages.map((p) => `@${p.handle}`).join(", ") : "No pages left");

/**
 * Settings → API keys: the person's keys for the REST API (their own, whatever their role on this page), making one
 * (shown once) and revoking one. Keys act as their person, on the pages chosen, read only or read and write.
 */
export function ApiKeysScreen() {
  const toast = useToast();
  const [state, setState] = useState<ApiKeys | null>(null);
  const [failed, setFailed] = useState(false);
  const [making, setMaking] = useState(false);
  const [made, setMade] = useState<{ name: string; secret: string } | null>(null);

  const load = () => api.apiKeys().then(setState, () => setFailed(true));
  useEffect(() => {
    void load();
  }, []);

  async function revoke(k: ApiKeyView) {
    if (!confirm(`Revoke "${k.name}"? Anything using it stops working.`)) return;
    try {
      await api.revokeApiKey(k.id);
      setState((s) => (s ? { ...s, keys: s.keys.filter((x) => x.id !== k.id) } : s));
      toast("Key revoked");
    } catch (err) {
      toast(message(err, "We couldn't revoke that key. Try again."), "error");
    }
  }

  return (
    <Card
      title="API keys"
      description="Let your own scripts and apps read and change your pages through the REST API. A key acts as you, on the pages you pick. Apps like Zapier sign in on their own instead."
    >
      {failed ? (
        <p className="text-sm text-neutral-500">Your keys didn't load. Refresh to try again.</p>
      ) : !state ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : !state.ready ? (
        <p className="rounded-2xl bg-neutral-100 px-4 py-3 text-sm text-neutral-700">API keys are almost ready. Try again in a little while.</p>
      ) : made ? (
        <div className="grid gap-3">
          <p className="text-[15px] font-semibold">Your new key, "{made.name}"</p>
          <code className="block min-w-0 break-all rounded-xl bg-neutral-100 px-3.5 py-3 font-mono text-sm">{made.secret}</code>
          <p className="text-sm text-neutral-600">You won't see this key again. Keep it somewhere safe, like a password manager. Anyone with it can do what the key allows.</p>
          <div className="flex flex-wrap gap-2">
            <CopyButton text={made.secret} label="Copy key" />
            <Button variant="secondary" size="sm" onClick={() => setMade(null)}>
              Done
            </Button>
          </div>
        </div>
      ) : making ? (
        <NewKeyForm
          state={state}
          onCancel={() => setMaking(false)}
          onMade={(key, secret) => {
            setState((s) => (s ? { ...s, keys: [key, ...s.keys] } : s));
            setMaking(false);
            setMade({ name: key.name, secret });
          }}
        />
      ) : (
        // grid-cols-1: a key that reaches many long handles wraps them instead of widening the card past a phone's screen.
        <div className="grid grid-cols-1 gap-4">
          {state.keys.length > 0 ? (
            <ul className="divide-y divide-black/5 rounded-2xl ring-1 ring-black/5">
              {state.keys.map((k) => (
                <li key={k.id} className="flex items-start gap-3 py-3 pl-4 pr-2">
                  <UiIcon name="key" className="mt-0.5 size-5 shrink-0 text-neutral-500" />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-[15px] font-semibold">{k.name}</span>
                    <span className="block break-all font-mono text-xs text-neutral-500">{k.hint}</span>
                    <span className="block break-words text-xs text-neutral-500">
                      {k.access === "write" ? "Read and write" : "Read only"} · {reach(k)}
                    </span>
                    <span className="block text-xs text-neutral-500">
                      Made {day(k.createdAt)} · {k.lastUsedAt ? `Last used ${day(k.lastUsedAt)}` : "Never used"}
                    </span>
                  </span>
                  <Button variant="danger" size="sm" className="h-10 shrink-0" onClick={() => void revoke(k)} aria-label={`Revoke ${k.name}`}>
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-neutral-500">No keys yet.</p>
          )}
          {state.keys.length < MAX_KEYS ? (
            <Button className="justify-self-start" onClick={() => setMaking(true)}>
              <UiIcon name="plus" className="size-4" /> New key
            </Button>
          ) : (
            <p className="text-sm text-neutral-500">You have {MAX_KEYS} keys, the most you can have. Revoke one to make another.</p>
          )}
          <p className="text-sm text-neutral-500">
            How to use them: the{" "}
            <a className="font-semibold text-neutral-900 underline" href="/api/docs" target="_blank" rel="noopener">
              API reference
            </a>
            .
          </p>
        </div>
      )}
    </Card>
  );
}

function NewKeyForm({ state, onCancel, onMade }: { state: ApiKeys; onCancel: () => void; onMade: (key: ApiKeyView, secret: string) => void }) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [access, setAccess] = useState<"read" | "write">("read");
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState<string[]>(() => (state.pages.length === 1 && (!state.pages[0]!.requiresPasskey || state.passkeySession) ? [state.pages[0]!.id] : []));
  const [busy, setBusy] = useState(false);
  const ready = name.trim().length > 0 && (all || picked.length > 0);

  async function submit() {
    setBusy(true);
    try {
      const { key, secret } = await api.createApiKey({ name: name.trim(), access, pages: all ? "all" : picked });
      onMade(key, secret);
    } catch (err) {
      toast(message(err, "We couldn't make that key. Try again."), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !busy) void submit();
      }}
    >
      <label className="grid gap-1.5">
        <span className="text-sm font-semibold">Name</span>
        <input className={inputClass} value={name} maxLength={NAME_MAX} placeholder="Zapier, or Sales sheet" onChange={(e) => setName(e.target.value)} autoFocus />
      </label>
      <div className="grid gap-1.5">
        <span className="text-sm font-semibold">What it can do</span>
        <Segmented
          label="What it can do"
          value={access}
          onChange={setAccess}
          options={[
            { value: "read", label: "Read only" },
            { value: "write", label: "Read and write" },
          ]}
        />
      </div>
      <fieldset className="grid gap-2">
        <legend className="mb-1.5 text-sm font-semibold">Pages it reaches</legend>
        <label className="flex min-h-11 items-center gap-3">
          <input type="checkbox" className="size-5 shrink-0 accent-neutral-950" checked={all} onChange={(e) => setAll(e.target.checked)} />
          <span className="text-[15px]">Every page I manage, now and later</span>
        </label>
        {!all &&
          state.pages.map((p) => {
            const locked = p.requiresPasskey && !state.passkeySession;
            return (
              <label key={p.id} className={cx("flex min-h-11 items-center gap-3", locked && "opacity-60")}>
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-neutral-950"
                  disabled={locked}
                  checked={picked.includes(p.id)}
                  onChange={(e) => setPicked((list) => (e.target.checked ? [...list, p.id] : list.filter((id) => id !== p.id)))}
                />
                <span className="min-w-0 flex-1">
                  <span className="block break-all text-[15px]">@{p.handle}</span>
                  {locked && <span className="block text-xs text-neutral-500">Requires a passkey. Sign in with a passkey to include it.</span>}
                </span>
              </label>
            );
          })}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!ready || busy}>
          {busy ? "Making it…" : "Make key"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
