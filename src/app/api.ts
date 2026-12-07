import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/browser";
import type { Verified, VerifyKind } from "../shared/verify";
import type { AiPhotoStyle } from "../shared/aiPhoto";
import type { KitPatch } from "../shared/kit";
import type { ConnectionInput, ConnectionOptions, ConnectionView } from "../shared/connections";
import type { WebhookDeliveryView, WebhookEndpointView, WebhookEvent } from "../shared/webhooks";
import type { BlockInputRequest, BlockPatchRequest, ProfileUpdate, SettingsPatch } from "../shared/schema";
import type { CardStarterRequest } from "../shared/cardStarter";
import type { ChurchStarterRequest, StarterResult } from "../shared/starters";
import type { ContactDraft } from "../shared/contacts";
import type { ThemePatch } from "../shared/themes";
import type { DomainState } from "../shared/domains";
import type { DiscountView } from "../worker/services/discounts";
import type { ContactView } from "../worker/services/contacts";
import type { PageView } from "../worker/services/pages";
import type { PageUsage } from "../worker/services/planUsage";
import type { AccountPlanView, AccountSummary } from "../worker/services/accountPlan";
import type { PageRow } from "../worker/services/dashboard";
import type { StaffList } from "../worker/services/staff";
import type { ApiKeyView } from "../worker/services/apiKeys";
import type { ConnectedApp } from "../worker/services/connectedApps";
import type { ProReturnScreen, ProStatus } from "../worker/billing";
import type { SaleView } from "../worker/services/sales";
import type { SellerStatus } from "../worker/services/sellers";
import type { SellingTerms } from "../worker/services/fees";
import type { StoreSettings } from "../worker/services/storeSettings";
import type { Stats } from "../worker/services/stats";

export type { ApiKeyView, ContactView, DiscountView, DomainState, PageUsage, PageView, SaleView, SellerStatus, Stats, StoreSettings };
/** Settings → API keys: the person's keys, whether this sign-in used a passkey, and the pages a new key could reach. */
export type ApiKeys = { ready: boolean; keys: ApiKeyView[]; passkeySession: boolean; pages: { id: string; handle: string; name: string; role: Role; requiresPasskey: boolean }[] };
export type ApiKeyInput = { name: string; access: "read" | "write"; pages: "all" | string[] };
/** Settings → Connected apps: the OAuth apps this person let in, and what any of them can do. */
export type ConnectedApps = { apps: ConnectedApp[]; can: string };
/**
 * GET /api/page/webhooks: ready is false until webhooks can run (migration 0014 and INTEGRATIONS_KEY). limit is how many
 * endpoints the plan allows; deliveries, what the page sent today of its daily number.
 */
export type WebhooksState = { ready: boolean; endpoints: WebhookEndpointView[]; limit: number; deliveries: { today: number; limit: number } };
/** GET /api/page/contacts: every contact, newest first, and the tag new ones get today (until the end of the day). */
export type ContactList = { contacts: ContactView[]; tag: { tag: string; until: number } | null };
/** A contact as typed in the editor: "" leaves a field blank (or clears it, in an edit). */
export type ContactInput = { name: string; email?: string; phone?: string; dialCode?: string; company?: string; jobTitle?: string; website?: string; note?: string; tag?: string };
/**
 * GET /api/page/store: ready is false until the store's tables exist; then the page's Stripe status, settings and Pro,
 * and (with "Charge sales tax" on) a warning when Stripe Tax isn't set up on the seller's account. `pricing` is what
 * selling costs on this site: its fee, and Pro where it sells Pro.
 */
export type StoreState = SellerStatus & { ready: boolean; settings: StoreSettings; pro: ProStatus; taxProblem: string | null; pricing: SellingTerms };
export type SalesPage = { orders: SaleView[]; next: string | null; totals: { days: number; count: number; grossCents: number; feeCents: number; netCents: number } };
export type DiscountInput = { code: string; percent?: number; cents?: number; endsAt?: string | null; maxUses?: number | null };
/** A stats range: the last N days, everything, or two UTC days. */
export type StatsRange = { days: number } | { all: true } | { from: string; to: string };
export const statsQuery = (r: StatsRange) => ("days" in r ? `days=${r.days}` : "all" in r ? "range=all" : `from=${r.from}&to=${r.to}`);
export type Role = "owner" | "admin" | "editor";
export type Me = {
  user: { id: string; email: string; digest: boolean };
  page: PageView | null;
  /** This person's role on the page the editor opened. */
  role: Role;
  /** Every page they can manage: their own and the ones they were invited to. */
  pages: { id: string; handle: string; name: string; role: Role }[];
  hasOwnPage: boolean;
  /** The page the editor would open requires passkeys, and this session wasn't signed in with one: page is null. */
  locked: { pageId: string; handle: string; name: string } | null;
  /** How this session signed in: with a passkey, and whether that was just now (the passkey offer shows then). */
  signin: { passkey: boolean; fresh: boolean };
  /** ready is false until the database has passkeys (migration 0010). */
  passkeys: { ready: boolean; count: number };
  /** The page the editor opens requires passkeys. */
  requirePasskey: boolean;
  /** The account's own plan and staff: Settings → Plan and Staff, and the new-page form. */
  account: AccountSummary;
};
export type { AccountPlanView, AccountSummary, PageRow };
/** Settings → Require passkeys, for the page's owner and admins. */
export type RequirePasskeyState = {
  ready: boolean;
  on: boolean;
  passkeySession: boolean;
  /** This sign-in's passkey is at least 24 hours old (what turning it on needs). */
  passkeyOldEnough: boolean;
  /** Only the owner turns it off. */
  canTurnOff: boolean;
  /** People who manage the page and have no passkey yet. */
  missing: { email: string; role: Role }[];
};
export type Passkey = { id: string; name: string; createdAt: number; lastUsedAt: number | null };
/** Settings → Account's passkeys; locked: adding or removing one needs a passkey sign-in (a page requires passkeys). */
export type PasskeyAccount = { ready: boolean; passkeys: Passkey[]; passkeySession: boolean; locked: boolean };
/**
 * Switches the editor needs before sign-in, and the site itself: the host pages live on ("stomp.to"), its help pages
 * and its contact address (null when it has none).
 */
export type Config = {
  storeEnabled: boolean;
  google: boolean;
  passkeys: boolean;
  host: string;
  help: string | null;
  contact: string | null;
  /** The site's sentence for the sign-in screen (options.ts pitch.signInNote), or null. */
  signInNote: string | null;
  /** Pages can have their own domains here (Settings → Custom domain). */
  customDomains: boolean;
};
export type VisitorMessage = { id: string; fromName: string; fromEmail: string; message: string; via: "web" | "mcp"; createdAt: number };
export type Visitors = { subscribers: { confirmed: number; pending: number }; messages: VisitorMessage[] };
export type DraftResult = { page: PageView; added: { blocks: number; socials: number }; skipped: string[] };
/** A starter page's result: the blocks added, in page order, and what was skipped and why. */
export type StartResult = StarterResult<PageView>;
export type WeeklySummary = { weekStart: string; text: string };
/** Runs a page mutation, applies the result, shows errors as toasts. Resolves true if it saved. */
export type VerifyState = { verified: Verified | null; pending: { kind: VerifyKind; url: string; code: string } | null; options: { kind: VerifyKind; url: string }[] };

export type ShopProducts = { origin: string; name: string; products: { handle: string; title: string; price: string; compareAt: string | null; soldOut: boolean; image: string | null }[] };

export type Mutate = (fn: () => Promise<PageView>, success?: string) => Promise<boolean>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Where the editor really lives, when a request reached a page's own domain instead (the domain answers the editor's
 * API with 421 wrong_host and the site's /edit): the editor opened there by mistake moves to that address.
 */
export function wrongHostUrl(status: number, data: { error?: string; url?: string }): string | null {
  return status === 421 && data.error === "wrong_host" && typeof data.url === "string" && /^https:\/\//.test(data.url) ? data.url : null;
}

async function request<T>(method: string, path: string, body?: unknown, raw?: { type: string; data: Blob | FormData }): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    // Form data sets its own content type (with the boundary).
    headers: raw ? (raw.type ? { "content-type": raw.type } : {}) : body !== undefined ? { "content-type": "application/json" } : {},
    body: raw ? raw.data : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string; url?: string };
  const elsewhere = wrongHostUrl(res.status, data);
  if (elsewhere) location.replace(elsewhere);
  if (!res.ok) throw new ApiError(res.status, data.error ?? "error", data.message ?? "Something went wrong.");
  return data as T;
}

/**
 * Uploads a product file as the raw body, reporting progress (fetch can't). The name goes in x-file-name, the type the
 * server expects in Content-Type; the browser sets Content-Length. ?replace=<file id> uploads a new version of a file.
 */
export function uploadProductFile(blockId: string, file: File, type: string, opts: { replace?: string; onProgress?: (fraction: number) => void } = {}): Promise<PageView> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/page/blocks/${encodeURIComponent(blockId)}/files${opts.replace ? `?replace=${encodeURIComponent(opts.replace)}` : ""}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader("content-type", type);
    xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => e.lengthComputable && opts.onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      let data: { error?: string; message?: string } = {};
      try {
        data = JSON.parse(xhr.responseText) as typeof data;
      } catch {
        /* not JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data as unknown as PageView);
      else reject(new ApiError(xhr.status, data.error ?? "error", data.message ?? (xhr.status === 413 ? "Files can be at most 100 MB." : "The upload didn't finish. Try again.")));
    };
    xhr.onerror = () => reject(new ApiError(0, "network", "The upload didn't finish. Check your connection and try again."));
    xhr.onabort = () => reject(new ApiError(0, "aborted", "The upload was stopped."));
    xhr.send(file);
  });
}

export const api = {
  me: () => request<Me>("GET", "/api/me"),
  /** Switches the editor needs before sign-in. */
  config: () => request<Config>("GET", "/api/config"),
  /** The page as the editor sees it, fresh from the server. */
  page: () => request<PageView>("GET", "/api/page"),
  /** One email with a link and (once the database has codes) a six-digit code. Dev mode returns them instead. */
  requestLink: (email: string, next?: string, turnstile?: string) =>
    request<{ ok: true; code: boolean; devLink?: string; devCode?: string }>("POST", "/api/auth/request", { email, next, turnstile }),
  signInWithCode: (email: string, code: string) => request<{ ok: true; next: string }>("POST", "/api/auth/code", { email, code }),
  passkeyOptions: (allow?: string[]) => request<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }>("POST", "/api/auth/passkey/options", { allow }),
  passkeySignIn: (challengeId: string, response: AuthenticationResponseJSON, next?: string) => request<{ ok: true; next: string }>("POST", "/api/auth/passkey", { challengeId, response, next }),
  passkeyAccount: () => request<PasskeyAccount>("GET", "/api/account/passkeys"),
  apiKeys: () => request<ApiKeys>("GET", "/api/account/keys"),
  connectedApps: () => request<ConnectedApps>("GET", "/api/account/apps"),
  disconnectApp: (clientId: string) => request<{ removedWebhooks: number }>("DELETE", `/api/account/apps/${encodeURIComponent(clientId)}`),
  createApiKey: (input: ApiKeyInput) => request<{ key: ApiKeyView; secret: string }>("POST", "/api/account/keys", input),
  revokeApiKey: (id: string) => request<{ ok: true }>("DELETE", `/api/account/keys/${encodeURIComponent(id)}`),
  passkeyRegisterOptions: () => request<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }>("POST", "/api/account/passkeys/options"),
  addPasskey: (challengeId: string, response: RegistrationResponseJSON) => request<PasskeyAccount & { added: string }>("POST", "/api/account/passkeys", { challengeId, response }),
  removePasskey: (id: string) => request<PasskeyAccount>("DELETE", `/api/account/passkeys/${encodeURIComponent(id)}`),
  requirePasskey: () => request<RequirePasskeyState>("GET", "/api/page/settings/passkeys"),
  setRequirePasskey: (on: boolean) => request<RequirePasskeyState>("PUT", "/api/page/settings/passkeys", { on }),
  logout: () => request<{ ok: true }>("POST", "/api/auth/logout"),
  handleAvailable: (h: string) => request<{ available: boolean; reason?: string }>("GET", `/api/handle-available?h=${encodeURIComponent(h)}`),
  /** A new page: the person's own, or (Agency staff) one owned by an account they're staff for. */
  createPage: (handle: string, forAccount?: string) => request<PageView>("POST", "/api/page", { handle, ...(forAccount ? { forAccount } : {}) }),
  /** The account's own plan (Agency): what it costs, its client pages and today's shared pools. */
  accountPlan: () => request<AccountPlanView>("GET", "/api/account/plan"),
  agencyCheckout: () => request<{ url: string }>("POST", "/api/account/plan/checkout"),
  agencyPortal: () => request<{ url: string }>("POST", "/api/account/plan/portal"),
  // Settings → Custom domain (services/domains.ts).
  domain: () => request<DomainState>("GET", "/api/page/domain"),
  connectDomain: (hostname: string) => request<DomainState>("PUT", "/api/page/domain", { hostname }),
  removeDomain: () => request<DomainState>("DELETE", "/api/page/domain"),
  domainPlanCheckout: () => request<{ url: string }>("POST", "/api/page/domain/plan/checkout"),
  domainPlanPortal: () => request<{ url: string }>("POST", "/api/page/domain/plan/portal"),
  /** The account's staff and pending staff invites, its number, and the accounts this person is staff for. */
  staff: () => request<StaffList & { limit: number; staffFor: { accountId: string; email: string; since: number }[] }>("GET", "/api/account/staff"),
  inviteStaff: (email: string) => request<{ devLink?: string }>("POST", "/api/account/staff", { email }),
  removeStaff: (userId: string) => request<{ ok: true }>("DELETE", `/api/account/staff/${encodeURIComponent(userId)}`),
  revokeStaffInvite: (id: string) => request<{ ok: true }>("DELETE", `/api/account/staff/invites/${encodeURIComponent(id)}`),
  leaveAgency: (accountId: string) => request<{ ok: true }>("POST", "/api/account/staff/leave", { accountId }),
  updateProfile: (patch: ProfileUpdate) => request<PageView>("PATCH", "/api/page/profile", patch),
  setTheme: (patch: ThemePatch) => request<PageView>("PUT", "/api/page/theme", patch),
  setBadge: (show: boolean) => request<PageView>("PUT", "/api/page/badge", { show }),
  addBlock: (input: BlockInputRequest, position: "top" | "bottom" = "top") => request<PageView>("POST", "/api/page/blocks", { ...input, position }),
  updateBlock: (id: string, patch: BlockPatchRequest) => request<PageView>("PATCH", `/api/page/blocks/${id}`, patch),
  removeBlock: (id: string) => request<PageView>("DELETE", `/api/page/blocks/${id}`),
  /** The verified badge: what's verified, a check in progress, and the profiles that can be checked. */
  verifyState: () => request<VerifyState>("GET", "/api/page/settings/verify"),
  startVerify: (kind: VerifyKind, url: string) => request<VerifyState>("POST", "/api/page/settings/verify", { kind, url }),
  checkVerify: () => request<{ verified: Verified | null; reason?: string; page: PageView }>("POST", "/api/page/settings/verify/check"),
  removeVerify: () => request<PageView>("DELETE", "/api/page/settings/verify"),
  /** Reminders waiting to go out, per upcoming release (ready is false until the database is updated). */
  reminders: () => request<{ ready: boolean; counts: Record<string, number> }>("GET", "/api/page/reminders"),
  /** A Shopify store's newest products, to pick which ones a shop block shows. */
  shopProducts: (url: string) => request<ShopProducts>("GET", `/api/page/shop-products?url=${encodeURIComponent(url)}`),
  uploadBlockImage: (id: string, blob: Blob) => request<PageView>("POST", `/api/page/blocks/${id}/image`, undefined, { type: blob.type, data: blob }),
  /** Photos for a gallery or a product, in order (up to GALLERY_PHOTOS_PER_UPLOAD): checked side by side, added together. */
  addGalleryPhotos: (id: string, blobs: Blob[]) => {
    const form = new FormData();
    blobs.forEach((blob, i) => form.append("photo", blob, `photo-${i + 1}`));
    return request<PageView>("POST", `/api/page/blocks/${id}/gallery/photos`, undefined, { type: "", data: form });
  },
  removeBlockImage: (id: string) => request<PageView>("DELETE", `/api/page/blocks/${id}/image`),
  /** A contact card's company logo, shown on the Full card (any photo type; the photo stays a JPEG for the contact file). */
  uploadContactLogo: (id: string, blob: Blob) => request<PageView>("POST", `/api/page/blocks/${id}/image?slot=logo`, undefined, { type: blob.type, data: blob }),
  removeContactLogo: (id: string) => request<PageView>("DELETE", `/api/page/blocks/${id}/image?slot=logo`),
  reorderBlocks: (ids: string[]) => request<PageView>("PUT", "/api/page/blocks/order", { ids }),
  addSocial: (url: string) => request<PageView>("POST", "/api/page/socials", { url }),
  removeSocial: (id: string) => request<PageView>("DELETE", `/api/page/socials/${id}`),
  reorderSocials: (ids: string[]) => request<PageView>("PUT", "/api/page/socials/order", { ids }),
  uploadAvatar: (blob: Blob) => request<PageView>("POST", "/api/page/avatar", undefined, { type: blob.type, data: blob }),
  removeAvatar: () => request<PageView>("DELETE", "/api/page/avatar"),
  uploadAvatarVideo: (frame: Blob, video: Blob) => {
    const form = new FormData();
    form.append("image", frame, "frame.jpg");
    form.append("video", video, "photo.mp4");
    return request<PageView>("POST", "/api/page/avatar/video", undefined, { type: "", data: form });
  },
  aiPhotosLeft: () => request<{ left: number }>("GET", "/api/page/avatar/ai"),
  makeAiPhoto: (input: { style: AiPhotoStyle; description?: string }) => request<{ key: string; url: string; left: number }>("POST", "/api/page/avatar/ai", input),
  useAvatar: (key: string) => request<PageView>("POST", "/api/page/avatar/use", { key }),
  switchPage: (pageId: string) => request<{ ok: true }>("POST", "/api/pages/active", { pageId }),
  /** All my pages: every page this person manages, with its numbers. */
  allPages: () => request<{ pages: PageRow[] }>("GET", "/api/pages"),
  people: () =>
    request<{
      role: Role;
      me: string;
      people: { userId: string; email: string; role: Role; since: number }[];
      invites: { id: string; email: string; role: "editor" | "admin"; expiresAt: number }[];
      /** The owner's offer to hand the page over, while it waits (shown to the owner and admins). */
      handover: { id: string; email: string; expiresAt: number } | null;
      /** Agency staff who reach the page through an account on it: shown, not changed, here. */
      staff: { email: string; via: string }[];
      activity: { email: string; action: string; at: number }[];
    }>("GET", "/api/page/people"),
  /** Offers the page to a new owner by email (the owner only); the old owner stays on as an admin once they accept. */
  offerHandover: (email: string) => request<{ devLink?: string }>("POST", "/api/page/handover", { email }),
  cancelHandover: () => request<{ ok: true }>("DELETE", "/api/page/handover"),
  invitePerson: (email: string, role: "editor" | "admin") => request<{ devLink?: string }>("POST", "/api/page/people", { email, role }),
  setPersonRole: (userId: string, role: "editor" | "admin") => request<{ ok: true }>("PATCH", `/api/page/people/${encodeURIComponent(userId)}`, { role }),
  removePerson: (userId: string) => request<{ ok: true }>("DELETE", `/api/page/people/${encodeURIComponent(userId)}`),
  cancelInvite: (id: string) => request<{ ok: true }>("DELETE", `/api/page/invites/${encodeURIComponent(id)}`),
  updateKit: (patch: KitPatch) => request<PageView>("PATCH", "/api/page/kit", patch),
  connections: () => request<{ ready: boolean; connections: ConnectionView[]; removed: ConnectionView[]; limit: number; counted: number; contactsReady: boolean }>("GET", "/api/page/connections"),
  restoreConnection: (id: string) => request<ConnectionView>("POST", `/api/page/connections/${encodeURIComponent(id)}/restore`),
  updateConnection: (id: string, patch: ConnectionOptions) => request<ConnectionView>("PATCH", `/api/page/connections/${encodeURIComponent(id)}`, patch),
  usage: () => request<PageUsage>("GET", "/api/page/usage"),
  addConnection: (input: ConnectionInput) => request<{ connection: ConnectionView; signingSecret?: string }>("POST", "/api/page/connections", input),
  testConnection: (id: string) => request<ConnectionView>("POST", `/api/page/connections/${encodeURIComponent(id)}/test`),
  removeConnection: (id: string) => request<{ ok: true; removedFrom?: "page" | "everywhere" }>("DELETE", `/api/page/connections/${encodeURIComponent(id)}`),
  sendAll: (id: string) => request<ConnectionView>("POST", `/api/page/connections/${encodeURIComponent(id)}/send-all`),
  webhooks: () => request<WebhooksState>("GET", "/api/page/webhooks"),
  addWebhook: (input: { url: string; events: WebhookEvent[] }) => request<{ endpoint: WebhookEndpointView; signingSecret: string }>("POST", "/api/page/webhooks", input),
  updateWebhook: (id: string, patch: { events?: WebhookEvent[]; paused?: false }) => request<WebhookEndpointView>("PATCH", `/api/page/webhooks/${encodeURIComponent(id)}`, patch),
  removeWebhook: (id: string) => request<{ ok: true }>("DELETE", `/api/page/webhooks/${encodeURIComponent(id)}`),
  testWebhook: (id: string) => request<WebhookDeliveryView>("POST", `/api/page/webhooks/${encodeURIComponent(id)}/test`),
  webhookDeliveries: (id: string) => request<{ deliveries: WebhookDeliveryView[] }>("GET", `/api/page/webhooks/${encodeURIComponent(id)}/deliveries`),
  updateSettings: (patch: SettingsPatch) => request<PageView>("PATCH", "/api/page/settings", patch),
  uploadShareImage: (blob: Blob) => request<PageView>("POST", "/api/page/share-image", undefined, { type: blob.type, data: blob }),
  removeShareImage: () => request<PageView>("DELETE", "/api/page/share-image"),
  uploadHeaderImage: (which: "cover" | "logo", blob: Blob) => request<PageView>("POST", `/api/page/header/${which}`, undefined, { type: blob.type, data: blob }),
  removeHeaderImage: (which: "cover" | "logo") => request<PageView>("DELETE", `/api/page/header/${which}`),
  uploadBackdrop: (image: Blob, video?: Blob) => {
    const form = new FormData();
    form.append("image", image, "frame.jpg");
    if (video) form.append("video", video, "background.mp4");
    return request<PageView>("POST", "/api/page/backdrop", undefined, { type: "", data: form });
  },
  removeBackdrop: () => request<PageView>("DELETE", "/api/page/backdrop"),
  importLinktree: (source: string, replace: boolean) =>
    request<{ page: PageView; imported: { blocks: number; socials: number; notes: string[] } }>("POST", "/api/page/import", { source, replace }),
  stats: (range: StatsRange, block?: string) => request<Stats>("GET", `/api/page/stats?${statsQuery(range)}${block ? `&block=${encodeURIComponent(block)}` : ""}`),
  visitors: () => request<Visitors>("GET", "/api/page/visitors"),
  setVisitors: (settings: { allowSubscribe?: boolean; allowMessages?: boolean }) => request<PageView>("PUT", "/api/page/visitors", settings),
  // Contacts (owners and admins): the people the owner met.
  contacts: () => request<ContactList>("GET", "/api/page/contacts"),
  /** Saves a contact: added by hand, from a message, or a checked scan (swapBack also sends this page's card to them). */
  addContact: (input: ContactInput & { source?: "manual" | "message" | "scan"; sourceDetail?: string | null; swapBack?: boolean }) =>
    request<ContactView & { swappedBack?: boolean; swapBackNote?: string }>("POST", "/api/page/contacts", input),
  /** Scan: a QR code's text, or a card's photos (front, and back), read into a draft to check. Nothing is saved. */
  scanCode: (qr: string) => request<ContactDraft>("POST", "/api/page/contacts/scan", { qr }),
  scanPhotos: (front: Blob, back?: Blob) => {
    const form = new FormData();
    form.append("front", front, "front.jpg");
    if (back) form.append("back", back, "back.jpg");
    return request<ContactDraft>("POST", "/api/page/contacts/scan", undefined, { type: "", data: form });
  },
  updateContact: (id: string, patch: Partial<ContactInput>) => request<ContactView>("PATCH", `/api/page/contacts/${encodeURIComponent(id)}`, patch),
  removeContact: (id: string) => request<{ ok: true }>("DELETE", `/api/page/contacts/${encodeURIComponent(id)}`),
  /** "Tag new contacts today": until is the end of the owner's own day; null tag stops it. */
  setContactTag: (tag: string | null, until: number | null) => request<{ tag: ContactList["tag"] }>("PUT", "/api/page/contacts/tag", { tag, until }),
  /** Same-origin, so the page's cookie goes with it; the server answers with an attachment. */
  contactVcfUrl: (id: string) => `/api/page/contacts/${encodeURIComponent(id)}.vcf`,
  aiDraft: (description: string) => request<DraftResult>("POST", "/api/page/ai/draft", { description }),
  /** Builds a church's page from the facts given (blank fields are left off). */
  startChurch: (input: ChurchStarterRequest) => request<StartResult>("POST", "/api/page/starter/church", input),
  /** Makes the page a digital business card: the Full card first, with Swap contacts on. */
  startCard: (input: CardStarterRequest) => request<StartResult>("POST", "/api/page/starter/card", input),
  summary: () => request<{ summary: WeeklySummary | null }>("GET", "/api/page/summary"),
  setDigest: (on: boolean) => request<{ digest: boolean }>("PUT", "/api/account/digest", { on }),
  // The store (owners and admins; the server refuses editors and answers 404 while the store is off).
  store: () => request<StoreState>("GET", "/api/page/store"),
  /** What removing a product would do now: kept (hidden) for its buyers or an unpaid checkout, or deleted (null). */
  productRemoval: (id: string) => request<{ keptFor: "buyers" | "checkout" | null }>("GET", `/api/page/blocks/${encodeURIComponent(id)}/removal`),
  storeSettings: (patch: Partial<Pick<StoreSettings, "refundPolicy" | "refundText" | "chargeTax">>) => request<{ settings: StoreSettings }>("PATCH", "/api/page/store/settings", patch),
  connectStripe: () => request<{ url: string }>("POST", "/api/page/store/connect"),
  disconnectStripe: () => request<SellerStatus & { ready: boolean }>("POST", "/api/page/store/disconnect"),
  discounts: () => request<{ discounts: DiscountView[] }>("GET", "/api/page/store/discounts"),
  addDiscount: (input: DiscountInput) => request<{ discounts: DiscountView[] }>("POST", "/api/page/store/discounts", input),
  removeDiscount: (code: string) => request<{ discounts: DiscountView[] }>("DELETE", `/api/page/store/discounts/${encodeURIComponent(code)}`),
  sales: (cursor?: string) => request<SalesPage>("GET", `/api/page/store/orders${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
  resendSale: (id: string) => request<{ sent: boolean; order: SaleView }>("POST", `/api/page/store/orders/${encodeURIComponent(id)}/resend`),
  markShipped: (id: string, note: string) => request<{ order: SaleView; emailed: boolean }>("POST", `/api/page/store/orders/${encodeURIComponent(id)}/shipped`, note.trim() ? { note: note.trim() } : {}),
  /** Same-origin, so the page's cookie goes with it; the server answers with an attachment. */
  evidenceUrl: (id: string) => `/api/page/store/orders/${encodeURIComponent(id)}/evidence`,
  /** Stripe's checkout for Pro, coming back to the settings screen it was started from (selling unless said). */
  proCheckout: (back?: ProReturnScreen) => request<{ url: string }>("POST", "/api/page/store/pro/checkout", back ? { back } : undefined),
  proPortal: () => request<{ url: string }>("POST", "/api/page/store/pro/portal"),
  removeProductFile: (blockId: string, fileId: string) => request<PageView>("DELETE", `/api/page/blocks/${encodeURIComponent(blockId)}/files/${encodeURIComponent(fileId)}`),
};
