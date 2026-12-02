import { detectMusicService, type MusicLink, sortMusicLinks, MUSIC_SOURCES } from "../../shared/music";
import { newId } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { mediaMetadata } from "./media";

/** What a music button stores: the song or album, its cover (in our R2 bucket) and where to listen. */
export type MusicData = {
  kind: "track" | "album";
  title: string;
  artist: string;
  /** R2 key of the cover we copied ("covers/…"), or null. */
  coverKey: string | null;
  links: MusicLink[];
};

type Found = { kind: "track" | "album"; title: string; artist: string; cover: string | null; link: MusicLink | null };

const TIMEOUT_MS = 6000;
const MAX_COVER_BYTES = 2 * 1024 * 1024;
const COVER_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** Lowercase, no accents, no "(feat. …)" or "- Remastered" tails, no punctuation: for comparing names across services. */
export function normalizeName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s*[([](feat|ft|with|prod)\.?[^)\]]*[)\]]/g, "")
    .replace(/\s+-\s+(.*remaster.*|.*version|single|radio edit|live.*)$/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const sameName = (a: string, b: string) => normalizeName(a) === normalizeName(b);
/** Artists match when one service's main artist appears in the other's (one may list featured artists). */
const sameArtist = (a: string, b: string) => {
  const x = normalizeName(a);
  const y = normalizeName(b);
  return x === y || (x.length > 2 && y.includes(x)) || (y.length > 2 && x.includes(y));
};

/** Logged so failed lookups show up in the Worker's logs (Apple's API rate-limits Cloudflare's shared addresses). */
const logMiss = (url: string, why: string) => console.warn(`music lookup failed: ${new URL(url).host}${new URL(url).pathname} ${why}`);

async function getJson<T>(fetcher: typeof fetch, url: string): Promise<T | null> {
  try {
    const res = await fetcher(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) logMiss(url, String(res.status));
    return res.ok ? ((await res.json()) as T) : null;
  } catch (e) {
    logMiss(url, String(e));
    return null;
  }
}

async function getText(fetcher: typeof fetch, url: string): Promise<string | null> {
  try {
    const res = await fetcher(url, { headers: { accept: "text/html" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) logMiss(url, String(res.status));
    return res.ok ? await res.text() : null;
  } catch (e) {
    logMiss(url, String(e));
    return null;
  }
}

const decodeEntities = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

function meta(html: string, key: string): string | null {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)="${key}"[^>]+content="([^"]*)"`, "i"));
  return m ? decodeEntities(m[1]!).trim() : null;
}

/** Spotify's public page carries the title, artist and cover in its meta tags. */
async function fromSpotify(fetcher: typeof fetch, url: URL): Promise<Found | null> {
  const m = url.pathname.match(/^\/(?:intl-[a-z-]+\/)?(track|album)\/([A-Za-z0-9]+)/);
  if (!m) return null;
  const kind = m[1] as "track" | "album";
  const clean = `https://open.spotify.com/${kind}/${m[2]}`;
  const html = await getText(fetcher, clean);
  if (!html) return null;
  const title = meta(html, "og:title");
  const artist = meta(html, "music:musician_description") ?? meta(html, "og:description")?.split(" · ")[0] ?? null;
  if (!title || !artist) return null;
  return { kind, title, artist, cover: meta(html, "og:image"), link: { service: "spotify", url: clean } };
}

type ItunesItem = {
  wrapperType: string;
  kind?: string;
  trackName?: string;
  collectionName?: string;
  artistName: string;
  trackViewUrl?: string;
  collectionViewUrl?: string;
  artworkUrl100?: string;
};

const bigArtwork = (u?: string) => (u ? u.replace(/\/\d+x\d+bb\./, "/600x600bb.") : null);
const appleUrl = (u: string) => u.replace(/[?&]uo=\d+/, "").replace(/\?$/, "");

function fromItunesItem(item: ItunesItem, kind: "track" | "album"): Found | null {
  const title = kind === "track" ? item.trackName : item.collectionName;
  const link = kind === "track" ? item.trackViewUrl : item.collectionViewUrl;
  if (!title || !link) return null;
  return { kind, title, artist: item.artistName, cover: bigArtwork(item.artworkUrl100), link: { service: "appleMusic", url: appleUrl(link) } };
}

/** Apple's artwork URLs size themselves from the path; ask for a 600px square. */
const squareArtwork = (u: string | null) => (u ? u.replace(/\/\d+x\d+[a-z]*(-\d+)?\.(jpg|png|webp)$/, "/600x600bb.$2") : null);

/** Apple Music's public page: "apple:title" is the name, og:title reads "Name by Artist on Apple Music". */
async function fromApplePage(fetcher: typeof fetch, url: URL, kind: "track" | "album"): Promise<Found | null> {
  const clean = `${url.origin}${url.pathname}${url.searchParams.get("i") ? `?i=${url.searchParams.get("i")}` : ""}`;
  const html = await getText(fetcher, clean);
  if (!html) return null;
  const title = meta(html, "apple:title");
  const og = meta(html, "og:title");
  const prefix = title ? `${title} by ` : null;
  const artist = og && prefix && og.startsWith(prefix) ? og.slice(prefix.length).replace(/ on Apple Music$/, "") : null;
  if (!title || !artist) return null;
  return { kind, title, artist, cover: squareArtwork(meta(html, "og:image")), link: { service: "appleMusic", url: clean } };
}

/** music.apple.com/us/album/name/123?i=456 is a song (456); without ?i= it's the album (123). */
async function fromApple(fetcher: typeof fetch, url: URL): Promise<Found | null> {
  const country = url.pathname.match(/^\/([a-z]{2})\//)?.[1] ?? "us";
  const songId = url.searchParams.get("i") ?? url.pathname.match(/\/song\/[^/]+\/(\d+)/)?.[1];
  const albumId = url.pathname.match(/\/album\/(?:[^/]+\/)?(\d+)/)?.[1];
  const id = songId ?? albumId;
  if (!id || !/^\d+$/.test(id)) return null;
  const kind = songId ? "track" : "album";
  const data = await getJson<{ results: ItunesItem[] }>(fetcher, `https://itunes.apple.com/lookup?id=${id}&country=${country}`);
  const item = data?.results?.[0];
  return (item ? fromItunesItem(item, kind) : null) ?? (await fromApplePage(fetcher, url, kind));
}

type AppleSearchItem = { title?: string; subtitle?: string; contentDescriptor?: { kind?: string; url?: string } };

/** Apple Music's web search page embeds its results as JSON; used when the iTunes API is rate-limiting us. */
async function searchApplePage(fetcher: typeof fetch, f: Found): Promise<Found | null> {
  const html = await getText(fetcher, `https://music.apple.com/us/search?term=${encodeURIComponent(`${f.artist} ${f.title}`)}`);
  const json = html?.match(/<script type="application\/json" id="serialized-server-data">([\s\S]*?)<\/script>/)?.[1];
  if (!json) return null;
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  const want = f.kind === "track" ? "song" : "album";
  const stack: unknown[] = [data];
  let seen = 0;
  while (stack.length && seen++ < 200_000) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
      continue;
    }
    if (!node || typeof node !== "object") continue;
    const item = node as AppleSearchItem;
    const url = item.contentDescriptor?.url;
    if (item.contentDescriptor?.kind === want && item.title && url?.startsWith("https://music.apple.com/")) {
      const artist = item.subtitle?.split(/\s*·\s*/).pop() ?? "";
      if (sameName(item.title, f.title) && sameArtist(artist, f.artist)) {
        return { kind: f.kind, title: item.title, artist, cover: null, link: { service: "appleMusic", url } };
      }
    }
    // Push in reverse so results come off the stack in page order (top results first).
    const children = Object.values(node);
    for (let i = children.length - 1; i >= 0; i--) if (children[i] && typeof children[i] === "object") stack.push(children[i]);
  }
  return null;
}

type DeezerTrack = { title: string; title_short?: string; title_version?: string; link: string; artist: { name: string }; album?: { cover_xl?: string } };
type DeezerAlbum = { title: string; link: string; artist: { name: string }; cover_xl?: string };

async function fromDeezer(fetcher: typeof fetch, url: URL): Promise<Found | null> {
  const m = url.pathname.match(/^\/(?:[a-z]{2}\/)?(track|album)\/(\d+)/);
  if (!m) return null;
  if (m[1] === "track") {
    const t = await getJson<DeezerTrack & { error?: unknown }>(fetcher, `https://api.deezer.com/track/${m[2]}`);
    if (!t || t.error || !t.title) return null;
    return { kind: "track", title: t.title_short || t.title, artist: t.artist.name, cover: t.album?.cover_xl ?? null, link: { service: "deezer", url: t.link } };
  }
  const a = await getJson<DeezerAlbum & { error?: unknown }>(fetcher, `https://api.deezer.com/album/${m[2]}`);
  if (!a || a.error || !a.title) return null;
  return { kind: "album", title: a.title, artist: a.artist.name, cover: a.cover_xl ?? null, link: { service: "deezer", url: a.link } };
}

/** YouTube titles are usually "Artist - Song (Official Video)"; channels are often "Artist - Topic" or "ArtistVEVO". */
async function fromYouTube(fetcher: typeof fetch, url: URL, service: string): Promise<Found | null> {
  const id = url.hostname.endsWith("youtu.be") ? url.pathname.slice(1).split("/")[0] : url.searchParams.get("v");
  if (!id || !/^[\w-]{6,20}$/.test(id)) return null;
  const watch = service === "youtubeMusic" ? `https://music.youtube.com/watch?v=${id}` : `https://www.youtube.com/watch?v=${id}`;
  const data = await getJson<{ title: string; author_name: string; thumbnail_url?: string }>(
    fetcher,
    `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`,
  );
  if (!data?.title) return null;
  const channel = data.author_name.replace(/\s+-\s+Topic$/i, "").replace(/VEVO$/i, "").trim();
  const cleaned = data.title.replace(/\s*[([](official|lyric|audio|music|video|visualizer|hd|4k)[^)\]]*[)\]]/gi, "").trim();
  const split = cleaned.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  const [artist, title] = split ? [split[1]!, split[2]!] : [channel, cleaned];
  return { kind: "track", title, artist, cover: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, link: { service, url: watch } };
}

async function findOnApple(fetcher: typeof fetch, f: Found): Promise<Found | null> {
  const entity = f.kind === "track" ? "song" : "album";
  const term = encodeURIComponent(`${f.artist} ${f.title}`);
  const data = await getJson<{ results: ItunesItem[] }>(fetcher, `https://itunes.apple.com/search?term=${term}&entity=${entity}&limit=10`);
  if (!data) return searchApplePage(fetcher, f);
  for (const item of data.results ?? []) {
    const name = f.kind === "track" ? item.trackName : item.collectionName;
    if (name && sameName(name, f.title) && sameArtist(item.artistName, f.artist)) return fromItunesItem(item, f.kind);
  }
  return null;
}

async function findOnDeezer(fetcher: typeof fetch, f: Found): Promise<Found | null> {
  const q = encodeURIComponent(`${f.artist} ${f.title}`);
  if (f.kind === "track") {
    const data = await getJson<{ data: DeezerTrack[] }>(fetcher, `https://api.deezer.com/search?q=${q}&limit=15`);
    // Prefer the plain recording over remixes and live versions with the same name.
    const hits = (data?.data ?? []).filter((t) => sameName(t.title_short || t.title, f.title) && sameArtist(t.artist.name, f.artist));
    const t = hits.find((h) => !h.title_version) ?? hits[0];
    return t ? { kind: "track", title: t.title_short || t.title, artist: t.artist.name, cover: t.album?.cover_xl ?? null, link: { service: "deezer", url: t.link } } : null;
  }
  const data = await getJson<{ data: DeezerAlbum[] }>(fetcher, `https://api.deezer.com/search/album?q=${q}&limit=10`);
  const a = (data?.data ?? []).find((x) => sameName(x.title, f.title) && sameArtist(x.artist.name, f.artist));
  return a ? { kind: "album", title: a.title, artist: a.artist.name, cover: a.cover_xl ?? null, link: { service: "deezer", url: a.link } } : null;
}

/** A Spotify app token (client credentials), kept for its lifetime in this isolate. */
let spotifyToken: { token: string; expires: number; key: string } | null = null;

async function getSpotifyToken(env: Env, fetcher: typeof fetch): Promise<string | null> {
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) return null;
  const key = env.SPOTIFY_CLIENT_ID;
  if (spotifyToken && spotifyToken.key === key && spotifyToken.expires > Date.now() + 60_000) return spotifyToken.token;
  try {
    const res = await fetcher("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}`, "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) return null;
    spotifyToken = { token: data.access_token, expires: Date.now() + (data.expires_in ?? 3600) * 1000, key };
    return data.access_token;
  } catch {
    return null;
  }
}

type SpotifyItem = { name: string; artists: { name: string }[]; external_urls: { spotify: string }; album?: { images?: { url: string }[] }; images?: { url: string }[] };

/** Needs a Spotify app (SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET); without one, music buttons just skip Spotify. */
async function findOnSpotify(env: Env, fetcher: typeof fetch, f: Found): Promise<Found | null> {
  const token = await getSpotifyToken(env, fetcher);
  if (!token) return null;
  const type = f.kind === "track" ? "track" : "album";
  const q = encodeURIComponent(`${type}:"${f.title}" artist:"${f.artist}"`);
  try {
    const res = await fetcher(`https://api.spotify.com/v1/search?type=${type}&limit=10&q=${q}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { tracks?: { items: SpotifyItem[] }; albums?: { items: SpotifyItem[] } };
    const items = (type === "track" ? data.tracks?.items : data.albums?.items) ?? [];
    const hit = items.find((i) => sameName(i.name, f.title) && i.artists.some((a) => sameArtist(a.name, f.artist)));
    if (!hit) return null;
    const cover = (hit.album?.images ?? hit.images)?.[0]?.url ?? null;
    return { kind: f.kind, title: hit.name, artist: hit.artists[0]?.name ?? f.artist, cover, link: { service: "spotify", url: hit.external_urls.spotify } };
  } catch {
    return null;
  }
}

async function copyCover(env: Env, fetcher: typeof fetch, pageId: string, src: string): Promise<string | null> {
  try {
    const res = await fetcher(src, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const ext = COVER_TYPES[type];
    if (!res.ok || !ext) return null;
    const body = await res.arrayBuffer();
    if (body.byteLength === 0 || body.byteLength > MAX_COVER_BYTES) return null;
    const key = `covers/${pageId}/${newId()}.${ext}`;
    await env.MEDIA.put(key, body, { httpMetadata: mediaMetadata(type) });
    return key;
  } catch {
    return null;
  }
}

/**
 * Starts a music button from one Spotify, Apple Music, Deezer or YouTube link: reads the title,
 * artist and cover from that service, then finds the same song or album on Spotify (when a Spotify
 * app is configured), Apple Music and Deezer when the names match exactly. Other services
 * (YouTube Music, TIDAL…) are added by the owner.
 * The cover is copied into our bucket, so visitors never load images from the streaming services.
 */
export async function resolveMusic(env: Env, pageId: string, raw: string, opts: { fetcher?: typeof fetch } = {}): Promise<MusicData> {
  const fetcher = opts.fetcher ?? fetch;
  const service = detectMusicService(raw);
  const url = new URL(raw);
  let found: Found | null = null;
  if (service?.id === "spotify") found = await fromSpotify(fetcher, url);
  else if (service?.id === "appleMusic") found = await fromApple(fetcher, url);
  else if (service?.id === "deezer") found = await fromDeezer(fetcher, url);
  else if (service?.id === "youtube" || service?.id === "youtubeMusic") found = await fromYouTube(fetcher, url, service.id);
  if (!found) {
    throw new ServiceError(
      "music_not_found",
      service && ["spotify", "appleMusic", "deezer", "youtube", "youtubeMusic"].includes(service.id)
        ? "We couldn't read that song or album. Check the link, or try again in a minute."
        : `Start a music button with a ${MUSIC_SOURCES} link to a song or album. You can add other services after.`,
    );
  }

  const [spotify, apple, deezer] = await Promise.all([
    service?.id === "spotify" ? null : findOnSpotify(env, fetcher, found),
    service?.id === "appleMusic" ? null : findOnApple(fetcher, found),
    service?.id === "deezer" ? null : findOnDeezer(fetcher, found),
  ]);
  const links = sortMusicLinks([found.link, spotify?.link, apple?.link, deezer?.link].filter((l): l is MusicLink => !!l));
  // Square, high-resolution art first: Deezer (1000px), then Apple (600px), then the source's own.
  const cover = deezer?.cover ?? apple?.cover ?? found.cover;
  return {
    kind: found.kind,
    title: found.title.slice(0, 100),
    artist: found.artist.slice(0, 100),
    coverKey: cover ? await copyCover(env, fetcher, pageId, cover) : null,
    links,
  };
}

/**
 * On release day: looks for an upcoming song or album on Spotify, Apple Music and Deezer by its exact title
 * and artist, and adds the services the button doesn't have yet (links the owner added are kept). Copies a
 * cover into our bucket when the button has none.
 */
export async function matchRelease(
  env: Env,
  pageId: string,
  music: { kind: "track" | "album"; title: string; artist: string; links: MusicLink[]; coverKey: string | null },
  opts: { fetcher?: typeof fetch } = {},
): Promise<{ links: MusicLink[]; coverKey: string | null; added: number }> {
  const fetcher = opts.fetcher ?? fetch;
  const want: Found = { kind: music.kind, title: music.title, artist: music.artist, cover: null, link: null };
  const have = new Set(music.links.map((l) => l.service));
  const [spotify, apple, deezer] = await Promise.all([
    have.has("spotify") ? null : findOnSpotify(env, fetcher, want),
    have.has("appleMusic") ? null : findOnApple(fetcher, want),
    have.has("deezer") ? null : findOnDeezer(fetcher, want),
  ]);
  const added = [spotify, apple, deezer].flatMap((f) => (f?.link ? [f.link] : []));
  const cover = music.coverKey ? null : (deezer?.cover ?? apple?.cover ?? spotify?.cover ?? null);
  return {
    links: sortMusicLinks([...music.links, ...added]),
    coverKey: music.coverKey ?? (cover ? await copyCover(env, fetcher, pageId, cover) : null),
    added: added.length,
  };
}
