/** @jsxImportSource hono/jsx */
import { type Affiliates, bookStoreName, withAffiliate } from "../../shared/books";
import { fontFile, fontInfo } from "../../shared/fonts";
import { headingFont } from "../../shared/themes";
import { raw } from "hono/html";
import { blocksOnPage } from "../../shared/blocks";
import { EMBED_NAMES, toEmbed } from "../../shared/embeds";
import { isUpcoming, musicServiceById } from "../../shared/music";
import { shownVerification, verifiedLabel } from "../../shared/verify";
import { platformById } from "../../shared/platforms";
import { linkIcon } from "../../shared/church";
import type { BlockView, PageView } from "../services/pages";
import { cardCss, kitCss, profileCss } from "./css";
import { DIAL_CODES, smsConsentText } from "../../shared/phone";
import { matchRule, type Visitor } from "../../shared/personalize";
import { isKitEmail, KIT_SECTION_NAMES, type KitSection } from "../../shared/kit";
import { SvgIcon } from "./icon";
import { absoluteAvatar, isIndexable, pageUrl, profileDescription, profileGraph } from "./machine";
import { SeoHead } from "./seo";
import { mediaUrl, withOrigin } from "../services/media";
import { IN_APP_UA, phoneLabel } from "../../shared/contact";
import { ConsentBar, thirdPartyScript, trackingNames } from "./tracking";
import { ProductCard } from "./product";
import { HumanCheck } from "./turnstile";
import { formatRange, groupByDay, type WeeklyTimes, zoneName } from "../../shared/times";

const SHARE_ICON = { d: "M12 3v12 M7 8l5-5 5 5 M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6", stroke: true };

/** Click beacons (not in editor previews) and the share button: the only script on a profile page. */
function inlineScript(pageId: string, track: boolean, utm: PageView["settings"]["utm"], tracking?: PageView["settings"]["tracking"]) {
  // Meta Pixel and Google Analytics (render/tracking.tsx), with a click event for every link tapped once they load.
  const thirdParty =
    track && tracking
      ? thirdPartyScript(
          pageId,
          tracking,
          `
    document.addEventListener("click", function (event) {
      var a = event.target.closest && event.target.closest("a[data-b]");
      if (!a) return;
      if (window.gtag) window.gtag("event", "click", { link_url: a.href, link_text: (a.textContent || "").trim().slice(0, 100) });
      if (window.fbq) window.fbq("trackCustom", "LinkClick", { url: a.href });
    });`,
        )
      : "";
  // UTM tags go on outgoing links as they're tapped, so the addresses on the page stay clean. Links
  // that already carry UTM tags are left alone.
  const tags = utm
    ? `
  var utm = ${JSON.stringify({ utm_source: utm.source, utm_medium: utm.medium, utm_campaign: utm.campaign })};
  document.addEventListener("click", function (event) {
    var a = event.target.closest && event.target.closest("a[data-b]");
    if (!a || !/^https?:/.test(a.href)) return;
    try {
      var u = new URL(a.href);
      if (u.host === location.host) return;
      for (var k of u.searchParams.keys()) if (k.indexOf("utm_") === 0) return;
      for (var key in utm) u.searchParams.set(key, utm[key]);
      a.href = u.toString();
    } catch (e) {}
  }, true);
`
    : "";
  const beacon = track
    ? `
  var pageId = ${JSON.stringify(pageId)};
  document.addEventListener("click", function (event) {
    var link = event.target.closest && event.target.closest("a[data-b]");
    if (link && navigator.sendBeacon) {
      navigator.sendBeacon("/t/c", JSON.stringify({ p: pageId, b: link.getAttribute("data-b") }));
    }
  });
`
    : "";
  return `
(function () {${beacon}${tags}${thirdParty}
  // Contact cards: Instagram's and TikTok's own browsers can't open contact files. Try the phone's browser
  // (Safari on iPhone, Chrome on Android); if the app stays on this page, show the details instead.
  var sheet = document.getElementById("contact-sheet");
  if (sheet && new RegExp(${JSON.stringify(IN_APP_UA.source)}, "i").test(navigator.userAgent)) {
    document.addEventListener("click", function (event) {
      var a = event.target.closest && event.target.closest("a[data-contact]");
      if (!a) return;
      event.preventDefault();
      var rest = a.host + a.pathname + a.search;
      location.href = /Android/i.test(navigator.userAgent)
        ? "intent://" + rest + "#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=" + encodeURIComponent(a.href) + ";end"
        : "x-safari-https://" + rest;
      setTimeout(function () { if (!document.hidden && sheet.showModal) sheet.showModal(); }, 800);
    });
  }
  // The stomp.to mark by Share opens on hover; phones have no hover, so there it opens once, then goes back to gray.
  var own = document.querySelector(".getown");
  if (own && matchMedia("(hover: none)").matches && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    setTimeout(function () {
      own.classList.add("peek");
      setTimeout(function () { own.classList.remove("peek"); }, 3500);
    }, 1200);
  }
  document.querySelectorAll("[data-copy]").forEach(function (b) {
    b.addEventListener("click", function () {
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(b.getAttribute("data-copy")).then(function () { b.textContent = "Copied"; });
    });
  });
  // Video backgrounds and video photos play only when motion and data are welcome, and pause when the tab is hidden.
  var videos = document.querySelectorAll("video[data-autoplay]");
  var calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches || (navigator.connection && navigator.connection.saveData);
  if (!calm) {
    videos.forEach(function (v) { v.play().catch(function () {}); });
    document.addEventListener("visibilitychange", function () {
      videos.forEach(function (v) { if (document.hidden) v.pause(); else v.play().catch(function () {}); });
    });
  }
  // Release countdowns, in the visitor's own time zone and language.
  document.querySelectorAll("time[data-countdown]").forEach(function (t) {
    var at = new Date(t.getAttribute("datetime"));
    var now = new Date();
    if (isNaN(at) || at <= now) { t.textContent = "Out now"; return; }
    var day = function (d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
    var days = Math.round((day(at) - day(now)) / 86400000);
    var time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    t.textContent = days === 0 ? "Out today at " + time : days === 1 ? "Out tomorrow at " + time : days < 7 ? "Out " + at.toLocaleDateString(undefined, { weekday: "long" }) : "Out " + at.toLocaleDateString(undefined, { month: "short", day: "numeric", year: at.getFullYear() === now.getFullYear() ? undefined : "numeric" });
  });
  // App buttons open the visitor's own store: Google Play on Android, the App Store on iPhone and iPad.
  var ua = navigator.userAgent;
  var store = /android/i.test(ua) ? "android" : /iphone|ipad|ipod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ? "ios" : "";
  if (store) document.querySelectorAll("a[data-" + store + "]").forEach(function (a) { a.href = a.getAttribute("data-" + store); });
  document.querySelectorAll("a.yt").forEach(function (link) {
    link.addEventListener("click", function (event) {
      event.preventDefault();
      var player = document.createElement("iframe");
      player.src = link.getAttribute("data-src") + "?autoplay=1";
      player.title = "YouTube video";
      player.allow = "autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture";
      player.allowFullscreen = true;
      link.replaceWith(player);
    });
  });

  var share = document.querySelector(".share");
  if (!share) return;
  var shareSheet = document.querySelector(".sharesheet");
  var url = location.href.split("?")[0];
  function nativeShare() {
    if (navigator.share) {
      navigator.share({ title: document.title, url: url }).catch(function () {});
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(url).then(function () {
        share.setAttribute("aria-label", "Link copied");
      });
    }
  }
  // Share opens the sheet with the QR code; browsers without dialogs go straight to the phone's share menu.
  share.addEventListener("click", function () {
    if (shareSheet && shareSheet.showModal) shareSheet.showModal();
    else nativeShare();
  });
  if (shareSheet) {
    // A tap on the dimmed page around the sheet closes it.
    shareSheet.addEventListener("click", function (event) {
      if (event.target === shareSheet) shareSheet.close();
    });
    var more = shareSheet.querySelector(".ssnative");
    if (more && navigator.share) {
      more.hidden = false;
      more.addEventListener("click", function () {
        shareSheet.close();
        nativeShare();
      });
    }
  }
})();
`;
}

type MusicBlock = Extract<BlockView, { type: "music" }>;
type Target = { target?: string; rel?: string };

/**
 * A song or album with its cover. One streaming link: a plain button. Several: tapping opens the
 * list of services (a native <details>, no script), so each fan picks the app they use.
 */
function MusicButton({ block: b, target, reach }: { block: MusicBlock; target: Target; reach: { handle: string; name: string; subscribe: boolean; origin: string } }) {
  const upcoming = isUpcoming(b);
  const cls = ["music", upcoming && "upcoming", b.spotlight && "spotlight", b.animation && `anim-${b.animation}`].filter(Boolean).join(" ");
  const head = (
    <>
      {b.coverUrl ? (
        <img class="cover" src={b.coverUrl} alt={`${b.title} cover art`} width="52" height="52" loading="lazy" />
      ) : (
        <span class="cover" aria-hidden="true">
          ♪
        </span>
      )}
      <span class="what">
        <b>{b.title}</b>
        <small>
          {b.artist}
          {upcoming && (
            <>
              {" · "}
              {/* The page script rewrites this in the visitor's own time zone ("Out tomorrow at 6:00 PM"). */}
              <time datetime={b.releaseAt!} data-countdown="">
                Out {new Date(b.releaseAt!).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}
              </time>
            </>
          )}
        </small>
      </span>
    </>
  );
  if (upcoming) {
    // Not out yet: a countdown, one reminder email for fans who want it, and any pre-save links.
    return (
      <li class={cls}>
        <details>
          <summary>
            {head}
            <span class="listen">Remind me</span>
          </summary>
          <div class="services">
            <form class="remind" method="post" action={`${reach.origin}/${reach.handle}/remind`}>
              <input type="hidden" name="block" value={b.id} />
              <div class="sub">
                <input type="email" name="email" placeholder="Your email" aria-label={`Your email, for one reminder when ${b.title} is out`} autocomplete="email" required maxlength={254} />
                <button type="submit">Remind me</button>
              </div>
              {reach.subscribe && (
                <label class="also">
                  <input type="checkbox" name="updates" value="1" />
                  <span>Also get updates from {reach.name}</span>
                </label>
              )}
              <p class="fine">One email when it's out. Nothing else.</p>
              <input class="hp" type="text" name="website" tabindex={-1} autocomplete="off" aria-hidden="true" />
              <HumanCheck action="remind" />
            </form>
            {b.links.map((l) => {
              const service = musicServiceById(l.service);
              return (
                <a href={l.url} data-b={b.id} {...target}>
                  {service?.icon && <SvgIcon icon={service.icon} class="icon" />}
                  <span>{service?.name ?? "Pre-save"}</span>
                  <span class="go">Pre-save</span>
                </a>
              );
            })}
          </div>
        </details>
      </li>
    );
  }
  if (b.links.length === 0) {
    // Out, but not found on any streaming service yet (the hourly job keeps looking for two days).
    return (
      <li class={cls}>
        <div class="one">
          {head}
          <span class="listen">Out now</span>
        </div>
      </li>
    );
  }
  const only = b.links.length === 1 ? b.links[0] : undefined;
  if (only) {
    return (
      <li class={cls}>
        <a class="one" href={only.url} data-b={b.id} {...target}>
          {head}
          <span class="listen">{musicServiceById(only.service)?.name ?? "Listen"}</span>
        </a>
      </li>
    );
  }
  return (
    <li class={cls}>
      <details>
        <summary>
          {head}
          <span class="listen">Listen</span>
        </summary>
        <div class="services">
          {b.links.map((l) => {
            const service = musicServiceById(l.service);
            return (
              <a href={l.url} data-b={b.id} {...target}>
                {service?.icon && <SvgIcon icon={service.icon} class="icon" />}
                <span>{service?.name ?? "Listen"}</span>
                <span class="go">{b.kind === "album" ? "Open" : "Play"}</span>
              </a>
            );
          })}
        </div>
      </details>
    </li>
  );
}

/** A book: its cover, title and author, and a Buy button that opens the list of stores. */
function BookButton({ block: b, target, affiliates }: { block: Extract<BlockView, { type: "book" }>; target: Target; affiliates: Affiliates }) {
  const cls = ["music book", b.spotlight && "spotlight", b.animation && `anim-${b.animation}`].filter(Boolean).join(" ");
  return (
    <li class={cls}>
      <details>
        <summary>
          {b.coverUrl ? (
            <img class="cover" src={b.coverUrl} alt={`${b.title} cover`} width="40" height="60" loading="lazy" />
          ) : (
            <span class="cover" aria-hidden="true">
              📖
            </span>
          )}
          <span class="what">
            <b>{b.title}</b>
            {b.author && <small>{b.author}</small>}
          </span>
          <span class="listen">Buy</span>
        </summary>
        <div class="services">
          {b.stores.map((s) => (
            <a href={withAffiliate(s.store, s.url, b.isbn, affiliates)} data-b={b.id} rel={s.store === "amazon" || s.store === "bookshop" ? "sponsored noopener" : undefined} {...target}>
              <span>{bookStoreName(s.store)}</span>
              <span class="go">{s.store === "library" ? "Borrow" : "Buy"}</span>
            </a>
          ))}
        </div>
      </details>
    </li>
  );
}

/** A swipeable row of Instagram posts and TikTok videos; each loads when it scrolls near the screen. */
type LinkBlockView = Extract<PageView["blocks"][number], { type: "link" }>;

/**
 * Runs of two or more swipeable cards (links with an image, laid out "swipe", not locked) become one swipeable row,
 * drawn where the run starts. A swipeable card on its own isn't in a row: it shows as a big card.
 */
export function swipeRails(blocks: PageView["blocks"]): { starts: Map<string, LinkBlockView[]>; inRail: Set<string> } {
  const starts = new Map<string, LinkBlockView[]>();
  const inRail = new Set<string>();
  const isTile = (b: PageView["blocks"][number] | undefined): b is LinkBlockView => b?.type === "link" && b.layout === "swipe" && !!b.imageUrl && !b.locked;
  for (let i = 0; i < blocks.length; ) {
    if (!isTile(blocks[i])) {
      i++;
      continue;
    }
    let j = i;
    const run: LinkBlockView[] = [];
    while (isTile(blocks[j])) run.push(blocks[j++] as LinkBlockView);
    if (run.length > 1) {
      starts.set(run[0]!.id, run);
      for (const t of run.slice(1)) inRail.add(t.id);
    }
    i = j;
  }
  return { starts, inRail };
}

type LinkTarget = { target?: string; rel?: string };

/** Products from the owner's Shopify store: photo, title and price; a tap opens the product on their store. */
function ShopRow({ block: b, target }: { block: Extract<BlockView, { type: "shop" }>; target: LinkTarget }) {
  if (b.items.length === 0) return null;
  return (
    <li class="shop">
      {b.title && <p class="section">{b.title}</p>}
      <div class={b.layout === "carousel" ? "srail" : "sgrid"}>
        {b.items.map((i) => (
          <a class="sitem" href={i.url} data-b={b.id} {...target}>
            <span class="simg">{i.imageUrl && <img src={i.imageUrl} alt="" loading="lazy" decoding="async" width="300" height="300" />}</span>
            <span class="sinfo">
              <span class="stitle">{i.title}</span>
              <span class="sprice">
                {i.price}
                {i.compareAt && (
                  <>
                    {" "}
                    <s>{i.compareAt}</s>
                  </>
                )}
              </span>
              {i.soldOut && <span class="ssold">Sold out</span>}
            </span>
          </a>
        ))}
      </div>
    </li>
  );
}

function PostsRow({ block: b, target }: { block: Extract<BlockView, { type: "posts" }>; target: LinkTarget }) {
  if (b.layout === "grid") return <PostsGrid block={b} target={target} />;
  const all = b.urls.map(toEmbed).filter((e): e is NonNullable<ReturnType<typeof toEmbed>> => e !== null);
  const embeds = b.layout === "single" ? all.slice(0, 1) : all;
  if (embeds.length === 0) return null;
  return (
    <li class={embeds.length === 1 ? "posts single" : "posts"}>
      {b.title && <p class="section">{b.title}</p>}
      <div class="rail">
        {embeds.map((e) => (
          <iframe class={e.provider} src={e.src} title={EMBED_NAMES[e.provider]} loading="lazy" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture" allowfullscreen {...(e.height ? { height: String(e.height) } : {})} />
        ))}
      </div>
    </li>
  );
}

/**
 * Posts as a 3-column grid, like a profile: light thumbnails (no embeds load) that open each post.
 * A post without a thumbnail shows as a plain tile in the theme's colors.
 */
function PostsGrid({ block: b, target }: { block: Extract<BlockView, { type: "posts" }>; target: LinkTarget }) {
  if (b.urls.length === 0) return null;
  return (
    <li class="posts">
      {b.title && <p class="section">{b.title}</p>}
      <div class="pgrid">
        {b.urls.map((url, i) => {
          const tiktok = /tiktok\.com/i.test(url);
          const label = `${tiktok ? "TikTok video" : /\/reels?\//i.test(url) ? "Instagram reel" : "Instagram post"} ${i + 1}`;
          const thumb = b.thumbs[i];
          return (
            <a class={thumb ? "ptile" : "ptile plain"} href={url} aria-label={label} data-b={b.id} {...target}>
              {thumb ? <img src={thumb} alt="" loading="lazy" decoding="async" /> : <span>{tiktok ? "TikTok" : "Instagram"}</span>}
            </a>
          );
        })}
      </div>
    </li>
  );
}

/** A YouTube thumbnail that becomes the player on tap: YouTube's player is heavy, so pages stay fast. */
function YouTubeFacade({ src, blockId, target, title }: { src: string; blockId: string; target: LinkTarget; title?: string }) {
  const id = src.split("/embed/")[1]!;
  return (
    <a class="yt" href={`https://www.youtube.com/watch?v=${id}`} data-src={src} data-b={blockId} aria-label={title ? `Play: ${title}` : "Play video"} {...target}>
      <img src={`https://i.ytimg.com/vi/${id}/hqdefault.jpg`} alt="" loading="lazy" width="480" height="360" />
      <svg class="play" viewBox="0 0 68 48" aria-hidden="true">
        <path d="M66.5 7.7a8.5 8.5 0 0 0-6-6C55.2.3 34 .3 34 .3s-21.2 0-26.5 1.4a8.5 8.5 0 0 0-6 6C.1 13 .1 24 .1 24s0 11 1.4 16.3a8.5 8.5 0 0 0 6 6C12.8 47.7 34 47.7 34 47.7s21.2 0 26.5-1.4a8.5 8.5 0 0 0 6-6C67.9 35 67.9 24 67.9 24s0-11-1.4-16.3Z" fill="#f00" />
        <path d="M45 24 27 14v20Z" fill="#fff" />
      </svg>
    </a>
  );
}

const shortDate = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/**
 * The newest posts of a feed (cards with a picture, title and date), or a YouTube channel's newest
 * uploads (one big player, or a row of three). Refreshed every hour by the Worker.
 */
function FeedBlock({ block: b, target }: { block: Extract<BlockView, { type: "feed" }>; target: LinkTarget }) {
  const heading = b.title || b.name;
  if (b.kind === "youtube") {
    const videos = b.items.filter((i) => i.videoId).slice(0, b.count);
    if (videos.length === 0) return null;
    return (
      <li class={videos.length === 1 ? "feed ytfeed" : "feed ytfeed many"}>
        {b.title && <p class="section">{b.title}</p>}
        <div class="rail">
          {videos.map((v) => (
            <div class="ytv">
              <div class="embed youtube">
                <YouTubeFacade src={toEmbed(`https://www.youtube.com/watch?v=${v.videoId}`)!.src} blockId={b.id} target={target} title={v.title} />
              </div>
              <p class="vt">{v.title}</p>
            </div>
          ))}
        </div>
      </li>
    );
  }
  if (b.items.length === 0) return null;
  return (
    <li class="feed">
      {heading && <p class="section">{heading}</p>}
      {b.items.slice(0, b.count).map((i) => (
        <a class="fitem" href={i.url} data-b={b.id} {...target}>
          {i.imageUrl && <img src={i.imageUrl} alt="" loading="lazy" decoding="async" width="56" height="56" />}
          <span class="ftext">
            <span class="ftitle">{i.title}</span>
            {i.date && <time datetime={new Date(i.date).toISOString()}>{shortDate(i.date)}</time>}
          </span>
        </a>
      ))}
    </li>
  );
}

/** Questions that open to show their answers. */
function FaqBlock({ block: b }: { block: Extract<BlockView, { type: "faq" }> }) {
  if (b.items.length === 0) return null;
  return (
    <li class="faq">
      {b.title && <p class="section">{b.title}</p>}
      {b.items.map((i) => (
        <details>
          <summary>{i.q}</summary>
          <p>{i.a}</p>
        </details>
      ))}
    </li>
  );
}

/**
 * A swipeable row of photos; tapping one opens it full size. Several photos share a fixed 4:5 box. A single photo
 * shows in its own shape (up to 560 pixels tall), so its size, when known, keeps that space before it loads; one
 * uploaded before sizes were kept loads as it always did.
 */
function GalleryBlock({ block: b }: { block: Extract<BlockView, { type: "gallery" }> }) {
  if (b.images.length === 0) return null;
  const single = b.images.length === 1;
  return (
    <li class={single ? "gallery single" : "gallery"}>
      {b.title && <p class="section">{b.title}</p>}
      <div class="rail">
        {b.images.map((img) => {
          const sized = img.w && img.h ? { width: String(img.w), height: String(img.h), ...(single && { style: `aspect-ratio:${img.w}/${img.h}` }) } : {};
          return (
            <a href={img.url} target="_blank" rel="noopener">
              <img src={img.url} alt={img.alt} loading="lazy" decoding="async" {...sized} />
            </a>
          );
        })}
      </div>
    </li>
  );
}

type AppBlock = Extract<PageView["blocks"][number], { type: "app" }>;

/**
 * An app: one button with its icon. It opens the App Store or Google Play to match the visitor's phone
 * (a line of script swaps the link); computers also see both store links under it.
 */
/**
 * A contact card's weekly times, day by day: "Sunday  9:00 AM Traditional / 11:00 AM–12:15 PM Contemporary".
 * The address (where) and the time zone sit under them.
 */
function WeeklyTimesPanel({ times, address }: { times: WeeklyTimes; address: string }) {
  return (
    <div class="times">
      <dl>
        {groupByDay(times.entries).map((d) => (
          <div>
            <dt>{d.name}</dt>
            <dd>
              {d.entries.map((e) => (
                <span>
                  {formatRange(e)}
                  {e.label && (
                    <>
                      {" "}
                      <small>{e.label}</small>
                    </>
                  )}
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
      {address && <p class="where">{address}</p>}
      <p class="zone">Times in {zoneName(times.timeZone)}</p>
    </div>
  );
}

/** The person icon on Save contact. */
function PersonIcon({ cls }: { cls?: string }) {
  return (
    <svg class={cls} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c0-4 3.6-7 8-7s8 3 8 7" />
    </svg>
  );
}

/** Two arrows passing each other, on Swap contacts. */
function SwapIcon({ cls }: { cls?: string }) {
  return (
    <svg class={cls} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4 8h14l-4-4 M20 16H6l4 4" />
    </svg>
  );
}

type ContactView = Extract<BlockView, { type: "contact" }>;

/**
 * Instagram's and TikTok's own browsers can't open contact files: the page script tries the phone's browser and
 * then opens this sheet, where every detail can be called, texted, emailed or copied.
 */
function ContactSheet({ block: b }: { block: ContactView }) {
  const c = b.card;
  const role = [c.jobTitle, c.company].filter(Boolean).join(" · ");
  return (
    <dialog id="contact-sheet" class="vnote contact-sheet" aria-labelledby="contact-sheet-name">
      {b.photoUrl && <img class="contact-photo" src={b.photoUrl} alt="" width="64" height="64" loading="lazy" />}
      <b id="contact-sheet-name">{c.name}</b>
      {role && <p>{role}</p>}
      <ul>
        {c.phone && (
          <li>
            <a href={`tel:${c.phone}`}>Call {phoneLabel(c.phone)}</a>
            <a href={`sms:${c.phone}`}>Text</a>
            <button type="button" data-copy={c.phone}>Copy</button>
          </li>
        )}
        {c.email && (
          <li>
            <a href={`mailto:${c.email}`}>Email {c.email}</a>
            <button type="button" data-copy={c.email}>Copy</button>
          </li>
        )}
        {c.website && (
          <li>
            <a href={c.website} target="_blank" rel="noopener">{c.website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}</a>
            <button type="button" data-copy={c.website}>Copy</button>
          </li>
        )}
        {c.address && (
          <li>
            <span>{c.address}</span>
            <button type="button" data-copy={c.address}>Copy</button>
          </li>
        )}
      </ul>
      <p class="contact-tip">Open this page in your browser to save the contact: tap ⋯ → Open in browser.</p>
      <form method="dialog">
        <button>Close</button>
      </form>
    </dialog>
  );
}

/**
 * Swap contacts: the prompt a visitor gets when they come back to the page after saving the card (the swap script
 * below opens it), with the way to the swap form.
 */
function SwapAsk({ name, handle, target }: { name: string; handle: string; target: Target }) {
  const first = name.trim().split(/\s+/)[0] || name;
  return (
    <dialog class="swapask vnote" aria-labelledby="swapask-title">
      <b id="swapask-title">Swap contacts with {first}?</b>
      <p>Send yours back.</p>
      <div class="swapask-go">
        <a href={`/${handle}/swap`} {...target}>
          Send mine
        </a>
        <form method="dialog">
          <button>Not now</button>
        </form>
      </div>
    </dialog>
  );
}

/**
 * Opens the Swap contacts prompt once per visit: after the visitor taps Save contact and comes back to the page (back
 * from the phone's contacts app, or the contact sheet closing over the page). Not in Instagram's and TikTok's browsers,
 * where Save contact opens the contact sheet instead; Swap contacts is on the page there.
 */
function swapScript(): string {
  return `
(function () {
  var ask = document.querySelector("dialog.swapask");
  if (!ask || !ask.showModal || new RegExp(${JSON.stringify(IN_APP_UA.source)}, "i").test(navigator.userAgent)) return;
  var key = "swapask:" + location.pathname;
  var waiting = false;
  function asked() { try { return sessionStorage.getItem(key) === "1"; } catch (e) { return false; } }
  function show() {
    if (!waiting || document.hidden || ask.open) return;
    waiting = false;
    try { sessionStorage.setItem(key, "1"); } catch (e) {}
    ask.showModal();
  }
  document.addEventListener("click", function (event) {
    var a = event.target.closest && event.target.closest("a[data-contact]");
    if (!a || asked()) return;
    waiting = true;
    setTimeout(show, 2500);
  });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) setTimeout(show, 400); });
  ask.addEventListener("click", function (event) { if (event.target === ask) ask.close(); });
})();
`;
}

/** A website as people say it: acme.co, not https://www.acme.co/. */
const bareSite = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

/**
 * The Full card: the whole contact card on the page, in the theme's button look. Photo, name, role and logo; a row for
 * each way to reach the owner with what a tap does (Call, Text, Email, Visit, Map); weekly times; Save contact (the
 * same contact file, click count and in-app sheet as the button) and, with swap on, Swap contacts. As the page's
 * lead it takes the header's place: its name is the page's heading, with the verified check, and the page's photo
 * stands in when the card has none.
 */
function FullCard({ block: b, handle, target, lead }: { block: ContactView; handle: string; target: Target; lead?: { avatarUrl: string | null; check: unknown; note: unknown } }) {
  const c = b.card;
  const role = [c.jobTitle, c.company].filter(Boolean).join(" · ");
  const photo = b.photoUrl ?? lead?.avatarUrl ?? null;
  const reach = c.phone || c.email || c.website || c.address;
  const inner = (
    <>
      <div class="ccard-head">
        {photo && (lead ? <img class="ccard-photo" src={photo} alt="" width="64" height="64" fetchpriority="high" /> : <img class="ccard-photo" src={photo} alt="" width="64" height="64" loading="lazy" />)}
        <div class="ccard-who">
          {lead ? (
            <h1 class="ccard-name">
              {c.name}
              {lead.check}
            </h1>
          ) : (
            <p class="ccard-name">{c.name}</p>
          )}
          {role && <p class="ccard-role">{role}</p>}
        </div>
        {b.logoUrl && <img class="ccard-logo" src={b.logoUrl} alt={c.company ? `${c.company} logo` : "Logo"} width="72" height="40" loading="lazy" />}
      </div>
      {lead?.note}
      {reach && (
        <ul class="ccard-rows">
          {c.phone && (
            <li>
              <span class="ccard-val">{phoneLabel(c.phone)}</span>
              <span class="ccard-go">
                <a href={`tel:${c.phone}`} aria-label={`Call ${phoneLabel(c.phone)}`}>
                  Call
                </a>
                <a href={`sms:${c.phone}`} aria-label={`Text ${phoneLabel(c.phone)}`}>
                  Text
                </a>
              </span>
            </li>
          )}
          {c.email && (
            <li>
              <span class="ccard-val">{c.email}</span>
              <span class="ccard-go">
                <a href={`mailto:${c.email}`} aria-label={`Email ${c.email}`}>
                  Email
                </a>
              </span>
            </li>
          )}
          {c.website && (
            <li>
              <span class="ccard-val">{bareSite(c.website)}</span>
              <span class="ccard-go">
                <a href={c.website} aria-label={`Visit ${bareSite(c.website)}`} {...target}>
                  Visit
                </a>
              </span>
            </li>
          )}
          {c.address && (
            <li>
              <span class="ccard-val">{c.address}</span>
              <span class="ccard-go">
                <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(c.address)}`} aria-label={`Map of ${c.address}`} {...target}>
                  Map
                </a>
              </span>
            </li>
          )}
        </ul>
      )}
      {c.times && (
        <div class="ccard-times">
          <p class="section">{c.times.title}</p>
          <WeeklyTimesPanel times={c.times} address="" />
        </div>
      )}
      <div class="ccard-actions">
        <a class="csave" href={`/${handle}/contact.vcf`} data-b={b.id} data-contact>
          <PersonIcon />
          <span>Save contact</span>
        </a>
        {b.swap && (
          <a class="swap" href={`/${handle}/swap`} {...target}>
            <SwapIcon />
            <span>Swap contacts</span>
          </a>
        )}
      </div>
      <ContactSheet block={b} />
      {b.swap && <SwapAsk name={c.name} handle={handle} target={target} />}
    </>
  );
  return lead ? <div class="contact ccard lead">{inner}</div> : <li class="contact ccard">{inner}</li>;
}

/**
 * "Save contact": a plain link to the vCard, so phones offer to add it and the click counts. Instagram's and
 * TikTok's own browsers can't open contact files; there the page script tries the phone's browser and then
 * opens the sheet below, where every detail can be called, texted, emailed or copied. Weekly times (service
 * times, opening hours) show above the button, with the address. With swap on, Swap contacts sits under it. A card
 * in the Full card look shows in full instead (FullCard).
 */
function ContactBlock({ block: b, handle, target }: { block: ContactView; handle: string; target: Target }) {
  if (b.layout === "card") return <FullCard block={b} handle={handle} target={target} />;
  const c = b.card;
  return (
    <li class="contact">
      {c.times && <p class="section">{c.times.title}</p>}
      {c.times && <WeeklyTimesPanel times={c.times} address={c.address} />}
      <a class="link" href={`/${handle}/contact.vcf`} data-b={b.id} data-contact>
        <PersonIcon cls="icon" />
        <span>Save contact</span>
      </a>
      {b.swap && (
        <a class="link swap" href={`/${handle}/swap`} {...target}>
          <SwapIcon cls="icon" />
          <span>Swap contacts</span>
        </a>
      )}
      <ContactSheet block={b} />
      {b.swap && <SwapAsk name={c.name} handle={handle} target={target} />}
    </li>
  );
}

function AppButton({ block: b, target }: { block: AppBlock; target: Target }) {
  const primary = b.appStore ?? b.googlePlay ?? "#";
  return (
    <li class="app">
      <a class={b.iconUrl ? "link has-thumb" : "link"} href={primary} data-b={b.id} data-ios={b.appStore ?? undefined} data-android={b.googlePlay ?? undefined} {...target}>
        {b.iconUrl && <img class="thumb" src={b.iconUrl} alt="" loading="lazy" decoding="async" width="44" height="44" />}
        <span>{b.title}</span>
      </a>
      {b.appStore && b.googlePlay && (
        <p class="stores">
          <a href={b.appStore} data-b={b.id} {...target}>
            App Store
          </a>
          {" · "}
          <a href={b.googlePlay} data-b={b.id} {...target}>
            Google Play
          </a>
        </p>
      )}
    </li>
  );
}

/** The header layout a page shows: hero and banner need their picture, and show Classic without it. */
function headerLayout(page: PageView): "hero" | "banner" | "classic" {
  const h = page.theme.header;
  return h?.layout === "hero" && page.avatarUrl ? "hero" : h?.layout === "banner" && h.coverKey ? "banner" : "classic";
}

/** The verified badge: a check beside the name that opens a note saying what stomp.to checked (no script). */
function verifiedMark(page: PageView) {
  const verified = shownVerification(page.settings.verified, page.socials);
  const check = verified && (
    <button class="vcheck" type="button" popovertarget="verified" aria-label={`Verified: ${verifiedLabel(verified)}`} title={`Verified: ${verifiedLabel(verified)}`}>
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path d="M12 1.5l2.6 1.9 3.2-.2 1 3 2.7 1.8-.9 3.1 1 3-2.7 1.8-1 3-3.2-.1L12 22.5l-2.6-1.9-3.2.1-1-3-2.7-1.8.9-3-.9-3.1L5.2 6.2l1-3 3.2.2z" fill="currentColor" />
        <path d="M7.5 12.2l3 3 6-6.2" fill="none" stroke="var(--vcheck-ink)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
  );
  const note = verified && (
    <div id="verified" class="vnote" popover="auto">
      <b>Verified</b>
      <p>
        stomp.to checked that whoever runs this page also runs{" "}
        <a href={verified.kind === "website" ? verified.url : verified.url.replace(/\/about$/, "")} rel="me noopener" target="_blank">
          {verifiedLabel(verified)}
        </a>
        , on {new Date(verified.at).toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}.
      </p>
    </div>
  );
  return { check, note };
}

/**
 * The Full card that takes the header's place: a contact card in the Full card look that's the first block shown, on
 * a page whose header is the plain one (Classic, no logo instead of the name, no video photo). Then the name and photo
 * don't show twice. Any other header stays as it is, and the card shows where it sits.
 */
export function leadCard(page: PageView, shown: BlockView[]): ContactView | null {
  const first = shown[0];
  if (first?.type !== "contact" || first.layout !== "card") return null;
  const h = page.theme.header;
  if (headerLayout(page) !== "classic" || h?.logoKey || (h?.videoKey && page.avatarUrl)) return null;
  return first;
}

/**
 * The top of the page. Classic: the photo in its shape over the name. Hero: the photo large on top.
 * Banner: a wide cover photo with the photo over its edge. A logo can stand in for the name (the name
 * stays its alt text). Layouts that need a picture fall back to Classic without one.
 */
function PageHeader({ page, name }: { page: PageView; name: string }) {
  const h = page.theme.header;
  const layout = headerLayout(page);
  const shape = h?.shape ?? "circle";
  // A video profile photo starts as its first frame (the photo) and plays muted once the page script allows it.
  const video = page.avatarUrl && h?.videoKey ? mediaUrl(h.videoKey) : null;
  const avatar = video ? (
    <video class={`avatar shape-${shape}`} src={video} poster={page.avatarUrl!} muted loop playsinline preload="metadata" data-autoplay="1" width="104" height="104" aria-label={name} />
  ) : page.avatarUrl ? (
    <img class={`avatar shape-${shape}`} src={page.avatarUrl} alt={name} width="104" height="104" />
  ) : (
    <div class={`avatar initial shape-${shape}`} aria-hidden="true">
      {name.slice(0, 1).toUpperCase()}
    </div>
  );
  const { check, note } = verifiedMark(page);
  const title = h?.logoKey ? (
    <>
      <h1 class="has-logo">
        <img class="logo" src={mediaUrl(h.logoKey)} alt={name} {...logoBox(h.logoSize)} />
        {check}
      </h1>
      {note}
    </>
  ) : (
    <>
      <h1>
        {name}
        {check}
      </h1>
      {note}
    </>
  );
  if (layout === "hero") {
    return (
      <>
        {video ? (
          <video class="hero-img" src={video} poster={page.avatarUrl!} muted loop playsinline preload="metadata" data-autoplay="1" width="560" height="420" aria-label={name} />
        ) : (
          <img class="hero-img" src={page.avatarUrl!} alt={name} width="560" height="420" fetchpriority="high" />
        )}
        {title}
      </>
    );
  }
  if (layout === "banner") {
    return (
      <>
        <img class="cover" src={mediaUrl(h!.coverKey!)} alt="" width="560" height="187" fetchpriority="high" />
        <div class="over-cover">{avatar}</div>
        {title}
      </>
    );
  }
  return (
    <>
      {avatar}
      {title}
    </>
  );
}

/**
 * The logo's box before it loads, from its size: the width it will have (its own width, at most 280 pixels, 80% of
 * the column, or what fits in 96 pixels of height) and its shape, so the name's space doesn't jump when it arrives.
 * A logo uploaded before sizes were kept has none and loads as it always did.
 */
function logoBox(size: { w: number; h: number } | undefined) {
  if (!size) return {};
  return { width: String(size.w), height: String(size.h), style: `width:min(${size.w}px,280px,80%,calc(96px * ${size.w} / ${size.h}))` };
}

/**
 * A photo or looping video behind the page. The video shows its still frame first, plays muted, and
 * stays a still for visitors who ask for less motion or less data (the page script handles that).
 */
function Backdrop({ theme }: { theme: PageView["theme"] }) {
  const d = theme.backdrop;
  if (!d) return null;
  return (
    <div class="backdrop" aria-hidden="true">
      {d.kind === "video" && d.videoKey ? (
        <video src={mediaUrl(d.videoKey)} poster={mediaUrl(d.imageKey)} muted loop playsinline preload="metadata" data-autoplay="1" />
      ) : (
        <img src={mediaUrl(d.imageKey)} alt="" fetchpriority="high" decoding="async" />
      )}
    </div>
  );
}

/**
 * The font files the first screen needs: body text, the buttons (bold body text) and the name in the heading font.
 * Loading them early keeps text from changing font, and moving, after the page shows.
 */
export function fontPreloads(theme: PageView["theme"]): string[] {
  const body = fontInfo(theme.font);
  const heading = fontInfo(headingFont(theme));
  const files = [
    body.family && fontFile(body.id, 400),
    body.family && body.weights.includes(700) && fontFile(body.id, 700),
    heading.family && fontFile(heading.id, heading.weights.includes(700) ? 700 : 400),
  ];
  return [...new Set(files.filter((f): f is string => !!f))];
}

/** The lock on a locked link's button. */
const LOCK_ICON = { d: "M7 11V8a5 5 0 0 1 10 0v3 M5.5 11h13v9h-13Z", stroke: true };

export function ProfilePage({ page, origin, preview, unlock, visitorCountry, visitor }: { page: PageView; origin: string; preview: boolean; unlock?: string; visitorCountry?: string; visitor?: Visitor }) {
  const name = page.displayName || page.handle;
  const url = pageUrl(page, origin);
  const avatar = absoluteAvatar(page, origin);
  const seo = page.settings.seo;
  const description = seo.description || profileDescription(page);
  const target = preview ? { target: "_blank", rel: "noopener noreferrer" } : {};
  const thirdParty = trackingNames(page.settings.tracking);
  const visible = blocksOnPage(page.blocks);
  // A Full card first on a plain page stands in for the header; the list holds the blocks after it.
  const lead = leadCard(page, visible);
  const listed = lead ? visible.slice(1) : visible;
  const rails = swipeRails(listed);
  // The Full card's and Swap contacts' CSS and script go only to pages that show one.
  const contactCard = visible.find((b): b is ContactView => b.type === "contact");
  const cardLook = !!contactCard && (contactCard.layout === "card" || contactCard.swap);
  const shareImage = seo.imageUrl ? withOrigin(seo.imageUrl, origin) : avatar;

  return (
    <html lang="en">
      <head>
        <SeoHead
          origin={origin}
          path={`/${page.handle}`}
          title={seo.title || `${name} (@${page.handle}) | stomp.to`}
          description={description}
          type="profile"
          image={shareImage ? { url: shareImage, alt: `${name} on stomp.to` } : undefined}
          noindex={preview || !isIndexable(page) || page.settings.private}
          themeColor={page.theme.bg.colors[0]}
          graph={profileGraph(page, origin)}
          canonical={page.domain ? `${url}/` : undefined}
        />
        <meta property="profile:username" content={page.handle} />
        <link rel="alternate" type="application/json" href={`${url}/profile.json`} title="Profile JSON" />
        <link rel="alternate" type="text/plain" href={`${url}/llms.txt`} title={`${name} for AI agents (llms.txt)`} />
        <link rel="mcp" href={`${url}/mcp`} title="MCP server for AI agents" />
        {fontPreloads(page.theme).map((href) => (
          <link rel="preload" as="font" type="font/woff2" href={href} crossorigin="anonymous" />
        ))}
        <style>{raw(profileCss(page.theme) + (cardLook ? cardCss(page.theme) : ""))}</style>
      </head>
      <body>
        <Backdrop theme={page.theme} />
        <button class="share" type="button" aria-label="Share this page" aria-haspopup="dialog">
          <SvgIcon icon={SHARE_ICON} />
        </button>
        {/* Share opens this: the page's QR code (for another phone, or someone across the table), its link and the phone's share menu. */}
        <dialog class="sharesheet" aria-label={`Share ${name}`}>
          <form method="dialog">
            <button class="ssclose" aria-label="Close">
              ×
            </button>
          </form>
          <p class="ssname">{name}</p>
          <img class="ssqr" src={`/${page.handle}/qr.svg`} alt={`QR code for ${url.replace(/^https?:\/\//, "")}`} width="220" height="220" loading="lazy" />
          <p class="sshint">Scan to open this page on another phone.</p>
          <div class="sslink">
            <span>{url.replace(/^https?:\/\//, "")}</span>
            <button type="button" data-copy={url}>
              Copy
            </button>
          </div>
          <button type="button" class="ssnative" hidden>
            More ways to share
          </button>
        </dialog>
        {page.showBadge && (
          // stomp.to's mark by Share: a gray icon that opens into an invitation on hover (and once on phones), and goes
          // with the badge at the bottom when the owner turns that off.
          <a class="getown" href={`${origin}/?ref=${page.handle}`} {...target}>
            <svg viewBox="0 0 64 64" aria-hidden="true">
              <rect width="64" height="64" rx="16" fill="#111" />
              <path d="M20 42c4 4 20 4 24-2 3-5-2-8-12-9-9-1-12-4-9-8 4-5 17-4 21 1" fill="none" stroke="#c6ff3d" stroke-width="7" stroke-linecap="round" />
            </svg>
            <span>Get your own Stomp Page!</span>
          </a>
        )}
        <main>
          {lead ? <FullCard block={lead} handle={page.handle} target={target} lead={{ avatarUrl: page.avatarUrl, ...verifiedMark(page) }} /> : <PageHeader page={page} name={name} />}
          {page.bio && <p class="bio">{page.bio}</p>}
          {page.settings.kit.on && (
            <a class="kitlink" href={`/${page.handle}/kit`} {...target}>
              Work with me →
            </a>
          )}

          {page.socials.length > 0 && (
            <ul class="socials">
              {page.socials.map((s) => {
                const platform = platformById(s.platform);
                return (
                  <li>
                    <a href={s.url} aria-label={platform.name} title={platform.name} data-b={`s:${s.id}`} {...target}>
                      <SvgIcon icon={platform.icon} />
                    </a>
                  </li>
                );
              })}
            </ul>
          )}

          {listed.length > 0 && (
            <ul class="blocks">
              {listed.map((b) => {
                if (b.type === "header") return <li class="section">{b.text}</li>;
                if (b.type === "embed") {
                  const embed = toEmbed(b.url);
                  if (!embed) return null;
                  if (embed.provider === "youtube") {
                    return (
                      <li class="embed youtube">
                        <YouTubeFacade src={embed.src} blockId={b.id} target={target} />
                      </li>
                    );
                  }
                  return (
                    <li class={`embed ${embed.provider}`}>
                      <iframe
                        src={embed.src}
                        title={EMBED_NAMES[embed.provider]}
                        loading="lazy"
                        allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
                        allowfullscreen
                        {...(embed.height ? { height: String(embed.height) } : {})}
                      />
                    </li>
                  );
                }
                if (b.type === "music") return <MusicButton block={b} target={target} reach={{ handle: page.handle, name, subscribe: page.allowSubscribe, origin }} />;
                if (b.type === "app") return <AppButton block={b} target={target} />;
                if (b.type === "posts") return <PostsRow block={b} target={target} />;
                if (b.type === "feed") return <FeedBlock block={b} target={target} />;
                if (b.type === "book") return <BookButton block={b} target={target} affiliates={page.settings.affiliates} />;
                if (b.type === "faq") return <FaqBlock block={b} />;
                if (b.type === "gallery") return <GalleryBlock block={b} />;
                if (b.type === "contact") return <ContactBlock block={b} handle={page.handle} target={target} />;
                if (b.type === "shop") return <ShopRow block={b} target={target} />;
                if (b.type === "product") return <ProductCard block={b} handle={page.handle} country={visitorCountry} target={target} />;
                if (b.locked) {
                  // The address isn't in the page: the code goes to the server, which sends the visitor on.
                  const cls = ["link", b.spotlight && "spotlight", b.animation && `anim-${b.animation}`].filter(Boolean).join(" ");
                  return (
                    <li id={`b-${b.id}`}>
                      <details class="lockd" open={unlock === b.id}>
                        <summary class={cls}>
                          <SvgIcon icon={LOCK_ICON} class="icon" />
                          <span>{b.title}</span>
                        </summary>
                        <form class="sub unlock" method="post" action={`/${page.handle}/unlock/${b.id}`}>
                          <input type="text" name="code" placeholder="Enter the code" aria-label={`Code for ${b.title}`} autocomplete="off" autocapitalize="none" required maxlength={64} />
                          <button type="submit">Open</button>
                        </form>
                        {unlock === b.id && (
                          <p class="unlock-err" role="alert">
                            That code isn't right. Try again.
                          </p>
                        )}
                      </details>
                    </li>
                  );
                }
                // Swipeable cards next to each other share one swipeable row, drawn where the first one is.
                if (rails.inRail.has(b.id)) return null;
                const rail = rails.starts.get(b.id);
                if (rail) {
                  return (
                    <li class="lrail">
                      <div class="rail">
                        {rail.map((t) => {
                          const tRule = matchRule(t.rules, visitor);
                          const cls = ["link", "tile", t.spotlight && "spotlight", t.animation && `anim-${t.animation}`].filter(Boolean).join(" ");
                          return (
                            <a class={cls} href={tRule?.url ?? t.url} data-b={t.id} {...target}>
                              <img class="tileimg" src={t.imageUrl!} alt="" loading="lazy" decoding="async" width="300" height="300" />
                              <span>{tRule?.title || t.title}</span>
                            </a>
                          );
                        })}
                      </div>
                    </li>
                  );
                }
                // A personalized link picks its address (and title) for this visitor, here on the server: no flicker.
                const rule = matchRule(b.rules, visitor);
                const href = rule?.url ?? b.url;
                const label = rule?.title || b.title;
                const icon = linkIcon(href);
                // A swipeable card on its own shows as a big card.
                const card = (b.layout === "card" || b.layout === "swipe") && b.imageUrl;
                const cls = ["link", b.spotlight && "spotlight", card ? "card" : b.imageUrl && "has-thumb", b.animation && `anim-${b.animation}`].filter(Boolean).join(" ");
                return (
                  <li>
                    <a class={cls} href={href} data-b={b.id} {...target}>
                      {card ? (
                        <img class="cardimg" src={b.imageUrl!} alt="" loading="lazy" decoding="async" />
                      ) : b.imageUrl ? (
                        <img class="thumb" src={b.imageUrl} alt="" loading="lazy" decoding="async" width="44" height="44" />
                      ) : (
                        icon && <SvgIcon icon={icon} class="icon" />
                      )}
                      <span>{label}</span>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}

          {(page.allowSubscribe || page.allowMessages) && (
            <section class="reach" aria-label={`Stay in touch with ${name}`}>
              {page.allowSubscribe && (
                page.settings.askPhone ? (
                  <form class="sub sub-phone" method="post" action={`${origin}/${page.handle}/subscribe`}>
                    <input type="email" name="email" placeholder="Your email" aria-label="Your email" autocomplete="email" required maxlength={254} />
                    <div class="tel">
                      <select name="dial" aria-label="Country code">
                        {DIAL_CODES.map(([cc, code]) => (
                          <option value={code} selected={cc === (visitorCountry || "US")}>
                            {cc} {code}
                          </option>
                        ))}
                      </select>
                      <input type="tel" name="phone" placeholder="Phone (optional)" aria-label="Phone number, optional" autocomplete="tel-national" inputmode="tel" maxlength={20} />
                    </div>
                    <label class="consent">
                      <input type="checkbox" name="smsConsent" value="1" />
                      <span>{smsConsentText(name)}</span>
                    </label>
                    <input class="hp" type="text" name="website" tabindex={-1} autocomplete="off" aria-hidden="true" />
                    <HumanCheck action="subscribe" />
                    <button type="submit">Get updates</button>
                  </form>
                ) : (
                  <form class="sub" method="post" action={`${origin}/${page.handle}/subscribe`}>
                    <input type="email" name="email" placeholder="Your email" aria-label="Your email" autocomplete="email" required maxlength={254} />
                    <input class="hp" type="text" name="website" tabindex={-1} autocomplete="off" aria-hidden="true" />
                    <HumanCheck action="subscribe" />
                    <button type="submit">Get updates</button>
                  </form>
                )
              )}
              {page.allowMessages && (
                <a class="msg" href={`/${page.handle}/message`} {...target}>
                  Send {name} a message
                </a>
              )}
            </section>
          )}

          <footer class="foot">
            {page.showBadge && (
              <a class="badge" href={`${origin}/?ref=${page.handle}`}>
                Made with stomp.to
              </a>
            )}
            <a class="report" href={`/report?handle=${page.handle}`} {...target}>
              Report
            </a>
            {thirdParty.length > 0 && !preview && (
              <button class="report cookie-link" type="button" data-consent="ask">
                Cookie choices
              </button>
            )}
          </footer>
        </main>
        {!preview && <ConsentBar name={name} tracking={page.settings.tracking} />}
        <script>{raw(inlineScript(page.id, !preview, page.settings.utm, page.settings.tracking))}</script>
        {contactCard?.swap && <script>{raw(swapScript())}</script>}
      </body>
    </html>
  );
}

/**
 * A private page's front door: the page's own colors, photo and name, one passcode field. Nothing else
 * from the page is in it, and it stays out of search.
 */
/** Visits and link taps on stomp.to over the last 30 days, when the owner shows them in the kit. */
export type KitNumbers = { views: number; clicks: number } | null;

/** The media kit at /<handle>/kit: the pitch, numbers, partners, rates and contact, in the page's look. */
export function KitPage({ page, origin, numbers }: { page: PageView; origin: string; numbers: KitNumbers }) {
  const kit = page.settings.kit;
  const name = page.displayName || page.handle;
  const url = `${pageUrl(page, origin)}/kit`;
  const about = kit.about || page.bio;
  const contact = kitContact(page, origin);
  const stats = kitStats(kit, numbers);
  const section = (s: KitSection) => {
    if (s === "stats" && stats.length)
      return (
        <section>
          <h2>{KIT_SECTION_NAMES.stats}</h2>
          <div class="kstats">
            {stats.map((st) => (
              <div class="kstat">
                <b>{st.value}</b>
                <span>{st.label}</span>
              </div>
            ))}
          </div>
        </section>
      );
    if (s === "partners" && kit.partners.length)
      return (
        <section>
          <h2>{KIT_SECTION_NAMES.partners}</h2>
          <ul class="kpartners">
            {kit.partners.map((p) => (
              <li>{p}</li>
            ))}
          </ul>
        </section>
      );
    if (s === "rates" && kit.rates.length)
      return (
        <section>
          <h2>{KIT_SECTION_NAMES.rates}</h2>
          <ul class="krates">
            {kit.rates.map((r) => (
              <li>
                <span>{r.item}</span>
                <b>{r.price}</b>
              </li>
            ))}
          </ul>
        </section>
      );
    if (s === "contact" && contact)
      return (
        <section>
          <h2>{KIT_SECTION_NAMES.contact}</h2>
          <ul class="blocks">
            <li>
              <a class="link" href={contact.href}>
                <span>{contact.label}</span>
              </a>
            </li>
          </ul>
        </section>
      );
    return null;
  };
  return (
    <html lang="en">
      <head>
        <SeoHead
          origin={origin}
          path={`/${page.handle}/kit`}
          title={`${name} media kit | stomp.to`}
          description={kit.headline || about || `Work with ${name}: audience, partners, rates and contact.`}
          type="profile"
          image={absoluteAvatar(page, origin) ? { url: absoluteAvatar(page, origin)!, alt: name } : undefined}
          noindex={!isIndexable(page)}
          themeColor={page.theme.bg.colors[0]}
        />
        {fontPreloads(page.theme).map((href) => (
          <link rel="preload" as="font" type="font/woff2" href={href} crossorigin="anonymous" />
        ))}
        <style>{raw(profileCss(page.theme) + kitCss(page.theme))}</style>
      </head>
      <body>
        <Backdrop theme={page.theme} />
        <main class="kit">
          <PageHeader page={page} name={name} />
          {kit.headline && <p class="headline">{kit.headline}</p>}
          {about && <p class="bio">{about}</p>}
          {kit.order.map(section)}
          <div class="kactions">
            <a href={`/${page.handle}/kit.pdf`} download={`${page.handle}-media-kit.pdf`}>
              Download PDF
            </a>
            <a href={`/${page.handle}`}>See my page</a>
          </div>
          <a class="badge" href={`${origin}/`} style="margin-top:28px">
            {url.replace(/^https?:\/\//, "")}
          </a>
        </main>
      </body>
    </html>
  );
}

/** The owner's numbers, then stomp.to's own (visits, and taps when there are some). */
export function kitStats(kit: PageView["settings"]["kit"], numbers: KitNumbers): { label: string; value: string }[] {
  if (!numbers) return kit.stats;
  return [
    ...kit.stats,
    { label: "visits to my stomp.to page, last 30 days", value: compact(numbers.views) },
    ...(numbers.clicks > 0 ? [{ label: "link taps, last 30 days", value: compact(numbers.clicks) }] : []),
  ];
}

/** 48200 → "48.2K", for audience numbers. */
export const compact = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M` : n >= 10_000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K` : n.toLocaleString("en-US"));

/** Where brands get in touch: the kit's email or link, or the page's message form. */
export function kitContact(page: PageView, origin: string): { href: string; label: string } | null {
  const c = page.settings.kit.contact;
  if (isKitEmail(c)) return { href: `mailto:${c}`, label: `Email ${c}` };
  if (c) return { href: c, label: c.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "") };
  return page.allowMessages ? { href: `${pageUrl(page, origin)}/message`, label: `Send ${page.displayName || page.handle} a message` } : null;
}

export function PrivatePage({ page, origin, wrong }: { page: PageView; origin: string; wrong: boolean }) {
  const name = page.displayName || page.handle;
  return (
    <html lang="en">
      <head>
        <SeoHead origin={origin} path={`/${page.handle}`} title={`${name} (@${page.handle}) | stomp.to`} description={`${name}'s page is private.`} noindex themeColor={page.theme.bg.colors[0]} />
        <style>{raw(profileCss(page.theme))}</style>
      </head>
      <body>
        <main>
          {page.avatarUrl ? (
            <img class="avatar" src={page.avatarUrl} alt={name} width="104" height="104" />
          ) : (
            <div class="avatar initial" aria-hidden="true">
              {name.slice(0, 1).toUpperCase()}
            </div>
          )}
          <h1>{name}</h1>
          <p class="bio">This page is private. Enter the passcode to see it.</p>
          <form class="sub" method="post" action={`/${page.handle}/unlock-page`} style="margin-top:20px">
            <input type="password" name="code" placeholder="Passcode" aria-label="Passcode" autocomplete="off" required maxlength={64} autofocus />
            <button type="submit">Open</button>
          </form>
          {wrong && (
            <p class="unlock-err" role="alert">
              That passcode isn't right. Try again.
            </p>
          )}
        </main>
      </body>
    </html>
  );
}
