/**
 * Fonts for pages. Four use the visitor's system fonts; the rest are open-licensed (SIL OFL) web fonts
 * we serve ourselves from /fonts (copied from the Fontsource packages by scripts/fonts/copy-fonts.mjs),
 * so pages never call Google Fonts.
 */
export const FONT_IDS = [
  "sans",
  "serif",
  "rounded",
  "mono",
  "inter",
  "dm-sans",
  "space-grotesk",
  "poppins",
  "montserrat",
  "playfair-display",
  "lora",
  "fraunces",
  "dm-serif-display",
  "hepta-slab",
  "nunito",
  "quicksand",
  "caveat",
  "pacifico",
  "jetbrains-mono",
  "space-mono",
  "bebas-neue",
  "archivo-black",
] as const;
export type FontId = (typeof FONT_IDS)[number];

export type FontCategory = "sans" | "serif" | "rounded" | "script" | "mono" | "display";
export const FONT_CATEGORIES: { id: FontCategory; name: string }[] = [
  { id: "sans", name: "Clean" },
  { id: "serif", name: "Classic" },
  { id: "rounded", name: "Friendly" },
  { id: "script", name: "Handwritten" },
  { id: "display", name: "Bold display" },
  { id: "mono", name: "Typewriter" },
];

export type FontInfo = {
  id: FontId;
  name: string;
  category: FontCategory;
  /** The family name in @font-face, for web fonts. System fonts have none. */
  family?: string;
  /** Weights we serve. Fonts with only 400 are for headings: body text needs a bold for buttons. */
  weights: (400 | 700)[];
  stack: string;
};

const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const SERIF = 'ui-serif, "New York", "Iowan Old Style", Georgia, "Times New Roman", serif';
const MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
const ROUNDED = 'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", system-ui, sans-serif';

const web = (id: FontId, name: string, category: FontCategory, fallback: string, weights: (400 | 700)[] = [400, 700]): FontInfo => ({
  id,
  name,
  category,
  family: name,
  weights,
  stack: `"${name}", ${fallback}`,
});

export const FONT_LIST: FontInfo[] = [
  { id: "sans", name: "System sans", category: "sans", weights: [400, 700], stack: SANS },
  { id: "serif", name: "System serif", category: "serif", weights: [400, 700], stack: SERIF },
  { id: "rounded", name: "System rounded", category: "rounded", weights: [400, 700], stack: ROUNDED },
  { id: "mono", name: "System mono", category: "mono", weights: [400, 700], stack: MONO },
  web("inter", "Inter", "sans", SANS),
  web("dm-sans", "DM Sans", "sans", SANS),
  web("space-grotesk", "Space Grotesk", "sans", SANS),
  web("poppins", "Poppins", "sans", SANS),
  web("montserrat", "Montserrat", "sans", SANS),
  web("playfair-display", "Playfair Display", "serif", SERIF),
  web("lora", "Lora", "serif", SERIF),
  web("fraunces", "Fraunces", "serif", SERIF),
  web("dm-serif-display", "DM Serif Display", "serif", SERIF, [400]),
  web("hepta-slab", "Hepta Slab", "serif", SERIF),
  web("nunito", "Nunito", "rounded", ROUNDED),
  web("quicksand", "Quicksand", "rounded", ROUNDED),
  web("caveat", "Caveat", "script", "cursive"),
  web("pacifico", "Pacifico", "script", "cursive", [400]),
  web("jetbrains-mono", "JetBrains Mono", "mono", MONO),
  web("space-mono", "Space Mono", "mono", MONO),
  web("bebas-neue", "Bebas Neue", "display", SANS, [400]),
  web("archivo-black", "Archivo Black", "display", SANS, [400]),
];

const BY_ID = new Map(FONT_LIST.map((f) => [f.id, f]));
export const fontInfo = (id: FontId): FontInfo => BY_ID.get(id) ?? FONT_LIST[0]!;
export const fontStack = (id: FontId): string => fontInfo(id).stack;

/** Fonts that work for body text and buttons (they have a bold). */
export const canBeBody = (id: FontId) => fontInfo(id).weights.includes(700);

/** The file for one weight of a web font. */
export const fontFile = (id: FontId, weight: 400 | 700) => `/fonts/${id}-${weight}.woff2`;

/** @font-face rules for the given fonts (system fonts need none). font-display: swap keeps text visible while it loads. */
export function fontFaceCss(ids: FontId[]): string {
  return [...new Set(ids)]
    .map(fontInfo)
    .filter((f) => f.family)
    .flatMap((f) => f.weights.map((w) => `@font-face{font-family:"${f.family}";font-style:normal;font-weight:${w};font-display:swap;src:url(${fontFile(f.id, w)}) format("woff2")}`))
    .join("\n");
}
