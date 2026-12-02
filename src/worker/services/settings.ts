import { eq } from "drizzle-orm";
import { isLive } from "../../shared/blocks";
import type { SettingsPatch } from "../../shared/schema";
import type { Db } from "../db/client";
import { EMPTY_KIT, fullKit, type Kit } from "../../shared/kit";
import { pageSettings } from "../db/schema";
import type { Verified, VerifyKind } from "../../shared/verify";
import { mediaUrl } from "./media";

/** What's stored per page. The passcode is kept as a salted hash, never as typed. */
export type StoredSettings = {
  redirect?: { url: string; startsAt?: string; endsAt?: string };
  lock?: { salt: string; hash: string };
  seo?: { title?: string; description?: string; imageKey?: string };
  utm?: { source: string; medium: string; campaign: string };
  affiliates?: { amazon?: string; bookshop?: string };
  kit?: Partial<Kit>;
  /** The sign-up box also asks for a phone number (optional for visitors). */
  askPhone?: boolean;
  /** Meta Pixel and Google Analytics 4 IDs; they load only for visitors who accept the cookie banner. */
  tracking?: { metaPixel?: string; ga4?: string };
  /** The verified badge, written only by services/verify.ts. */
  verified?: Verified;
  /** A badge check in progress: what's being verified and its code. */
  verifyPending?: { kind: VerifyKind; url: string; code: string; startedAt: number };
  /**
   * "Tag new contacts today": the tag swaps, scans and contacts added by hand get until `until` (ms, the end of the
   * owner's day in their own time zone). Kept here, not on the page, so pages read the same before migration 0013.
   */
  contactTag?: { tag: string; until: number };
};

/** Page-wide settings as the editor and the public page see them. */
export type SettingsView = {
  /** False until migration 0003 is applied; the editor hides these settings until then. */
  ready: boolean;
  redirect: { url: string; startsAt: string | null; endsAt: string | null } | null;
  private: boolean;
  seo: { title: string; description: string; imageUrl: string | null };
  utm: { source: string; medium: string; campaign: string } | null;
  /** Affiliate tags put on book buttons' Amazon and Bookshop.org links ("" when not set). */
  affiliates: { amazon: string; bookshop: string };
  /** The media kit (off until the owner turns it on). */
  kit: Kit;
  askPhone: boolean;
  /** Meta Pixel and Google Analytics 4 IDs ("" when off). Either one turns on the cookie banner for visitors. */
  tracking: { metaPixel: string; ga4: string };
  /** What the owner proved they run (shown as a badge while it's still linked: see shared/verify.ts). */
  verified: Verified | null;
};

export const NO_SETTINGS: SettingsView = { ready: true, redirect: null, private: false, seo: { title: "", description: "", imageUrl: null }, utm: null, affiliates: { amazon: "", bookshop: "" }, kit: EMPTY_KIT, askPhone: false, tracking: { metaPixel: "", ga4: "" }, verified: null };

export function toSettingsView(stored: StoredSettings, ready = true): SettingsView {
  return {
    ready,
    redirect: stored.redirect ? { url: stored.redirect.url, startsAt: stored.redirect.startsAt ?? null, endsAt: stored.redirect.endsAt ?? null } : null,
    private: !!stored.lock,
    seo: { title: stored.seo?.title ?? "", description: stored.seo?.description ?? "", imageUrl: stored.seo?.imageKey ? mediaUrl(stored.seo.imageKey) : null },
    utm: stored.utm ?? null,
    affiliates: { amazon: stored.affiliates?.amazon ?? "", bookshop: stored.affiliates?.bookshop ?? "" },
    kit: fullKit(stored.kit),
    askPhone: stored.askPhone === true,
    tracking: { metaPixel: stored.tracking?.metaPixel ?? "", ga4: stored.tracking?.ga4 ?? "" },
    verified: stored.verified ?? null,
  };
}

const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e)) || /no such table/i.test(String(e));

/** Reads a page's settings. Before migration 0003 runs there's no table: defaults, marked not ready. */
export async function readSettings(db: Db, pageId: string): Promise<{ stored: StoredSettings; ready: boolean }> {
  try {
    const row = await db.query.pageSettings.findFirst({ where: eq(pageSettings.pageId, pageId) });
    return { stored: row ? (JSON.parse(row.settingsJson) as StoredSettings) : {}, ready: true };
  } catch (e) {
    if (missingTable(e)) return { stored: {}, ready: false };
    throw e;
  }
}

export async function writeSettings(db: Db, pageId: string, stored: StoredSettings) {
  const json = JSON.stringify(stored);
  await db
    .insert(pageSettings)
    .values({ pageId, settingsJson: json, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: pageSettings.pageId, set: { settingsJson: json, updatedAt: Date.now() } });
}

export async function hashSecret(salt: string, secret: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${secret.trim().toLowerCase()}`));
  return [...new Uint8Array(bytes)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const randomHex = () => [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");

/** Applies a settings change to what's stored. Returns the new stored settings. */
export async function applySettingsPatch(stored: StoredSettings, patch: SettingsPatch): Promise<StoredSettings> {
  const next: StoredSettings = structuredClone(stored);
  if (patch.redirect === null) delete next.redirect;
  else if (patch.redirect) {
    next.redirect = { url: patch.redirect.url, ...(patch.redirect.startsAt && { startsAt: patch.redirect.startsAt }), ...(patch.redirect.endsAt && { endsAt: patch.redirect.endsAt }) };
  }
  if (patch.passcode === null) delete next.lock;
  else if (patch.passcode) {
    const salt = randomHex();
    next.lock = { salt, hash: await hashSecret(salt, patch.passcode) };
  }
  if (patch.seoTitle !== undefined || patch.seoDescription !== undefined) {
    const seo = { ...next.seo };
    if (patch.seoTitle !== undefined) seo.title = patch.seoTitle || undefined;
    if (patch.seoDescription !== undefined) seo.description = patch.seoDescription || undefined;
    next.seo = seo;
  }
  if (patch.utm === null) delete next.utm;
  else if (patch.utm) next.utm = patch.utm;
  if (patch.askPhone === true) next.askPhone = true;
  else if (patch.askPhone === false) delete next.askPhone;
  if (patch.amazonTag !== undefined || patch.bookshopId !== undefined) {
    const a = { ...next.affiliates };
    if (patch.amazonTag !== undefined) a.amazon = patch.amazonTag || undefined;
    if (patch.bookshopId !== undefined) a.bookshop = patch.bookshopId || undefined;
    if (a.amazon || a.bookshop) next.affiliates = JSON.parse(JSON.stringify(a)) as StoredSettings["affiliates"];
    else delete next.affiliates;
  }
  if (patch.metaPixelId !== undefined || patch.gaMeasurementId !== undefined) {
    const t = { ...next.tracking };
    if (patch.metaPixelId !== undefined) t.metaPixel = patch.metaPixelId || undefined;
    if (patch.gaMeasurementId !== undefined) t.ga4 = patch.gaMeasurementId || undefined;
    if (t.metaPixel || t.ga4) next.tracking = JSON.parse(JSON.stringify(t)) as StoredSettings["tracking"];
    else delete next.tracking;
  }
  return next;
}

/** The redirect's target while it's switched on and inside its dates, else null. */
export function liveRedirect(settings: SettingsView, now = Date.now()): string | null {
  const r = settings.redirect;
  return r && isLive({ visible: true, startsAt: r.startsAt, endsAt: r.endsAt }, now) ? r.url : null;
}

/** The value of the cookie that remembers a device typed the right passcode. Changing the passcode changes it. */
export async function unlockCookieValue(pageId: string, stored: StoredSettings): Promise<string | null> {
  return stored.lock ? (await hashSecret(stored.lock.hash, pageId)).slice(0, 32) : null;
}

export const unlockCookieName = (pageId: string) => `pl_${pageId}`;

/** Adds UTM tags to an outgoing link, unless it already has some. */
export function withUtm(url: string, utm: SettingsView["utm"]): string {
  if (!utm) return url;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return url;
    if ([...u.searchParams.keys()].some((k) => k.startsWith("utm_"))) return url;
    u.searchParams.set("utm_source", utm.source);
    u.searchParams.set("utm_medium", utm.medium);
    u.searchParams.set("utm_campaign", utm.campaign);
    return u.toString();
  } catch {
    return url;
  }
}
