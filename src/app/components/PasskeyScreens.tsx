import { useEffect, useState } from "react";
import { useConfig, useHost } from "../config";
import { api, ApiError, type Me, type PasskeyAccount, type RequirePasskeyState } from "../api";
import { knownDeviceCanMakePasskeys, makePasskey, markPasskeyOfferDone, passkeyOfferDone, passkeysSupported, signalPasskeys, signInWithPasskey } from "../passkeys";
import { navigate } from "../router";
import { Button, Card, cx, Logo, Toggle, UiIcon, useToast } from "./ui";

const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
const here = () => location.pathname + location.search;

/** Signs in again with a passkey (the cookie changes), then reloads so the editor sees the new sign-in. */
async function confirmWithPasskey(allow?: string[]): Promise<boolean> {
  const next = await signInWithPasskey({ next: here(), allow });
  if (!next) return false;
  location.reload();
  return true;
}

function KeyBadge({ className }: { className?: string }) {
  return (
    <span className={cx("grid size-11 shrink-0 place-items-center rounded-full bg-lime text-neutral-950", className)}>
      <UiIcon name="key" className="size-5" />
    </span>
  );
}

/**
 * Right after signing in by email or Google, once per device: an offer to add a passkey. Only for people with no
 * passkey yet, on devices that can make one.
 */
export function PasskeyOffer({ me, onAdded }: { me: Me; onAdded: () => void }) {
  const toast = useToast();
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  // Whether this device can make a passkey was settled before the editor first drew (App), so this never pops in.
  const show = !dismissed && me.passkeys.ready && me.passkeys.count === 0 && !me.signin.passkey && me.signin.fresh && !passkeyOfferDone() && knownDeviceCanMakePasskeys();
  if (!show) return null;
  const close = () => {
    markPasskeyOfferDone();
    setDismissed(true);
  };
  async function turnOn() {
    setBusy(true);
    try {
      if (await makePasskey()) {
        close();
        onAdded();
        toast("Passkey added. Next time, tap Sign in with a passkey.");
      }
    } catch (err) {
      toast(message(err, "We couldn't add a passkey. Try again in Settings → Account."), "error");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="Sign in faster" className="mb-5 flex flex-wrap items-center gap-3 rounded-3xl bg-white p-4 shadow-[0_1px_2px_rgb(0_0_0/.04),0_8px_30px_rgb(0_0_0/.04)] ring-1 ring-black/5 sm:flex-nowrap sm:p-5">
      <KeyBadge />
      <p className="min-w-0 flex-1 basis-48 text-[15px] font-semibold leading-snug">Sign in faster next time with Face ID, Touch ID or your device's screen lock.</p>
      <div className="flex w-full justify-end gap-2 sm:w-auto">
        <Button variant="ghost" onClick={close}>
          Not now
        </Button>
        <Button onClick={() => void turnOn()} disabled={busy}>
          {busy ? "Waiting…" : "Turn it on"}
        </Button>
      </div>
    </section>
  );
}

const day = (ms: number) => {
  const d = new Date(ms);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return "today";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
};

/** Settings → Account: the email, passkeys (list, add, remove) and signing out. */
export function AccountScreen({ me, onLogout }: { me: Me; onLogout: () => void }) {
  const toast = useToast();
  const [account, setAccount] = useState<PasskeyAccount | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.passkeyAccount().then(setAccount, () => setFailed(true));
  }, []);
  // Adding needs a passkey sign-in while a page requires passkeys (locked); removing always does.
  const needsPasskeySignIn = !!account?.locked && !account.passkeySession;
  const canRemove = !!account?.passkeySession;

  async function add() {
    setBusy(true);
    try {
      const result = await makePasskey();
      if (result) {
        setAccount(result);
        toast("Passkey added");
      }
    } catch (err) {
      toast(message(err, "We couldn't add a passkey. Try again."), "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string, name: string) {
    if (!confirm(`Remove the passkey "${name}"? Devices that signed in with it will be signed out.`)) return;
    try {
      const next = await api.removePasskey(id);
      signalPasskeys(me.user.id, next.passkeys.map((p) => p.id));
      // This sign-in used that passkey: reload, so a page that requires passkeys asks for one again.
      if (account?.passkeySession && !next.passkeySession) return location.reload();
      setAccount(next);
      toast("Passkey removed");
    } catch (err) {
      toast(message(err, "We couldn't remove that passkey. Try again."), "error");
    }
  }

  async function confirmIt() {
    try {
      await confirmWithPasskey();
    } catch (err) {
      toast(message(err, "That passkey didn't work. Try again."), "error");
    }
  }

  return (
    <>
      <Card title="Account" description="You sign in with this email: a link or code we send it, or a passkey.">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="min-w-0 break-all text-sm font-semibold">{me.user.email}</span>
          <Button variant="secondary" onClick={() => void api.logout().then(onLogout)}>
            <UiIcon name="logout" className="size-4" /> Sign out
          </Button>
        </div>
      </Card>
      <Card title="Passkeys" description="Sign in with Face ID, Touch ID or your device's screen lock. Nothing to type, no email to wait for.">
        {failed ? (
          <p className="text-sm text-neutral-500">Passkeys didn't load. Refresh to try again.</p>
        ) : !account ? (
          <p className="text-sm text-neutral-500">Loading…</p>
        ) : !account.ready ? (
          <p className="rounded-2xl bg-neutral-100 px-4 py-3 text-sm text-neutral-700">Passkeys are almost ready. Check back in a little while.</p>
        ) : (
          <div className="grid gap-4">
            {account.passkeys.length > 0 && (
              <ul className="divide-y divide-black/5 rounded-2xl ring-1 ring-black/5">
                {account.passkeys.map((p) => (
                  <li key={p.id} className="flex items-center gap-3 py-2.5 pl-4 pr-2">
                    <UiIcon name="key" className="size-5 shrink-0 text-neutral-500" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] font-semibold">{p.name}</span>
                      <span className="block text-xs text-neutral-500">
                        Added {day(p.createdAt)}
                        {p.lastUsedAt ? ` · Last used ${day(p.lastUsedAt)}` : " · Not used yet"}
                      </span>
                    </span>
                    <Button variant="danger" size="sm" className="h-10" disabled={!canRemove} onClick={() => void remove(p.id, p.name)} aria-label={`Remove ${p.name}`}>
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {account.passkeySession ? (
              <p className="text-xs font-semibold text-emerald-700">You signed in with a passkey on this device.</p>
            ) : (
              account.passkeys.length > 0 &&
              !needsPasskeySignIn && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-neutral-500">
                  <span>Removing a passkey needs a passkey sign-in.</span>
                  <button type="button" className="font-semibold text-neutral-900 underline" onClick={() => void confirmIt()}>
                    Sign in with a passkey
                  </button>
                </div>
              )
            )}
            {needsPasskeySignIn ? (
              <div className="grid gap-3 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-950">
                <p>A page you manage requires passkeys, so adding or removing a passkey needs a passkey sign-in first.</p>
                <Button variant="secondary" className="justify-self-start bg-white" onClick={() => void confirmIt()}>
                  <UiIcon name="key" className="size-4" /> Sign in with a passkey
                </Button>
              </div>
            ) : passkeysSupported() ? (
              <Button variant={account.passkeys.length ? "secondary" : "primary"} className="justify-self-start" disabled={busy} onClick={() => void add()}>
                <UiIcon name="plus" className="size-4" /> {busy ? "Waiting for your device…" : account.passkeys.length ? "Add another passkey" : "Add a passkey"}
              </Button>
            ) : (
              <p className="text-sm text-neutral-500">This browser can't make passkeys. Try Safari, Chrome or Edge.</p>
            )}
          </div>
        )}
      </Card>
    </>
  );
}

const ROLE_WORDS: Record<string, string> = { owner: "Owner", admin: "Admin", editor: "Editor" };

/**
 * Settings → Require passkeys, for owners and admins. Turning it on needs a sign-in with a passkey at least a day old;
 * turning it off is for the owner. Lists who on the page has no passkey yet.
 */
export function RequirePasskeyScreen({ me, onChange }: { me: Me; onChange: (on: boolean) => void }) {
  const contact = useConfig()?.contact ?? null;
  const toast = useToast();
  const [state, setState] = useState<RequirePasskeyState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.requirePasskey().then(setState, (err: unknown) => toast(message(err, "That didn't load. Refresh to try again."), "error"));
  }, [toast]);

  async function set(on: boolean) {
    setBusy(true);
    try {
      const next = await api.setRequirePasskey(on);
      setState(next);
      onChange(next.on);
      toast(next.on ? "Passkeys required" : "Passkeys no longer required");
    } catch (err) {
      toast(message(err, "That didn't save. Try again."), "error");
    } finally {
      setBusy(false);
    }
  }
  async function confirmIt() {
    try {
      await confirmWithPasskey();
    } catch (err) {
      toast(message(err, "That passkey didn't work. Try again."), "error");
    }
  }

  if (!state) return <Card title="Require passkeys">{<p className="text-sm text-neutral-500">Loading…</p>}</Card>;
  const canChange = state.on ? state.passkeySession && state.canTurnOff : state.passkeySession && state.passkeyOldEnough;
  return (
    <Card
      title="Require passkeys"
      description="Everyone who manages this page signs in with a passkey: Face ID, Touch ID or their device's screen lock. Email links and codes still sign them in, but won't open this page."
    >
      <div className="grid gap-4">
        <label className="flex min-h-11 items-center justify-between gap-3 text-sm font-semibold">
          Require passkeys for everyone who manages this page
          <Toggle checked={state.on} disabled={!canChange || busy} label="Require passkeys for everyone who manages this page" onChange={(v) => void set(v)} />
        </label>
        {!state.on && !canChange && (
          <div className="grid gap-3 rounded-2xl bg-neutral-100 px-4 py-3 text-sm text-neutral-700">
            {me.passkeys.count === 0 ? (
              <p>
                First add a passkey in{" "}
                <a
                  href="/edit/settings/account"
                  className="font-semibold underline"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate("/edit/settings/account", true);
                  }}
                >
                  Account
                </a>
                , then sign in with it. That way you can't lock yourself out.
              </p>
            ) : !state.passkeySession ? (
              <>
                <p>Sign in with your passkey first, so you can't lock yourself out.</p>
                <Button variant="secondary" className="justify-self-start bg-white" onClick={() => void confirmIt()}>
                  <UiIcon name="key" className="size-4" /> Sign in with a passkey
                </Button>
              </>
            ) : null}
            <p>For safety, a new passkey can turn this on after 24 hours.</p>
          </div>
        )}
        {state.on && !state.canTurnOff && <p className="rounded-2xl bg-neutral-100 px-4 py-3 text-sm text-neutral-700">Only the page's owner can turn this off.</p>}
        <div>
          <p className="text-sm font-semibold">No passkey yet</p>
          {state.missing.length === 0 ? (
            <p className="mt-1 text-sm text-neutral-500">Everyone who manages this page has a passkey.</p>
          ) : (
            <>
              <ul className="mt-2 divide-y divide-black/5 rounded-2xl ring-1 ring-black/5">
                {state.missing.map((p) => (
                  <li key={p.email} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                    <span className="min-w-0 truncate font-semibold">{p.email}</span>
                    <span className="shrink-0 text-neutral-500">{ROLE_WORDS[p.role]}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-neutral-500">
                {state.on ? "They're asked to add one the next time they open the page." : "Once it's on, they're asked to add one the next time they open the page."}
              </p>
            </>
          )}
        </div>
        <ul className="grid list-disc gap-1.5 pl-5 text-xs text-neutral-500">
          <li>
            Someone without a passkey yet adds one after signing in by email, so their email account is still the key. The owner and admins get an email when that
            happens.
          </li>
          <li>AI apps keep working if they were connected after a passkey sign-in. Others are asked to reconnect.</li>
          <li>The owner and admins get an email whenever this is turned on or off.</li>
          {contact && <li>Lost every device with your passkey? Email {contact}.</li>}
        </ul>
      </div>
    </Card>
  );
}

/** The editor, closed: the page requires passkeys and this sign-in didn't use one. */
export function PasskeyGate({ me, onLogout }: { me: Me & { locked: NonNullable<Me["locked"]> }; onLogout: () => void }) {
  const host = useHost();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasPasskey = me.passkeys.count > 0;
  const others = me.pages.filter((p) => p.id !== me.locked.pageId);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(message(err, "That passkey didn't work. Try again."));
    } finally {
      setBusy(false);
    }
  }
  // A first passkey, then one more tap to sign in with it.
  const addThenSignIn = () =>
    run(async () => {
      const added = await makePasskey();
      if (added) await confirmWithPasskey([added.added]);
    });

  return (
    <div className="grid min-h-svh place-items-center px-4 py-10">
      <div className="w-full max-w-sm">
        <a href="/" className="mb-10 flex justify-center">
          <Logo className="text-xl" />
        </a>
        <div className="rounded-3xl bg-white p-6 text-center shadow-[0_8px_40px_rgb(0_0_0/.06)] ring-1 ring-black/5 sm:p-7">
          <KeyBadge className="mx-auto mb-4 size-12" />
          <h1 className="text-xl font-bold tracking-tight">
            <span className="break-all">
              {host}/{me.locked.handle}
            </span>{" "}
            requires a passkey
          </h1>
          <p className="mt-2 text-sm text-neutral-500">Everyone who manages this page signs in with a passkey: Face ID, Touch ID or your device's screen lock.</p>
          {error && <p className="mt-4 text-sm font-medium text-red-600">{error}</p>}
          <div className="mt-5 grid gap-2.5">
            {!passkeysSupported() ? (
              <p className="rounded-2xl bg-neutral-100 px-4 py-3 text-sm">This browser can't use passkeys. Open stomp.to in Safari, Chrome or Edge.</p>
            ) : hasPasskey ? (
              <>
                <Button size="lg" className="w-full" disabled={busy} onClick={() => void run(() => confirmWithPasskey())}>
                  <UiIcon name="key" className="size-5" /> {busy ? "Waiting for your passkey…" : "Sign in with a passkey"}
                </Button>
                <p className="text-xs text-neutral-500">Passkey on another device? Pick “Use a phone or tablet” when asked.</p>
              </>
            ) : (
              <>
                <Button size="lg" className="w-full" disabled={busy} onClick={() => void addThenSignIn()}>
                  <UiIcon name="key" className="size-5" /> {busy ? "Waiting for your device…" : "Add a passkey"}
                </Button>
                <p className="text-xs text-neutral-500">Then confirm it once more to open the page.</p>
              </>
            )}
          </div>
          {others.length > 0 && (
            <div className="mt-6 border-t border-black/5 pt-5 text-left">
              <p className="text-sm font-semibold">Work on another page</p>
              <ul className="mt-2 grid gap-1.5">
                {others.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      className="flex min-h-11 w-full items-center justify-between rounded-xl bg-neutral-100 px-3.5 text-sm font-semibold hover:bg-neutral-200"
                      onClick={() => void api.switchPage(p.id).then(() => location.assign("/edit"))}
                    >
                      <span className="truncate">@{p.handle}</span>
                      <UiIcon name="chevronRight" className="size-4 shrink-0 text-neutral-400" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <button type="button" className="mt-5 text-sm font-semibold text-neutral-500 hover:text-neutral-900" onClick={() => void api.logout().then(onLogout)}>
            Sign out ({me.user.email})
          </button>
        </div>
      </div>
    </div>
  );
}
