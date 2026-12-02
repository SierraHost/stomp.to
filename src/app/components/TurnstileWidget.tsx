import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";

/**
 * The Turnstile check on the sign-in page (services/turnstile.ts on the server). A Managed widget with appearance
 * "interaction-only": people see nothing unless Cloudflare is unsure, then a checkbox shows here. While Turnstile is off
 * (no keys on the server) it renders nothing and token() gives undefined.
 *
 *   const human = useRef<TurnstileHandle>(null);
 *   await api.requestLink(email, next, await human.current?.token());   // reset() after a failed try
 *   <TurnstileWidget ref={human} action="login" />
 */

export type TurnstileHandle = {
  /** A fresh token, once the check is done (undefined while Turnstile is off, or when the check can't run). */
  token: () => Promise<string | undefined>;
  /** Starts a new check: a token works once, so call this after the request that used it failed. */
  reset: () => void;
};

type TurnstileApi = {
  render: (el: HTMLElement, options: Record<string, unknown>) => string;
  getResponse: (id: string) => string | undefined;
  isExpired: (id: string) => boolean;
  reset: (id: string) => void;
  remove: (id: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
    stompTurnstileReady?: () => void;
  }
}

let siteKeyRequest: Promise<string | null> | undefined;
/**
 * The public site key, asked for once per visit (null: Turnstile is off). A failed request isn't kept: it rejects, and
 * the next try asks again.
 */
function siteKey(): Promise<string | null> {
  siteKeyRequest ??= fetch("/api/auth/turnstile", { credentials: "same-origin" })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<{ siteKey?: string | null }>;
    })
    .then((data) => data.siteKey ?? null)
    .catch((e: unknown) => {
      siteKeyRequest = undefined;
      throw e;
    });
  return siteKeyRequest;
}

let apiRequest: Promise<TurnstileApi> | undefined;
/** Cloudflare's script, loaded once, the first time a widget mounts. A failed load isn't kept: the next try loads again. */
function loadApi(): Promise<TurnstileApi> {
  apiRequest ??= new Promise<TurnstileApi>((resolve, reject) => {
    if (window.turnstile) return resolve(window.turnstile);
    window.stompTurnstileReady = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile didn't start")));
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=stompTurnstileReady";
    script.async = true;
    script.onerror = () => {
      apiRequest = undefined;
      script.remove();
      reject(new Error("Turnstile didn't load"));
    };
    document.head.appendChild(script);
  });
  return apiRequest;
}

/** How long token() waits for an unseen check before giving up (the server then decides). */
const WAIT_MS = 12_000;

type Waiter = { resolve: (token: string | undefined) => void; timer?: ReturnType<typeof setTimeout> };

export function TurnstileWidget({ action, ref }: { action: string; ref?: Ref<TurnstileHandle> }) {
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | undefined>(undefined);
  // "off": no keys on the server. "failed": the key, the script or the check failed; the next token() or reset() tries
  // again.
  const done = useRef<"off" | "failed" | null>(null);
  const waiting = useRef<Waiter[]>([]);
  // Cloudflare asked for a click: the checkbox shows, and token() waits for the person however long they take.
  const asking = useRef(false);
  const [shown, setShown] = useState(false);
  // Bumped to run the setup again when nothing rendered (the key or the script failed); `again` keeps the waiting
  // token() calls waiting through that restart.
  const [attempt, setAttempt] = useState(0);
  const again = useRef(false);

  const settle = (token: string | undefined) => {
    const list = waiting.current;
    waiting.current = [];
    for (const w of list) {
      clearTimeout(w.timer);
      w.resolve(token);
    }
  };
  const ask = (on: boolean) => {
    asking.current = on;
    setShown(on);
    if (on) for (const w of waiting.current) clearTimeout(w.timer);
  };
  const fail = () => {
    done.current = "failed";
    settle(undefined);
  };
  /** Tries again: a new check on the widget, or the whole setup when there's no widget yet. */
  const restart = () => {
    done.current = null;
    if (widget.current && window.turnstile) {
      ask(false);
      window.turnstile.reset(widget.current);
    } else {
      again.current = true;
      setAttempt((n) => n + 1);
    }
  };

  useEffect(() => {
    let gone = false;
    done.current = null;
    siteKey()
      .then(async (key) => {
        if (gone) return;
        if (!key) {
          done.current = "off";
          return settle(undefined);
        }
        const turnstile = await loadApi();
        if (gone || !box.current) return;
        widget.current = turnstile.render(box.current, {
          sitekey: key,
          action,
          appearance: "interaction-only",
          theme: "light",
          callback: (token: string) => {
            done.current = null;
            ask(false);
            settle(token);
          },
          "before-interactive-callback": () => ask(true),
          "after-interactive-callback": () => ask(false),
          // Turnstile tries again by itself; meanwhile a waiting sign-in goes ahead and the server decides.
          "error-callback": fail,
        });
      })
      .catch(() => {
        if (!gone) fail();
      });
    return () => {
      gone = true;
      if (widget.current) window.turnstile?.remove(widget.current);
      widget.current = undefined;
      ask(false);
      if (!again.current) settle(undefined);
      again.current = false;
    };
  }, [action, attempt]);

  useImperativeHandle(
    ref,
    () => ({
      async token() {
        if (done.current === "off") return undefined;
        const id = widget.current;
        const ready = id && window.turnstile && !window.turnstile.isExpired(id) ? window.turnstile.getResponse(id) : undefined;
        if (ready) return ready;
        // Last time failed (no key, no script, or the check errored): try again now, and wait for that.
        if (done.current === "failed") restart();
        return new Promise<string | undefined>((resolve) => {
          const entry: Waiter = { resolve };
          if (!asking.current) {
            entry.timer = setTimeout(() => {
              waiting.current = waiting.current.filter((w) => w !== entry);
              resolve(undefined);
            }, WAIT_MS);
          }
          waiting.current.push(entry);
        });
      },
      reset() {
        if (done.current !== "off") restart();
      },
    }),
    [],
  );

  return <div ref={box} className={shown ? "mt-4 flex justify-center" : undefined} />;
}
