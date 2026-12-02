import { type CSSProperties, type ReactNode, useRef, useState } from "react";
import { canBeBody, FONT_CATEGORIES, FONT_LIST } from "../../shared/fonts";
import { BUTTON_SHAPES, BUTTON_STYLES, PRESET_IDS, THEME_CATEGORIES, THEME_PRESETS, type Theme, type ThemePatch } from "../../shared/themes";
import { background, BUTTON_RADIUS, buttonLook, FONT_STACKS } from "../../worker/render/css";
import { api, type Mutate, type PageView } from "../api";
import { fitImage, PHOTO_ACCEPT, photoForUpload } from "../image";
import { prepareVideo } from "../video";
import { Card, cx, Segmented, Toggle, useToast } from "./ui";

const PRESET_LABELS = Object.fromEntries(PRESET_IDS.map((id) => [id, id[0]!.toUpperCase() + id.slice(1)])) as Record<(typeof PRESET_IDS)[number], string>;
const STYLE_LABELS: Record<Theme["button"]["style"], string> = { fill: "Filled", outline: "Outline", soft: "Glass", shadow: "Shadow" };
const SHAPE_LABELS: Record<Theme["button"]["shape"], string> = { square: "Square", rounded: "Rounded", pill: "Pill" };
const FONT_LABELS = Object.fromEntries(FONT_LIST.map((f) => [f.id, f.name])) as Record<Theme["font"], string>;

/** A button drawn exactly as the public page draws it, for previews. */
function SampleButton({ button, font, children, className }: { button: Theme["button"]; font?: Theme["font"]; children?: ReactNode; className?: string }) {
  const look = buttonLook(button);
  const style: CSSProperties = {
    background: look.background,
    border: look.border,
    boxShadow: look.boxShadow,
    borderRadius: BUTTON_RADIUS[button.shape],
    color: button.text,
    backdropFilter: look.blur ? "blur(8px)" : undefined,
    fontFamily: font ? FONT_STACKS[font] : undefined,
  };
  return (
    <div className={cx("grid place-items-center truncate px-2 text-xs font-semibold", className)} style={style}>
      {children}
    </div>
  );
}

const LAYOUT_TILES = [
  ["classic", "Classic", "Your photo over your name"],
  ["hero", "Hero", "Your photo, big, on top"],
  ["banner", "Banner", "A wide cover photo"],
] as const;
const SHAPE_TILES = [
  ["circle", "Circle", "50%"],
  ["rounded", "Rounded", "28%"],
  ["arch", "Arch", "999px 999px 8px 8px"],
] as const;

function ImageField({ label, hint, url, onUpload, onRemove, wide }: { label: string; hint: string; url: string | null; onUpload: (f: File) => Promise<void>; onRemove: () => void; wide?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-3">
      <button type="button" onClick={() => ref.current?.click()} aria-label={`Upload ${label.toLowerCase()}`} className={cx("grid shrink-0 place-items-center overflow-hidden rounded-xl bg-neutral-100 text-xs font-semibold text-neutral-400 ring-1 ring-black/10", wide ? "aspect-[3/1] w-32" : "size-16")}>
        {busy ? "Uploading…" : url ? <img src={url} alt="" className={cx("size-full", wide ? "object-cover" : "object-contain p-1")} /> : "+"}
      </button>
      <div className="min-w-0 text-sm">
        <div className="font-semibold">{label}</div>
        <div className="text-neutral-500">{hint}</div>
        <div className="mt-1 flex gap-1">
          <button type="button" className="h-8 rounded-full bg-neutral-100 px-3 text-sm font-semibold hover:bg-neutral-200" onClick={() => ref.current?.click()}>
            {url ? "Replace" : "Upload"}
          </button>
          {url && (
            <button type="button" className="h-8 rounded-full px-3 text-sm font-semibold text-red-600 hover:bg-red-50" onClick={onRemove}>
              Remove
            </button>
          )}
        </div>
      </div>
      <input
        ref={ref}
        type="file"
        accept={PHOTO_ACCEPT}
        className="hidden"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          setBusy(true);
          await onUpload(file);
          setBusy(false);
        }}
      />
    </div>
  );
}

function UiIconLite() {
  return (
    <svg className="size-6 text-neutral-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 5h16v14H4Z M4 16l5-5 4 4 3-3 4 4 M15.5 8.5h.01" />
    </svg>
  );
}

/**
 * Your own photo or a short looping video behind the page: upload, then blur, darken (so text stays
 * readable) and pick the part of the picture that matters (tap it).
 */
function BackdropControls({ theme, mutate, set }: { theme: Theme; mutate: Mutate; set: (patch: ThemePatch) => void }) {
  const d = theme.backdrop;
  const toast = useToast();
  const photoRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  /** While a picked video is being shrunk on this device: how far along (0 to 1). */
  const [shrinking, setShrinking] = useState<number | null>(null);
  const [local, setLocal] = useState(d ? { blur: d.blur, dim: d.dim } : null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const tune = (next: { blur: number; dim: number }) => {
    setLocal(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => set({ backdrop: next }), 300);
  };
  const uploadPhoto = async (file: File) => {
    setBusy(true);
    await mutate(async () => api.uploadBackdrop(await photoForUpload(file, (p) => fitImage(p, 1600))), "Background photo added");
    setBusy(false);
  };
  // Any video works: it's shrunk here first to a small, muted clip of its first 15 seconds.
  const uploadVideo = async (file: File) => {
    setBusy(true);
    setShrinking(0);
    try {
      const { video, frame } = await prepareVideo(file, "background", setShrinking);
      setShrinking(null);
      await mutate(() => api.uploadBackdrop(frame, video), "Background video added");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Couldn't read that video.", "error");
    }
    setShrinking(null);
    setBusy(false);
  };
  return (
    <div className="mt-4 grid gap-4 rounded-2xl bg-neutral-50 p-4 ring-1 ring-black/5">
      {d ? (
        <>
          <button
            type="button"
            aria-label="Tap the part of the picture that matters most"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              set({ backdrop: { focusX: Math.round(((e.clientX - r.left) / r.width) * 100), focusY: Math.round(((e.clientY - r.top) / r.height) * 100) } });
            }}
            className="relative aspect-[9/12] w-40 overflow-hidden rounded-xl ring-1 ring-black/10"
          >
            <img src={`/media/${d.imageKey}`} alt="" className="size-full object-cover" style={{ objectPosition: `${d.focusX}% ${d.focusY}%`, filter: local?.blur ? `blur(${local.blur / 2}px)` : undefined }} />
            <span className="absolute inset-0" style={{ background: `rgb(0 0 0 / ${(local?.dim ?? d.dim) / 100})` }} />
            <span className="absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white ring-2 ring-neutral-950" style={{ left: `${d.focusX}%`, top: `${d.focusY}%` }} />
            {d.kind === "video" && <span className="absolute bottom-1.5 left-1.5 rounded-full bg-black/60 px-2 py-0.5 text-[11px] font-semibold text-white">Video</span>}
          </button>
          <p className="-mt-2 text-xs text-neutral-500">Tap the picture to choose the part that stays in view.</p>
          <label className="grid gap-1 text-xs font-semibold text-neutral-600">
            Blur
            <input type="range" min={0} max={20} value={local?.blur ?? d.blur} onChange={(e) => tune({ blur: Number(e.target.value), dim: local?.dim ?? d.dim })} />
          </label>
          <label className="grid gap-1 text-xs font-semibold text-neutral-600">
            Darken, so text stays readable
            <input type="range" min={0} max={80} value={local?.dim ?? d.dim} onChange={(e) => tune({ dim: Number(e.target.value), blur: local?.blur ?? d.blur })} />
          </label>
        </>
      ) : (
        <p className="text-sm text-neutral-600">A photo, or a muted video that loops. Pick any video: we shrink it on your device and use its first 15 seconds. Visitors who turn off motion see its first frame.</p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} className="h-10 rounded-full bg-neutral-950 px-4 text-sm font-semibold text-white disabled:opacity-50" onClick={() => photoRef.current?.click()}>
          {busy && shrinking === null ? "Uploading…" : d?.kind === "image" ? "Replace photo" : "Upload a photo"}
        </button>
        <button type="button" disabled={busy} className="h-10 rounded-full bg-white px-4 text-sm font-semibold ring-1 ring-black/10 disabled:opacity-50" onClick={() => videoRef.current?.click()}>
          {shrinking !== null ? `Shrinking ${Math.round(shrinking * 100)}%` : d?.kind === "video" ? "Replace video" : "Upload a video"}
        </button>
        {d && (
          <button type="button" className="h-10 rounded-full px-4 text-sm font-semibold text-red-600 hover:bg-red-50" onClick={() => void mutate(api.removeBackdrop, "Background removed")}>
            Remove
          </button>
        )}
      </div>
      <input ref={photoRef} type="file" accept={PHOTO_ACCEPT} className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void uploadPhoto(f); }} />
      <input ref={videoRef} type="file" accept="video/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void uploadVideo(f); }} />
    </div>
  );
}

/** Header layout, photo shape, the banner's cover photo, and a logo instead of the name. */
function HeaderPicker({ page, mutate, set }: { page: PageView; mutate: Mutate; set: (patch: ThemePatch) => void }) {
  const h = page.theme.header ?? { layout: "classic" as const, shape: "circle" as const };
  const media = (key?: string) => (key ? `/media/${key}` : null);
  return (
    <div className="grid gap-4">
      <div className="grid grid-cols-3 gap-2">
        {LAYOUT_TILES.map(([id, label, hint]) => (
          <Tile key={id} label={label} selected={h.layout === id} onClick={() => set({ header: { layout: id } })}>
            <span className="flex h-full w-full flex-col items-center justify-center gap-1 px-2" title={hint}>
              {id === "hero" ? <span className="h-6 w-full rounded-md bg-neutral-300" /> : id === "banner" ? <span className="relative h-4 w-full rounded-md bg-neutral-300"><span className="absolute -bottom-2 left-1/2 size-3.5 -translate-x-1/2 rounded-full bg-neutral-500 ring-2 ring-white" /></span> : <span className="size-5 rounded-full bg-neutral-400" />}
              <span className="mt-1 h-1.5 w-2/3 rounded-full bg-neutral-300" />
            </span>
          </Tile>
        ))}
      </div>
      {h.layout === "hero" && !page.avatarUrl && <p className="text-sm text-amber-800">Add a profile photo for the Hero layout. Until then your page shows Classic.</p>}
      {h.layout === "banner" && (
        <ImageField
          label="Cover photo"
          hint={h.coverKey ? "Shown wide across the top." : "A wide photo, at least 1200 pixels across. Until you add one, your page shows Classic."}
          url={media(h.coverKey)}
          wide
          onUpload={async (f) => void (await mutate(async () => api.uploadHeaderImage("cover", await photoForUpload(f, (p) => fitImage(p, 1600))), "Cover photo added"))}
          onRemove={() => void mutate(() => api.removeHeaderImage("cover"), "Cover photo removed")}
        />
      )}
      {h.layout !== "hero" && (
        <div>
          <div className="text-xs font-semibold text-neutral-500">Photo shape</div>
          <div className="mt-1.5 grid grid-cols-3 gap-2">
            {SHAPE_TILES.map(([id, label, radius]) => (
              <Tile key={id} label={label} selected={h.shape === id} onClick={() => set({ header: { shape: id } })}>
                <span className="size-8 bg-neutral-400" style={{ borderRadius: radius }} />
              </Tile>
            ))}
          </div>
        </div>
      )}
      <ImageField
        label="Logo instead of your name"
        hint={h.logoKey ? "Shown in place of your name. Your name stays in search results." : "A PNG with a transparent background looks best."}
        url={media(h.logoKey)}
        onUpload={async (f) => void (await mutate(async () => api.uploadHeaderImage("logo", await photoForUpload(f, (p) => fitImage(p, 800, "transparent"))), "Logo added"))}
        onRemove={() => void mutate(() => api.removeHeaderImage("logo"), "Logo removed: your name is back")}
      />
    </div>
  );
}

/** A theme as a tiny version of your own page: your initial and name in its heading font, and two buttons. */
function ThemeCard({ theme, name }: { theme: Theme; name: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1.5 px-2.5 py-3" style={{ background: background(theme), color: theme.text, fontFamily: FONT_STACKS[theme.font] }}>
      <div className="grid size-7 place-items-center rounded-full text-xs font-bold" style={{ background: theme.button.color, color: readable(theme.button) }}>
        {name.slice(0, 1).toUpperCase()}
      </div>
      <div className="w-full truncate text-center text-[13px] font-bold leading-tight" style={{ fontFamily: FONT_STACKS[theme.headingFont ?? theme.font] }}>
        {name}
      </div>
      <SampleButton button={theme.button} font={theme.font} className="h-5 w-full text-[9px]">
        Your link
      </SampleButton>
      <SampleButton button={theme.button} className="h-5 w-full" />
    </div>
  );
}

const readable = (b: Theme["button"]) => (b.style === "outline" ? b.color : b.text);

/** Every theme, by category. Phones swipe through each row; computers see a grid. */
function ThemeBrowser({ page, current, pick }: { page: PageView; current: Theme["preset"]; pick: (id: Theme["preset"]) => void }) {
  const [category, setCategory] = useState("all");
  const name = page.displayName || page.handle;
  const ids = category === "all" ? PRESET_IDS : (THEME_CATEGORIES.find((c) => c.id === category)?.presets ?? []);
  return (
    <div className="grid grid-cols-1 gap-3">
      <div className="-mx-5 flex gap-1.5 overflow-x-auto px-5 [scrollbar-width:none] sm:-mx-6 sm:px-6">
        {[{ id: "all", name: "All" }, ...THEME_CATEGORIES].map((c) => (
          <button
            key={c.id}
            type="button"
            aria-pressed={category === c.id}
            onClick={() => setCategory(c.id)}
            className={cx("h-9 shrink-0 rounded-full px-3.5 text-sm font-semibold", category === c.id ? "bg-neutral-950 text-white" : "bg-neutral-100 text-neutral-700 hover:bg-neutral-200")}
          >
            {c.name}
          </button>
        ))}
      </div>
      <div className="-mx-5 flex snap-x snap-mandatory gap-2.5 overflow-x-auto px-5 pb-1 [scrollbar-width:none] sm:mx-0 sm:grid sm:snap-none sm:grid-cols-4 sm:overflow-visible sm:px-0 lg:grid-cols-6">
        {ids.map((id) => (
          <button key={id} type="button" onClick={() => pick(id)} className="group w-32 shrink-0 snap-start text-left sm:w-auto" aria-pressed={current === id}>
            <div className={cx("aspect-[3/4] overflow-hidden rounded-2xl ring-2 transition", current === id ? "ring-neutral-950 ring-offset-2" : "ring-black/5 group-hover:ring-black/20")}>
              <ThemeCard theme={THEME_PRESETS[id]} name={name} />
            </div>
            <div className="mt-1.5 text-center text-xs font-semibold text-neutral-600">{PRESET_LABELS[id]}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

/** What the page looks like with the current choices. On phones it stays in view while you change things. */
function LivePreview({ page, theme }: { page: PageView; theme: Theme }) {
  const name = page.displayName || page.handle;
  return (
    <div className="overflow-hidden rounded-2xl shadow-[0_8px_30px_rgb(0_0_0/.12)] ring-1 ring-black/10 lg:hidden" aria-hidden>
      <div className="flex items-center gap-3 px-4 py-3.5" style={{ background: background(theme), color: theme.text, fontFamily: FONT_STACKS[theme.font] }}>
        {page.avatarUrl ? (
          <img src={page.avatarUrl} alt="" className="size-10 shrink-0 rounded-full object-cover" />
        ) : (
          <div className="grid size-10 shrink-0 place-items-center rounded-full text-sm font-bold" style={{ background: theme.button.color, color: theme.button.text }}>
            {name.slice(0, 1).toUpperCase()}
          </div>
        )}
        <div className="grid min-w-0 flex-1 gap-1.5">
          <div className="truncate text-sm font-bold">{name}</div>
          <SampleButton button={theme.button} font={theme.font} className="h-8">
            Your link
          </SampleButton>
        </div>
      </div>
    </div>
  );
}

const JUMPS = [
  ["theme", "Theme"],
  ["header", "Header"],
  ["background", "Background"],
  ["buttons", "Buttons"],
  ["fonts", "Fonts"],
  ["colors", "Colors"],
  ["extras", "Extras"],
] as const;

function Section({ id, title, hint, children }: { id: (typeof JUMPS)[number][0]; title: string; hint?: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-56 border-t border-black/5 pt-5 first-of-type:border-t-0 first-of-type:pt-0 lg:scroll-mt-36">
      <h3 className="text-sm font-bold">{title}</h3>
      {hint && <p className="mt-0.5 text-xs text-neutral-500">{hint}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** A choice shown as what it looks like, with its name underneath. */
function Tile({ selected, label, onClick, children, preview }: { selected: boolean; label: string; onClick: () => void; children: ReactNode; preview?: CSSProperties }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={selected} className="group min-w-0 text-center">
      <div
        className={cx("grid h-14 place-items-center overflow-hidden rounded-xl px-2 ring-2 transition", selected ? "ring-neutral-950 ring-offset-2" : "ring-black/5 group-hover:ring-black/20")}
        style={preview}
      >
        {children}
      </div>
      <div className={cx("mt-1.5 truncate text-xs font-semibold", selected ? "text-neutral-950" : "text-neutral-500")}>{label}</div>
    </button>
  );
}

/**
 * A color you tap to change: a swatch showing where the color is used (the native picker sits on top of it)
 * and its hex code. Without `surface`, the swatch is the color itself.
 */
function ColorSwatch({ label, value, onChange, surface, children }: { label: string; value: string; onChange: (v: string) => void; surface?: CSSProperties; children?: ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="block truncate text-xs font-semibold text-neutral-600">{label}</span>
      <span className="relative mt-1 grid h-11 place-items-center overflow-hidden rounded-xl ring-1 ring-black/10" style={surface ?? { background: value }}>
        {children}
        <input type="color" value={value} onChange={(e) => onChange(e.target.value)} className="absolute inset-0 size-full cursor-pointer opacity-0" aria-label={label} />
      </span>
      <span className="mt-1 block font-mono text-[11px] uppercase text-neutral-400">{value}</span>
    </label>
  );
}

/** Fonts grouped by style. Each tile shows "Aa" and your name in that font. */
function FontPicker({ theme, name, set }: { theme: Theme; name: string; set: (patch: ThemePatch) => void }) {
  const [target, setTarget] = useState<"heading" | "body">("heading");
  const current = target === "heading" ? (theme.headingFont ?? theme.font) : theme.font;
  const pick = (font: Theme["font"]) => set(target === "heading" ? { headingFont: font === theme.font ? null : font } : { font });
  return (
    <div className="grid gap-4">
      <Segmented
        label="Which text"
        value={target}
        onChange={setTarget}
        options={[
          { value: "heading", label: "Name and headers" },
          { value: "body", label: "Links and text" },
        ]}
      />
      {FONT_CATEGORIES.map((cat) => {
        const fonts = FONT_LIST.filter((f) => f.category === cat.id && (target === "heading" || canBeBody(f.id)));
        if (!fonts.length) return null;
        return (
          <div key={cat.id}>
            <div className="mb-1.5 text-xs font-semibold text-neutral-500">{cat.name}</div>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
              {fonts.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={current === f.id}
                  onClick={() => pick(f.id)}
                  className={cx("min-w-0 rounded-xl px-2 py-2.5 text-left ring-2 transition", current === f.id ? "ring-neutral-950 ring-offset-2" : "ring-black/5 hover:ring-black/20")}
                >
                  <span className="block text-2xl leading-none text-neutral-900" style={{ fontFamily: f.stack }}>
                    Aa
                  </span>
                  <span className="mt-1 block truncate text-sm text-neutral-800" style={{ fontFamily: f.stack }}>
                    {name}
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] font-semibold text-neutral-500">{FONT_LABELS[f.id]}</span>
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function AppearanceCard({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const t = page.theme;
  const set = (patch: ThemePatch) => void mutate(() => api.setTheme(patch));
  // Color pickers fire continuously while dragging; only send the last value.
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const debounced = (patch: ThemePatch) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => set(patch), 350);
  };
  const setBg = (colors: string[]) => debounced({ bg: { kind: t.bg.kind, colors } });
  const [showBackdrop, setShowBackdrop] = useState(false);
  const dropBackdrop = () => {
    setShowBackdrop(false);
    if (t.backdrop) void mutate(api.removeBackdrop);
  };
  const pageBg = { background: background(t) };

  return (
    <Card>
      <div className="sticky top-14 z-10 -mx-5 -mt-5 mb-4 rounded-t-3xl bg-white/95 px-5 pb-3 pt-4 backdrop-blur sm:-mx-6 sm:-mt-6 sm:px-6 lg:top-16">
        <LivePreview page={page} theme={t} />
        <nav aria-label="Design sections" className="-mx-5 mt-3 flex gap-1.5 overflow-x-auto px-5 [scrollbar-width:none] sm:-mx-6 sm:px-6 lg:mt-0">
          {JUMPS.map(([id, label]) => (
            <a
              key={id}
              href={`#${id}`}
              onClick={(e) => {
                e.preventDefault();
                document.getElementById(id)?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
              }}
              className="inline-flex h-9 shrink-0 items-center rounded-full bg-neutral-100 px-3.5 text-sm font-semibold text-neutral-700 hover:bg-neutral-200 hover:text-neutral-950"
            >
              {label}
            </a>
          ))}
        </nav>
      </div>
      <div className="grid grid-cols-1 gap-5">
        <Section id="theme" title="Theme" hint={`${PRESET_IDS.length} themes, each shown with your name. Pick one, then change anything below.`}>
          <ThemeBrowser page={page} current={t.preset} pick={(preset) => set({ preset })} />
        </Section>

        <Section id="header" title="Header" hint="How the top of your page looks: your photo, a big photo, or a cover photo. A logo can replace your name.">
          <HeaderPicker page={page} mutate={mutate} set={set} />
        </Section>

        <Section id="background" title="Background">
          <div className="grid grid-cols-3 gap-2">
            <Tile label="Solid color" selected={!t.backdrop && t.bg.kind === "solid"} onClick={() => { dropBackdrop(); set({ bg: { kind: "solid", colors: [t.bg.colors[0] ?? "#ffffff"] } }); }} preview={{ background: t.bg.colors[0] ?? "#ffffff" }}>
              <span />
            </Tile>
            <Tile
              label="Gradient"
              selected={!t.backdrop && t.bg.kind === "gradient"}
              onClick={() => { dropBackdrop(); set({ bg: { kind: "gradient", colors: [t.bg.colors[0] ?? "#ffffff", t.bg.colors[1] ?? t.button.color] } }); }}
              preview={{ background: `linear-gradient(160deg, ${t.bg.colors[0] ?? "#ffffff"}, ${t.bg.colors[1] ?? t.button.color})` }}
            >
              <span />
            </Tile>
            <Tile label="Photo or video" selected={!!t.backdrop} onClick={() => setShowBackdrop(true)} preview={t.backdrop ? { background: background(t) } : undefined}>
              {!t.backdrop && <UiIconLite />}
            </Tile>
          </div>
          {(t.backdrop || showBackdrop) && <BackdropControls theme={t} mutate={mutate} set={set} />}
          <div className="mt-4 grid grid-cols-3 gap-3">
            {t.bg.colors.map((c, i) => (
              <ColorSwatch
                key={i}
                label={t.bg.kind === "solid" ? "Background" : i === 0 ? "Top" : i === t.bg.colors.length - 1 ? "Bottom" : "Middle"}
                value={c}
                onChange={(v) => setBg(t.bg.colors.map((x, j) => (j === i ? v : x)))}
              />
            ))}
          </div>
        </Section>

        <Section id="buttons" title="Buttons">
          <div className="text-xs font-semibold text-neutral-500">Style</div>
          <div className="mt-1.5 grid grid-cols-4 gap-2">
            {BUTTON_STYLES.map((style) => (
              <Tile key={style} label={STYLE_LABELS[style]} selected={t.button.style === style} onClick={() => set({ button: { style } })} preview={pageBg}>
                <SampleButton button={{ ...t.button, style }} className="h-6 w-full" />
              </Tile>
            ))}
          </div>
          <div className="mt-4 text-xs font-semibold text-neutral-500">Corners</div>
          <div className="mt-1.5 grid grid-cols-3 gap-2">
            {BUTTON_SHAPES.map((shape) => (
              <Tile key={shape} label={SHAPE_LABELS[shape]} selected={t.button.shape === shape} onClick={() => set({ button: { shape } })} preview={pageBg}>
                <SampleButton button={{ ...t.button, shape }} className="h-6 w-full" />
              </Tile>
            ))}
          </div>
        </Section>

        <Section id="fonts" title="Fonts" hint="One for your name and section headers, one for everything else.">
          <FontPicker theme={t} name={page.displayName || page.handle} set={set} />
        </Section>

        <Section id="colors" title="Colors">
          <div className="grid grid-cols-3 gap-3">
            <ColorSwatch label="Text" value={t.text} onChange={(v) => debounced({ text: v })} surface={pageBg}>
              <span className="text-lg font-bold" style={{ color: t.text, fontFamily: FONT_STACKS[t.font] }}>
                Aa
              </span>
            </ColorSwatch>
            <ColorSwatch label="Buttons" value={t.button.color} onChange={(v) => debounced({ button: { color: v } })} surface={pageBg}>
              <span
                className="h-5 w-3/4 rounded-full"
                style={t.button.style === "outline" ? { border: `2px solid ${t.button.color}` } : { background: t.button.color, boxShadow: "0 0 0 1px rgb(0 0 0 / .12)" }}
              />
            </ColorSwatch>
            <ColorSwatch label="Button text" value={t.button.text} onChange={(v) => debounced({ button: { text: v } })} surface={t.button.style === "outline" ? pageBg : { background: t.button.color }}>
              <span className="text-lg font-bold" style={{ color: t.button.text, fontFamily: FONT_STACKS[t.font] }}>
                Aa
              </span>
            </ColorSwatch>
          </div>
        </Section>

        <Section id="extras" title="Extras">
          <div className="grid gap-2">
            <div className="flex items-center justify-between gap-4 rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
              <div>
                <div className="text-sm font-semibold">Show "Made with stomp.to"</div>
                <div className="text-xs text-neutral-500">The small stomp.to icon by Share and the badge at the bottom. Free to turn off. Leaving it on helps us grow.</div>
              </div>
              <Toggle checked={page.showBadge} label="Show stomp.to badge" onChange={(show) => void mutate(() => api.setBadge(show))} />
            </div>
          </div>
        </Section>
      </div>
    </Card>
  );
}
