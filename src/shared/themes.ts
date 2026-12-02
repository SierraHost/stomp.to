import { z } from "zod";
import { FONT_IDS } from "./fonts";

export const PRESET_IDS = [
  "clean", "midnight", "sunset", "ocean", "forest", "paper", "neon", "bubblegum",
  "linen", "monochrome", "stone", "electric", "poster", "cherry", "peach", "lavender",
  "mint", "sky", "noir", "aurora", "ember", "slate", "evergreen", "harvest",
] as const;

/** Themes grouped for the theme browser. */
export const THEME_CATEGORIES: { id: string; name: string; presets: (typeof PRESET_IDS)[number][] }[] = [
  { id: "minimal", name: "Minimal", presets: ["clean", "paper", "linen", "monochrome", "stone"] },
  { id: "bold", name: "Bold", presets: ["sunset", "ocean", "electric", "poster", "cherry"] },
  { id: "soft", name: "Soft", presets: ["bubblegum", "peach", "lavender", "mint", "sky"] },
  { id: "dark", name: "Dark", presets: ["midnight", "neon", "noir", "aurora", "ember", "slate"] },
  { id: "seasonal", name: "Nature and seasons", presets: ["forest", "evergreen", "harvest"] },
];
/** Every font a page can use (see fonts.ts). */
export const FONTS = FONT_IDS;
/** Button looks: solid, outlined, frosted glass, and a solid button with a hard offset shadow. */
export const BUTTON_STYLES = ["fill", "outline", "soft", "shadow"] as const;
export const BUTTON_SHAPES = ["square", "rounded", "pill"] as const;
/** The top of the page: a round photo (classic), the photo large on top (hero), or a wide cover photo with the photo over it (banner). */
export const HEADER_LAYOUTS = ["classic", "hero", "banner"] as const;
export const AVATAR_SHAPES = ["circle", "rounded", "arch"] as const;

const hex = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/)
  .transform((s) => s.toLowerCase());
const presetSchema = z.enum(PRESET_IDS);
const fontSchema = z.enum(FONTS);
const bgSchema = z
  .object({ kind: z.enum(["solid", "gradient"]), colors: z.array(hex).min(1).max(3) })
  .refine((b) => b.kind === "solid" || b.colors.length >= 2, "Gradients need at least two colors");
const buttonSchema = z.object({
  style: z.enum(BUTTON_STYLES),
  shape: z.enum(BUTTON_SHAPES),
  color: hex,
  text: hex,
});

/** A stored photo's width and height in pixels (read when it's uploaded; older uploads have none). */
export const imageSizeSchema = z.object({ w: z.number().int().min(1).max(65535), h: z.number().int().min(1).max(65535) });

const headerSchema = z.object({
  layout: z.enum(HEADER_LAYOUTS),
  shape: z.enum(AVATAR_SHAPES),
  /** R2 key of the banner's cover photo. */
  coverKey: z.string().max(200).optional(),
  /** R2 key of a logo shown instead of the name. */
  logoKey: z.string().max(200).optional(),
  /** The logo's size, so the page keeps its space while it loads. */
  logoSize: imageSizeSchema.optional(),
  /** R2 key of a short looping video that plays as the profile photo (the photo is its first frame). */
  videoKey: z.string().max(200).optional(),
});
export type ThemeHeader = z.infer<typeof headerSchema>;
export type ImageSize = z.infer<typeof imageSizeSchema>;
export const DEFAULT_HEADER: ThemeHeader = { layout: "classic", shape: "circle" };

/** Your own photo or short looping video behind the page, with blur, darkening and a focal point. */
const backdropSchema = z.object({
  kind: z.enum(["image", "video"]),
  /** The photo, or the video's still frame (shown first, and instead of the video for reduced motion). */
  imageKey: z.string().max(200),
  videoKey: z.string().max(200).optional(),
  blur: z.number().int().min(0).max(20),
  dim: z.number().int().min(0).max(80),
  focusX: z.number().int().min(0).max(100),
  focusY: z.number().int().min(0).max(100),
});
export type Backdrop = z.infer<typeof backdropSchema>;
export const BACKDROP_DEFAULTS = { blur: 0, dim: 25, focusX: 50, focusY: 50 } as const;

export const themeSchema = z.object({
  preset: presetSchema,
  bg: bgSchema,
  text: hex,
  button: buttonSchema,
  /** Body text and buttons. */
  font: fontSchema,
  /** The name and section headers; the body font when not set. */
  headingFont: fontSchema.optional(),
  /** Header layout and photo shape, and the uploaded cover and logo (set by uploads, not by theme changes). */
  header: headerSchema.optional(),
  /** A photo or video background over the colors (set by uploads; blur, dim and focus change with the theme). */
  backdrop: backdropSchema.optional(),
});

export type PresetId = (typeof PRESET_IDS)[number];
export type Theme = z.infer<typeof themeSchema>;
export type ThemePatch = {
  preset?: PresetId;
  bg?: Partial<Theme["bg"]>;
  text?: string;
  button?: Partial<Theme["button"]>;
  font?: Theme["font"];
  /** null goes back to the body font. */
  headingFont?: Theme["font"] | null;
  /** Layout and shape only; the cover and logo change through their uploads. */
  header?: { layout?: ThemeHeader["layout"]; shape?: ThemeHeader["shape"] };
  /** Blur, darkening and focal point of the photo or video background. */
  backdrop?: { blur?: number; dim?: number; focusX?: number; focusY?: number };
};

export const THEME_PRESETS: Record<PresetId, Theme> = {
  clean: {
    preset: "clean",
    bg: { kind: "solid", colors: ["#ffffff"] },
    text: "#111111",
    button: { style: "fill", shape: "rounded", color: "#111111", text: "#ffffff" },
    font: "sans",
  },
  midnight: {
    preset: "midnight",
    bg: { kind: "solid", colors: ["#0b0b10"] },
    text: "#f5f5f7",
    button: { style: "soft", shape: "rounded", color: "#24242e", text: "#f5f5f7" },
    font: "sans",
  },
  sunset: {
    preset: "sunset",
    bg: { kind: "gradient", colors: ["#ff7a59", "#ff3d77", "#7b2ff7"] },
    text: "#ffffff",
    button: { style: "fill", shape: "pill", color: "#ffffff", text: "#2a0a3a" },
    font: "rounded",
  },
  ocean: {
    preset: "ocean",
    bg: { kind: "gradient", colors: ["#0ea5e9", "#1e3a8a"] },
    text: "#ffffff",
    button: { style: "outline", shape: "pill", color: "#ffffff", text: "#ffffff" },
    font: "sans",
  },
  forest: {
    preset: "forest",
    bg: { kind: "solid", colors: ["#13281f"] },
    text: "#e8f3ea",
    button: { style: "fill", shape: "rounded", color: "#c8e6c9", text: "#13281f" },
    font: "serif",
  },
  paper: {
    preset: "paper",
    bg: { kind: "solid", colors: ["#f4efe6"] },
    text: "#2b2722",
    button: { style: "outline", shape: "square", color: "#2b2722", text: "#2b2722" },
    font: "serif",
  },
  neon: {
    preset: "neon",
    bg: { kind: "solid", colors: ["#000000"] },
    text: "#c6ff3d",
    button: { style: "outline", shape: "square", color: "#c6ff3d", text: "#c6ff3d" },
    font: "mono",
  },
  bubblegum: {
    preset: "bubblegum",
    bg: { kind: "gradient", colors: ["#ffd1ec", "#c7d2fe"] },
    text: "#3b0a45",
    button: { style: "fill", shape: "pill", color: "#ffffff", text: "#3b0a45" },
    font: "rounded",
  },
  linen: {
    preset: "linen",
    bg: { kind: "solid", colors: ["#f6f1ea"] },
    text: "#3a2f28",
    button: { style: "fill", shape: "rounded", color: "#3a2f28", text: "#f6f1ea" },
    font: "lora",
    headingFont: "playfair-display",
  },
  monochrome: {
    preset: "monochrome",
    bg: { kind: "solid", colors: ["#ffffff"] },
    text: "#000000",
    button: { style: "shadow", shape: "square", color: "#ffffff", text: "#000000" },
    font: "space-grotesk",
  },
  stone: {
    preset: "stone",
    bg: { kind: "solid", colors: ["#e7e5e4"] },
    text: "#292524",
    button: { style: "fill", shape: "pill", color: "#fafaf9", text: "#292524" },
    font: "dm-sans",
  },
  electric: {
    preset: "electric",
    bg: { kind: "gradient", colors: ["#2563eb", "#7c3aed"] },
    text: "#ffffff",
    button: { style: "fill", shape: "rounded", color: "#ffffff", text: "#1e1b4b" },
    font: "inter",
    headingFont: "archivo-black",
  },
  poster: {
    preset: "poster",
    bg: { kind: "solid", colors: ["#ffd60a"] },
    text: "#111111",
    button: { style: "shadow", shape: "rounded", color: "#ffffff", text: "#111111" },
    font: "space-grotesk",
    headingFont: "bebas-neue",
  },
  cherry: {
    preset: "cherry",
    bg: { kind: "solid", colors: ["#be123c"] },
    text: "#fff1f2",
    button: { style: "fill", shape: "pill", color: "#fff1f2", text: "#881337" },
    font: "poppins",
  },
  peach: {
    preset: "peach",
    bg: { kind: "gradient", colors: ["#ffe4d6", "#ffc6b3"] },
    text: "#5b2a1a",
    button: { style: "fill", shape: "pill", color: "#ffffff", text: "#5b2a1a" },
    font: "nunito",
  },
  lavender: {
    preset: "lavender",
    bg: { kind: "solid", colors: ["#ede9fe"] },
    text: "#3b0764",
    button: { style: "soft", shape: "rounded", color: "#ffffff", text: "#3b0764" },
    font: "quicksand",
    headingFont: "fraunces",
  },
  mint: {
    preset: "mint",
    bg: { kind: "solid", colors: ["#dcfce7"] },
    text: "#14532d",
    button: { style: "outline", shape: "pill", color: "#14532d", text: "#14532d" },
    font: "nunito",
  },
  sky: {
    preset: "sky",
    bg: { kind: "gradient", colors: ["#e0f2fe", "#bae6fd"] },
    text: "#0c4a6e",
    button: { style: "fill", shape: "rounded", color: "#ffffff", text: "#0c4a6e" },
    font: "dm-sans",
  },
  noir: {
    preset: "noir",
    bg: { kind: "solid", colors: ["#0a0a0a"] },
    text: "#f5f0e6",
    button: { style: "outline", shape: "square", color: "#d4af37", text: "#f5f0e6" },
    font: "lora",
    headingFont: "dm-serif-display",
  },
  aurora: {
    preset: "aurora",
    bg: { kind: "gradient", colors: ["#0f172a", "#134e4a", "#4c1d95"] },
    text: "#ecfeff",
    button: { style: "soft", shape: "pill", color: "#1e293b", text: "#ecfeff" },
    font: "inter",
  },
  ember: {
    preset: "ember",
    bg: { kind: "gradient", colors: ["#1c0a00", "#7c2d12"] },
    text: "#fff7ed",
    button: { style: "fill", shape: "rounded", color: "#fb923c", text: "#1c0a00" },
    font: "montserrat",
  },
  slate: {
    preset: "slate",
    bg: { kind: "solid", colors: ["#1e293b"] },
    text: "#f1f5f9",
    button: { style: "fill", shape: "rounded", color: "#334155", text: "#f1f5f9" },
    font: "jetbrains-mono",
  },
  evergreen: {
    preset: "evergreen",
    bg: { kind: "gradient", colors: ["#052e16", "#14532d"] },
    text: "#f0fdf4",
    button: { style: "fill", shape: "pill", color: "#f0fdf4", text: "#052e16" },
    font: "hepta-slab",
  },
  harvest: {
    preset: "harvest",
    bg: { kind: "solid", colors: ["#fdf2e3"] },
    text: "#7c2d12",
    button: { style: "fill", shape: "rounded", color: "#c2410c", text: "#fff7ed" },
    font: "fraunces",
    headingFont: "caveat",
  },
};

function pick<T>(schema: z.ZodType<T>, value: unknown, fallback: T): T {
  const r = schema.safeParse(value);
  return r.success ? r.data : fallback;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function headingOf(base: Theme, patch: Record<string, unknown>): { headingFont?: Theme["font"] } {
  if (patch.headingFont === null) return {};
  const heading = pick(fontSchema.optional(), patch.headingFont, base.headingFont);
  return heading ? { headingFont: heading } : {};
}

/** Layout and shape come from the patch; the cover and logo keys always stay as they were. */
function headerOf(base: Theme, patch: Record<string, unknown>): { header?: ThemeHeader } {
  const h = isObject(patch.header) ? patch.header : {};
  const current = base.header ?? DEFAULT_HEADER;
  const next: ThemeHeader = {
    layout: pick(headerSchema.shape.layout, h.layout, current.layout),
    shape: pick(headerSchema.shape.shape, h.shape, current.shape),
    ...(current.coverKey && { coverKey: current.coverKey }),
    ...(current.logoKey && { logoKey: current.logoKey }),
    ...(current.logoKey && current.logoSize && { logoSize: current.logoSize }),
    ...(current.videoKey && { videoKey: current.videoKey }),
  };
  const isDefault = next.layout === "classic" && next.shape === "circle" && !next.coverKey && !next.logoKey && !next.videoKey;
  return isDefault ? {} : { header: next };
}

/** Blur, dim and focus come from the patch; the files never do. */
function backdropOf(base: Theme, patch: Record<string, unknown>): { backdrop?: Backdrop } {
  if (!base.backdrop) return {};
  const p = isObject(patch.backdrop) ? patch.backdrop : {};
  const b = base.backdrop;
  return {
    backdrop: {
      ...b,
      blur: pick(backdropSchema.shape.blur, p.blur, b.blur),
      dim: pick(backdropSchema.shape.dim, p.dim, b.dim),
      focusX: pick(backdropSchema.shape.focusX, p.focusX, b.focusX),
      focusY: pick(backdropSchema.shape.focusY, p.focusY, b.focusY),
    },
  };
}

/** Sets or removes the photo or video background, keeping blur, dim and focus when replacing it. */
export function withBackdrop(theme: Theme, files: { kind: Backdrop["kind"]; imageKey: string; videoKey?: string } | null): Theme {
  const { backdrop: old, ...rest } = theme;
  if (!files) return rest;
  const keep = old ? { blur: old.blur, dim: old.dim, focusX: old.focusX, focusY: old.focusY } : BACKDROP_DEFAULTS;
  return { ...rest, backdrop: { ...keep, ...files } };
}

/** The font for the name and section headers. */
export const headingFont = (t: Theme): Theme["font"] => t.headingFont ?? t.font;

/** Applies a partial theme field by field; any invalid field keeps the base value. */
export function mergeTheme(base: Theme, patch: unknown): Theme {
  if (!isObject(patch)) return base;
  const button = isObject(patch.button) ? patch.button : {};
  return {
    preset: pick(presetSchema, patch.preset, base.preset),
    bg: isObject(patch.bg) ? pick(bgSchema, { ...base.bg, ...patch.bg }, base.bg) : base.bg,
    text: pick(hex, patch.text, base.text),
    button: {
      style: pick(buttonSchema.shape.style, button.style, base.button.style),
      shape: pick(buttonSchema.shape.shape, button.shape, base.button.shape),
      color: pick(hex, button.color, base.button.color),
      text: pick(hex, button.text, base.button.text),
    },
    font: pick(fontSchema, patch.font, base.font),
    ...headingOf(base, patch),
    ...headerOf(base, patch),
    ...backdropOf(base, patch),
  };
}

/** Reads a stored theme; anything unusable falls back to a preset, then to "clean". */
export function resolveTheme(input: unknown): Theme {
  const full = themeSchema.safeParse(input);
  if (full.success) return full.data;
  if (isObject(input)) {
    const preset = presetSchema.safeParse(input.preset);
    if (preset.success) return mergeTheme(THEME_PRESETS[preset.data], input);
  }
  return THEME_PRESETS.clean;
}

/** Applies an editor/AI theme change: switching preset starts from that preset, then overrides apply. */
export function applyThemePatch(current: Theme, patch: unknown): Theme {
  const preset = isObject(patch) ? presetSchema.safeParse(patch.preset) : null;
  // A new preset changes colors, fonts and buttons; the header (layout, cover, logo) stays.
  const base =
    preset?.success && preset.data !== current.preset
      ? { ...THEME_PRESETS[preset.data], ...(current.header && { header: current.header }), ...(current.backdrop && { backdrop: current.backdrop }) }
      : current;
  return mergeTheme(base, patch);
}

/**
 * Sets the uploaded cover or logo key (null removes it), keeping the rest of the header. A logo also takes its size
 * when known; a new logo without one (or no logo) drops the old size.
 */
export function withHeaderImage(theme: Theme, field: "coverKey" | "logoKey" | "videoKey", key: string | null, size?: ImageSize | null): Theme {
  const header: ThemeHeader = { ...(theme.header ?? DEFAULT_HEADER) };
  if (key) header[field] = key;
  else delete header[field];
  if (field === "logoKey") {
    if (key && size) header.logoSize = { w: size.w, h: size.h };
    else delete header.logoSize;
  }
  return { ...theme, header };
}
