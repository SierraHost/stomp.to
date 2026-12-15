import { useEffect, useMemo, useRef, useState } from "react";
import { scheduleState } from "../../shared/blocks";
import { churchLink, fundSlug, givingOptions, linkIcon, parseGiftAmount, readGiving, withGiving } from "../../shared/church";
import { EMBED_NAMES, isSocialPost, MAX_POSTS, POST_SOURCES, toEmbed } from "../../shared/embeds";
import { detectMusicService, isUpcoming } from "../../shared/music";
import { detectPlatform } from "../../shared/platforms";
import { GALLERY_PHOTOS_PER_UPLOAD, LIMITS } from "../../shared/schema";
import { phoneLabel, savedPhotoUrl } from "../../shared/contact";
import { DAY_NAMES, type Day, TIMES_LIMITS, timesSummary } from "../../shared/times";
import { DEVICE_NAMES, DEVICES, type Device, type LinkRule, MAX_RULES, type RuleKind } from "../../shared/personalize";
import { api, type Mutate, type PageView } from "../api";
import { fitImage, MAX_PHOTO_UPLOAD_BYTES, PHOTO_ACCEPT, photoForUpload } from "../image";
import { useFlushOnClose } from "./saveOnClose";
import { Button, cx, inputClass, PlatformIcon, Segmented, Toggle, UiIcon } from "./ui";

export type Block = PageView["blocks"][number];
export type LinkBlock = Extract<Block, { type: "link" }>;
type MusicBlock = Extract<Block, { type: "music" }>;
type PostsBlock = Extract<Block, { type: "posts" }>;
type FaqBlock = Extract<Block, { type: "faq" }>;
type GalleryBlock = Extract<Block, { type: "gallery" }>;
type ContactBlock = Extract<Block, { type: "contact" }>;
export type QA = { q: string; a: string };

export function guessTitle(url: string): string {
  try {
    const u = new URL(/^https?:\/\//.test(url) ? url : `https://${url}`);
    const platform = detectPlatform(u.toString());
    if (platform.id !== "website") return platform.name;
    // A church platform's giving, groups or events page gets a plain title ("Give"), not the site's name.
    const church = churchLink(u.toString());
    if (church) return church.title;
    return u.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** ISO (UTC) → the value a datetime-local input shows, in the browser's time zone. */
function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

const fromLocalInput = (value: string) => (value ? new Date(value).toISOString() : null);

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function scheduleLabel(b: Block): string | null {
  const state = scheduleState(b);
  if (state === "always") return null;
  if (state === "upcoming") return `Starts ${when(b.startsAt!)}${b.endsAt ? ` · ends ${when(b.endsAt)}` : ""}`;
  if (state === "ended") return `Ended ${when(b.endsAt!)}`;
  return b.endsAt ? `Showing until ${when(b.endsAt)}` : `Showing since ${when(b.startsAt!)}`;
}

export const filledFaqs = (faqs: QA[]) => faqs.map((f) => ({ q: f.q.trim(), a: f.a.trim() })).filter((f) => f.q && f.a);

/**
 * Uploads photos to a gallery, scaled down first, a few per request (GALLERY_PHOTOS_PER_UPLOAD, 20 MB at most) so the
 * server checks them side by side; each request adds its photos in order. Photos are scaled down one at a time (a
 * phone holds one big photo in memory at once), the next ones while a request is out. Stops at the first failure:
 * the photos before it stay, as when they went one by one.
 */
export async function uploadPhotos(mutate: Mutate, id: string, files: File[]) {
  const ready: Promise<Blob>[] = [];
  const prepare = (n: number): Promise<Blob> =>
    (ready[n] ??= (n === 0 ? Promise.resolve() : prepare(n - 1).then(noop, noop)).then(() => photoForUpload(files[n]!, (p) => fitImage(p, 1600))));
  let next = 0;
  while (next < files.length) {
    const group: Blob[] = [];
    let bytes = 0;
    let failed: unknown = null;
    while (next < files.length && group.length < GALLERY_PHOTOS_PER_UPLOAD) {
      let blob: Blob;
      try {
        blob = await prepare(next);
      } catch (e) {
        failed = e;
        break;
      }
      if (group.length && bytes + blob.size > MAX_PHOTO_UPLOAD_BYTES) break;
      group.push(blob);
      bytes += blob.size;
      next++;
    }
    // The next photos get ready while these upload.
    if (!failed) for (let n = next; n < Math.min(files.length, next + GALLERY_PHOTOS_PER_UPLOAD); n++) prepare(n).catch(noop);
    if (group.length) {
      const last = next === files.length;
      const ok = await mutate(() => api.addGalleryPhotos(id, group), last ? `${files.length === 1 ? "Photo" : `${files.length} photos`} added` : undefined);
      if (!ok) {
        // Photos before the one that failed went in: show them.
        if (group.length > 1) await api.page().then((page) => mutate(async () => page), noop);
        return;
      }
    }
    if (failed) {
      await mutate(() => Promise.reject(failed));
      return;
    }
  }
}

const noop = () => {};

export const lines = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((l) => l.trim())
    .filter(Boolean);
export const withScheme = (u: string) => (/^https?:\/\//.test(u) ? u : `https://${u}`);

export function BlockIcon({ block }: { block: Block }) {
  if (block.type === "link" && block.imageUrl) return <img src={block.imageUrl} alt="" className="size-full object-cover" />;
  if (block.type === "header") return <UiIcon name="heading" className="size-5" />;
  if (block.type === "embed") return <UiIcon name="play" className="size-5" />;
  if (block.type === "posts") return <UiIcon name="grid" className="size-5" />;
  if (block.type === "faq") return <UiIcon name="question" className="size-5" />;
  if (block.type === "gallery") return block.images[0] ? <img src={block.images[0].url} alt="" className="size-full object-cover" /> : <UiIcon name="image" className="size-5" />;
  if (block.type === "music") return block.coverUrl ? <img src={block.coverUrl} alt="" className="size-full object-cover" /> : <UiIcon name="music" className="size-5" />;
  if (block.type === "app") return block.iconUrl ? <img src={block.iconUrl} alt="" className="size-full object-cover" /> : <UiIcon name="phone" className="size-5" />;
  if (block.type === "feed") return <UiIcon name={block.kind === "youtube" ? "play" : "feed"} className="size-5" />;
  if (block.type === "book") return block.coverUrl ? <img src={block.coverUrl} alt="" className="size-full object-cover" /> : <UiIcon name="book" className="size-5" />;
  if (block.type === "shop") return block.items[0]?.imageUrl ? <img src={block.items[0].imageUrl} alt="" className="size-full object-cover" /> : <UiIcon name="bag" className="size-5" />;
  if (block.type === "contact") return block.photoUrl ? <img src={block.photoUrl} alt="" className="size-full object-cover" /> : <UiIcon name="contact" className="size-5" />;
  if (block.type === "product") return block.images[0] ? <img src={block.images[0].url} alt="" className="size-full object-cover" /> : <UiIcon name="bag" className="size-5" />;
  const icon = linkIcon(block.url);
  return icon ? <PlatformIcon icon={icon} className="size-5" /> : <UiIcon name="link" className="size-5" />;
}

/** The name a block goes by in lists and sheet titles. */
export function blockName(block: Block): string {
  if (block.type === "header") return block.text;
  if (block.type === "embed") return toEmbed(block.url) ? `${EMBED_NAMES[toEmbed(block.url)!.provider]} video` : "Video or post";
  if (block.type === "posts") return block.title || "Post row";
  if (block.type === "faq") return block.title || "FAQ";
  if (block.type === "gallery") return block.title || "Gallery";
  if (block.type === "feed") return block.title || block.name || (block.kind === "youtube" ? "Latest videos" : "Latest posts");
  if (block.type === "contact") return "Contact card";
  if (block.type === "shop") return block.title || block.name || "Shop products";
  return block.title;
}

/** One line under the name: where it goes, or what's in it. */
export function blockDetail(block: Block): string {
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  switch (block.type) {
    case "link":
      return block.url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
    case "header":
      return "Section header";
    case "music":
      if (isUpcoming(block)) return `${block.artist} · out ${new Date(block.releaseAt!).toLocaleDateString(undefined, { month: "short", day: "numeric" })}, counting down`;
      return `${block.artist} · ${block.links.length ? n(block.links.length, "app", "apps") : "finding it on streaming apps"}`;
    case "embed":
      return block.url.replace(/^https?:\/\/(www\.)?/, "");
    case "posts":
      return n(block.urls.length, "post", "posts");
    case "faq":
      return n(block.items.length, "question", "questions");
    case "gallery":
      return n(block.images.length, "photo", "photos");
    case "app":
      return [block.appStore && "App Store", block.googlePlay && "Google Play"].filter(Boolean).join(" and ");
    case "book":
      return [block.author, `${block.stores.length} stores`].filter(Boolean).join(" · ");
    case "feed":
      return block.kind === "youtube" ? `Latest ${block.count === 1 ? "upload" : `${block.count} uploads`} · updates by itself` : `Latest ${block.count} posts · updates by itself`;
    case "shop":
      return block.failing ? `${block.name} isn't answering lately` : `${n(block.items.length, "product", "products")}${block.picks.length ? "" : ", the newest"} · updates by itself`;
    case "contact": {
      const c = block.card;
      const reach = c.phone ? phoneLabel(c.phone) : (c.email ?? c.website?.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "") ?? c.address);
      return [c.name, reach, c.times && timesSummary(c.times)].filter(Boolean).join(" · ");
    }
    case "product":
      return block.price;
  }
}

/**
 * A contact card's photo. A JPEG profile photo is saved with the contact as it is, so it's on until the owner turns it
 * off. Turning it on draws the profile photo into a 256-pixel JPEG square and uploads that as the card's own photo,
 * because contact apps don't reliably read WebP.
 */
export function ContactPhotoRow({ block, avatarUrl, mutate }: { block: Extract<Block, { type: "contact" }>; avatarUrl: string | null; mutate: Mutate }) {
  const [busy, setBusy] = useState(false);
  const included = savedPhotoUrl(block, avatarUrl) !== null;
  const toggle = async (on: boolean) => {
    setBusy(true);
    if (!on) await mutate(() => api.removeBlockImage(block.id), "Photo removed from the card");
    else if (avatarUrl) {
      const jpeg = await squareJpeg(avatarUrl).catch(() => null);
      if (jpeg) await mutate(() => api.uploadBlockImage(block.id, jpeg), "Photo added to the card");
      else await mutate(() => Promise.reject(new Error("We couldn't read your profile photo. Try again in a moment.")));
    }
    setBusy(false);
  };
  return (
    <div className="flex min-h-12 items-center justify-between gap-3">
      <div>
        <div className="text-[15px] font-semibold">Include my photo</div>
        <div className="text-sm text-neutral-500">{avatarUrl ? "Your profile photo shows on the saved contact." : "Add a profile photo first."}</div>
      </div>
      {(avatarUrl || block.photoUrl) && <Toggle checked={included} label="Include my photo" onChange={(on) => void (busy || toggle(on))} />}
    </div>
  );
}

/**
 * How a contact card shows: the Save contact button, or the Full card (the whole card on the page, with a company
 * logo). Either look can let visitors who save the card send theirs back.
 */
export function ContactLookPanel({ block, mutate }: { block: ContactBlock; mutate: Mutate }) {
  const logoRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const uploadLogo = async (file: File) => {
    setBusy(true);
    await mutate(async () => api.uploadContactLogo(block.id, await photoForUpload(file, (p) => fitImage(p, 400, "transparent"))), "Logo added to the card");
    setBusy(false);
  };
  return (
    <div className="grid gap-4">
      <Segmented
        label="Look"
        value={block.layout}
        options={[
          { value: "button", label: "Button" },
          { value: "card", label: "Full card" },
        ]}
        onChange={(layout) => void mutate(() => api.updateBlock(block.id, { layout }), layout === "card" ? "Showing the full card on your page" : "Showing the Save contact button")}
      />
      <p className="-mt-2 text-sm text-neutral-500">
        {block.layout === "card"
          ? "Your photo, name, job title, company and each way to reach you, on your page. First on the page, it takes the place of your name and photo at the top."
          : "One Save contact button. Visitors tap it to add you to their phone."}
      </p>
      {block.layout === "card" && (
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => logoRef.current?.click()} aria-label="Upload a company logo" className="grid h-12 w-20 shrink-0 place-items-center overflow-hidden rounded-xl bg-neutral-100 text-xs font-semibold text-neutral-400 ring-1 ring-black/10">
            {busy ? "Uploading…" : block.logoUrl ? <img src={block.logoUrl} alt="" className="size-full object-contain p-1" /> : "+"}
          </button>
          <div className="min-w-0 text-sm">
            <div className="font-semibold">Company logo</div>
            <div className="text-neutral-500">Shown on the card, beside your name. A PNG with a transparent background looks best.</div>
            <div className="mt-1 flex gap-1">
              <button type="button" disabled={busy} className="h-8 rounded-full bg-neutral-100 px-3 text-sm font-semibold hover:bg-neutral-200 disabled:opacity-50" onClick={() => logoRef.current?.click()}>
                {block.logoUrl ? "Replace" : "Upload"}
              </button>
              {block.logoUrl && (
                <button type="button" disabled={busy} className="h-8 rounded-full px-3 text-sm font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50" onClick={() => void mutate(() => api.removeContactLogo(block.id), "Logo removed")}>
                  Remove
                </button>
              )}
            </div>
          </div>
          <input
            ref={logoRef}
            type="file"
            accept={PHOTO_ACCEPT}
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void uploadLogo(file);
            }}
          />
        </div>
      )}
      <div className="flex min-h-12 items-center justify-between gap-3">
        <div>
          <div className="text-[15px] font-semibold">Let people swap contacts</div>
          <div className="text-sm text-neutral-500">Visitors who save your card can send theirs back. They show up in Audience → Contacts.</div>
        </div>
        <Toggle checked={block.swap} label="Let people swap contacts" onChange={(swap) => void mutate(() => api.updateBlock(block.id, { swap }), swap ? "Swap contacts is on" : "Swap contacts is off")} />
      </div>
    </div>
  );
}

async function squareJpeg(src: string): Promise<Blob> {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = src;
  await img.decode();
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  canvas.getContext("2d")!.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 256, 256);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
  if (!blob) throw new Error("no jpeg");
  return blob;
}

/** Save and Cancel for a section, shown only while it has edits. */
function PendingActions({ dirty, onCancel, onSave, disabled, saveLabel = "Save" }: { dirty: boolean; onCancel: () => void; onSave?: () => void; disabled?: boolean; saveLabel?: string }) {
  if (!dirty) return null;
  return (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      <Button type={onSave ? "button" : "submit"} size="sm" disabled={disabled} onClick={onSave}>
        {saveLabel}
      </Button>
    </div>
  );
}

export function SchedulePanel({ block, mutate }: { block: Block; mutate: Mutate }) {
  const saved = [toLocalInput(block.startsAt), toLocalInput(block.endsAt)] as const;
  const [start, setStart] = useState(saved[0]);
  const [end, setEnd] = useState(saved[1]);
  useEffect(() => {
    setStart(toLocalInput(block.startsAt));
    setEnd(toLocalInput(block.endsAt));
  }, [block.startsAt, block.endsAt]);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dirty = start !== saved[0] || end !== saved[1];
  const save = () => mutate(() => api.updateBlock(block.id, { startsAt: fromLocalInput(start), endsAt: fromLocalInput(end) }), start || end ? "Schedule saved" : "Schedule removed: it always shows");
  useFlushOnClose(dirty, save);
  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p className="text-sm text-neutral-500">Show this only between these times ({zone}). Leave one empty for no start or no end.</p>
      <div className="grid gap-2">
        <label className="grid gap-1 text-xs font-semibold text-neutral-600">
          Starts
          <input type="datetime-local" className={inputClass} value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label className="grid gap-1 text-xs font-semibold text-neutral-600">
          Ends
          <input type="datetime-local" className={inputClass} value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} />
        </label>
      </div>
      {!dirty && (block.startsAt || block.endsAt) && (
        <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={() => void mutate(() => api.updateBlock(block.id, { startsAt: null, endsAt: null }), "Schedule removed: it always shows")}>
          Remove schedule
        </Button>
      )}
      <PendingActions
        dirty={dirty}
        onCancel={() => {
          setStart(saved[0]);
          setEnd(saved[1]);
        }}
      />
    </form>
  );
}

/**
 * A music button's release date. Before it the button counts down and fans can ask for one email on
 * release day; that day we find it on Spotify, Apple Music and Deezer and send the emails.
 */
export function ReleasePanel({ block, mutate }: { block: MusicBlock; mutate: Mutate }) {
  const saved = toLocalInput(block.releaseAt);
  const [at, setAt] = useState(saved);
  useEffect(() => setAt(toLocalInput(block.releaseAt)), [block.releaseAt]);
  const [waiting, setWaiting] = useState<number | null>(null);
  const upcoming = isUpcoming(block);
  useEffect(() => {
    if (!upcoming) return;
    let live = true;
    api
      .reminders()
      .then((r) => live && setWaiting(r.ready ? (r.counts[block.id] ?? 0) : null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [block.id, upcoming]);
  const dirty = at !== saved;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const save = () => mutate(() => api.updateBlock(block.id, { releaseAt: fromLocalInput(at) }), at ? "Release date saved" : "Release date removed");
  useFlushOnClose(dirty, save);
  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p className="text-sm text-neutral-500">
        {block.releaseAt
          ? "Until then it counts down, and fans can ask for one email on release day."
          : "Not out yet? Add the release date: it counts down, and fans can ask for one email on release day."}
      </p>
      <label className="grid gap-1 text-xs font-semibold text-neutral-600">
        Comes out ({zone})
        <input type="datetime-local" className={inputClass} value={at} onChange={(e) => setAt(e.target.value)} />
      </label>
      {upcoming && waiting !== null && (
        <p className="text-sm font-semibold">{waiting === 0 ? "No reminders asked for yet." : `${waiting.toLocaleString()} ${waiting === 1 ? "person has" : "people have"} asked for a reminder.`}</p>
      )}
      {!upcoming && block.remindersSent > 0 && <p className="text-sm font-semibold">{`Sent ${block.remindersSent.toLocaleString()} reminder ${block.remindersSent === 1 ? "email" : "emails"} on release day.`}</p>}
      {!dirty && block.releaseAt && upcoming && (
        <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={() => void mutate(() => api.updateBlock(block.id, { releaseAt: null }), "Release date removed")}>
          Remove release date
        </Button>
      )}
      <PendingActions dirty={dirty} onCancel={() => setAt(saved)} />
    </form>
  );
}

/** A music button's cover art: read from the streaming service, or uploaded (upcoming releases start without one). */
export function CoverPanel({ block, mutate }: { block: MusicBlock; mutate: Mutate }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-3">
      <button
        type="button"
        onClick={() => fileRef.current?.click()}
        className="grid size-16 shrink-0 place-items-center overflow-hidden rounded-xl bg-neutral-50 text-neutral-400 ring-1 ring-black/10 hover:text-neutral-700"
        aria-label={block.coverUrl ? "Replace cover art" : "Add cover art"}
      >
        {busy ? <span className="text-xs font-semibold">Uploading…</span> : block.coverUrl ? <img src={block.coverUrl} alt="" className="size-full object-cover" /> : <UiIcon name="upload" />}
      </button>
      <div className="min-w-0 flex-1 text-sm">
        <div className="font-semibold">Cover art</div>
        <div className="text-neutral-500">{block.coverUrl ? "Shown on the button." : "Upload a square image. PNG, JPEG or WebP."}</div>
        <Button type="button" variant="secondary" size="sm" className="mt-1" onClick={() => fileRef.current?.click()}>
          {block.coverUrl ? "Replace" : "Upload"}
        </Button>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept={PHOTO_ACCEPT}
        className="hidden"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          setBusy(true);
          await mutate(async () => api.uploadBlockImage(block.id, await photoForUpload(file, (p) => fitImage(p, 800))), "Cover added");
          setBusy(false);
        }}
      />
    </div>
  );
}

export function MusicLinksPanel({ block, mutate }: { block: MusicBlock; mutate: Mutate }) {
  const links = block.links.map((l) => l.url);
  const upcoming = isUpcoming(block);
  const [extra, setExtra] = useState("");
  const extraService = extra.trim() ? detectMusicService(withScheme(extra.trim())) : null;
  const save = async (next: string[]) => {
    const ok = await mutate(() => api.updateBlock(block.id, { links: next.map((url) => ({ url })) }), "Streaming links saved");
    if (ok) setExtra("");
    return ok;
  };
  useFlushOnClose(!!extraService, () => save([...links, extra.trim()]));
  return (
    <div className="grid gap-2">
      <p className="text-sm text-neutral-500">
        {upcoming
          ? "Pre-save links (optional), like a Spotify countdown page or an Apple Music pre-add. On release day we add Spotify, Apple Music and Deezer for you."
          : "Where visitors can listen. Add YouTube Music, TIDAL, Amazon Music, SoundCloud, Bandcamp and more by pasting the link."}
      </p>
      <ul className="grid gap-1.5">
        {links.map((u) => {
          const service = detectMusicService(u);
          return (
            <li key={u} className="flex min-h-11 items-center gap-2 rounded-xl bg-neutral-50 px-3 py-1.5 text-sm ring-1 ring-black/5">
              {service?.icon ? <PlatformIcon icon={service.icon} className="size-4 shrink-0" /> : <UiIcon name="music" className="size-4 shrink-0" />}
              <span className="font-semibold">{service?.name ?? "Link"}</span>
              <span className="min-w-0 flex-1 truncate text-neutral-500">{u}</span>
              <button type="button" aria-label={`Remove ${service?.name ?? "link"}`} disabled={links.length === 1 && !upcoming} className="grid size-9 place-items-center rounded-lg text-neutral-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-30" onClick={() => void save(links.filter((x) => x !== u))}>
                <UiIcon name="x" className="size-4" />
              </button>
            </li>
          );
        })}
      </ul>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (extraService) void save([...links, extra.trim()]);
        }}
      >
        <input className={inputClass} placeholder="Paste another streaming link" inputMode="url" autoCapitalize="none" spellCheck={false} value={extra} onChange={(e) => setExtra(e.target.value)} aria-label="Another streaming link" />
        <Button type="submit" disabled={!extraService}>
          {extraService ? `Add ${extraService.name}` : "Add"}
        </Button>
      </form>
    </div>
  );
}

const POST_LAYOUT_TILES = [
  { id: "carousel", name: "Carousel", hint: "Swipe through" },
  { id: "grid", name: "Grid", hint: "Like your profile" },
  { id: "single", name: "One big post", hint: "The first one" },
] as const;

/** Carousel, a 3-column grid of thumbnails, or one big post; the preview shows the change. */
export function PostsLayoutPicker({ block, mutate }: { block: PostsBlock; mutate: Mutate }) {
  const [busy, setBusy] = useState(false);
  const missing = block.layout === "grid" ? block.thumbs.filter((t) => !t).length : 0;
  return (
    <div>
      <div className="text-xs font-semibold text-neutral-500">Layout</div>
      <div className="mt-1.5 grid grid-cols-3 gap-2" role="radiogroup" aria-label="Layout">
        {POST_LAYOUT_TILES.map((l) => (
          <button
            key={l.id}
            type="button"
            role="radio"
            aria-checked={block.layout === l.id}
            disabled={busy}
            onClick={async () => {
              if (block.layout === l.id) return;
              setBusy(true);
              await mutate(() => api.updateBlock(block.id, { postsLayout: l.id }), l.id === "grid" ? "Grid on: thumbnails added" : "Layout changed");
              setBusy(false);
            }}
            className={cx("grid gap-1.5 rounded-xl p-2.5 text-left ring-1 transition", block.layout === l.id ? "bg-neutral-950 text-white ring-neutral-950" : "bg-white ring-black/10 hover:ring-black/25")}
          >
            <span className="flex h-9 items-center justify-center gap-1" aria-hidden>
              {l.id === "carousel" && [0, 1, 2].map((i) => <span key={i} className={cx("h-8 rounded", i === 1 ? "w-6" : "w-3", block.layout === l.id ? "bg-white/70" : "bg-neutral-300")} />)}
              {l.id === "grid" && (
                <span className="grid grid-cols-3 gap-0.5">
                  {[0, 1, 2, 3, 4, 5].map((i) => <span key={i} className={cx("size-3 rounded-sm", block.layout === l.id ? "bg-white/70" : "bg-neutral-300")} />)}
                </span>
              )}
              {l.id === "single" && <span className={cx("h-8 w-8 rounded", block.layout === l.id ? "bg-white/70" : "bg-neutral-300")} />}
            </span>
            <span className="text-sm font-semibold leading-tight">{l.name}</span>
            <span className={cx("text-xs", block.layout === l.id ? "text-white/70" : "text-neutral-500")}>{busy && block.layout !== l.id ? "…" : l.hint}</span>
          </button>
        ))}
      </div>
      {missing > 0 && (
        <p className="mt-2 text-xs text-neutral-500">
          {missing === 1 ? "One post has" : `${missing} posts have`} no thumbnail we could find (private, or Instagram didn't share one). Those tiles still open the post.
        </p>
      )}
    </div>
  );
}

type FeedBlock = Extract<Block, { type: "feed" }>;

const ago = (ms: number) => {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 2) return "just now";
  if (min < 60) return `${min} minutes ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} hour${h === 1 ? "" : "s"} ago` : `${Math.round(h / 24)} days ago`;
};

/** Where a feed comes from, how many items show, and when it was last read. */
export function FeedPanel({ block, mutate }: { block: FeedBlock; mutate: Mutate }) {
  const [busy, setBusy] = useState(false);
  const youtube = block.kind === "youtube";
  const options = youtube ? [{ value: "1", label: "Latest upload" }, { value: "3", label: "Latest 3" }] : [{ value: "3", label: "3 newest" }, { value: "5", label: "5 newest" }];
  return (
    <div className="grid gap-3">
      <div className="text-sm">
        <div className="font-semibold">{block.name || (youtube ? "YouTube channel" : "Feed")}</div>
        <a href={block.source} target="_blank" rel="noopener noreferrer" className="break-all text-neutral-500 underline decoration-neutral-300 underline-offset-2">
          {block.source.replace(/^https?:\/\/(www\.)?/, "")}
        </a>
      </div>
      <Segmented
        label="How many"
        value={String(block.count) as "1" | "3" | "5"}
        onChange={async (v) => {
          setBusy(true);
          await mutate(() => api.updateBlock(block.id, { feedCount: Number(v) as 1 | 3 | 5 }));
          setBusy(false);
        }}
        options={options as { value: "1" | "3" | "5"; label: string }[]}
      />
      {block.channel && (
        <Toggle
          checked={block.hideShorts}
          label="Hide Shorts"
          onChange={async (hideShorts) => {
            setBusy(true);
            await mutate(() => api.updateBlock(block.id, { hideShorts }), hideShorts ? "Shorts hidden" : "Shorts shown");
            setBusy(false);
          }}
        />
      )}
      <p className={cx("text-sm", block.failing ? "font-semibold text-amber-800" : "text-neutral-500")}>
        {busy
          ? "Reading it again…"
          : block.failing
            ? `We haven't been able to read it lately (last tried ${ago(block.checkedAt)}). Your page keeps showing the last ${youtube ? "videos" : "posts"} we got.`
            : `Updates by itself every hour. Last checked ${ago(block.checkedAt)}.`}
      </p>
    </div>
  );
}

export function PostsPanel({ block, mutate }: { block: PostsBlock; mutate: Mutate }) {
  const saved = block.urls.join("\n");
  const [text, setText] = useState(saved);
  // Every save returns the whole page, so resync only when this block's own links change.
  useEffect(() => setText(saved), [saved]);
  const urls = lines(text);
  const bad = urls.filter((u) => !isSocialPost(withScheme(u)));
  const tooMany = urls.length > MAX_POSTS;
  const dirty = urls.join("\n") !== block.urls.join("\n");
  const save = () => mutate(() => api.updateBlock(block.id, { urls }), "Posts saved");
  useFlushOnClose(dirty, save);
  return (
    <form
      className="grid gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p className="text-sm text-neutral-500">
        Up to {MAX_POSTS} links, one per line, in the order they should show. Each must be an {POST_SOURCES}.
      </p>
      <textarea className={cx(inputClass, "min-h-32")} value={text} onChange={(e) => setText(e.target.value)} autoCapitalize="none" spellCheck={false} aria-label="Post links" />
      {(bad.length > 0 || tooMany) && <p className="text-sm font-semibold text-red-600">{tooMany ? `That's ${urls.length} links: keep it to ${MAX_POSTS}.` : `Not a post link: ${bad[0]}`}</p>}
      <PendingActions dirty={dirty} onCancel={() => setText(saved)} disabled={urls.length === 0 || bad.length > 0 || tooMany} />
    </form>
  );
}

/**
 * A link's look: its image (shown beside the title, or on top as a big card, stacked or swipeable) and the spotlight.
 * Changing the layout never deletes the image; Remove image is its own button.
 */
export function LookPanel({ block, mutate }: { block: LinkBlock; mutate: Mutate }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="grid gap-3">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          className="grid size-16 shrink-0 place-items-center overflow-hidden rounded-xl bg-neutral-50 text-neutral-400 ring-1 ring-black/10 hover:text-neutral-700"
          aria-label={block.imageUrl ? "Replace image" : "Add an image"}
        >
          {busy ? <span className="text-xs font-semibold">Uploading…</span> : block.imageUrl ? <img src={block.imageUrl} alt="" className="size-full object-cover" /> : <UiIcon name="upload" />}
        </button>
        <div className="min-w-0 flex-1 text-sm">
          <div className="font-semibold">{block.imageUrl ? "Link image" : "Add an image"}</div>
          <div className="text-neutral-500">A logo, cover or photo. PNG, JPEG, WebP or GIF.</div>
          <div className="mt-1 flex flex-wrap gap-1">
            <Button type="button" variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>
              {block.imageUrl ? "Replace" : "Upload"}
            </Button>
            {block.imageUrl && (
              <Button type="button" variant="danger" size="sm" onClick={() => void mutate(() => api.removeBlockImage(block.id), "Image removed")}>
                Remove image
              </Button>
            )}
          </div>
        </div>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept={PHOTO_ACCEPT}
        className="hidden"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          setBusy(true);
          await mutate(async () => api.uploadBlockImage(block.id, await photoForUpload(file, (p) => fitImage(p, 800, "transparent"))), "Image added");
          setBusy(false);
        }}
      />
      {block.imageUrl && (
        <Segmented
          label="Layout"
          value={block.layout === "button" ? "button" : "card"}
          // Switching back to a card keeps it stacked; Swipeable is the second choice below.
          onChange={(layout) => void mutate(() => api.updateBlock(block.id, { layout }))}
          options={[
            { value: "card", label: "Big card" },
            { value: "button", label: "Image beside title" },
          ]}
        />
      )}
      {block.imageUrl && block.layout !== "button" && (
        <div className="grid gap-1.5">
          <Segmented
            label="Cards"
            value={block.layout === "swipe" ? "swipe" : "card"}
            onChange={(layout) => void mutate(() => api.updateBlock(block.id, { layout }))}
            options={[
              { value: "card", label: "Stacked" },
              { value: "swipe", label: "Swipeable" },
            ]}
          />
          <p className="text-xs text-neutral-500">Swipeable cards next to each other share one row that visitors swipe through. Put them under a header to name the row.</p>
        </div>
      )}
    </div>
  );
}

const ANIMATIONS = [
  ["none", "None", ""],
  ["pulse", "Pulse", "preview-pulse"],
  ["wobble", "Wobble", "preview-wobble"],
  ["glow", "Glow", "preview-glow"],
  ["bounce", "Bounce", "preview-bounce"],
] as const;

/** A looping animation that draws the eye, with a tiny live preview of each. */
export function AnimationRow({ block, mutate }: { block: Extract<Block, { type: "link" | "music" }>; mutate: Mutate }) {
  const current = block.animation ?? "none";
  return (
    <div>
      <div className="text-[15px] font-semibold">Animation</div>
      <div className="text-sm text-neutral-500">Plays every few seconds. Visitors who turn off motion don't see it.</div>
      <div className="mt-2 grid grid-cols-5 gap-1.5">
        {ANIMATIONS.map(([value, label, preview]) => (
          <button
            key={value}
            type="button"
            aria-pressed={current === value}
            onClick={() => void mutate(() => api.updateBlock(block.id, { animation: value === "none" ? null : value }))}
            className={cx("flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-xl px-1 ring-2 transition", current === value ? "ring-neutral-950" : "ring-black/5 hover:ring-black/20")}
          >
            <span className={cx("block h-3 w-9 rounded-full bg-neutral-900", preview)} />
            <span className="text-[11px] font-semibold text-neutral-700">{label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function SpotlightRow({ block, mutate }: { block: Extract<Block, { type: "link" | "music" | "product" }>; mutate: Mutate }) {
  return (
    <div className="flex min-h-12 items-center justify-between gap-3">
      <div>
        <div className="text-[15px] font-semibold">Spotlight</div>
        <div className="text-sm text-neutral-500">Shown first and highlighted. One at a time.</div>
      </div>
      <Toggle checked={block.spotlight} label="Spotlight" onChange={(spotlight) => void mutate(() => api.updateBlock(block.id, { spotlight }), spotlight ? "In the spotlight" : undefined)} />
    </div>
  );
}

/**
 * A code visitors type to open the link. The address stays out of the page until the code is right;
 * we keep only a scrambled copy of the code, so a forgotten one can be replaced but not shown.
 */
export function LockPanel({ block, mutate }: { block: LinkBlock; mutate: Mutate }) {
  const [code, setCode] = useState("");
  const save = async () => {
    const ok = await mutate(() => api.updateBlock(block.id, { lockCode: code.trim() }), block.locked ? "New code saved" : "Locked. Share the code with the people who should open it.");
    if (ok) setCode("");
    return ok;
  };
  useFlushOnClose(code.trim().length > 0, save);
  return (
    <div className="grid gap-2">
      <div>
        <div className="text-[15px] font-semibold">{block.locked ? "Locked with a code" : "Lock with a code"}</div>
        <div className="text-sm text-neutral-500">
          {block.locked ? "Visitors type the code to open this link. Its address stays hidden until they do." : "Only people with the code can open this link, like a members-only page or an early-access sale."}
        </div>
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (code.trim()) void save();
        }}
      >
        <input className={inputClass} placeholder={block.locked ? "New code" : "Code, like spring24"} maxLength={64} autoCapitalize="none" autoComplete="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} aria-label={block.locked ? "New code" : "Code"} />
        <Button type="submit" disabled={code.trim().length < 3}>
          {block.locked ? "Change" : "Lock"}
        </Button>
      </form>
      {block.locked && (
        <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={() => void mutate(() => api.updateBlock(block.id, { lockCode: null }), "Lock removed")}>
          Remove the lock
        </Button>
      )}
    </div>
  );
}

/**
 * Gift options on a Planning Center or Pushpay giving link: a fund, a suggested amount and a recurring
 * gift. They're written into the link itself, so the giving page opens with them filled in.
 */
export function GivingPanel({ block, mutate }: { block: LinkBlock; mutate: Mutate }) {
  const fields = givingOptions(block.url);
  const pushpay = fields?.recurring === "monthly";
  const saved = readGiving(block.url) ?? { fund: "", amount: null, recurring: false, frequency: null };
  const savedAmount = saved.amount === null ? "" : String(saved.amount);
  const [fund, setFund] = useState(saved.fund);
  const [amount, setAmount] = useState(savedAmount);
  // Resync only when the saved value changes, so turning on a recurring gift keeps an unsaved fund or amount.
  useEffect(() => setFund(saved.fund), [saved.fund]);
  useEffect(() => setAmount(savedAmount), [savedAmount]);
  const parsed = parseGiftAmount(amount);
  const bad = parsed === "bad";
  // Church Center funds are link names: "New Building" is saved as new-building.
  const fundChanged = pushpay ? fund.trim() !== saved.fund : fundSlug(fund) !== fundSlug(saved.fund);
  const amountChanged = !bad && parsed !== saved.amount;
  const dirty = fundChanged || amountChanged || (bad && amount.trim() !== savedAmount);
  const save = () =>
    mutate(() => api.updateBlock(block.id, { url: withGiving(block.url, { ...(fundChanged && { fund: fund.trim() }), ...(amountChanged && { amount: parsed }) }) }), "Gift options saved");
  useFlushOnClose(dirty && !bad, save);
  if (!fields) return null;
  const repeats = pushpay
    ? saved.recurring && saved.frequency && saved.frequency.toLowerCase() !== "monthly"
      ? `Opens set to repeat: ${saved.frequency}.`
      : "Opens set to repeat every month."
    : "Opens with a recurring gift selected.";
  return (
    <div className="grid gap-3">
      <p className="text-sm text-neutral-500">These go in the link, so the {fields.platform} giving page opens with them filled in.</p>
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!bad) void save();
        }}
      >
        <label className="grid gap-1 text-xs font-semibold text-neutral-600">
          Fund (optional)
          <input className={inputClass} value={fund} maxLength={LIMITS.title} placeholder={pushpay ? "e.g. Building fund" : "e.g. new-building"} autoCapitalize="none" spellCheck={false} onChange={(e) => setFund(e.target.value)} />
        </label>
        <p className="-mt-1 px-1 text-xs text-neutral-500">{pushpay ? "The fund's name or its key in Pushpay." : "The end of the fund's Church Center link, like new-building in /giving/to/new-building."}</p>
        <label className="grid gap-1 text-xs font-semibold text-neutral-600">
          Suggested amount (optional)
          <input className={inputClass} value={amount} inputMode="decimal" placeholder="e.g. 25" onChange={(e) => setAmount(e.target.value)} />
        </label>
        {bad && <p className="text-sm font-semibold text-red-600">Use an amount like 25 or 25.50.</p>}
        <PendingActions
          dirty={dirty}
          disabled={bad}
          onCancel={() => {
            setFund(saved.fund);
            setAmount(savedAmount);
          }}
        />
      </form>
      <div className="flex min-h-12 items-center justify-between gap-3">
        <div>
          <div className="text-[15px] font-semibold">Recurring gift</div>
          <div className="text-sm text-neutral-500">{repeats}</div>
        </div>
        <Toggle checked={saved.recurring} label="Recurring gift" onChange={(recurring) => void mutate(() => api.updateBlock(block.id, { url: withGiving(block.url, { recurring }) }), recurring ? "Recurring gift on" : "Recurring gift off")} />
      </div>
    </div>
  );
}

/** Question and answer fields, with add and remove. */
export function FaqFields({ faqs, onChange }: { faqs: QA[]; onChange: (faqs: QA[]) => void }) {
  const set = (i: number, patch: Partial<QA>) => onChange(faqs.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  return (
    <div className="grid gap-2">
      {faqs.map((f, i) => (
        <div key={i} className="grid gap-1.5 rounded-xl bg-neutral-50 p-2 ring-1 ring-black/5">
          <div className="flex items-center gap-2">
            <input className={cx(inputClass, "bg-white font-semibold")} placeholder="Question" maxLength={LIMITS.faqQuestion} value={f.q} onChange={(e) => set(i, { q: e.target.value })} aria-label={`Question ${i + 1}`} />
            {faqs.length > 1 && (
              <button type="button" aria-label={`Remove question ${i + 1}`} className="grid size-10 shrink-0 place-items-center rounded-lg text-neutral-400 hover:bg-red-50 hover:text-red-600" onClick={() => onChange(faqs.filter((_, j) => j !== i))}>
                <UiIcon name="x" className="size-4" />
              </button>
            )}
          </div>
          <textarea className={cx(inputClass, "min-h-20 bg-white")} placeholder="Answer" maxLength={LIMITS.faqAnswer} value={f.a} onChange={(e) => set(i, { a: e.target.value })} aria-label={`Answer ${i + 1}`} />
        </div>
      ))}
      {faqs.length < LIMITS.faqItems && (
        <button type="button" className="min-h-11 justify-self-start rounded-full px-3 text-sm font-semibold text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950" onClick={() => onChange([...faqs, { q: "", a: "" }])}>
          + Add a question
        </button>
      )}
    </div>
  );
}

export function FaqPanel({ block, mutate }: { block: FaqBlock; mutate: Mutate }) {
  const saved = block.items.map((i) => ({ q: i.q, a: i.a }));
  const savedKey = JSON.stringify(saved);
  const [faqs, setFaqs] = useState<QA[]>(saved);
  // Every save returns the whole page, so resync only when this block's own questions change.
  useEffect(() => setFaqs(JSON.parse(savedKey) as QA[]), [savedKey]);
  const filled = filledFaqs(faqs);
  const dirty = JSON.stringify(faqs) !== savedKey;
  const save = () => mutate(() => api.updateBlock(block.id, { faqs: filled }), "Questions saved");
  useFlushOnClose(dirty, save);
  return (
    <form
      className="grid gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <FaqFields faqs={faqs} onChange={setFaqs} />
      <PendingActions dirty={dirty} onCancel={() => setFaqs(saved)} disabled={filled.length === 0} />
    </form>
  );
}

/** One weekly time as a form row: an empty end or label means none. */
export type TimeRow = { day: Day; start: string; end: string; label: string };

/** Rows with a start time, as weekly times to send, or null when there are none. */
export function timesFromRows(title: string, zone: string, rows: TimeRow[]) {
  const filled = rows.filter((r) => r.start);
  if (!filled.length) return null;
  return { title: title.trim() || undefined, timeZone: zone, entries: filled.map((r) => ({ day: r.day, start: r.start, ...(r.end && { end: r.end }), ...(r.label.trim() && { label: r.label.trim() }) })) };
}

/** Every IANA zone the browser knows, with the one in use first in line if it's missing. */
function zoneOptions(current: string): string[] {
  const all = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return all.includes(current) ? all : [current, ...all];
}

/**
 * A contact card's weekly times: service times, or opening hours. A title, the time zone (the browser's
 * until it's saved), and one row per time with its day, start, optional end and optional label.
 */
export function TimesPanel({ block, mutate }: { block: ContactBlock; mutate: Mutate }) {
  const saved = block.card.times;
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const savedState = {
    title: saved?.title ?? "",
    zone: saved?.timeZone ?? browserZone,
    rows: (saved?.entries ?? []).map((e): TimeRow => ({ day: e.day, start: e.start, end: e.end ?? "", label: e.label ?? "" })),
  };
  const savedKey = JSON.stringify(savedState);
  const [title, setTitle] = useState(savedState.title);
  const [zone, setZone] = useState(savedState.zone);
  const [rows, setRows] = useState<TimeRow[]>(savedState.rows);
  // Every save returns the whole page, so resync only when this card's own times change.
  useEffect(() => {
    const s = JSON.parse(savedKey) as typeof savedState;
    setTitle(s.title);
    setZone(s.zone);
    setRows(s.rows);
  }, [savedKey]);
  const filled = rows.filter((r) => r.start);
  // With nothing saved yet, a title or zone alone isn't an edit worth saving.
  const dirty = saved ? JSON.stringify({ title, zone, rows }) !== savedKey : filled.length > 0;
  const save = () =>
    mutate(
      () =>
        api.updateBlock(block.id, {
          times: timesFromRows(title, zone, rows),
        }),
      filled.length ? "Times saved" : "Times removed",
    );
  useFlushOnClose(dirty, save);
  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p className="text-sm text-neutral-500">Service times or opening hours. Visitors see them on your card, with your address. Search engines and AI assistants can read them too.</p>
      <TimesFields title={title} setTitle={setTitle} zone={zone} setZone={setZone} rows={rows} setRows={setRows} />
      <PendingActions
        dirty={dirty}
        onCancel={() => {
          setTitle(savedState.title);
          setZone(savedState.zone);
          setRows(savedState.rows);
        }}
      />
    </form>
  );
}

/** The title, time zone and one row per time (day, start, optional end and label), for any form with weekly times. */
export function TimesFields({ title, setTitle, zone, setZone, rows, setRows }: { title: string; setTitle: (v: string) => void; zone: string; setZone: (v: string) => void; rows: TimeRow[]; setRows: (rows: TimeRow[]) => void }) {
  const set = (i: number, patch: Partial<TimeRow>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const zones = useMemo(() => zoneOptions(zone), [zone]);
  return (
    <>
      <label className="grid gap-1 text-xs font-semibold text-neutral-600">
        Title
        <input className={inputClass} value={title} maxLength={TIMES_LIMITS.title} placeholder="Service times" onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="grid gap-1 text-xs font-semibold text-neutral-600">
        Time zone
        <select className={inputClass} value={zone} onChange={(e) => setZone(e.target.value)}>
          {zones.map((z) => (
            <option key={z} value={z}>
              {z.replace(/_/g, " ")}
            </option>
          ))}
        </select>
      </label>
      <div className="grid gap-2">
        {rows.map((r, i) => (
          <div key={i} className="grid gap-1.5 rounded-xl bg-neutral-50 p-2 ring-1 ring-black/5">
            <div className="flex items-center gap-2">
              <select className={cx(inputClass, "bg-white")} value={r.day} onChange={(e) => set(i, { day: Number(e.target.value) as Day })} aria-label={`Day for time ${i + 1}`}>
                {DAY_NAMES.map((name, d) => (
                  <option key={name} value={d}>
                    {name}
                  </option>
                ))}
              </select>
              <button type="button" aria-label={`Remove time ${i + 1}`} className="grid size-10 shrink-0 place-items-center rounded-lg text-neutral-400 hover:bg-red-50 hover:text-red-600" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                <UiIcon name="x" className="size-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1 text-xs font-semibold text-neutral-600">
                Starts
                <input type="time" className={cx(inputClass, "bg-white")} value={r.start} required onChange={(e) => set(i, { start: e.target.value })} />
              </label>
              <label className="grid gap-1 text-xs font-semibold text-neutral-600">
                Ends (optional)
                <input type="time" className={cx(inputClass, "bg-white")} value={r.end} onChange={(e) => set(i, { end: e.target.value })} />
              </label>
            </div>
            <input className={cx(inputClass, "bg-white")} placeholder="Label (optional), like Traditional or Youth" maxLength={TIMES_LIMITS.label} value={r.label} onChange={(e) => set(i, { label: e.target.value })} aria-label={`Label for time ${i + 1}`} />
          </div>
        ))}
        {rows.length < TIMES_LIMITS.entries && (
          <button type="button" className="min-h-11 justify-self-start rounded-full px-3 text-sm font-semibold text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950" onClick={() => setRows([...rows, { day: rows[rows.length - 1]?.day ?? 0, start: "", end: "", label: "" }])}>
            + Add a time
          </button>
        )}
      </div>
    </>
  );
}

/** A gallery's photos (or a product's images, up to 4, the first on its card): add more, reorder, describe or remove. */
export function GalleryPanel({ block, mutate }: { block: GalleryBlock | Extract<Block, { type: "product" }>; mutate: Mutate }) {
  const product = block.type === "product";
  const most = product ? LIMITS.productImages : LIMITS.galleryImages;
  const [images, setImages] = useState(block.images);
  const [busy, setBusy] = useState(false);
  // New uploads show up as soon as they land, without losing unsaved changes to the others.
  useEffect(() => {
    setImages((current) => [...current.filter((i) => block.images.some((b) => b.id === i.id)), ...block.images.filter((b) => !current.some((i) => i.id === b.id))]);
  }, [block.images]);
  const move = (i: number, by: number) => {
    const next = [...images];
    const [item] = next.splice(i, 1);
    next.splice(Math.max(0, Math.min(next.length, i + by)), 0, item!);
    setImages(next);
  };
  const dirty = images.length !== block.images.length || images.some((img, i) => img.id !== block.images[i]?.id || img.alt !== block.images[i]?.alt);
  const save = () => mutate(() => api.updateBlock(block.id, { images: images.map((i) => ({ id: i.id, alt: i.alt })) }), product ? "Images saved" : "Gallery saved");
  useFlushOnClose(dirty, save);
  return (
    <div className="grid gap-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {images.map((img, i) => (
          <div key={img.id} className="relative overflow-hidden rounded-xl bg-white ring-1 ring-black/10">
            {product && i === 0 && <span className="absolute left-1.5 top-1.5 rounded-full bg-neutral-950/80 px-2 py-0.5 text-[11px] font-semibold text-white">Card image</span>}
            <img src={img.url} alt="" className="aspect-[4/5] w-full object-cover" />
            <div className="grid gap-1 p-1.5">
              <input className="w-full rounded-md bg-neutral-50 px-2 py-2 text-base outline-none focus:bg-neutral-100 sm:text-xs" placeholder="Describe it (optional)" maxLength={LIMITS.altText} value={img.alt} onChange={(e) => setImages(images.map((x, j) => (j === i ? { ...x, alt: e.target.value } : x)))} aria-label={`Description for photo ${i + 1}`} />
              <div className="flex items-center justify-between">
                <div className="flex">
                  <button type="button" aria-label="Move left" disabled={i === 0} className="grid size-10 place-items-center rounded-md text-neutral-500 hover:bg-neutral-100 disabled:opacity-30" onClick={() => move(i, -1)}>
                    <UiIcon name="chevronLeft" className="size-4" />
                  </button>
                  <button type="button" aria-label="Move right" disabled={i === images.length - 1} className="grid size-10 place-items-center rounded-md text-neutral-500 hover:bg-neutral-100 disabled:opacity-30" onClick={() => move(i, 1)}>
                    <UiIcon name="chevronRight" className="size-4" />
                  </button>
                </div>
                <button type="button" aria-label={`Remove photo ${i + 1}`} className="grid size-10 place-items-center rounded-md text-neutral-400 hover:bg-red-50 hover:text-red-600" onClick={() => setImages(images.filter((_, j) => j !== i))}>
                  <UiIcon name="trash" className="size-4" />
                </button>
              </div>
            </div>
          </div>
        ))}
        {block.images.length < most && (
          <label className="grid aspect-[4/5] cursor-pointer place-items-center rounded-xl border-2 border-dashed border-neutral-300 bg-white text-center text-xs font-semibold text-neutral-500 hover:border-neutral-400">
            <span className="grid justify-items-center gap-1">
              <UiIcon name="upload" className="size-5" />
              {busy ? "Uploading…" : product ? "Add images" : "Add photos"}
            </span>
            <input
              type="file"
              multiple
              accept={PHOTO_ACCEPT}
              className="hidden"
              onChange={async (e) => {
                const files = [...(e.target.files ?? [])].slice(0, most - block.images.length);
                e.target.value = "";
                if (!files.length) return;
                setBusy(true);
                await uploadPhotos(mutate, block.id, files);
                setBusy(false);
              }}
            />
          </label>
        )}
      </div>
      <PendingActions dirty={dirty} onCancel={() => setImages(block.images)} onSave={() => void save()} />
    </div>
  );
}

type DraftRule = { when: RuleKind; is: string; devices: Device[]; url: string; title: string };
const toDraft = (r: LinkRule): DraftRule => ({ when: r.when, is: r.when === "device" ? "" : r.is.join(", ").toUpperCase(), devices: r.when === "device" ? (r.is as Device[]) : [], url: r.url, title: r.title ?? "" });
const fromDraft = (d: DraftRule): LinkRule => ({
  when: d.when,
  is: d.when === "device" ? d.devices : d.is.split(/[\s,]+/).map((c) => c.trim().toLowerCase()).filter(Boolean),
  url: withScheme(d.url.trim()),
  ...(d.title.trim() && { title: d.title.trim() }),
});
const RULE_HINT: Record<RuleKind, string> = { country: "Country codes, like GB, IE", device: "", language: "Language codes, like ES, FR" };

/**
 * Personalize a link: visitors from some countries, on some devices or reading some languages go to a
 * different address (and title). The first rule that fits wins; everyone else gets the link as is.
 */
export function PersonalizePanel({ block, mutate }: { block: LinkBlock; mutate: Mutate }) {
  const saved = JSON.stringify(block.rules);
  const [rules, setRules] = useState<DraftRule[]>(() => block.rules.map(toDraft));
  useEffect(() => setRules(block.rules.map(toDraft)), [saved]); // eslint-disable-line react-hooks/exhaustive-deps
  const clean = rules.map(fromDraft);
  const dirty = JSON.stringify(clean) !== saved;
  const save = () => mutate(() => api.updateBlock(block.id, { rules: clean } as Parameters<typeof api.updateBlock>[1]), clean.length ? "Personalized" : "Everyone gets the same link");
  useFlushOnClose(dirty && clean.every((r) => r.url && r.is.length), save);
  const set = (i: number, patch: Partial<DraftRule>) => setRules((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  if (block.locked) return <p className="text-sm text-neutral-500">Locked links can't be personalized: everyone who has the code opens the same address.</p>;
  return (
    <div className="grid gap-3">
      <p className="text-sm text-neutral-500">Send some visitors to a different address, like your UK shop for visitors in the UK. Everyone else gets {block.url.replace(/^https?:\/\/(www\.)?/, "")}.</p>
      {rules.map((r, i) => (
        <div key={i} className="grid gap-2 rounded-2xl bg-neutral-50 p-3 ring-1 ring-black/5">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">Visitors</span>
            <select className={cx(inputClass, "h-10 w-auto py-0")} value={r.when} aria-label="Which visitors" onChange={(e) => set(i, { when: e.target.value as RuleKind })}>
              <option value="country">in these countries</option>
              <option value="device">on these devices</option>
              <option value="language">who read</option>
            </select>
            <button type="button" aria-label={`Remove rule ${i + 1}`} className="ml-auto grid size-10 place-items-center rounded-full text-neutral-400 hover:bg-red-50 hover:text-red-600" onClick={() => setRules((rs) => rs.filter((_, j) => j !== i))}>
              <UiIcon name="trash" className="size-4" />
            </button>
          </div>
          {r.when === "device" ? (
            <div className="flex flex-wrap gap-1.5">
              {DEVICES.map((d) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={r.devices.includes(d)}
                  onClick={() => set(i, { devices: r.devices.includes(d) ? r.devices.filter((x) => x !== d) : [...r.devices, d] })}
                  className={cx("h-9 rounded-full px-3 text-sm font-semibold ring-1", r.devices.includes(d) ? "bg-neutral-950 text-white ring-neutral-950" : "bg-white ring-black/10")}
                >
                  {DEVICE_NAMES[d]}
                </button>
              ))}
            </div>
          ) : (
            <input className={inputClass} value={r.is} placeholder={RULE_HINT[r.when]} autoCapitalize="characters" spellCheck={false} aria-label={RULE_HINT[r.when]} onChange={(e) => set(i, { is: e.target.value })} />
          )}
          <input className={inputClass} value={r.url} placeholder="go to https://…" inputMode="url" autoCapitalize="none" spellCheck={false} aria-label="Send them to" onChange={(e) => set(i, { url: e.target.value })} />
          <input className={inputClass} value={r.title} placeholder={`Title for them (optional): ${block.title}`} maxLength={LIMITS.title} aria-label="Title for them" onChange={(e) => set(i, { title: e.target.value })} />
        </div>
      ))}
      {rules.length < MAX_RULES && (
        <button type="button" className="justify-self-start text-sm font-semibold text-neutral-600 hover:text-neutral-950" onClick={() => setRules((rs) => [...rs, { when: "country", is: "", devices: [], url: "", title: "" }])}>
          + Add a rule
        </button>
      )}
      <PendingActions dirty={dirty} onCancel={() => setRules(block.rules.map(toDraft))} onSave={() => void save()} disabled={!clean.every((r) => r.url && r.is.length)} />
    </div>
  );
}
