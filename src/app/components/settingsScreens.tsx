import { useRef, useState } from "react";
import { useHost } from "../config";
import { isLive } from "../../shared/blocks";
import { SEO_LIMITS } from "../../shared/schema";
import { api, type Mutate, type PageView } from "../api";
import { fitImage, PHOTO_ACCEPT, photoForUpload } from "../image";
import { Button, Card, cx, inputClass, Toggle, UiIcon } from "./ui";

const toLocalInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);

/** The redirect's target while it's on and inside its dates. */
export function liveRedirect(page: PageView): string | null {
  const r = page.settings.redirect;
  return r && isLive({ visible: true, startsAt: r.startsAt, endsAt: r.endsAt }) ? r.url : null;
}

function Counter({ value, max }: { value: string; max: number }) {
  return <span className={cx("text-xs tabular-nums", value.length > max - 10 ? "text-amber-700" : "text-neutral-400")}>{`${value.length}/${max}`}</span>;
}

/** Search and sharing: the title, description and image Google and social apps show. */
export function SeoScreen({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const host = useHost();
  const seo = page.settings.seo;
  const [title, setTitle] = useState(seo.title);
  const [description, setDescription] = useState(seo.description);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const name = page.displayName || page.handle;
  const shownTitle = title.trim() || `${name} (@${page.handle}) | stomp.to`;
  const shownDescription = description.trim() || page.bio || `${name}'s links on stomp.to.`;
  const image = seo.imageUrl ?? page.avatarUrl;
  const dirty = title.trim() !== seo.title || description.trim() !== seo.description;

  return (
    <Card title="Search and sharing" description="What Google shows, and what appears when someone shares your link in a chat or a post. Leave a field empty to use your name and bio.">
      <div className="grid gap-4">
        <label className="grid gap-1 text-xs font-semibold text-neutral-600">
          <span className="flex justify-between">
            Title <Counter value={title} max={SEO_LIMITS.title} />
          </span>
          <input className={inputClass} value={title} maxLength={SEO_LIMITS.title} placeholder={`${name} (@${page.handle}) | stomp.to`} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="grid gap-1 text-xs font-semibold text-neutral-600">
          <span className="flex justify-between">
            Description <Counter value={description} max={SEO_LIMITS.description} />
          </span>
          <textarea className={cx(inputClass, "min-h-24")} value={description} maxLength={SEO_LIMITS.description} placeholder={page.bio || "What people find on your page"} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => fileRef.current?.click()} className="grid aspect-[1.91/1] w-28 shrink-0 sm:w-36 place-items-center overflow-hidden rounded-xl bg-neutral-100 text-neutral-400 ring-1 ring-black/10" aria-label="Upload a share image">
            {busy ? <span className="text-xs font-semibold">Uploading…</span> : image ? <img src={image} alt="" className="size-full object-cover" /> : <UiIcon name="image" />}
          </button>
          <div className="min-w-0 flex-1 text-sm">
            <div className="font-semibold">Share image</div>
            <div className="text-neutral-500">{seo.imageUrl ? "Shown when your link is shared." : "Your photo is used until you add one. A wide image (1200×630) looks best."}</div>
            <div className="mt-1 flex flex-wrap gap-1">
              <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>
                {seo.imageUrl ? "Replace" : "Upload"}
              </Button>
              {seo.imageUrl && (
                <Button variant="danger" size="sm" onClick={() => void mutate(api.removeShareImage, "Share image removed")}>
                  Remove
                </Button>
              )}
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
              await mutate(async () => api.uploadShareImage(await photoForUpload(file, (p) => fitImage(p, 1200, "jpeg"))), "Share image saved");
              setBusy(false);
            }}
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="self-start rounded-2xl bg-white p-3 ring-1 ring-black/10" aria-label="Google preview">
            <div className="text-xs text-neutral-500">Google</div>
            <div className="mt-1 truncate text-xs text-neutral-600">
              {host} › {page.handle}
            </div>
            <div className="truncate text-[15px] font-medium text-[#1a0dab]">{shownTitle}</div>
            <div className="line-clamp-2 text-xs text-neutral-600">{shownDescription}</div>
          </div>
          <div className="overflow-hidden rounded-2xl bg-white ring-1 ring-black/10" aria-label="Share preview">
            <div className="aspect-[1.91/1] bg-neutral-100">{image && <img src={image} alt="" className="size-full object-cover" />}</div>
            <div className="p-3">
              <div className="text-[11px] uppercase text-neutral-500">{host}</div>
              <div className="truncate text-sm font-semibold">{shownTitle}</div>
            </div>
          </div>
        </div>

        <Button className="justify-self-start" disabled={!dirty} onClick={() => void mutate(() => api.updateSettings({ seoTitle: title.trim(), seoDescription: description.trim() }), "Saved")}>
          Save
        </Button>
      </div>
    </Card>
  );
}

/** Send everyone to one link: for a launch or a campaign, with optional dates. */
export function RedirectScreen({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const r = page.settings.redirect;
  const links = page.blocks.flatMap((b) => (b.type === "link" && !b.locked ? [{ title: b.title, url: b.url }] : []));
  const [url, setUrl] = useState(r?.url ?? "");
  const [start, setStart] = useState(toLocalInput(r?.startsAt ?? null));
  const [end, setEnd] = useState(toLocalInput(r?.endsAt ?? null));
  const live = liveRedirect(page);
  const save = () => mutate(() => api.updateSettings({ redirect: { url: url.trim(), startsAt: fromLocalInput(start), endsAt: fromLocalInput(end) } }), "Saved. Visitors go straight to that link.");

  return (
    <Card title="Send everyone to one link" description="For a launch or a campaign: everyone who opens your page goes straight to one link. Search engines and your preview still see your page.">
      <div className="grid gap-4">
        {r && (
          <p className={cx("rounded-2xl px-4 py-3 text-sm font-semibold", live ? "bg-amber-100 text-amber-900" : "bg-neutral-100 text-neutral-700")}>
            {live ? `On now: visitors go to ${r.url}` : `Set for ${r.url}, outside its dates right now.`}
          </p>
        )}
        {links.length > 0 && (
          <label className="grid gap-1 text-xs font-semibold text-neutral-600">
            Pick one of your links
            <select className={inputClass} value={links.some((l) => l.url === url) ? url : ""} onChange={(e) => e.target.value && setUrl(e.target.value)}>
              <option value="">Choose a link…</option>
              {links.map((l) => (
                <option key={l.url} value={l.url}>
                  {l.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="grid gap-1 text-xs font-semibold text-neutral-600">
          {links.length ? "Or any link" : "Link"}
          <input className={inputClass} value={url} inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="https://…" onChange={(e) => setUrl(e.target.value)} />
        </label>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="grid gap-1 text-xs font-semibold text-neutral-600">
            Starts (optional)
            <input type="datetime-local" className={inputClass} value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="grid gap-1 text-xs font-semibold text-neutral-600">
            Ends (optional)
            <input type="datetime-local" className={inputClass} value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={!url.trim()} onClick={() => void save()}>
            {r ? "Save" : "Turn on"}
          </Button>
          {r && (
            <Button variant="secondary" onClick={() => void mutate(() => api.updateSettings({ redirect: null }), "Off. Visitors see your page again.")}>
              Turn off
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

/** A private page: visitors type a passcode once per device. */
export function PrivateScreen({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const on = page.settings.private;
  const [code, setCode] = useState("");
  return (
    <Card title="Private page" description="Only people with the passcode can see your page. It leaves Google, and AI apps see only your name. Each visitor types the passcode once per device.">
      <div className="grid gap-4">
        <p className={cx("rounded-2xl px-4 py-3 text-sm font-semibold", on ? "bg-violet-100 text-violet-900" : "bg-neutral-100 text-neutral-700")}>{on ? "Your page is private." : "Your page is public."}</p>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void mutate(() => api.updateSettings({ passcode: code.trim() }), on ? "New passcode saved" : "Your page is private now").then((ok) => ok && setCode(""));
          }}
        >
          <input className={inputClass} value={code} maxLength={64} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder={on ? "New passcode" : "Passcode, at least 4 characters"} onChange={(e) => setCode(e.target.value)} aria-label="Passcode" />
          <Button type="submit" disabled={code.trim().length < 4}>
            {on ? "Change" : "Make private"}
          </Button>
        </form>
        {on && (
          <Button variant="secondary" className="justify-self-start" onClick={() => void mutate(() => api.updateSettings({ passcode: null }), "Your page is public again")}>
            Make public
          </Button>
        )}
        <p className="text-xs text-neutral-500">We keep only a scrambled copy of the passcode, so we can't show it to you later. Changing it asks everyone for the new one.</p>
      </div>
    </Card>
  );
}

/** UTM tags on outgoing links, so the sites you link to see visits came from your page. */
export function UtmScreen({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const current = page.settings.utm;
  const [source, setSource] = useState(current?.source ?? "stomp.to");
  const [medium, setMedium] = useState(current?.medium ?? "link_in_bio");
  const [campaign, setCampaign] = useState(current?.campaign ?? page.handle.replace(/[^\w.-]/g, "_"));
  const example = page.blocks.find((b) => b.type === "link" && !b.locked);
  const base = example && example.type === "link" ? example.url : "https://your-shop.com/";
  let finished = base;
  try {
    const u = new URL(base);
    u.searchParams.set("utm_source", source);
    u.searchParams.set("utm_medium", medium);
    u.searchParams.set("utm_campaign", campaign);
    finished = u.toString();
  } catch {
    /* keep the plain link */
  }
  return (
    <Card title="UTM tags" description="Adds utm_source, utm_medium and utm_campaign to your links when visitors tap them, so Google Analytics and shop dashboards show the visits came from your page. Links that already have UTM tags keep theirs.">
      <div className="grid gap-4">
        <label className="flex min-h-11 items-center justify-between gap-3 text-sm font-semibold">
          Add UTM tags to my links
          <Toggle
            checked={!!current}
            label="Add UTM tags to my links"
            onChange={(on) => void mutate(() => api.updateSettings({ utm: on ? { source, medium, campaign } : null }), on ? "UTM tags on" : "UTM tags off")}
          />
        </label>
        <div className="grid gap-2 sm:grid-cols-3">
          {(
            [
              ["utm_source", source, setSource],
              ["utm_medium", medium, setMedium],
              ["utm_campaign", campaign, setCampaign],
            ] as const
          ).map(([label, value, set]) => (
            <label key={label} className="grid gap-1 text-xs font-semibold text-neutral-600">
              {label}
              <input className={inputClass} value={value} maxLength={60} autoCapitalize="none" spellCheck={false} onChange={(e) => set(e.target.value)} />
            </label>
          ))}
        </div>
        <div className="rounded-2xl bg-neutral-50 px-4 py-3 text-xs ring-1 ring-black/5">
          <div className="font-semibold text-neutral-600">A link visitors open</div>
          <div className="mt-1 break-all font-mono text-neutral-800">{finished}</div>
        </div>
        {current && (
          <Button className="justify-self-start" disabled={current.source === source && current.medium === medium && current.campaign === campaign} onClick={() => void mutate(() => api.updateSettings({ utm: { source, medium, campaign } }), "Saved")}>
            Save
          </Button>
        )}
      </div>
    </Card>
  );
}

/** Affiliate tags put on book buttons' Amazon and Bookshop.org links, never on other stores. */
/** Meta Pixel and Google Analytics: two IDs, loaded only for visitors who accept the cookie banner. */
export function TrackingScreen({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const saved = page.settings.tracking;
  const [pixel, setPixel] = useState(saved.metaPixel);
  const [ga, setGa] = useState(saved.ga4);
  const dirty = pixel.trim() !== saved.metaPixel || ga.trim().toUpperCase() !== saved.ga4;
  const on = !!(saved.metaPixel || saved.ga4);
  return (
    <Card
      title="Meta Pixel and Google Analytics"
      description="Measure your page in Meta Ads Manager or Google Analytics. Visitors see a small cookie banner first, and nothing loads unless they accept. Your stomp.to stats keep working either way, without cookies."
    >
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void mutate(() => api.updateSettings({ metaPixelId: pixel.trim(), gaMeasurementId: ga.trim() }), "Saved");
        }}
      >
        <label className="grid gap-1 text-sm font-semibold">
          Meta Pixel ID
          <input className={inputClass} value={pixel} placeholder="1234567890123456" inputMode="numeric" maxLength={20} onChange={(e) => setPixel(e.target.value.replace(/\D/g, ""))} />
          <span className="text-xs font-normal text-neutral-500">In Meta Events Manager, under Data sources.</span>
        </label>
        <label className="grid gap-1 text-sm font-semibold">
          Google Analytics measurement ID
          <input className={inputClass} value={ga} placeholder="G-AB12CD34EF" autoCapitalize="characters" spellCheck={false} maxLength={20} onChange={(e) => setGa(e.target.value)} />
          <span className="text-xs font-normal text-neutral-500">In Google Analytics: Admin → Data streams → your stream.</span>
        </label>
        <p className="text-sm text-neutral-500">
          {on ? "On: visitors are asked before anything loads." : "Off: your page sets no cookies."} Leave a box empty to turn that one off. You're responsible for using these the way the law where your visitors live requires.
        </p>
        {dirty && (
          <div className="flex gap-2">
            <Button type="submit">Save</Button>
            <Button type="button" variant="ghost" onClick={() => (setPixel(saved.metaPixel), setGa(saved.ga4))}>
              Cancel
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}

export function AffiliatesScreen({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const saved = page.settings.affiliates;
  const [amazon, setAmazon] = useState(saved.amazon);
  const [bookshop, setBookshop] = useState(saved.bookshop);
  const dirty = amazon.trim() !== saved.amazon || bookshop.trim() !== saved.bookshop;
  const books = page.blocks.filter((b) => b.type === "book").length;
  return (
    <Card
      title="Affiliate tags"
      description="Earn a commission when someone buys a book through your book buttons. Your Amazon Associates tag goes on Amazon links and your Bookshop.org affiliate ID on Bookshop.org links. Other stores never get them."
    >
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void mutate(() => api.updateSettings({ amazonTag: amazon.trim(), bookshopId: bookshop.trim() }), "Affiliate tags saved");
        }}
      >
        <label className="grid gap-1 text-sm font-semibold">
          Amazon Associates tag
          <input className={inputClass} value={amazon} placeholder="yourname-20" maxLength={40} autoCapitalize="none" spellCheck={false} onChange={(e) => setAmazon(e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm font-semibold">
          Bookshop.org affiliate ID
          <input className={inputClass} value={bookshop} placeholder="12345" inputMode="numeric" maxLength={10} onChange={(e) => setBookshop(e.target.value.replace(/\D/g, ""))} />
        </label>
        <p className="text-sm text-neutral-500">
          {books ? `Used on your ${books === 1 ? "book button" : `${books} book buttons`}.` : "Add a book from Add → Book; its links will use these."} Leave a box empty to remove that tag.
        </p>
        {dirty && (
          <div className="flex gap-2">
            <Button type="submit">Save</Button>
            <Button type="button" variant="ghost" onClick={() => (setAmazon(saved.amazon), setBookshop(saved.bookshop))}>
              Cancel
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}
