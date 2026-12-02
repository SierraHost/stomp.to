import { bareHost } from "./urls";

/** The two app stores an App button links to. */
export type AppStore = "appStore" | "googlePlay";
export const APP_STORE_NAMES: Record<AppStore, string> = { appStore: "App Store", googlePlay: "Google Play" };
export const APP_SOURCES = "App Store or Google Play";

/**
 * Recognizes an app's store page: apps.apple.com/…/id123456 or play.google.com/store/apps/details?id=com.example.
 * Returns the store and the app's id there, or null.
 */
export function detectAppStore(raw: string): { store: AppStore; id: string } | null {
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    return null;
  }
  const host = bareHost(url);
  if (host === "apps.apple.com" || host === "itunes.apple.com") {
    const id = url.pathname.match(/\/id(\d{5,12})(?:\/|$)/)?.[1];
    return id ? { store: "appStore", id } : null;
  }
  if (host === "play.google.com" && url.pathname.startsWith("/store/apps/details")) {
    const id = url.searchParams.get("id");
    return id && /^[A-Za-z][\w]*(\.[\w]+)+$/.test(id) ? { store: "googlePlay", id } : null;
  }
  return null;
}

/** A clean store link for an app id. */
export function appStoreUrl(store: AppStore, id: string): string {
  return store === "appStore" ? `https://apps.apple.com/app/id${id}` : `https://play.google.com/store/apps/details?id=${encodeURIComponent(id)}`;
}
