import { useEffect, useRef, useState } from "react";
import { api, ApiError, type Config } from "../api";
import { type TurnstileHandle, TurnstileWidget } from "../components/TurnstileWidget";
import { Button, inputClass, Logo, UiIcon } from "../components/ui";
import { cancelPasskeyPrompt, inAppBrowser, passkeyAutofillSupported, passkeysSupported, signInWithPasskey } from "../passkeys";
import { query } from "../router";
import { safeNext } from "../../shared/next";

const ERRORS: Record<string, string> = {
  invalid: "That sign-in link expired or was already used. Get a new one below.",
  google: "Google sign-in didn't work. Try again, or use your email.",
  google_email: "Google couldn't confirm that email address is yours. Use your email instead.",
};

type State = { status: "idle" | "sending" | "sent" | "error"; message?: string; code?: boolean; devLink?: string; devCode?: string };

/**
 * Sign-in: a passkey (also offered in the email field's suggestions), Google, or an email with a link and a six-digit
 * code (for finishing on another device, or inside Instagram's or TikTok's browser). With ?passkey=1 a signed-in person
 * confirms it's them with a passkey (a page or AI app that requires one sent them here).
 */
export function Login({ config, signedIn = false }: { config: Config; signedIn?: boolean }) {
  const search = location.search;
  const handle = query(search, "handle");
  // Only same-site paths: a link to /login can't send people elsewhere after signing in (or from "Not now").
  const next = safeNext(query(search, "next") ?? (handle ? `/edit?handle=${encodeURIComponent(handle)}` : "/edit"));
  const confirming = signedIn && query(search, "passkey") === "1";
  const [email, setEmail] = useState("");
  const human = useRef<TurnstileHandle>(null);
  const [state, setState] = useState<State>(() => {
    const error = query(search, "error");
    return error ? { status: "error", message: ERRORS[error] ?? ERRORS.invalid } : { status: "idle" };
  });
  const [busy, setBusy] = useState(false);
  // Bumped after another way of signing in stops the suggestions' passkey prompt, to offer it again.
  const [round, setRound] = useState(0);
  const passkeys = config.passkeys && passkeysSupported();
  const google = config.google && !inAppBrowser();

  // Passkeys in the email field's suggestions, while the form shows (browsers that offer it).
  const showingForm = state.status !== "sent" && !confirming;
  useEffect(() => {
    if (!passkeys || !showingForm) return;
    let live = true;
    void passkeyAutofillSupported().then((yes) => {
      if (!yes || !live) return;
      signInWithPasskey({ next, autofill: true }).then(
        (to) => {
          if (live && to) location.assign(to);
        },
        (err) => live && setState({ status: "error", message: err instanceof ApiError ? err.message : "That passkey didn't work. Try again." }),
      );
    });
    return () => {
      live = false;
      cancelPasskeyPrompt();
    };
  }, [passkeys, showingForm, next, round]);

  async function withPasskey() {
    setBusy(true);
    try {
      const to = await signInWithPasskey({ next });
      if (to) location.assign(to);
    } catch (err) {
      setState({ status: "error", message: err instanceof ApiError ? err.message : "That passkey didn't work. Try again." });
    } finally {
      setBusy(false);
      setRound((r) => r + 1);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    cancelPasskeyPrompt();
    setState({ status: "sending" });
    try {
      const res = await api.requestLink(email, next, await human.current?.token());
      setState({ status: "sent", code: res.code, devLink: res.devLink, devCode: res.devCode });
    } catch (err) {
      human.current?.reset();
      setState({ status: "error", message: err instanceof ApiError ? err.message : "Something went wrong." });
      setRound((r) => r + 1);
    }
  }

  const passkeyButton = (variant: "primary" | "secondary") => (
    <Button type="button" variant={variant} size="lg" className="w-full" disabled={busy} onClick={() => void withPasskey()}>
      <UiIcon name="key" className="size-5" /> {busy ? "Waiting for your passkey…" : "Sign in with a passkey"}
    </Button>
  );

  return (
    <div className="grid min-h-svh place-items-center px-4 py-10">
      <div className="w-full max-w-sm">
        <a href="/" className="mb-10 flex justify-center">
          <Logo className="text-xl" />
        </a>
        <div className="rounded-3xl bg-white p-6 shadow-[0_8px_40px_rgb(0_0_0/.06)] ring-1 ring-black/5 sm:p-7">
          {confirming ? (
            <div>
              <h1 className="text-2xl font-bold tracking-tight">Confirm it's you</h1>
              <p className="mt-1.5 text-sm text-neutral-500">Sign in with your passkey to keep going: Face ID, Touch ID or your device's screen lock.</p>
              {state.status === "error" && <p className="mt-4 text-sm font-medium text-red-600">{state.message}</p>}
              <div className="mt-5">
                {passkeys ? passkeyButton("primary") : <p className="rounded-2xl bg-neutral-100 px-4 py-3 text-sm">This browser can't use passkeys. Open stomp.to in Safari, Chrome or Edge.</p>}
              </div>
              <a href={next} className="mt-4 block text-center text-sm font-semibold text-neutral-500 hover:text-neutral-900">
                Not now
              </a>
            </div>
          ) : state.status === "sent" ? (
            <Sent email={email} state={state} onBack={() => setState({ status: "idle" })} />
          ) : (
            <>
              <form onSubmit={submit}>
                <h1 className="text-2xl font-bold tracking-tight">{handle ? `Claim ${config.host}/${handle}` : "Sign in to stomp.to"}</h1>
                <p className="mt-1.5 text-sm text-neutral-500">{config.signInNote ? `${config.signInNote} No password to remember.` : "No password to remember."}</p>
                <label className="mt-6 block text-sm font-semibold" htmlFor="email">
                  Email
                </label>
                <input
                  id="email"
                  type="email"
                  // "webauthn" puts passkeys in the field's suggestions (conditional UI).
                  autoComplete={passkeys ? "username webauthn" : "email"}
                  required
                  autoFocus
                  placeholder="you@example.com"
                  className={`${inputClass} mt-1.5`}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
                {state.status === "error" && <p className="mt-3 text-sm font-medium text-red-600">{state.message}</p>}
                <TurnstileWidget ref={human} action="login" />
                <Button type="submit" size="lg" className="mt-5 w-full" disabled={state.status === "sending"}>
                  {state.status === "sending" ? "Sending…" : "Email me a link"}
                </Button>
              </form>
              {(passkeys || google) && (
                <>
                  <div className="my-5 flex items-center gap-3 text-xs font-semibold uppercase tracking-wider text-neutral-400" aria-hidden>
                    <span className="h-px flex-1 bg-neutral-200" />
                    or
                    <span className="h-px flex-1 bg-neutral-200" />
                  </div>
                  <div className="grid gap-2.5">
                    {passkeys && passkeyButton("secondary")}
                    {google && (
                      <a
                        href={`/auth/google?next=${encodeURIComponent(next)}`}
                        onClick={() => cancelPasskeyPrompt()}
                        className="inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-full bg-white px-6 text-base font-semibold text-neutral-900 ring-1 ring-neutral-300 transition hover:bg-neutral-50 active:scale-[.98]"
                      >
                        <GoogleLogo /> Continue with Google
                      </a>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** "Check your email", with the code box for finishing here when the email opens somewhere else. */
function Sent({ email, state, onBack }: { email: string; state: State; onBack: () => void }) {
  const [code, setCode] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The last code sent, so typing doesn't send the same six digits twice (each try counts).
  const tried = useRef("");

  async function check(value: string) {
    if (value.length !== 6 || checking || tried.current === value) return;
    tried.current = value;
    setChecking(true);
    setError(null);
    try {
      location.assign((await api.signInWithCode(email, value)).next);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
      setChecking(false);
    }
  }

  return (
    <div>
      <div className="text-center">
        <div className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-lime text-neutral-950">
          <UiIcon name="mail" />
        </div>
        <h1 className="text-xl font-bold tracking-tight">Check your email</h1>
        <p className="mt-2 text-sm text-neutral-500">
          We sent a sign-in link to <span className="break-all font-semibold text-neutral-900">{email}</span>. It works once, for 15 minutes.
        </p>
      </div>
      {state.code && (
        <form
          className="mt-6"
          onSubmit={(e) => {
            e.preventDefault();
            tried.current = "";
            void check(code);
          }}
        >
          <label htmlFor="code" className="block text-sm font-semibold">
            Or type the code from the email
          </label>
          <p className="mt-0.5 text-xs text-neutral-500">Handy when the email opens on another device or in another app.</p>
          <div className="mt-2 flex gap-2">
            <input
              id="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={6}
              placeholder="123456"
              aria-describedby={error ? "code-error" : undefined}
              className={`${inputClass} min-w-0 text-center font-mono text-xl tracking-[0.3em] sm:text-xl`}
              value={code}
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                setCode(digits);
                void check(digits);
              }}
            />
            <Button type="submit" size="lg" className="shrink-0 px-5" disabled={code.length !== 6 || checking}>
              {checking ? "…" : "Sign in"}
            </Button>
          </div>
          {error && (
            <p id="code-error" className="mt-2 text-sm font-medium text-red-600">
              {error}
            </p>
          )}
        </form>
      )}
      {(state.devLink || state.devCode) && (
        <div className="mt-6 rounded-2xl bg-neutral-100 p-4 text-center text-sm">
          <p className="font-semibold">Dev mode: nothing was emailed.</p>
          {state.devCode && <p className="mt-1 font-mono text-lg tracking-widest">{state.devCode}</p>}
          {state.devLink && (
            <a href={state.devLink} className="mt-3 inline-flex h-10 items-center rounded-full bg-neutral-950 px-4 text-sm font-semibold text-white">
              Dev mode: sign in now
            </a>
          )}
        </div>
      )}
      <button type="button" className="mt-5 block w-full text-sm font-semibold text-neutral-500 hover:text-neutral-900" onClick={onBack}>
        Use a different email
      </button>
    </div>
  );
}

/** Google's "G", in its own colors (Google's sign-in button guidelines). */
function GoogleLogo() {
  return (
    <svg viewBox="0 0 48 48" className="size-5" aria-hidden>
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}
