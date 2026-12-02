import { type AppStore, appStoreUrl, detectAppStore } from "../../shared/apps";
import { newId } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { mediaMetadata } from "./media";

const TIMEOUT_MS = 6000;
const MAX_ICON_BYTES = 2 * 1024 * 1024;
const ICON_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export type AppData = { title: string; iconKey: string | null; appStore: string | null; googlePlay: string | null };

type Found = { title: string; icon: string | null };

async function fromAppStore(fetcher: typeof fetch, id: string): Promise<Found | null> {
  try {
    const res = await fetcher(`https://itunes.apple.com/lookup?id=${id}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = (await res.json()) as { results?: { trackName?: string; artworkUrl512?: string; artworkUrl100?: string }[] };
    const app = data.results?.[0];
    return app?.trackName ? { title: app.trackName, icon: app.artworkUrl512 ?? app.artworkUrl100 ?? null } : null;
  } catch {
    return null;
  }
}

const meta = (html: string, prop: string) => html.match(new RegExp(`<meta[^>]+property="${prop}"[^>]+content="([^"]*)"`, "i"))?.[1] ?? null;
const unescape = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

async function fromGooglePlay(fetcher: typeof fetch, id: string): Promise<Found | null> {
  try {
    const res = await fetcher(`${appStoreUrl("googlePlay", id)}&hl=en`, { headers: { accept: "text/html" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    const html = await res.text();
    const title = meta(html, "og:title");
    if (!title) return null;
    return { title: unescape(title).replace(/\s+-\s+Apps on Google Play$/i, ""), icon: meta(html, "og:image") };
  } catch {
    return null;
  }
}

async function copyIcon(env: Env, fetcher: typeof fetch, pageId: string, src: string): Promise<string | null> {
  try {
    const res = await fetcher(src, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const ext = ICON_TYPES[type];
    if (!res.ok || !ext) return null;
    const body = await res.arrayBuffer();
    if (body.byteLength === 0 || body.byteLength > MAX_ICON_BYTES) return null;
    const key = `covers/${pageId}/${newId()}.${ext}`;
    await env.MEDIA.put(key, body, { httpMetadata: mediaMetadata(type) });
    return key;
  } catch {
    return null;
  }
}

/**
 * Starts an App button from one store link: reads the app's name and icon from that store and copies
 * the icon into our bucket. The other store's link is optional and can be added later.
 */
export async function resolveApp(env: Env, pageId: string, raw: string, other: string | undefined, opts: { fetcher?: typeof fetch } = {}): Promise<AppData> {
  const fetcher = opts.fetcher ?? fetch;
  const first = detectAppStore(raw);
  if (!first) throw new ServiceError("invalid_input", "Paste an App Store or Google Play link to the app.");
  const second = other ? detectAppStore(other) : null;
  if (other && (!second || second.store === first.store)) throw new ServiceError("invalid_input", `The second link should go to the other store: ${first.store === "appStore" ? "Google Play" : "the App Store"}.`);
  const found = first.store === "appStore" ? await fromAppStore(fetcher, first.id) : await fromGooglePlay(fetcher, first.id);
  if (!found) throw new ServiceError("app_not_found", "We couldn't read that app. Check the link, or try again in a minute.");
  const links: Partial<Record<AppStore, string>> = { [first.store]: appStoreUrl(first.store, first.id), ...(second && { [second.store]: appStoreUrl(second.store, second.id) }) };
  return {
    title: found.title.slice(0, 100),
    iconKey: found.icon ? await copyIcon(env, fetcher, pageId, found.icon) : null,
    appStore: links.appStore ?? null,
    googlePlay: links.googlePlay ?? null,
  };
}
