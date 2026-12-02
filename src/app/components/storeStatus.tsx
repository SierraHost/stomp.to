import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type StoreState } from "../api";

type StoreContext = {
  /** Owners and admins, with the store on. Nothing here calls the server otherwise. */
  enabled: boolean;
  /** undefined until loaded (or while it can't be). */
  state: StoreState | undefined;
  error: string | null;
  /** Asks the server again; resolves with the fresh state, or null if it couldn't. */
  load: () => Promise<StoreState | null>;
  set: (next: StoreState) => void;
};

const Ctx = createContext<StoreContext>({ enabled: false, state: undefined, error: null, load: async () => null, set: () => {} });

/** The page's Stripe status, store settings and Pro (GET /api/page/store), shared by the store's screens. */
export function StoreProvider({ enabled, pageId, children }: { enabled: boolean; pageId: string; children: ReactNode }) {
  const [state, setState] = useState<StoreState | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef<Promise<StoreState | null> | null>(null);

  // Another page (the page switcher reloads the editor, but be safe) starts over.
  useEffect(() => {
    setState(undefined);
    setError(null);
  }, [pageId]);

  const load = useCallback(() => {
    if (!enabled) return Promise.resolve(null);
    if (inflight.current) return inflight.current;
    const run = api.store().then(
      (s) => {
        setState(s);
        setError(null);
        return s;
      },
      (e: unknown) => {
        setError(e instanceof ApiError ? e.message : "Couldn't load your selling settings. Check your connection.");
        return null;
      },
    );
    inflight.current = run.finally(() => {
      inflight.current = null;
    });
    return inflight.current;
  }, [enabled]);

  const value = useMemo(() => ({ enabled, state: enabled ? state : undefined, error, load, set: setState }), [enabled, state, error, load]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The store's state, loaded the first time a screen asks for it. */
export function useStore(): StoreContext {
  const ctx = useContext(Ctx);
  const { enabled, state, error, load } = ctx;
  useEffect(() => {
    if (enabled && state === undefined && !error) void load();
  }, [enabled, state, error, load]);
  return ctx;
}
