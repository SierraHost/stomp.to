/**
 * What Stripe's hosted Checkout shows at its top. The site's Stripe account may bill other products too, and new
 * connected accounts inherit that account's logo. So every Checkout Session says who it's from itself
 * (branding_settings, per request: the account's own branding settings are never touched). Receipts and terms still
 * carry the account's legal name.
 */
import type Stripe from "stripe";

/** The site's square icon: a real file in public/, served at this path on every deployment. */
const SITE_ICON_PATH = "/apple-touch-icon.png";

/** The site's icon at `origin` (the address the checkout was started from). */
export const siteIconUrl = (origin: string) => `${origin}${SITE_ICON_PATH}`;

/** Stripe documents no limit (a test-mode probe took 600 characters); page names run to 50. Longer than this is cut with an ellipsis so the header stays on one line. */
export const BRAND_NAME_MAX = 40;

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`);

const image = (url: string) => ({ type: "url" as const, url });

/**
 * The image addresses Stripe's checkout takes for a logo or icon: https, with a path ending in one of these. Anything
 * else (a WebP or GIF photo) and Stripe makes no checkout at all: "The logo URL path must end with `.png`, `.jpg`,
 * `.jpeg`, `.jfif`, `.pjpeg`, `.pjp`, or `.svg`" (a live 400, 26 Nov 2026).
 */
const STRIPE_IMAGE = /\.(png|jpe?g|jfif|pjpeg|pjp|svg)$/i;

function stripeCanShow(url: string | null): url is string {
  if (!url?.startsWith("https://")) return false;
  try {
    return STRIPE_IMAGE.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Pictures for the top of the page: the icon and the logo, or neither when Stripe can't take it (http in local dev). */
const pictures = (url: string | null) => (stripeCanShow(url) ? { icon: image(url), logo: image(url) } : {});

/** Pro's checkout: the site itself, with its icon as icon and logo, so the account's own logo doesn't show. */
export function siteBranding(origin: string): Stripe.Checkout.SessionCreateParams.BrandingSettings {
  return { display_name: "stomp.to", ...pictures(siteIconUrl(origin)) };
}

/** A seller's checkout: the page's name, and its photo when Stripe takes it (an https PNG, JPEG or SVG), else the site's icon. */
export function sellerBranding(brand: { name: string; imageUrl: string | null; siteIconUrl: string }): Stripe.Checkout.SessionCreateParams.BrandingSettings {
  return { display_name: clip(brand.name, BRAND_NAME_MAX), ...pictures(stripeCanShow(brand.imageUrl) ? brand.imageUrl : brand.siteIconUrl) };
}
