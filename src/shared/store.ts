/**
 * Store rules the editor and the server share, so the editor can say what the server will refuse before it does: the
 * refund policies (and the words buyers agree to), and which files a product takes. What selling costs (the fee, Pro)
 * is each deployment's config: src/worker/services/fees.ts.
 */

export const REFUND_POLICIES = ["final", "14days", "custom"] as const;
export type RefundPolicy = (typeof REFUND_POLICIES)[number];

/** The words of the two ready-made policies. A custom policy is the seller's own words. */
export const POLICY_TEXT = {
  final: "All sales final.",
  "14days": "Refunds within 14 days of purchase. Contact the seller.",
} as const;

export const REFUND_TEXT_MAX = 500;

/** Stripe Tax's settings in a seller's Stripe Dashboard (business address, tax registrations): "Charge sales tax" needs them. */
export const STRIPE_TAX_SETTINGS = "https://dashboard.stripe.com/settings/tax";

/** The policy a buyer sees and agrees to. */
export function policyText(s: { refundPolicy: RefundPolicy; refundText: string }): string {
  if (s.refundPolicy === "custom" && s.refundText.trim()) return s.refundText.trim();
  return s.refundPolicy === "14days" ? POLICY_TEXT["14days"] : POLICY_TEXT.final;
}

export const MAX_FILES = 10;
/** Paid files, and anything that needs a Stripe account: 100 MB each. */
export const MAX_FILE_BYTES = 100_000_000;
/** Free products without a Stripe account: PDFs, images, audio and EPUBs up to 25 MB each. */
export const FREE_FILE_BYTES = 25_000_000;

/**
 * Types a product file can be, by extension, with the declared types that go with it (stored as the first).
 * Free products without a Stripe account take only PDFs, images, audio and EPUBs.
 */
export const FILE_TYPES: Record<string, { kind: "pdf" | "zip" | "epub" | "image" | "audio" | "video"; types: string[] }> = {
  pdf: { kind: "pdf", types: ["application/pdf"] },
  zip: { kind: "zip", types: ["application/zip", "application/x-zip-compressed", "application/x-zip"] },
  epub: { kind: "epub", types: ["application/epub+zip"] },
  jpg: { kind: "image", types: ["image/jpeg"] },
  jpeg: { kind: "image", types: ["image/jpeg"] },
  png: { kind: "image", types: ["image/png"] },
  gif: { kind: "image", types: ["image/gif"] },
  webp: { kind: "image", types: ["image/webp"] },
  heic: { kind: "image", types: ["image/heic"] },
  heif: { kind: "image", types: ["image/heif"] },
  avif: { kind: "image", types: ["image/avif"] },
  tif: { kind: "image", types: ["image/tiff"] },
  tiff: { kind: "image", types: ["image/tiff"] },
  mp3: { kind: "audio", types: ["audio/mpeg", "audio/mp3"] },
  wav: { kind: "audio", types: ["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"] },
  m4a: { kind: "audio", types: ["audio/mp4", "audio/x-m4a", "audio/m4a"] },
  aac: { kind: "audio", types: ["audio/aac", "audio/x-aac"] },
  flac: { kind: "audio", types: ["audio/flac", "audio/x-flac"] },
  ogg: { kind: "audio", types: ["audio/ogg"] },
  aif: { kind: "audio", types: ["audio/aiff", "audio/x-aiff"] },
  aiff: { kind: "audio", types: ["audio/aiff", "audio/x-aiff"] },
  mp4: { kind: "video", types: ["video/mp4"] },
  m4v: { kind: "video", types: ["video/x-m4v", "video/mp4"] },
  mov: { kind: "video", types: ["video/quicktime"] },
  webm: { kind: "video", types: ["video/webm"] },
  mkv: { kind: "video", types: ["video/x-matroska"] },
};

export const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

/** ZIPs, videos and big files need a seller who can take payments, even on a free product. */
export const fileNeedsSeller = (f: { size: number; type: string }) => f.type === "application/zip" || f.type.startsWith("video/") || f.size > FREE_FILE_BYTES;
