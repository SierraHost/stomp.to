import { siApplemusic, siAudiomack, siBandcamp, siDeezer, siPandora, siSoundcloud, siSpotify, siTidal, siYoutube, siYoutubemusic } from "simple-icons";
import type { Icon } from "./platforms";
import { bareHost } from "./urls";

/** A streaming service a music button can link to, in the order buttons show them. */
export type MusicService = { id: string; name: string; color: string; icon: Icon | null; matches: (host: string, path: string) => boolean };

const svc = (id: string, name: string, si: { path: string; hex: string } | null, color: string, matches: MusicService["matches"]): MusicService => ({
  id,
  name,
  color: si ? `#${si.hex.toLowerCase()}` : color,
  icon: si ? { d: si.path } : null,
  matches,
});

export const MUSIC_SERVICES: MusicService[] = [
  svc("spotify", "Spotify", siSpotify, "", (h) => h === "open.spotify.com" || h === "spotify.link"),
  svc("appleMusic", "Apple Music", siApplemusic, "", (h) => h === "music.apple.com" || h === "geo.music.apple.com"),
  svc("youtubeMusic", "YouTube Music", siYoutubemusic, "", (h) => h === "music.youtube.com"),
  svc("youtube", "YouTube", siYoutube, "", (h) => h === "youtube.com" || h === "youtu.be" || h === "m.youtube.com"),
  svc("amazonMusic", "Amazon Music", null, "#25d1da", (h) => /^music\.amazon\.[a-z.]+$/.test(h)),
  svc("deezer", "Deezer", siDeezer, "", (h) => h === "deezer.com" || h === "link.deezer.com" || h === "deezer.page.link"),
  svc("tidal", "TIDAL", siTidal, "", (h) => h === "tidal.com" || h === "listen.tidal.com"),
  svc("soundcloud", "SoundCloud", siSoundcloud, "", (h) => h === "soundcloud.com" || h === "on.soundcloud.com"),
  svc("bandcamp", "Bandcamp", siBandcamp, "", (h) => h === "bandcamp.com" || h.endsWith(".bandcamp.com")),
  svc("audiomack", "Audiomack", siAudiomack, "", (h) => h === "audiomack.com"),
  svc("pandora", "Pandora", siPandora, "", (h) => h === "pandora.com"),
];

const ORDER = new Map(MUSIC_SERVICES.map((s, i) => [s.id, i]));

export function musicServiceById(id: string): MusicService | undefined {
  return MUSIC_SERVICES.find((s) => s.id === id);
}

/** Which streaming service a link points to, or null if it isn't one we know. */
export function detectMusicService(raw: string): MusicService | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = bareHost(url);
  return MUSIC_SERVICES.find((s) => s.matches(host, url.pathname)) ?? null;
}

export type MusicLink = { service: string; url: string };

/** One link per service, in display order. */
export function sortMusicLinks(links: MusicLink[]): MusicLink[] {
  const seen = new Set<string>();
  return links
    .filter((l) => (seen.has(l.service) ? false : (seen.add(l.service), true)))
    .sort((a, b) => (ORDER.get(a.service) ?? 99) - (ORDER.get(b.service) ?? 99));
}

/** Services we can read a song or album from to start a music button. */
export const MUSIC_SOURCES = "Spotify, Apple Music, Deezer or YouTube";

/** A music button whose release date is still ahead counts down and takes reminders instead of playing. */
export const isUpcoming = (b: { releaseAt: string | null }, now = Date.now()) => !!b.releaseAt && Date.parse(b.releaseAt) > now;
