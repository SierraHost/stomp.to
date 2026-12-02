import { useEffect, useState } from "react";
import { closeAction } from "./nav";

export function navigate(to: string, replace = false, state: unknown = null) {
  if (replace) history.replaceState(state, "", to);
  else history.pushState(state, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

const current = () => ({ path: location.pathname, search: location.search, state: history.state as unknown });

export function useLocation() {
  const [loc, setLoc] = useState(current);
  useEffect(() => {
    const update = () => setLoc(current());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  return loc;
}

export const query = (search: string, key: string) => new URLSearchParams(search).get(key);

/** Opens a sheet or drawer as its own history entry, so Back closes it. */
export function openOverlay(path?: string, extra: Record<string, unknown> = {}) {
  navigate(path ?? location.pathname + location.search, false, { stompOverlay: true, ...extra });
}

/** Closes the open sheet or drawer: back over our own entry, or replace when it was opened from a link. */
export function closeOverlay(fallback: string) {
  if (closeAction(history.state) === "back") history.back();
  else navigate(fallback, true);
}
