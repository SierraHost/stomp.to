import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { pageDomains } from "../db/schema";
import { readSettings } from "./settings";

const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e));

/**
 * The page's live custom domain (its grace days included), or null; null before migration 0018. Its own small module,
 * so services/pages.ts can read it without importing the rest of custom domains (services/domains.ts).
 */
export async function liveDomainOf(db: Db, pageId: string): Promise<string | null> {
  try {
    const row = await db.select({ hostname: pageDomains.hostname }).from(pageDomains).where(and(eq(pageDomains.pageId, pageId), eq(pageDomains.status, "live"))).get();
    return row?.hostname ?? null;
  } catch (e) {
    if (missingTable(e)) return null;
    throw e;
  }
}

type Settings = Awaited<ReturnType<typeof readSettings>>;

/**
 * A page's settings (readSettings) and its live custom domain in one query, so reading a page takes no more trips than
 * before custom domains. Before migration 0018 there's no page_domains table: the settings alone, and no domain.
 */
export async function settingsAndDomain(db: Db, pageId: string): Promise<{ settings: Settings; domain: string | null }> {
  try {
    const row = await db.$client
      .prepare("SELECT (SELECT settings_json FROM page_settings WHERE page_id = ?) AS settings, (SELECT hostname FROM page_domains WHERE page_id = ? AND status = 'live') AS domain")
      .bind(pageId, pageId)
      .first<{ settings: string | null; domain: string | null }>();
    return { settings: { stored: row?.settings ? (JSON.parse(row.settings) as Settings["stored"]) : {}, ready: true }, domain: row?.domain ?? null };
  } catch (e) {
    if (!missingTable(e)) throw e;
    return { settings: await readSettings(db, pageId), domain: null };
  }
}
