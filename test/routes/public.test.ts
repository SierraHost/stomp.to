import { describe, expect, it } from "vitest";
import { getDb } from "../../src/worker/db/client";
import * as svc from "../../src/worker/services/pages";
import { getStats } from "../../src/worker/services/stats";
import { env } from "cloudflare:test";
import { call, makeUser, signIn, uniqueHandle } from "../helpers";

const db = () => getDb(env.DB);

async function samplePage() {
  const userId = await makeUser();
  const handle = uniqueHandle("pub");
  let page = await svc.createPage(db(), userId, handle);
  page = await svc.updateProfile(db(), page.id, { displayName: "Dave <script>alert(1)</script>", bio: "I make <b>videos</b>" });
  await svc.addSocial(db(), page.id, "https://instagram.com/dave");
  await svc.addSocial(db(), page.id, "https://www.youtube.com/@dave");
  await svc.addBlock(db(), page.id, { type: "link", title: "My shop", url: "https://shop.example.com/" }, "bottom");
  await svc.addBlock(db(), page.id, { type: "link", title: "Secret", url: "https://secret.example.com/" }, "bottom");
  await svc.addBlock(db(), page.id, { type: "header", text: "Watch" }, "bottom");
  page = await svc.addBlock(db(), page.id, { type: "embed", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }, "bottom");
  const secret = page.blocks.find((b) => b.type === "link" && b.title === "Secret")!;
  page = await svc.updateBlock(db(), page.id, secret.id, { visible: false });
  return page;
}

const browser = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" };

describe("public profile page", () => {
  it("renders the profile, socials, visible blocks and embeds", async () => {
    const page = await samplePage();
    const res = await call(`/${page.handle}`, { headers: browser });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain('href="https://shop.example.com/"');
    expect(html).toContain("My shop");
    expect(html).not.toContain("secret.example.com");
    expect(html).toContain('href="https://instagram.com/dave"');
    expect(html).toContain('aria-label="Instagram"');
    // YouTube embeds start as a thumbnail that loads the real player on tap.
    expect(html).toContain('data-src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"');
    expect(html).toContain('src="https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"');
    expect(html).toContain('href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"');
    expect(html).toContain("Watch");
    expect(html).toContain('type="application/ld+json"');
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]!) as { "@graph": { "@type": string; mainEntity?: { sameAs: string[] } }[] };
    const profile = ld["@graph"].find((n) => n["@type"] === "ProfilePage")!;
    expect(profile.mainEntity!.sameAs).toEqual(["https://instagram.com/dave", "https://www.youtube.com/@dave"]);
    expect(html).toContain('<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1"/>');
    expect(html).toContain(`href="https://stomp.test/${page.handle}/mcp"`);
    expect(html).toContain("Made with stomp.to");
  });

  it("sends people to one link while the redirect is on, but bots and previews see the page", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("redir"));
    await svc.addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" });
    await svc.updateSettings(db(), page.id, { redirect: { url: "https://launch.example.com/" }, utm: { source: "stomp.to", medium: "link_in_bio", campaign: "x" } });
    const human = await call(`/${page.handle}`, { headers: browser, redirect: "manual" });
    expect(human.status).toBe(302);
    expect(human.headers.get("location")).toBe("https://launch.example.com/?utm_source=stomp.to&utm_medium=link_in_bio&utm_campaign=x");
    const bot = await call(`/${page.handle}`, { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" }, redirect: "manual" });
    expect(bot.status).toBe(200);
    const preview = await call(`/${page.handle}?preview=1`, { headers: browser, redirect: "manual" });
    expect(preview.status).toBe(200);
    expect(JSON.parse(await (await call(`/${page.handle}/profile.json`)).text()).redirectsTo).toBe("https://launch.example.com/");
  });

  it("uses the search and sharing title and description, and tags outgoing links in the page script", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("seo"));
    await svc.addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" });
    await svc.updateSettings(db(), page.id, { seoTitle: "Handmade mugs by Maya", seoDescription: "Shop mugs and book a class.", utm: { source: "stomp.to", medium: "link_in_bio", campaign: "maya" } });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain("<title>Handmade mugs by Maya</title>");
    expect(html).toContain('content="Shop mugs and book a class."');
    expect(html).toContain('"utm_campaign":"maya"');
  });

  it("keeps a private page behind its passcode, for people, search and AI", async () => {
    const owner = await signIn();
    const handle = uniqueHandle("priv");
    expect((await call("/api/page", { method: "POST", cookie: owner, json: { handle } })).status).toBe(200);
    const page = (await svc.getPageByHandle(db(), handle))!;
    await svc.addBlock(db(), page.id, { type: "link", title: "Family album", url: "https://album.example.com/" });
    await svc.updateSettings(db(), page.id, { passcode: "sunflower" });
    const locked = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(locked).toContain("This page is private");
    expect(locked).not.toContain("album.example.com");
    expect(locked).toContain('content="noindex');
    const json = JSON.parse(await (await call(`/${page.handle}/profile.json`)).text());
    expect(json).toMatchObject({ private: true, blocks: [], links: [] });
    expect(await (await call(`/${page.handle}/llms.txt`)).text()).toContain("This page is private");
    const post = (code: string) =>
      call(`/${page.handle}/unlock-page`, { method: "POST", headers: { ...browser, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code }).toString(), redirect: "manual" });
    expect((await post("tulip")).headers.get("location")).toBe(`/${page.handle}?wrong=1`);
    const right = await post("Sunflower");
    expect(right.headers.get("location")).toBe(`/${page.handle}`);
    const cookie = right.headers.get("set-cookie")!.split(";")[0]!;
    const open = await (await call(`/${page.handle}`, { headers: { ...browser, cookie } })).text();
    expect(open).toContain("album.example.com");
    expect(await (await call(`/${page.handle}?preview=1`, { headers: browser, cookie: owner })).text()).toContain("album.example.com");
    expect(await (await call(`/${page.handle}?preview=1`, { headers: browser })).text()).not.toContain("album.example.com");
    expect(await (await call("/pages_sitemap.xml")).text()).not.toContain(`/${page.handle}<`);
  });

  it("keeps a locked link's address out of the page until the code is right", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("lock"));
    const id = (await svc.addBlock(db(), page.id, { type: "link", title: "Members only", url: "https://secret.example.com/club" })).blocks[0]!.id;
    await svc.updateBlock(db(), page.id, id, { lockCode: "letmein" });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain("Members only");
    expect(html).toContain(`action="/${page.handle}/unlock/${id}"`);
    expect(html).not.toContain("secret.example.com");
    const json = await (await call(`/${page.handle}/profile.json`)).text();
    expect(json).not.toContain("secret.example.com");
    expect(JSON.parse(json).blocks[0]).toMatchObject({ type: "link", title: "Members only", locked: true });
    const llms = await (await call(`/${page.handle}/llms.txt`)).text();
    expect(llms).not.toContain("secret.example.com");
    expect(llms).toContain("Members only (locked");
    const post = (code: string) =>
      call(`/${page.handle}/unlock/${id}`, { method: "POST", headers: { ...browser, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code }).toString(), redirect: "manual" });
    const wrong = await post("nope");
    expect(wrong.status).toBe(303);
    expect(wrong.headers.get("location")).toBe(`/${page.handle}?unlock=${id}#b-${id}`);
    const again = await (await call(`/${page.handle}?unlock=${id}`, { headers: browser })).text();
    expect(again).toMatch(/That code isn(&#39;|')t right/);
    const right = await post("LetMeIn");
    expect(right.status).toBe(303);
    expect(right.headers.get("location")).toBe("https://secret.example.com/club");
  });

  it("shows an app as one button that opens each phone's store, with both store links on computers", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("app"));
    await svc.addBlock(db(), page.id, { type: "app", title: "Notion", iconKey: null, appStore: "https://apps.apple.com/app/id1232780281", googlePlay: "https://play.google.com/store/apps/details?id=notion.id" });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain('data-ios="https://apps.apple.com/app/id1232780281"');
    expect(html).toContain('data-android="https://play.google.com/store/apps/details?id=notion.id"');
    expect(html).toContain('class="stores"');
    const json = JSON.parse(await (await call(`/${page.handle}/profile.json`)).text());
    expect(json.blocks[0]).toEqual({ type: "app", title: "Notion", appStore: "https://apps.apple.com/app/id1232780281", googlePlay: "https://play.google.com/store/apps/details?id=notion.id" });
    expect(await (await call(`/${page.handle}/llms.txt`)).text()).toContain("Notion (app): [App Store](https://apps.apple.com/app/id1232780281)");
  });

  it("shows a banner header with the cover photo, and a logo in place of the name", async () => {
    const userId = await makeUser();
    let page = await svc.createPage(db(), userId, uniqueHandle("hdr"));
    await svc.updateProfile(db(), page.id, { displayName: "Kate's Studio" });
    const png = new Uint8Array([137, 80, 78, 71]).buffer;
    page = await svc.setTheme(db(), page.id, { ...page.theme, header: { layout: "banner", shape: "rounded" } });
    page = await svc.setHeaderImage(db(), env.MEDIA, page.id, "coverKey", "image/png", png);
    page = await svc.setHeaderImage(db(), env.MEDIA, page.id, "logoKey", "image/png", png);
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain(`class="cover" src="/media/${page.theme.header!.coverKey}"`);
    expect(html).toContain('class="avatar initial shape-rounded"');
    expect(html).toMatch(/<img class="logo" src="\/media\/covers\/[^"]+" alt="Kate(&#39;|')s Studio"/);
  });

  it("puts a video background behind the page, with its still frame and darkening", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("bg"));
    const png = new Uint8Array([137, 80, 78, 71]).buffer;
    const p = await svc.setBackdrop(db(), env.MEDIA, page.id, { image: { type: "image/png", body: png }, video: { type: "video/mp4", body: new Uint8Array([0, 0, 0, 24]).buffer } });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain(`<video src="/media/${p.theme.backdrop!.videoKey}" poster="/media/${p.theme.backdrop!.imageKey}"`);
    expect(html).toContain('data-autoplay="1"');
    expect(html.replace(/\s+/g, "")).toContain("background:rgb(000/0.25)");
    expect((await call(`/media/${p.theme.backdrop!.videoKey}`)).headers.get("content-type")).toBe("video/mp4");
  });

  it("plays a video profile photo, starting from its still frame", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("vid"));
    const png = new Uint8Array([137, 80, 78, 71]).buffer;
    const p = await svc.setAvatarVideo(db(), env.MEDIA, page.id, { type: "image/png", body: png }, { type: "video/mp4", body: new Uint8Array([0, 0, 0, 24]).buffer });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain(`<video class="avatar shape-circle" src="/media/${p.theme.header!.videoKey}" poster="${p.avatarUrl}"`);
    expect(html).toContain(`<meta property="og:image"`);
  });

  it("shows a row of posts as a grid of thumbnails, or as one big post", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("grid"));
    const urls = ["https://www.instagram.com/p/GridOne1/", "https://www.instagram.com/reel/NoThumb2/"];
    let p = await svc.addBlock(db(), page.id, { type: "posts", title: "", layout: "grid", urls }, "top", env.MEDIA);
    let html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toMatch(/<a class="ptile" href="https:\/\/www.instagram.com\/p\/GridOne1\/" aria-label="Instagram post 1"[^>]*>\s*<img src="\/media\/thumbs\//);
    expect(html).toContain('<a class="ptile plain" href="https://www.instagram.com/reel/NoThumb2/" aria-label="Instagram reel 2"');
    expect(html).not.toContain("<iframe");
    p = await svc.updateBlock(db(), page.id, p.blocks[0]!.id, { postsLayout: "single" }, env.MEDIA);
    html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html.match(/<iframe/g)).toHaveLength(1);
  });

  it("shows feeds as cards and YouTube uploads as players, and lists them for AI", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("feeds"));
    const base = { source: "https://maya.blog/", feedUrl: "https://maya.blog/feed", fetchedAt: Date.now(), failures: 0 };
    await svc.addBlock(db(), page.id, { type: "feed", ...base, kind: "rss", name: "Maya's Blog", title: "", count: 3, items: [{ title: "Kiln day", url: "https://maya.blog/kiln", date: Date.parse("2026-11-23T10:00:00Z") }] });
    await svc.addBlock(db(), page.id, { type: "feed", ...base, source: "https://www.youtube.com/@maya", kind: "youtube", name: "Maya Makes", title: "New videos", count: 1, items: [{ title: "Big bowl", url: "https://www.youtube.com/watch?v=vid111", date: null, videoId: "vid111" }] });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toMatch(/<a class="fitem" href="https:\/\/maya.blog\/kiln"[^>]*>/);
    expect(html).toContain('<time datetime="2026-11-23T10:00:00.000Z">Nov 23, 2026</time>');
    expect(html).toContain("Maya&#39;s Blog");
    expect(html).toContain('aria-label="Play: Big bowl"');
    expect(html).toContain("https://i.ytimg.com/vi/vid111/hqdefault.jpg");
    const llms = await (await call(`/${page.handle}/llms.txt`)).text();
    expect(llms).toContain("- [Kiln day](https://maya.blog/kiln) (2026-11-23)");
    expect(llms).toContain("### New videos");
  });

  it("shows a book with every store, adding affiliate tags only where they belong", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("books"));
    await svc.updateSettings(db(), page.id, { amazonTag: "maya-20", bookshopId: "4321" });
    const isbn = "9780593135204";
    const stores = [
      { store: "amazon" as const, url: "https://www.amazon.com/dp/0593135202" },
      { store: "bookshop" as const, url: `https://bookshop.org/book/${isbn}` },
      { store: "bn" as const, url: `https://www.barnesandnoble.com/s/${isbn}` },
    ];
    await svc.addBlock(db(), page.id, { type: "book", isbn, title: "Project Hail Mary", author: "Andy Weir", coverKey: null, stores });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain('href="https://www.amazon.com/dp/0593135202?tag=maya-20"');
    expect(html).toContain(`href="https://bookshop.org/a/4321/${isbn}"`);
    expect(html).toContain(`href="https://www.barnesandnoble.com/s/${isbn}"`);
    expect(html).toContain("<b>Project Hail Mary</b>");
    const json = (await (await call(`/${page.handle}/profile.json`)).json()) as { blocks: { type: string; buy?: { url: string }[] }[] };
    expect(json.blocks.find((b) => b.type === "book")!.buy![0]!.url).toBe("https://www.amazon.com/dp/0593135202?tag=maya-20");
  });

  it("serves the media kit page and PDF only when it's on, with a Work with me link", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("kitp"));
    expect((await call(`/${page.handle}/kit`)).status).toBe(404);
    await svc.updateProfile(db(), page.id, { displayName: "Maya Studio" });
    await svc.updateKit(db(), page.id, { on: true, headline: "Pottery creator", stats: [{ value: "48K", label: "Instagram followers" }], partners: ["Etsy", "Mudd Clay"], rates: [{ item: "Instagram reel", price: "$800" }], contact: "hi@maya.example", order: ["rates", "stats", "partners", "contact"] });
    const kit = await (await call(`/${page.handle}/kit`, { headers: browser })).text();
    expect(kit).toContain("Pottery creator");
    expect(kit.indexOf("Instagram reel")).toBeLessThan(kit.indexOf("48K"));
    expect(kit).toContain('href="mailto:hi@maya.example"');
    expect(kit).toContain(`href="/${page.handle}/kit.pdf"`);
    const pdf = await call(`/${page.handle}/kit.pdf`);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    const body = new TextDecoder("latin1").decode(await pdf.arrayBuffer());
    expect(body.startsWith("%PDF-1.4")).toBe(true);
    expect(body).toContain("(Maya Studio) Tj");
    expect(body).toContain("/URI (mailto:hi@maya.example)");
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain(`<a class="kitlink" href="/${page.handle}/kit">`);
    expect(await (await call(`/${page.handle}/llms.txt`)).text()).toContain(`/${page.handle}/kit (PDF:`);
    await svc.updateSettings(db(), page.id, { passcode: "secret12" });
    const locked = await call(`/${page.handle}/kit`, { headers: browser, redirect: "manual" });
    expect(locked.status).toBe(302);
  });

  it("asks for an optional phone number with the consent words when the owner turns it on", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("tel"));
    await svc.updateProfile(db(), page.id, { displayName: "Maya" });
    let html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).not.toContain('name="phone"');
    await svc.updateSettings(db(), page.id, { askPhone: true });
    html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain('<input type="tel" name="phone"');
    expect(html).toContain('<select name="dial" aria-label="Country code">');
    expect(html).toContain("I agree to get text messages from Maya at this number.");
  });

  it("picks a personalized link's address for each visitor on the server", async () => {
    const userId = await makeUser();
    let page = await svc.createPage(db(), userId, uniqueHandle("pers"));
    page = await svc.addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" });
    await svc.updateBlock(db(), page.id, page.blocks[0]!.id, {
      rules: [
        { when: "device", is: ["ios"], url: "https://apps.apple.com/app/id123", title: "Get the app" },
        { when: "language", is: ["es"], url: "https://shop.example.es/" },
      ],
    });
    const iphone = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", "accept-language": "en-US" };
    let res = await call(`/${page.handle}`, { headers: iphone });
    let html = await res.text();
    expect(html).toContain('href="https://apps.apple.com/app/id123"');
    expect(html).toContain("<span>Get the app</span>");
    expect(res.headers.get("vary")).toContain("Accept-Language");
    const mac = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15" };
    html = await (await call(`/${page.handle}`, { headers: { ...mac, "accept-language": "es-MX,es;q=0.9" } })).text();
    expect(html).toContain('href="https://shop.example.es/"');
    html = await (await call(`/${page.handle}`, { headers: mac })).text();
    expect(html).toContain('href="https://shop.example.com/"');
    const json = (await (await call(`/${page.handle}/profile.json`)).json()) as { blocks: { personalized?: unknown[] }[] };
    expect(json.blocks[0]!.personalized).toHaveLength(2);
  });

  it("animates a link with CSS that respects reduced motion", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("anim"));
    const id = (await svc.addBlock(db(), page.id, { type: "link", title: "Tickets", url: "https://tickets.example.com/" })).blocks[0]!.id;
    await svc.updateBlock(db(), page.id, id, { animation: "pulse" });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toMatch(/class="link anim-pulse" href="https:\/\/tickets\.example\.com\/"/);
    expect(html).toContain("@keyframes a-pulse");
    // Turned off for visitors who ask for less motion (the CSS is reformatted when the page is pretty-printed).
    expect(html.replace(/\s+/g, "")).toMatch(/\.anim-pulse,\.anim-wobble,\.anim-bounce,\.anim-glow::before\{animation:none;?\}/);
  });

  it("shows the spotlight first, hides blocks outside their dates, and renders music buttons and new embeds", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("spot"));
    const day = 86_400_000;
    const iso = (offset: number) => new Date(Date.now() + offset).toISOString();
    await svc.addBlock(db(), page.id, { type: "link", title: "Regular", url: "https://regular.example.com/" }, "bottom");
    await svc.addBlock(db(), page.id, { type: "link", title: "Coming soon", url: "https://soon.example.com/", startsAt: iso(day) }, "bottom");
    await svc.addBlock(db(), page.id, { type: "link", title: "Over", url: "https://over.example.com/", endsAt: iso(-day) }, "bottom");
    await svc.addBlock(db(), page.id, { type: "link", title: "Weekend sale", url: "https://sale.example.com/", startsAt: iso(-day), endsAt: iso(day), spotlight: true }, "bottom");
    await svc.addBlock(
      db(),
      page.id,
      {
        type: "music",
        kind: "track",
        title: "Night Drive",
        artist: "Theo Kane",
        coverKey: null,
        links: [
          { service: "spotify", url: "https://open.spotify.com/track/abc" },
          { service: "appleMusic", url: "https://music.apple.com/us/album/x/1?i=2" },
        ],
      },
      "bottom",
    );
    await svc.addBlock(db(), page.id, { type: "embed", url: "https://www.instagram.com/p/C9abcDEFgh1/" }, "bottom");
    await svc.addBlock(db(), page.id, { type: "embed", url: "https://www.tiktok.com/@theo/video/7301234567890123456" }, "bottom");
    await svc.addBlock(db(), page.id, { type: "posts", layout: "carousel", title: "Latest on Instagram", urls: ["https://www.instagram.com/reel/C9zzzDEFgh2/", "https://www.instagram.com/p/C9yyyDEFgh3/"] }, "bottom");

    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).not.toContain("soon.example.com");
    expect(html).not.toContain("over.example.com");
    expect(html).toMatch(/class="link spotlight" href="https:\/\/sale\.example\.com\/"/);
    expect(html.indexOf("sale.example.com")).toBeLessThan(html.indexOf("regular.example.com"));
    expect(html).toContain("<details>");
    expect(html).toContain("Night Drive");
    expect(html).toContain('href="https://music.apple.com/us/album/x/1?i=2"');
    expect(html).toContain('src="https://www.instagram.com/p/C9abcDEFgh1/embed/"');
    expect(html).toContain('src="https://www.tiktok.com/player/v1/7301234567890123456"');

    expect(html).toContain('<li class="posts">');
    expect(html).toContain("Latest on Instagram");
    expect(html).toContain('src="https://www.instagram.com/reel/C9zzzDEFgh2/embed/"');
    const llms = await (await call(`/${page.handle}/llms.txt`)).text();
    expect(llms).toContain("Song: Night Drive by Theo Kane");
    expect(llms).not.toContain("Coming soon");
    expect(llms).toContain("Latest on Instagram: https://www.instagram.com/reel/C9zzzDEFgh2/");
  });

  it("shows link images beside the title, and big cards with the image on top", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("img"));
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]).buffer;
    await svc.addBlock(db(), page.id, { type: "link", title: "Small", url: "https://small.example.com/" }, "bottom");
    let p = await svc.addBlock(db(), page.id, { type: "link", title: "Big", url: "https://big.example.com/" }, "bottom");
    const [small, big] = p.blocks;
    await svc.setBlockImage(db(), env.MEDIA, page.id, small!.id, "image/png", png);
    p = await svc.setBlockImage(db(), env.MEDIA, page.id, big!.id, "image/png", png);
    p = await svc.updateBlock(db(), page.id, big!.id, { layout: "card" });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    const smallUrl = (p.blocks[0] as { imageUrl: string }).imageUrl;
    const bigUrl = (p.blocks[1] as { imageUrl: string }).imageUrl;
    expect(html).toMatch(new RegExp(`class="link has-thumb"[^>]*>\\s*<img class="thumb" src="${smallUrl}"`));
    expect(html).toMatch(new RegExp(`class="link card"[^>]*>\\s*<img class="cardimg" src="${bigUrl}"`));
  });

  it("puts swipeable cards next to each other in one swipeable row, and shows one on its own as a big card", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("swipe"));
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]).buffer;
    for (const title of ["One", "Two", "Three", "Between", "Alone"]) await svc.addBlock(db(), page.id, { type: "link", title, url: `https://${title.toLowerCase()}.example.com/` }, "bottom");
    let p = await svc.getPageById(db(), page.id);
    for (const b of p.blocks) p = await svc.setBlockImage(db(), env.MEDIA, page.id, b.id, "image/png", png);
    for (const i of [0, 1, 2, 4]) p = await svc.updateBlock(db(), page.id, p.blocks[i]!.id, { layout: "swipe" });
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    const rail = html.match(/<li class="lrail">[\s\S]*?<\/li>/)?.[0] ?? "";
    expect(rail.match(/class="link tile"/g)).toHaveLength(3);
    for (const t of ["One", "Two", "Three"]) expect(rail).toContain(`<span>${t}</span>`);
    expect(rail).toMatch(/<img class="tileimg" src="[^"]+" alt=""/);
    expect(rail).not.toContain("Alone");
    // A swipeable card with no swipeable neighbor is a big card.
    expect(html).toMatch(/class="link card"[^>]*>\s*<img class="cardimg"[^>]*>\s*<span>Alone<\/span>/);
    expect(html).toMatch(/class="link has-thumb"[^>]*>\s*<img class="thumb"[^>]*>\s*<span>Between<\/span>/);
  });

  it("shows FAQs (with FAQPage data) and photo galleries", async () => {
    const userId = await makeUser();
    const page = await svc.createPage(db(), userId, uniqueHandle("faq"));
    await svc.addBlock(db(), page.id, { type: "faq", title: "FAQ", items: [{ q: "Do you ship <abroad>?", a: "Yes, to 30 countries." }] }, "bottom");
    const g = await svc.addBlock(db(), page.id, { type: "gallery", title: "Studio" }, "bottom");
    const p = await svc.addGalleryImage(db(), env.MEDIA, page.id, g.blocks[1]!.id, "image/png", new Uint8Array([1, 2]).buffer, "The kiln");
    const img = (p.blocks[1] as { images: { url: string }[] }).images[0]!.url;
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toContain("<summary>Do you ship &lt;abroad&gt;?</summary>");
    expect(html).toContain("<p>Yes, to 30 countries.</p>");
    expect(html).toContain(`<img src="${img}" alt="The kiln"`);
    expect(html).toMatch(/"@type": ?"FAQPage"/);
    const json = (await (await call(`/${page.handle}/profile.json`)).json()) as { blocks: { type: string }[] };
    expect(json.blocks.map((b) => b.type)).toEqual(["faq", "gallery"]);
    expect(await (await call(`/${page.handle}/llms.txt`)).text()).toContain("**Do you ship <abroad>?** Yes, to 30 countries.");
  });

  it("escapes user text everywhere", async () => {
    const page = await samplePage();
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<b>videos</b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("serves handles case-insensitively and 404s unknown ones with a claim link", async () => {
    const page = await samplePage();
    expect((await call(`/${page.handle.toUpperCase()}`, { headers: browser })).status).toBe(200);
    const missing = await call("/nobody-here-xyz", { headers: browser });
    expect(missing.status).toBe(404);
    const free = await call(`/${uniqueHandle("free")}`, { headers: browser });
    expect(free.status).toBe(404);
    expect(await free.text()).toContain("/login?handle=");
  });

  it("leaves the click beacon out of editor previews", async () => {
    const page = await samplePage();
    expect(await (await call(`/${page.handle}`, { headers: browser })).text()).toContain("sendBeacon");
    expect(await (await call(`/${page.handle}?preview=1`, { headers: browser })).text()).not.toContain("sendBeacon");
  });

  it("puts a gray stomp.to icon by Share that opens into an invitation, linking with the page's name", async () => {
    const page = await samplePage();
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    const mark = html.match(/<a class="getown"[\s\S]*?<\/a>/)?.[0] ?? "";
    expect(mark).toContain(`href="https://stomp.test/?ref=${page.handle}"`);
    expect(mark).toContain("<svg");
    expect(mark).toContain("<span>Get your own Stomp Page!</span>");
    // On phones (no hover) it opens once after the page loads, unless the visitor turned off motion.
    expect(html).toContain('matchMedia("(hover: none)")');
    expect(html).toContain('own.classList.add("peek")');
  });

  it("opens a share sheet with the page's QR code, its link to copy and the phone's own share menu", async () => {
    const page = await samplePage();
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).toMatch(/<button class="share" type="button" aria-label="Share this page" aria-haspopup="dialog">/);
    const sheet = html.match(/<dialog class="sharesheet"[\s\S]*?<\/dialog>/)?.[0] ?? "";
    // The code loads only when the sheet opens.
    expect(sheet).toMatch(new RegExp(`<img class="ssqr" src="/${page.handle}/qr.svg" alt="QR code for stomp.test/${page.handle}"[^>]*loading="lazy"`));
    expect(sheet).toContain(`data-copy="https://stomp.test/${page.handle}"`);
    expect(sheet).toContain(`stomp.test/${page.handle}`);
    expect(sheet).toMatch(/<button type="button" class="ssnative" hidden="">/);
    expect(html).toContain('shareSheet.showModal()');
  });

  it("draws the page's QR code, pointing at the page with the scan marker", async () => {
    const page = await samplePage();
    const res = await call(`/${page.handle}/qr.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    const svg = await res.text();
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
    expect(svg).toContain('fill="#fff"');
    expect(svg).toMatch(/<path d="M\d/);
    expect((await call("/nobody-here-xyz/qr.svg")).status).toBe(404);
  });

  it("draws the same QR code as a GIF, for email signatures (mail apps don't show SVG)", async () => {
    const page = await samplePage();
    const res = await call(`/${page.handle}/qr.gif`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/gif");
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("GIF8");
    expect(bytes.length).toBeGreaterThan(100);
    expect((await call("/nobody-here-xyz/qr.gif")).status).toBe(404);
  });

  it("hides the badge and the icon by Share when the owner turns the badge off", async () => {
    const page = await samplePage();
    await svc.setShowBadge(db(), page.id, false);
    const html = await (await call(`/${page.handle}`, { headers: browser })).text();
    expect(html).not.toContain("Made with stomp.to");
    expect(html).not.toContain('class="getown"');
  });
});

describe("machine-readable formats", () => {
  it("profile.json has public fields only", async () => {
    const page = await samplePage();
    const res = await call(`/${page.handle}/profile.json`);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      handle: page.handle,
      url: `https://stomp.test/${page.handle}`,
      name: "Dave <script>alert(1)</script>",
      socials: [
        { platform: "instagram", name: "Instagram", url: "https://instagram.com/dave" },
        { platform: "youtube", name: "YouTube", url: "https://www.youtube.com/@dave" },
      ],
      links: [{ title: "My shop", url: "https://shop.example.com/" }],
      mcp: `https://stomp.test/${page.handle}/mcp`,
    });
    expect(JSON.stringify(body)).not.toContain("secret.example.com");
    expect(JSON.stringify(body)).not.toContain("@example.com");
  });

  it("llms.txt is markdown with links", async () => {
    const page = await samplePage();
    const res = await call(`/${page.handle}/llms.txt`);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const text = await res.text();
    expect(text).toMatch(/^# Dave/);
    expect(text).toContain("- [My shop](https://shop.example.com/)");
    expect(text).toContain("- Instagram: https://instagram.com/dave");
    expect(text).not.toContain("secret");
  });
});

describe("analytics", () => {
  it("counts real views but not previews or bots", async () => {
    const page = await samplePage();
    await call(`/${page.handle}`, { headers: browser });
    await call(`/${page.handle}`, { headers: browser });
    await call(`/${page.handle}?preview=1`, { headers: browser });
    await call(`/${page.handle}`, { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } });
    const stats = await getStats(db(), page.id, 7);
    expect(stats.totals.views).toBe(2);
    expect(stats.daily).toHaveLength(7);
  });

  it("counts QR code scans apart from views, and drops the marker from the address", async () => {
    const page = await samplePage();
    const scan = await call(`/${page.handle}?src=qr`, { headers: browser, redirect: "manual" });
    expect(scan.status).toBe(302);
    expect(scan.headers.get("location")).toBe(`/${page.handle}`);
    await call(`/${page.handle}`, { headers: browser });
    await call(`/${page.handle}?src=qr`, { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" }, redirect: "manual" });
    const stats = await getStats(db(), page.id, 7);
    expect(stats.totals.qrScans).toBe(1);
    expect(stats.totals.views).toBe(1);
  });

  it("counts link clicks from the beacon", async () => {
    const page = await samplePage();
    const shop = page.blocks.find((b) => b.type === "link" && b.title === "My shop")!;
    const sameSite = { ...browser, origin: "https://stomp.test", "sec-fetch-site": "same-origin" };
    const res = await call("/t/c", { method: "POST", headers: sameSite, body: JSON.stringify({ p: page.id, b: shop.id }) });
    expect(res.status).toBe(204);
    await call("/t/c", { method: "POST", headers: sameSite, body: JSON.stringify({ p: page.id, b: "notarealblockid" }) });
    // Scripts and other sites can't inflate clicks.
    await call("/t/c", { method: "POST", headers: { ...browser, origin: "" }, body: JSON.stringify({ p: page.id, b: shop.id }) });
    await call("/t/c", { method: "POST", headers: { ...browser, origin: "https://evil.example", "sec-fetch-site": "cross-site" }, body: JSON.stringify({ p: page.id, b: shop.id }) });
    const stats = await getStats(db(), page.id, 7);
    expect(stats.totals.clicks).toBe(1);
    expect(stats.blocks).toEqual([{ id: shop.id, label: "My shop", clicks: 1 }]);
  });
});

describe("home page", () => {
  it("renders a claim form that goes to sign-in with the handle", async () => {
    const res = await call("/", { headers: browser });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('action="/login"');
    expect(html).toContain('name="handle"');
  });
});

describe("inline styles", () => {
  it("are not HTML-escaped (quoted font names must survive)", async () => {
    const html = await (await call(`/${uniqueHandle("free")}`, { headers: browser })).text();
    expect(html).toContain('"Segoe UI"');
    expect(html).not.toContain("&quot;Segoe UI&quot;");
  });
});
