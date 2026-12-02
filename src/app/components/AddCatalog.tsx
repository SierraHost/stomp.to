import { useState } from "react";
import { APP_SOURCES } from "../../shared/apps";
import { EMBED_SOURCES, MAX_POSTS } from "../../shared/embeds";
import { MUSIC_SOURCES } from "../../shared/music";
import { churchLink, givingOptions } from "../../shared/church";
import { isYouTubeChannel, isYouTubeSource } from "../../shared/feeds";
import { type AddKind, suggestForPaste } from "../../shared/paste";
import { LIMITS, type ProductKind } from "../../shared/schema";
import { api, type Mutate, type PageView } from "../api";
import { type QA, FaqFields, filledFaqs, guessTitle, lines, withScheme } from "./blockPanels";
import { CardStarterPanel } from "./CardStarter";
import { DescribeCard } from "./DescribeCard";
import { ShopPicker } from "./ShopPicker";
import { ImportCard } from "./ImportCard";
import { SellForm } from "./SellForm";
import { Button, cx, inputClass, Segmented, Toggle, UiIcon, type UiIconName } from "./ui";

type FormType = "link" | "header" | "app" | "music" | "embed" | "posts" | "faq" | "feed" | "videos" | "book";
type TileId = FormType | "gallery" | "contact" | "shop" | "ai" | "import" | "card" | `sell-${ProductKind}`;
type Step = { kind: "grid" } | { kind: "form"; type: FormType; url: string } | { kind: "ai" } | { kind: "import"; url: string } | { kind: "shop" } | { kind: "card" } | { kind: "sell"; sell: ProductKind };

const TILES: { id: TileId; name: string; desc: string; icon: UiIconName; group: string }[] = [
  { id: "ai", name: "Build with AI", desc: "Describe yourself and AI drafts your page.", icon: "sparkles", group: "Start fast" },
  { id: "import", name: "Import from Linktree", desc: "Copy your links, images, icons and colors.", icon: "download", group: "Start fast" },
  { id: "card", name: "Business card", desc: "Your contact card in full at the top, and people can send you theirs.", icon: "contact", group: "Start fast" },
  { id: "link", name: "Link", desc: "Any web address, with an image or as a big card.", icon: "link", group: "Links and buttons" },
  { id: "header", name: "Header", desc: "A title that splits your page into sections.", icon: "heading", group: "Links and buttons" },
  { id: "app", name: "App", desc: "Your app on the App Store and Google Play, one button.", icon: "phone", group: "Links and buttons" },
  { id: "book", name: "Book", desc: "Cover, title and author, and one Buy button for every store.", icon: "book", group: "Links and buttons" },
  { id: "shop", name: "Shop products", desc: "Products from your Shopify store, with prices. Checkout stays on your store.", icon: "bag", group: "Links and buttons" },
  { id: "contact", name: "Contact card", desc: "A Save contact button for visitors' phones, with your address and service times or opening hours if you like.", icon: "contact", group: "Links and buttons" },
  { id: "music", name: "Music", desc: "One button that opens every streaming app.", icon: "music", group: "Music and video" },
  { id: "embed", name: "Video or post", desc: "YouTube, Spotify, Instagram or TikTok, playing on your page.", icon: "play", group: "Music and video" },
  { id: "posts", name: "Post row", desc: "Your best Instagram and TikTok posts in a row.", icon: "grid", group: "Music and video" },
  { id: "videos", name: "Latest YouTube videos", desc: "The newest from your channel or a playlist. Updates by itself.", icon: "play", group: "Music and video" },
  { id: "feed", name: "Feed", desc: "Newest posts from your blog, podcast or newsletter. Updates by itself.", icon: "feed", group: "Show more" },
  { id: "gallery", name: "Gallery", desc: "Photos people swipe through.", icon: "image", group: "Show more" },
  { id: "faq", name: "FAQ", desc: "Questions that open to show the answer.", icon: "question", group: "Show more" },
];
/** Selling, for the owner and admins while the store is on: right after Start fast. */
const SELL_TILES: typeof TILES = [
  { id: "sell-download", name: "Download", desc: "A file people buy or get free: an ebook, presets, a track, a template.", icon: "file", group: "Sell" },
  { id: "sell-service", name: "Call or service", desc: "A call, a lesson or a service. Buyers get your booking link after paying.", icon: "calendar", group: "Sell" },
  { id: "sell-physical", name: "Physical product", desc: "Something you ship, with a shipping price, to US addresses.", icon: "box", group: "Sell" },
  { id: "sell-tip", name: "Tip jar", desc: "Fans pay what they want to support you.", icon: "coffee", group: "Sell" },
];
const isSell = (k: string): k is `sell-${ProductKind}` => k.startsWith("sell-");
const SELL_TITLE: Record<ProductKind, string> = { download: "Sell a download", service: "Sell a call or service", physical: "Sell a physical product", tip: "Add a tip jar" };

const KIND_LABEL: Record<AddKind, string> = { app: "App button", import: "Import from Linktree", embed: "Video or post", music: "Music button", posts: "Post row", feed: "Newest posts or videos", book: "Book button", social: "Social icon", link: "Link" };
const KIND_ICON: Record<AddKind, UiIconName> = { app: "phone", import: "download", embed: "play", music: "music", posts: "grid", feed: "feed", book: "book", social: "users", link: "link" };
/** "Link", or for a church platform's page its default title and the platform: "Give" link · Pushpay. */
function suggestionLabel(kind: AddKind, url: string): string {
  const church = kind === "link" ? churchLink(url) : null;
  return church ? `"${church.title}" link · ${church.platform}` : KIND_LABEL[kind];
}
const FORM_NAME: Record<FormType, string> = { link: "Link", header: "Header", app: "App", music: "Music", embed: "Video or post", posts: "Post row", faq: "FAQ", feed: "Feed", videos: "Latest YouTube videos", book: "Book" };

/**
 * Everything that can go on a page, in one place. Search filters the tiles; a pasted link gets a
 * suggested block. Most blocks need one first detail (a link, a header's text) before they exist;
 * after that the new block's sheet opens for the rest.
 */
export function AddCatalog({
  page,
  mutate,
  apply,
  onClose,
  onCreated,
  sell = false,
  first,
}: {
  page: PageView;
  mutate: Mutate;
  apply: (p: PageView) => void;
  onClose: () => void;
  onCreated: (id: string | null) => void;
  /** Show Sell (owners and admins, store on). */
  sell?: boolean;
  /** A group to show first (Sales' empty state opens Add with Sell on top). */
  first?: string;
}) {
  const [step, setStep] = useState<Step>({ kind: "grid" });
  const [query, setQuery] = useState("");
  const suggestion = suggestForPaste(query);
  const q = query.trim().toLowerCase();
  const all = sell ? [...TILES.filter((t) => t.group === "Start fast"), ...SELL_TILES, ...TILES.filter((t) => t.group !== "Start fast")] : TILES;
  const tiles = suggestion ? [] : all.filter((t) => !q || `${t.name} ${t.desc}${isSell(t.id) ? " sell" : ""}`.toLowerCase().includes(q));
  const groups = [...new Set(all.map((t) => t.group))].sort((a, b) => (a === first ? -1 : b === first ? 1 : 0));

  /** Adds a block and hands back its id: the block that wasn't on the page before. */
  const create = async (input: Parameters<typeof api.addBlock>[0], message: string) => {
    let id: string | null = null;
    const ok = await mutate(async () => {
      const next = await api.addBlock(input);
      id = next.blocks.find((b) => !page.blocks.some((o) => o.id === b.id))?.id ?? null;
      return next;
    }, message);
    return ok ? (id as string | null) : undefined;
  };

  const pick = async (kind: AddKind | TileId, url = "") => {
    if (isSell(kind)) return setStep({ kind: "sell", sell: kind.slice(5) as ProductKind });
    if (kind === "ai") return setStep({ kind: "ai" });
    if (kind === "import") return setStep({ kind: "import", url });
    if (kind === "social") {
      if (await mutate(() => api.addSocial(url), "Social icon added")) onClose();
      return;
    }
    if (kind === "shop") return setStep({ kind: "shop" });
    if (kind === "card") return setStep({ kind: "card" });
    if (kind === "contact") {
      // One per page: a second tap opens the card that's there.
      const existing = page.blocks.find((b) => b.type === "contact");
      if (existing) return onCreated(existing.id);
      const id = await create({ type: "contact" }, "Contact card added. Add your phone or email.");
      if (id !== undefined) onCreated(id);
      return;
    }
    if (kind === "gallery") {
      const id = await create({ type: "gallery", title: "" }, "Gallery added. Now add photos.");
      if (id !== undefined) onCreated(id);
      return;
    }
    if (kind === "feed") return setStep({ kind: "form", type: isYouTubeSource(url) ? "videos" : "feed", url });
    setStep({ kind: "form", type: kind, url });
  };

  if (step.kind === "ai") {
    return (
      <Stepper title="Build with AI" onBack={() => setStep({ kind: "grid" })}>
        <DescribeCard
          onBuilt={(p) => {
            apply(p);
            onClose();
          }}
        />
      </Stepper>
    );
  }
  if (step.kind === "sell") {
    return (
      <Stepper title={SELL_TITLE[step.sell]} onBack={() => setStep({ kind: "grid" })}>
        <SellForm kind={step.sell} mutate={mutate} create={create} onCreated={onCreated} />
      </Stepper>
    );
  }
  if (step.kind === "card") {
    return (
      <Stepper title="Business card" onBack={() => setStep({ kind: "grid" })}>
        <CardStarterPanel page={page} apply={apply} onDone={onClose} />
      </Stepper>
    );
  }
  if (step.kind === "shop") {
    return (
      <Stepper title="Shop products" onBack={() => setStep({ kind: "grid" })}>
        <ShopPicker
          submitLabel="Add to my page"
          onSubmit={async (url, picks) => {
            const id = await create({ type: "shop", url, picks }, "Shop products added. Prices and stock update every hour.");
            if (id !== undefined) onCreated(id);
          }}
        />
      </Stepper>
    );
  }
  if (step.kind === "import") {
    return (
      <Stepper title="Import from Linktree" onBack={() => setStep({ kind: "grid" })}>
        <ImportCard
          initial={step.url}
          onImported={(p) => {
            apply(p);
            onClose();
          }}
        />
      </Stepper>
    );
  }
  if (step.kind === "form") {
    return (
      <Stepper title={FORM_NAME[step.type]} onBack={() => setStep({ kind: "grid" })}>
        <FirstStep
          type={step.type}
          url={step.url}
          artist={page.displayName}
          create={create}
          onCreated={(id) => {
            if (step.type === "header") onClose();
            else onCreated(id);
          }}
        />
      </Stepper>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-2">
        <label className="relative flex-1">
          <span className="sr-only">Search, or paste a link</span>
          <UiIcon name="search" className="pointer-events-none absolute left-3.5 top-1/2 size-[18px] -translate-y-1/2 text-neutral-400" />
          <input className={cx(inputClass, "h-12 pl-10")} placeholder="Search, or paste a link" value={query} onChange={(e) => setQuery(e.target.value)} autoCapitalize="none" spellCheck={false} />
        </label>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>

      {suggestion && (
        <div className="rounded-2xl bg-neutral-950 p-4 text-white">
          <div className="text-xs font-bold uppercase tracking-wider text-neutral-400">Add this link as</div>
          <button type="button" onClick={() => void pick(suggestion.primary, suggestion.url)} className="mt-2 flex w-full items-center gap-3 rounded-xl bg-white/10 p-3 text-left hover:bg-white/15">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-lime text-neutral-950">
              <UiIcon name={KIND_ICON[suggestion.primary]} className="size-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-bold">{suggestionLabel(suggestion.primary, suggestion.url)}</span>
              <span className="block truncate text-sm text-neutral-300">{suggestion.url}</span>
            </span>
            <UiIcon name="chevronRight" className="size-4 shrink-0" />
          </button>
          {suggestion.also.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
              <span className="text-neutral-400">Or add it as</span>
              {suggestion.also.map((k) => (
                <button key={k} type="button" onClick={() => void pick(k, suggestion.url)} className="min-h-9 rounded-full bg-white/10 px-3 font-semibold hover:bg-white/20">
                  {KIND_LABEL[k]}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {!suggestion && tiles.length === 0 && <p className="rounded-2xl bg-neutral-50 px-4 py-6 text-center text-sm text-neutral-500">Nothing matches. Paste a link to add it.</p>}

      {groups.map((g) => {
        const items = tiles.filter((t) => t.group === g);
        if (!items.length) return null;
        return (
          <section key={g}>
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-neutral-500">{g}</h3>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {items.map((t) => (
                <button key={t.id} type="button" data-add={t.id} onClick={() => void pick(t.id)} className="flex min-h-24 flex-col gap-1 rounded-2xl bg-white p-3 text-left ring-1 ring-black/10 transition hover:ring-black/30">
                  <span className="flex items-center gap-2 text-[15px] font-bold">
                    <UiIcon name={t.icon} className="size-[18px] shrink-0" />
                    {t.name}
                  </span>
                  <span className="text-xs leading-snug text-neutral-500">{t.desc}</span>
                </button>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Stepper({ title, onBack, children }: { title: string; onBack: () => void; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-1">
        <button type="button" onClick={onBack} aria-label="Back to everything you can add" className="-ml-2 grid size-11 place-items-center rounded-full text-neutral-600 hover:bg-neutral-100">
          <UiIcon name="chevronLeft" className="size-5" />
        </button>
        <h2 className="text-lg font-bold tracking-tight">{title}</h2>
      </div>
      {children}
    </div>
  );
}

/** The one detail each block type needs before it exists. */
function FirstStep({
  type,
  url: initialUrl,
  artist: defaultArtist,
  create,
  onCreated,
}: {
  type: FormType;
  url: string;
  artist: string;
  create: (input: Parameters<typeof api.addBlock>[0], message: string) => Promise<string | null | undefined>;
  onCreated: (id: string | null) => void;
}) {
  const [url, setUrl] = useState(initialUrl);
  // Music that isn't out yet: typed in, with a release date (it counts down and takes reminders).
  const [soon, setSoon] = useState<"out" | "soon">("out");
  const [artist, setArtist] = useState(defaultArtist);
  const [kind, setKind] = useState<"track" | "album">("track");
  const [releaseAt, setReleaseAt] = useState("");
  const upcoming = type === "music" && soon === "soon";
  const [title, setTitle] = useState("");
  const [faqs, setFaqs] = useState<QA[]>([{ q: "", a: "" }]);
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState<"1" | "3" | "5">(type === "videos" ? "1" : "3");
  const [hideShorts, setHideShorts] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const input =
      type === "faq"
        ? { type: "faq" as const, title: title.trim(), items: filledFaqs(faqs) }
        : type === "link"
          ? { type: "link" as const, title: title.trim() || guessTitle(url), url }
          : type === "header"
            ? { type: "header" as const, text: title }
            : type === "app"
              ? { type: "app" as const, url, ...(title.trim() && { otherUrl: title.trim() }) }
            : upcoming
              ? { type: "music" as const, title: title.trim(), artist: artist.trim(), kind, releaseAt: new Date(releaseAt).toISOString() }
            : type === "music"
              ? { type: "music" as const, url }
              : type === "posts"
                ? { type: "posts" as const, title: title.trim(), urls: lines(url) }
                : type === "book"
                  ? { type: "book" as const, url: url.trim() }
                  : type === "feed" || type === "videos"
                  ? { type: "feed" as const, url: withScheme(url.trim()), count: Number(count) as 1 | 3 | 5, title: title.trim(), ...(hideShorts && isYouTubeChannel(withScheme(url.trim())) && { hideShorts }) }
                  : { type: "embed" as const, url };
    setBusy(true);
    const id = await create(
      input,
      upcoming ? "Added: it counts down until release day" : type === "music" ? "Music button added, with its cover" : type === "book" ? "Book added, with its cover" : type === "app" ? "App added, with its icon" : type === "header" ? "Header added to the top of your page" : type === "videos" ? "Added: it updates when you upload" : type === "feed" ? "Added: it updates when you post" : "Added to the top of your page",
    );
    setBusy(false);
    if (id !== undefined) onCreated(id);
  }

  const urlInput = (placeholder: string, label: string) => (
    <input autoFocus className={inputClass} placeholder={placeholder} inputMode="url" autoCapitalize="none" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} aria-label={label} required />
  );

  return (
    <form onSubmit={submit} className="grid gap-3">
      {type === "link" && (
        <>
          {urlInput("https://your-link.com", "Link URL")}
          <input className={inputClass} placeholder={guessTitle(url) || "Title"} maxLength={LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Link title" />
          <p className="px-1 text-sm text-neutral-500">
            {givingOptions(url) ? "Next you can pick a fund, a suggested amount or a recurring gift, add an image, or schedule it." : "Next you can add an image, make it a big card, or schedule it."}
          </p>
        </>
      )}
      {type === "header" && <input autoFocus className={inputClass} placeholder="e.g. My latest videos" maxLength={LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Header text" required />}
      {type === "music" && (
        <Segmented
          label="Is it out yet?"
          value={soon}
          onChange={setSoon}
          options={[
            { value: "out", label: "It's out" },
            { value: "soon", label: "Coming soon" },
          ]}
        />
      )}
      {type === "music" && !upcoming && (
        <>
          {urlInput(`Paste a ${MUSIC_SOURCES} link`, "Song or album link")}
          <p className="px-1 text-sm text-neutral-500">We add the cover art and find it on Spotify, Apple Music and Deezer. Visitors pick their app.</p>
        </>
      )}
      {upcoming && (
        <>
          <input autoFocus className={inputClass} placeholder="Song or album title" maxLength={LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Song or album title" required />
          <input className={inputClass} placeholder="Artist" maxLength={LIMITS.title} value={artist} onChange={(e) => setArtist(e.target.value)} aria-label="Artist" required />
          <Segmented
            label="What is it?"
            value={kind}
            onChange={setKind}
            options={[
              { value: "track", label: "A song" },
              { value: "album", label: "An album or EP" },
            ]}
          />
          <label className="grid gap-1 px-1 text-xs font-semibold text-neutral-600">
            Comes out ({Intl.DateTimeFormat().resolvedOptions().timeZone})
            <input type="datetime-local" className={inputClass} value={releaseAt} onChange={(e) => setReleaseAt(e.target.value)} required />
          </label>
          <p className="px-1 text-sm text-neutral-500">Until then it counts down, and fans can ask for one email on release day. That day we find it on Spotify, Apple Music and Deezer and email them.</p>
        </>
      )}
      {type === "embed" && urlInput(`Paste a ${EMBED_SOURCES} link`, "Video or post link")}
      {type === "app" && (
        <>
          {urlInput(`Paste your app's ${APP_SOURCES} link`, "App store link")}
          <input className={inputClass} placeholder="The other store's link (optional)" inputMode="url" autoCapitalize="none" spellCheck={false} value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Other store link" />
          <p className="px-1 text-sm text-neutral-500">We add the app's name and icon. iPhones open the App Store, Android phones open Google Play.</p>
        </>
      )}
      {type === "posts" && (
        <>
          <textarea
            autoFocus
            className={cx(inputClass, "min-h-28")}
            placeholder={`Paste up to ${MAX_POSTS} Instagram post or reel links, or TikTok video links, one per line`}
            autoCapitalize="none"
            spellCheck={false}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            aria-label="Post links"
            required
          />
          <input className={inputClass} placeholder="Title, e.g. Latest on Instagram (optional)" maxLength={LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Row title" />
        </>
      )}
      {type === "book" && (
        <>
          <input autoFocus className={inputClass} placeholder="An Amazon, Apple Books or Bookshop.org link, an ISBN, or the title" autoCapitalize="none" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Book link, ISBN or title" required />
          <p className="px-1 text-sm text-neutral-500">We add the cover, title and author, and one Buy button for Amazon, Bookshop.org, Barnes &amp; Noble and libraries. Your affiliate tags go in Settings.</p>
        </>
      )}
      {(type === "feed" || type === "videos") && (
        <>
          {urlInput(type === "videos" ? "Your channel, like youtube.com/@yourname, or a playlist" : "Your blog, podcast or newsletter address, or its feed", type === "videos" ? "YouTube channel or playlist link" : "Feed or site link")}
          <Segmented
            label="How many"
            value={count}
            onChange={setCount}
            options={type === "videos" ? [{ value: "1", label: "Latest upload" }, { value: "3", label: "Latest 3" }] : [{ value: "3", label: "3 newest" }, { value: "5", label: "5 newest" }]}
          />
          {type === "videos" && isYouTubeChannel(withScheme(url.trim())) && <Toggle checked={hideShorts} label="Hide Shorts" onChange={setHideShorts} />}
          <input className={inputClass} placeholder={type === "videos" ? "Title, e.g. New on my channel (optional)" : "Title, e.g. From the blog (optional)"} maxLength={LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Title" />
          <p className="px-1 text-sm text-neutral-500">{type === "videos" ? "Your newest videos show on your page and change when you upload, within the hour." : "Works with Substack, Ghost, WordPress, podcasts and any RSS or Atom feed. New posts show within the hour."}</p>
        </>
      )}
      {type === "faq" && (
        <>
          <input className={inputClass} placeholder="Title, e.g. FAQ (optional)" maxLength={LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} aria-label="FAQ title" />
          <FaqFields faqs={faqs} onChange={setFaqs} />
        </>
      )}
      <Button type="submit" size="lg" className="mt-1" disabled={busy || (type === "faq" && filledFaqs(faqs).length === 0)}>
        {busy && ((type === "music" && !upcoming) || type === "app" || type === "book") ? "Finding it…" : busy && (type === "feed" || type === "videos") ? "Reading it…" : busy ? "Adding…" : "Add to page"}
      </Button>
    </form>
  );
}
