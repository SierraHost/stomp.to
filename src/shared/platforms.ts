import {
  siApplemusic, siApplepodcasts, siAppstore, siGoogleplay, siBandcamp, siBluesky, siBuymeacoffee, siCalendly, siCashapp, siDiscord,
  siDribbble, siBehance, siEtsy, siFacebook, siGithub, siGumroad, siInstagram, siKick, siKofi, siMastodon,
  siMedium, siOnlyfans, siPatreon, siPaypal, siPinterest, siReddit, siSnapchat, siSoundcloud, siSpotify,
  siSubstack, siTelegram, siThreads, siTiktok, siTumblr, siTwitch, siVenmo, siVimeo, siWhatsapp, siX,
  siYoutube, siYoutubemusic,
} from "simple-icons";
import { bareHost } from "./urls";

/** An SVG icon on a 24×24 grid: filled brand glyphs, or stroked generic glyphs. */
export type Icon = { d: string; stroke?: boolean };

export type Platform = {
  id: string;
  name: string;
  /** Brand color, "#rrggbb". */
  color: string;
  icon: Icon;
  hosts: string[];
};

type Brand = { path: string; hex: string };

const brand = (id: string, name: string, si: Brand, hosts: string[]): Platform => ({
  id,
  name,
  color: `#${si.hex.toLowerCase()}`,
  icon: { d: si.path },
  hosts,
});

export const GENERIC_ICONS = {
  globe: { d: "M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20Z M2 12h20 M12 2a15.3 15.3 0 0 1 0 20 M12 2a15.3 15.3 0 0 0 0 20", stroke: true },
  mail: { d: "M3 5.5h18v13H3Z M3.5 6.5l8.5 6.5 8.5-6.5", stroke: true },
  bag: { d: "M5 8h14l-1.2 12.5H6.2Z M9 8V6.5a3 3 0 0 1 6 0V8", stroke: true },
  link: {
    d: "M10 13.5a4 4 0 0 0 5.7.3l3-3a4 4 0 0 0-5.7-5.7l-1.4 1.4 M14 10.5a4 4 0 0 0-5.7-.3l-3 3a4 4 0 0 0 5.7 5.7l1.4-1.4",
    stroke: true,
  },
  // Church links, by what they do (src/shared/church.ts). Generic shapes, not anyone's logo.
  heart: { d: "M12 20.5 4.6 13.1a4.8 4.8 0 0 1 6.8-6.8l.6.6.6-.6a4.8 4.8 0 0 1 6.8 6.8Z", stroke: true },
  people: { d: "M9 11.5a3.5 3.5 0 1 0 0-7a3.5 3.5 0 1 0 0 7Z M3 20a6 6 0 0 1 12 0 M15.5 4.8a3.5 3.5 0 0 1 0 6.4 M17 14.4a6 6 0 0 1 4 5.6", stroke: true },
  calendar: { d: "M4.5 6h15v14h-15Z M4.5 10.5h15 M8.5 3.5v4 M15.5 3.5v4", stroke: true },
  form: { d: "M9 3.5h6v3H9Z M7.5 5h-2v15.5h13V5h-2 M8.5 11.5h7 M8.5 15.5h5", stroke: true },
  phone: { d: "M7.5 2.5h9a1 1 0 0 1 1 1v17a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-17a1 1 0 0 1 1-1Z M11 18.5h2", stroke: true },
  book: { d: "M12 6.5C10 5 7 4.5 3.5 5v13.5C7 18 10 18.5 12 20c2-1.5 5-2 8.5-1.5V5C17 4.5 14 5 12 6.5Z M12 6.5V20", stroke: true },
  mic: { d: "M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3Z M5.5 11a6.5 6.5 0 0 0 13 0 M12 17.5V21 M9 21h6", stroke: true },
  church: { d: "M12 2.5v4 M10 4.5h4 M4.5 21v-8.5L12 8l7.5 4.5V21Z M10 21v-4a2 2 0 0 1 4 0v4", stroke: true },
} satisfies Record<string, Icon>;

// LinkedIn is not in simple-icons; this is a plain "in" letterform.
const LINKEDIN_PATH =
  "M3.5 5.5a2 2 0 1 0 4 0a2 2 0 1 0-4 0Z M3.75 9h3.5v11.5h-3.5Z M9.5 9h3.3v1.6c.6-1.1 2-1.9 3.8-1.9 3.3 0 4.4 2 4.4 5.3v6.5h-3.5v-5.8c0-1.5-.3-2.8-1.9-2.8-1.7 0-2.3 1.2-2.3 2.9v5.7H9.5Z";

/** Order matters: more specific hosts (music.youtube.com) come before broader ones (youtube.com). */
export const PLATFORMS: Platform[] = [
  brand("instagram", "Instagram", siInstagram, ["instagram.com", "instagr.am"]),
  brand("tiktok", "TikTok", siTiktok, ["tiktok.com"]),
  brand("youtubemusic", "YouTube Music", siYoutubemusic, ["music.youtube.com"]),
  brand("youtube", "YouTube", siYoutube, ["youtube.com", "youtu.be"]),
  brand("x", "X", siX, ["x.com", "twitter.com"]),
  brand("threads", "Threads", siThreads, ["threads.net", "threads.com"]),
  brand("facebook", "Facebook", siFacebook, ["facebook.com", "fb.com", "fb.me"]),
  brand("snapchat", "Snapchat", siSnapchat, ["snapchat.com"]),
  { id: "linkedin", name: "LinkedIn", color: "#0a66c2", icon: { d: LINKEDIN_PATH }, hosts: ["linkedin.com", "lnkd.in"] },
  brand("pinterest", "Pinterest", siPinterest, ["pinterest.com", "pin.it"]),
  brand("twitch", "Twitch", siTwitch, ["twitch.tv"]),
  brand("kick", "Kick", siKick, ["kick.com"]),
  brand("discord", "Discord", siDiscord, ["discord.gg", "discord.com"]),
  brand("spotify", "Spotify", siSpotify, ["spotify.com", "spotify.link"]),
  brand("applemusic", "Apple Music", siApplemusic, ["music.apple.com"]),
  brand("applepodcasts", "Apple Podcasts", siApplepodcasts, ["podcasts.apple.com"]),
  brand("soundcloud", "SoundCloud", siSoundcloud, ["soundcloud.com", "on.soundcloud.com"]),
  brand("bandcamp", "Bandcamp", siBandcamp, ["bandcamp.com"]),
  brand("github", "GitHub", siGithub, ["github.com"]),
  brand("bluesky", "Bluesky", siBluesky, ["bsky.app"]),
  brand("mastodon", "Mastodon", siMastodon, ["mastodon.social", "mastodon.online", "mstdn.social", "mas.to"]),
  brand("reddit", "Reddit", siReddit, ["reddit.com"]),
  brand("telegram", "Telegram", siTelegram, ["t.me", "telegram.me"]),
  brand("whatsapp", "WhatsApp", siWhatsapp, ["wa.me", "whatsapp.com"]),
  brand("patreon", "Patreon", siPatreon, ["patreon.com"]),
  brand("substack", "Substack", siSubstack, ["substack.com"]),
  brand("medium", "Medium", siMedium, ["medium.com"]),
  brand("kofi", "Ko-fi", siKofi, ["ko-fi.com"]),
  brand("buymeacoffee", "Buy Me a Coffee", siBuymeacoffee, ["buymeacoffee.com"]),
  brand("gumroad", "Gumroad", siGumroad, ["gumroad.com"]),
  brand("cashapp", "Cash App", siCashapp, ["cash.app"]),
  brand("venmo", "Venmo", siVenmo, ["venmo.com"]),
  brand("paypal", "PayPal", siPaypal, ["paypal.me", "paypal.com"]),
  brand("etsy", "Etsy", siEtsy, ["etsy.com"]),
  brand("appstore", "App Store", siAppstore, ["apps.apple.com", "itunes.apple.com"]),
  brand("googleplay", "Google Play", siGoogleplay, ["play.google.com"]),
  { id: "amazon", name: "Amazon", color: "#ff9900", icon: GENERIC_ICONS.bag, hosts: ["amazon.com", "amzn.to", "amazon.co.uk", "amazon.ca", "amazon.de"] },
  brand("vimeo", "Vimeo", siVimeo, ["vimeo.com"]),
  brand("behance", "Behance", siBehance, ["behance.net"]),
  brand("dribbble", "Dribbble", siDribbble, ["dribbble.com"]),
  brand("tumblr", "Tumblr", siTumblr, ["tumblr.com"]),
  brand("onlyfans", "OnlyFans", siOnlyfans, ["onlyfans.com"]),
  brand("calendly", "Calendly", siCalendly, ["calendly.com"]),
];

export const EMAIL_PLATFORM: Platform = { id: "email", name: "Email", color: "#6b7280", icon: GENERIC_ICONS.mail, hosts: [] };
export const WEBSITE_PLATFORM: Platform = { id: "website", name: "Website", color: "#6b7280", icon: GENERIC_ICONS.globe, hosts: [] };

const BY_ID = new Map([...PLATFORMS, EMAIL_PLATFORM, WEBSITE_PLATFORM].map((p) => [p.id, p]));

export function platformById(id: string): Platform {
  return BY_ID.get(id) ?? WEBSITE_PLATFORM;
}

export function detectPlatform(rawUrl: string): Platform {
  if (/^mailto:/i.test(rawUrl)) return EMAIL_PLATFORM;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return WEBSITE_PLATFORM;
  }
  const host = bareHost(url);
  return PLATFORMS.find((p) => p.hosts.some((h) => host === h || host.endsWith(`.${h}`))) ?? WEBSITE_PLATFORM;
}
