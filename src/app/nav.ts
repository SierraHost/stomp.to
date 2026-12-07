import type { Role } from "./api";
import type { UiIconName } from "./components/ui";

/** The editor's sections, and the sheets and settings screens inside them. Pure: no window access. */
export type Section = "page" | "design" | "audience" | "stats" | "sales" | "settings";
export type SettingsRow =
  | "handle"
  | "domain"
  | "verified"
  | "people"
  | "usage"
  | "passkeys"
  | "seo"
  | "redirect"
  | "private"
  | "selling"
  | "utm"
  | "tracking"
  | "affiliates"
  | "ai"
  | "apps"
  | "api"
  | "webhooks"
  | "import"
  | "plan"
  | "staff"
  | "account";
export type SheetRoute = { kind: "add" } | { kind: "header" } | { kind: "block"; id: string };
export type EditorRoute = { section: Section; sheet: SheetRoute | null; row: SettingsRow | null };

/**
 * What decides which parts of the editor exist: the store switch and custom domains (GET /api/config), and the person's
 * role on the page.
 */
export type Access = { storeEnabled: boolean; role: Role; customDomains?: boolean };
const STORE_OFF: Access = { storeEnabled: false, role: "owner" };

/** Selling (Sales, Settings → Selling, Add → Sell) is for the page's owner and admins, while the store is on. */
export const canManageStore = (a: Access) => a.storeEnabled && a.role !== "editor";

const ALL_SECTIONS: { id: Section; label: string; icon: UiIconName; path: string; phoneTab: boolean }[] = [
  { id: "page", label: "Page", icon: "link", path: "/edit", phoneTab: true },
  { id: "design", label: "Design", icon: "palette", path: "/edit/design", phoneTab: true },
  { id: "audience", label: "Audience", icon: "users", path: "/edit/audience", phoneTab: true },
  { id: "stats", label: "Stats", icon: "chart", path: "/stats", phoneTab: true },
  { id: "sales", label: "Sales", icon: "receipt", path: "/edit/sales", phoneTab: true },
  { id: "settings", label: "Settings", icon: "settings", path: "/edit/settings", phoneTab: false },
];

/** The sections this person sees, in order. */
export const sectionsFor = (a: Access) => ALL_SECTIONS.filter((s) => s.id !== "sales" || canManageStore(a));

export const sectionLabel = (id: Section) => ALL_SECTIONS.find((s) => s.id === id)!.label;

export const SETTINGS_ROWS: readonly SettingsRow[] = [
  "handle",
  "domain",
  "verified",
  "people",
  "usage",
  "passkeys",
  "seo",
  "redirect",
  "private",
  "selling",
  "utm",
  "tracking",
  "affiliates",
  "ai",
  "apps",
  "api",
  "webhooks",
  "import",
  "plan",
  "staff",
  "account",
];

/**
 * Settings rows that depend on who's asking: Selling is for owners and admins while the store is on, Webhooks for
 * owners and admins (they carry subscribers' emails and phone numbers), and Custom domain for owners and admins where
 * the site has custom domains on.
 */
export const settingsRowShown = (row: SettingsRow, a: Access) =>
  (row !== "selling" || canManageStore(a)) && (row !== "webhooks" || a.role !== "editor") && (row !== "domain" || (!!a.customDomains && a.role !== "editor"));

const page = (sheet: SheetRoute | null = null): EditorRoute => ({ section: "page", sheet, row: null });
const plain = (section: Section): EditorRoute => ({ section, sheet: null, row: null });

/** The route for a path. Screens this person can't see fall back: Sales to the page, a hidden settings row to the list. */
export function parseEditorPath(path: string, access: Access = STORE_OFF): EditorRoute {
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "stats") return plain("stats");
  if (parts[0] === "connect") return { section: "settings", sheet: null, row: "ai" };
  if (parts[0] !== "edit") return page();
  const [, first, second] = parts;
  switch (first) {
    case undefined:
      return page();
    case "add":
      return page({ kind: "add" });
    case "header":
      return page({ kind: "header" });
    case "block":
      return second ? page({ kind: "block", id: decodeURIComponent(second) }) : page();
    case "design":
    case "audience":
      return plain(first);
    case "sales":
      return canManageStore(access) ? plain("sales") : page();
    case "settings": {
      const row = SETTINGS_ROWS.includes(second as SettingsRow) && settingsRowShown(second as SettingsRow, access) ? (second as SettingsRow) : null;
      return { section: "settings", sheet: null, row };
    }
    default:
      return page();
  }
}

export function editorPath(route: EditorRoute): string {
  if (route.section === "page") {
    const s = route.sheet;
    if (!s) return "/edit";
    return s.kind === "block" ? `/edit/block/${encodeURIComponent(s.id)}` : `/edit/${s.kind}`;
  }
  if (route.section === "settings") return route.row ? `/edit/settings/${route.row}` : "/edit/settings";
  return ALL_SECTIONS.find((s) => s.id === route.section)!.path;
}

/** Where closing the current sheet or settings screen lands. */
export function parentPath(route: EditorRoute): string {
  return editorPath({ section: route.section, sheet: null, row: null });
}

/** Go back only over history entries the editor pushed itself; otherwise replace, so the editor is never left. */
export function closeAction(state: unknown): "back" | "replace" {
  return typeof state === "object" && state !== null && (state as { stompOverlay?: unknown }).stompOverlay === true ? "back" : "replace";
}
