import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { normalizeName, resolveMusic } from "../../src/worker/services/music";

const SPOTIFY_HTML = `<html><head>
<meta property="og:title" content="Never Gonna Give You Up"/>
<meta property="og:description" content="Rick Astley · Whenever You Need Somebody · Song · 1987"/>
<meta property="og:image" content="https://i.scdn.co/image/abc"/>
<meta name="music:musician_description" content="Rick Astley"/>
</head></html>`;

const ITUNES = {
  results: [
    { wrapperType: "track", kind: "song", trackName: "Never Gonna Give You Up (Live)", artistName: "Rick Astley", trackViewUrl: "https://music.apple.com/us/album/live/9?i=8&uo=4", artworkUrl100: "https://is1.mzstatic.com/a/100x100bb.jpg" },
    { wrapperType: "track", kind: "song", trackName: "Never Gonna Give You Up", artistName: "Rick Astley", trackViewUrl: "https://music.apple.com/us/album/never/1559885420?i=1559885421&uo=4", artworkUrl100: "https://is1.mzstatic.com/a/100x100bb.jpg" },
  ],
};

const DEEZER = {
  data: [
    { title: "Never Gonna Give You Up (Cake Mix)", title_short: "Never Gonna Give You Up", title_version: "(Cake Mix)", link: "https://www.deezer.com/track/1", artist: { name: "Rick Astley" }, album: { cover_xl: "https://cdn.deezer.test/remix.jpg" } },
    { title: "Never Gonna Give You Up", title_short: "Never Gonna Give You Up", title_version: "", link: "https://www.deezer.com/track/781592622", artist: { name: "Rick Astley" }, album: { cover_xl: "https://cdn.deezer.test/cover.jpg" } },
  ],
};

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

function fakeFetch(overrides: Record<string, unknown> = {}): typeof fetch {
  return async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    for (const [prefix, body] of Object.entries(overrides)) {
      if (url.startsWith(prefix)) return body === null ? new Response("nope", { status: 404 }) : Response.json(body);
    }
    if (url.startsWith("https://open.spotify.com/track/")) return new Response(SPOTIFY_HTML, { headers: { "content-type": "text/html" } });
    if (url.startsWith("https://itunes.apple.com/search")) return Response.json(ITUNES);
    if (url.startsWith("https://itunes.apple.com/lookup")) return Response.json({ results: [ITUNES.results[1]] });
    if (url.startsWith("https://api.deezer.com/search")) return Response.json(DEEZER);
    if (url.startsWith("https://cdn.deezer.test/") || url.includes("mzstatic") || url.includes("scdn")) return new Response(JPEG, { headers: { "content-type": "image/jpeg" } });
    return new Response("not found", { status: 404 });
  };
}

describe("music lookups", () => {
  it("compares names across services", () => {
    expect(normalizeName("Señorita (feat. Camila Cabello)")).toBe("senorita");
    expect(normalizeName("Bohemian Rhapsody - Remastered 2011")).toBe("bohemian rhapsody");
    expect(normalizeName("Simon & Garfunkel")).toBe("simon and garfunkel");
  });

  it("reads a Spotify song, finds it on Apple Music and Deezer, and copies the cover into our bucket", async () => {
    const music = await resolveMusic(env, "page1", "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=x", { fetcher: fakeFetch() });
    expect(music).toMatchObject({ kind: "track", title: "Never Gonna Give You Up", artist: "Rick Astley" });
    expect(music.links).toEqual([
      { service: "spotify", url: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT" },
      { service: "appleMusic", url: "https://music.apple.com/us/album/never/1559885420?i=1559885421" },
      // The plain recording, not the remix with the same short title.
      { service: "deezer", url: "https://www.deezer.com/track/781592622" },
    ]);
    expect(music.coverKey).toMatch(/^covers\/page1\/.+\.jpg$/);
    const stored = await env.MEDIA.get(music.coverKey!);
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(JPEG);
  });

  it("starts from an Apple Music song link", async () => {
    const music = await resolveMusic(env, "page1", "https://music.apple.com/us/album/never/1559885420?i=1559885421", { fetcher: fakeFetch() });
    expect(music.title).toBe("Never Gonna Give You Up");
    expect(music.links.map((l) => l.service)).toEqual(["appleMusic", "deezer"]);
  });

  it("keeps only the source link when nothing else matches", async () => {
    const music = await resolveMusic(env, "page1", "https://open.spotify.com/track/abc123", {
      fetcher: fakeFetch({ "https://itunes.apple.com/search": { results: [] }, "https://api.deezer.com/search": { data: [] } }),
    });
    expect(music.links).toEqual([{ service: "spotify", url: "https://open.spotify.com/track/abc123" }]);
    expect(music.coverKey).toMatch(/^covers\//);
  });

  it("explains which links can start a music button", async () => {
    await expect(resolveMusic(env, "page1", "https://tidal.com/browse/track/1", { fetcher: fakeFetch() })).rejects.toMatchObject({
      code: "music_not_found",
      message: expect.stringContaining("Spotify, Apple Music, Deezer or YouTube"),
    });
    await expect(resolveMusic(env, "page1", "https://open.spotify.com/track/gone", { fetcher: fakeFetch({ "https://open.spotify.com/track/gone": null }) })).rejects.toMatchObject({
      code: "music_not_found",
    });
  });
});

describe("Spotify matching", () => {
  it("finds the Spotify version when a Spotify app is configured, and skips it when not", async () => {
    const spotifyFetch: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://accounts.spotify.com/api/token") {
        expect(new Headers(init?.headers).get("authorization")).toBe(`Basic ${btoa("cid:csecret")}`);
        return Response.json({ access_token: "tok", expires_in: 3600 });
      }
      if (url.startsWith("https://api.spotify.com/v1/search")) {
        return Response.json({
          tracks: {
            items: [
              { name: "Never Gonna Give You Up - Remastered 2022", artists: [{ name: "Rick Astley" }], external_urls: { spotify: "https://open.spotify.com/track/remaster" } },
              { name: "Never Gonna Give You Up", artists: [{ name: "Rick Astley" }], external_urls: { spotify: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT" } },
            ],
          },
        });
      }
      return fakeFetch()(input, init);
    };
    const apple = "https://music.apple.com/us/album/never/1559885420?i=1559885421";
    const withApp = await resolveMusic({ ...env, SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csecret" }, "page1", apple, { fetcher: spotifyFetch });
    // "- Remastered 2022" normalizes to the same name, so the first match wins; both are the same song.
    expect(withApp.links.map((l) => l.service)).toEqual(["spotify", "appleMusic", "deezer"]);
    const without = await resolveMusic(env, "page1", apple, { fetcher: spotifyFetch });
    expect(without.links.map((l) => l.service)).toEqual(["appleMusic", "deezer"]);
  });
});

describe("when Apple's API rate-limits us", () => {
  const APPLE_PAGE = `<html><head>
<meta name="apple:title" content="Wake Up, Mr. Crow">
<meta property="og:title" content="Wake Up, Mr. Crow by Switchfoot on Apple Music">
<meta property="og:image" content="https://is1-ssl.mzstatic.com/image/thumb/Music211/x.jpg/1200x630wp-60.jpg">
</head></html>`;
  const SEARCH_DATA = {
    data: [
      {
        sections: [
          {
            items: [
              { title: "The Reason", subtitle: "Music Video · Hoobastank", contentDescriptor: { kind: "musicVideo", url: "https://music.apple.com/us/music-video/x/1" } },
              { title: "The Reason", subtitle: "Song · Hoobastank", contentDescriptor: { kind: "song", url: "https://music.apple.com/us/album/the-reason/1440769594?i=1440769862" } },
            ],
          },
        ],
      },
    ],
  };
  const SEARCH_PAGE = `<html><body><script type="application/json" id="serialized-server-data">${JSON.stringify(SEARCH_DATA)}</script></body></html>`;

  const limited = (extra: Record<string, () => Response> = {}): typeof fetch => async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://itunes.apple.com/")) return new Response("Rate limit has been exceeded", { status: 429 });
    for (const [prefix, make] of Object.entries(extra)) if (url.startsWith(prefix)) return make();
    return fakeFetch()(input, init);
  };

  it("reads an Apple Music song from its page, with a square cover", async () => {
    let coverUrl = "";
    const music = await resolveMusic(env, "page1", "https://music.apple.com/us/song/wake-up-mr-crow/1884987644", {
      fetcher: limited({
        "https://music.apple.com/us/song/": () => new Response(APPLE_PAGE, { headers: { "content-type": "text/html" } }),
        "https://api.deezer.com/search": () => Response.json({ data: [] }),
        "https://is1-ssl.mzstatic.com/": () => {
          coverUrl = "requested";
          return new Response(JPEG, { headers: { "content-type": "image/jpeg" } });
        },
      }),
    });
    expect(music).toMatchObject({ kind: "track", title: "Wake Up, Mr. Crow", artist: "Switchfoot" });
    expect(music.links).toEqual([{ service: "appleMusic", url: "https://music.apple.com/us/song/wake-up-mr-crow/1884987644" }]);
    expect(coverUrl).toBe("requested");
  });

  it("finds the Apple Music version on Apple's search page", async () => {
    const music = await resolveMusic(env, "page1", "https://open.spotify.com/track/77loZpT5Y5PRP1S451P9Yz", {
      fetcher: limited({
        "https://open.spotify.com/track/": () =>
          new Response(SPOTIFY_HTML.replace(/Never Gonna Give You Up/g, "The Reason").replace(/Rick Astley/g, "Hoobastank"), { headers: { "content-type": "text/html" } }),
        "https://music.apple.com/us/search": () => new Response(SEARCH_PAGE, { headers: { "content-type": "text/html" } }),
        "https://api.deezer.com/search": () => Response.json({ data: [] }),
      }),
    });
    expect(music.links).toContainEqual({ service: "appleMusic", url: "https://music.apple.com/us/album/the-reason/1440769594?i=1440769862" });
  });
});
