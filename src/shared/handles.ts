import { blockedHandleReason } from "./moderation";

/** Handles become the page URL: stomp.to/{handle}. The reserved list and content rules live in moderation.ts. */

/**
 * Pages one account may own (each has its own handle) with PLAN_LIMITS unset; the number in force is the free plan's
 * pagesOwned (services/plans.ts). The Terms forbid making pages in bulk; this enforces it.
 */
export const MAX_OWNED_PAGES = 25;

export function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

export type HandleCheck = { ok: true } | { ok: false; reason: string };

export function validateHandle(handle: string): HandleCheck {
  if (handle.length < 3) return { ok: false, reason: "Handles need at least 3 characters." };
  if (handle.length > 30) return { ok: false, reason: "Handles can be at most 30 characters." };
  if (!/^[a-z0-9._]+$/.test(handle)) {
    return { ok: false, reason: "Use only lowercase letters, numbers, dots and underscores." };
  }
  if (!/^[a-z0-9]/.test(handle) || !/[a-z0-9]$/.test(handle)) {
    return { ok: false, reason: "Start and end with a letter or number." };
  }
  if (handle.includes("..")) return { ok: false, reason: "Use at most one dot in a row." };
  const blocked = blockedHandleReason(handle);
  if (blocked) return { ok: false, reason: blocked };
  return { ok: true };
}
