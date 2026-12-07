import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import {
  blockPatchSchema, GALLERY_PHOTOS_PER_UPLOAD, handleInputSchema, LIMITS, profileUpdateSchema, reorderSchema, settingsPatchSchema, socialInputSchema,
} from "../../shared/schema";
import { applyThemePatch } from "../../shared/themes";
import { requireUser } from "../auth/session";
import { isPasskeySession, passkeyPageIds, passkeysReady, requirePasskeyState, setRequirePasskey } from "../auth/passkeys";
import { notifyRequirePasskeyChanged } from "../auth/passkeyMail";
import { googleConfigured } from "../auth/google";
import { getDb } from "../db/client";
import { pages, users } from "../db/schema";
import type { AppEnv } from "../env";
import { ServiceError } from "../errors";
import { MAX_AVATAR_BYTES, MAX_IMAGE_INPUT_BYTES, MAX_VIDEO_BYTES, PHOTO_TOO_BIG, readCapped, serveMedia, storeAvatar } from "../services/media";
import { getStatsRange, rangeFromQuery, statsCsv } from "../services/stats";
import { aiOf, buildFromDescription } from "../services/ai";
import { aiPhotosLeft, makeAiPhoto } from "../services/aiPhoto";
import { AI_PHOTO_DESCRIPTION_MAX, AI_PHOTO_STYLE_IDS } from "../../shared/aiPhoto";
import { kitPatchSchema } from "../../shared/kit";
import { connectionInputSchema, connectionOptionsSchema } from "../../shared/connections";
import { connectionsWithProgress, sendEveryoneSoFar } from "../services/backfill";
import {
  addConnection, type ConnectionActor, connectionsReady, connectionsRemovedFrom, contactKindsReady, countedConnections, removeConnection, restoreConnection, testConnection, updateConnection,
} from "../services/connections";
import { latestSummary } from "../services/digest";
import { importFromLinktree } from "../services/importer";
import { startCardPage, startChurchPage } from "../services/starters";
import { readStore, shopItemViews } from "../services/shops";
import { allow } from "../limits";
import { pendingReminders } from "../services/releases";
import { checkVerification, removeVerification, startVerification, verifyState } from "../services/verify";
import { requireStoreReady, storeEnabled, storeReady } from "../services/store";
import { disconnectSeller, NOT_CONNECTED, onboardingLink, sellerStatus } from "../services/sellers";
import { addDiscount, discountInputSchema, listDiscounts, removeDiscount } from "../services/discounts";
import { DEFAULT_STORE_SETTINGS, readStoreSettings, storeSettingsPatchSchema, taxProblem, updateStoreSettings } from "../services/storeSettings";
import { addProductFile, removeProductFile, withoutSales } from "../services/products";
import { listQuerySchema, listSales, markShipped, resendSale, saleEvidence, shippedInputSchema } from "../services/sales";
import { NO_PRO, platformBilling, PRO_RETURN_SCREENS } from "../billing";
import { sellingTerms } from "../services/fees";
import { contactEmail } from "../services/mail";
import { limitsFor, pageDeliveryKey, pageLimits } from "../services/plans";
import { usageToday } from "../services/usage";
import { connectDomain, domainPlanCheckout, domainPlanPortal, domainState, removeDomain } from "../services/domains";
import { domainsConfig } from "../services/hostnames";
import { accountPlan } from "../services/accountPlan";
import { listMyPages } from "../services/dashboard";
import { inviteStaff, leaveAgency, listStaff, removeStaff, revokeStaffInvite, staffAccountsOf, staffLimit } from "../services/staff";
import { pageUsage } from "../services/planUsage";
import { addBlockFromInput } from "../services/blockInput";
import { apiKeysReady, createApiKey, listApiKeys, revokeApiKey } from "../services/apiKeys";
import { CONNECTED_APP_CAN, disconnectApp, listConnectedApps } from "../services/connectedApps";
import { addEndpoint, emitPageChange, listDeliveries, listEndpoints, removeEndpoint, sendTest, updateEndpoint, webhooksReady, type Actor } from "../services/webhooks";
import { VERIFY_PLATFORMS } from "../../shared/verify";
import * as svc from "../services/pages";
import { getCookie, setCookie } from "hono/cookie";
import {
  ACTIVE_PAGE_COOKIE, accessiblePages, canAdmin, cancelHandover, changeMember, clientPagesOf, describeChange, handoverInputSchema, invitePerson, inviteInputSchema, isPageContentChange, listPeople, logActivity, offerHandover,
  pickPage, recentActivity, revokeInvite,
} from "../services/members";
import { listMessages, listSubscribers, setVisitorSettings, subscribersCsv } from "../services/visitors";
import { addContact, contactsCsv, contactsVcf, contactVcf, getContact, listContacts, readContactTag, removeContact, setContactTag, updateContact } from "../services/contacts";
import { resolveScan, sendCardBack } from "../services/scan";
import { CONTACT_LIMITS } from "../../shared/contacts";

/**
 * Resolves the signed-in user's page into c.var.pageId. A page that requires passkeys is refused to sessions that
 * weren't signed in with one (the editor then asks for a passkey).
 */
const requirePage = createMiddleware<AppEnv>(async (c, next) => {
  const database = getDb(c.env.DB);
  // Two rounds of reads: the person's Agency staff links and whether this session was signed in with a passkey; then,
  // with the links read once, the pages this person manages and which of them require passkeys.
  const [links, passkeySession] = await Promise.all([staffAccountsOf(database, c.var.userId), isPasskeySession(database, c.var.sessionId)]);
  const [list, lockedPages] = await Promise.all([accessiblePages(database, c.var.userId, links), passkeyPageIds(database, c.var.userId, links)]);
  // The page being worked on: the one picked in the editor (if this person may manage it), else their own.
  const active = pickPage(list, getCookie(c, ACTIVE_PAGE_COOKIE));
  if (!active) throw new ServiceError("no_page");
  if (lockedPages.has(active.pageId) && !passkeySession) throw new ServiceError("passkey_required");
  c.set("pageId", active.pageId);
  c.set("role", active.role);
  c.set("staffOf", active.staffOf);
  await next();
});

/** What Agency staff hear when they try what only the agency's own account can do on a client page. */
export const STAFF_NO_PRO = "Only the agency's own account can buy or manage Pro for a client page.";
/** Staff reach client pages, whose domain the agency covers: a domain plan there is the page's own owner's business. */
export const STAFF_NO_DOMAIN_PLAN = "Agency staff can't buy or manage a client page's domain plan.";

/**
 * Settings, the custom domain, subscribers, messages, connections, webhooks and product files are for the owner and admins; editors change
 * content and look (services/pages.ts and services/products.ts check the same for products).
 */
const ADMIN_ONLY = [/^\/store/, /^\/domain/, /^\/connections/, /^\/webhooks/, /^\/kit/, /^\/settings/, /^\/share-image/, /^\/visitors/, /^\/subscribers\.csv/, /^\/blocks\/[^/]+\/(files|removal)/, /^\/contacts/];
const roleGate = createMiddleware<AppEnv>(async (c, next) => {
  const path = c.req.path.replace(/^\/api\/page/, "");
  if (!canAdmin(c.var.role) && ADMIN_ONLY.some((re) => re.test(path))) throw new ServiceError("unauthorized", "Only the page's owner or an admin can do that.");
  await next();
  // Every change is remembered with who made it (shown under People), and one visitors can see goes to the page's
  // webhooks (page.changed).
  if (c.req.method !== "GET" && c.res.status < 400) {
    const action = describeChange(c.req.method, c.req.path);
    c.executionCtx.waitUntil(
      Promise.all([
        logActivity(getDb(c.env.DB), c.var.pageId, c.var.userId, action),
        isPageContentChange(c.req.method, c.req.path) ? emitPageChange(c.env, c.var.pageId, { action, userId: c.var.userId, via: "editor" }) : null,
      ]),
    );
  }
});

/** Editors see no sales: product sold counts come out of every answer they get. */
const hideSalesFromEditors = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  if (c.var.role !== "editor" || !c.res.headers.get("content-type")?.startsWith("application/json")) return;
  const body: unknown = await c.res.clone().json();
  const hidden = withoutSales(body);
  if (hidden === body) return;
  const headers = new Headers(c.res.headers);
  headers.delete("content-length");
  c.res = new Response(JSON.stringify(hidden), { status: c.res.status, headers });
});

const db = (c: { env: AppEnv["Bindings"] }) => getDb(c.env.DB);

/** Who is adding or changing a connection: a passkey sign-in lets one that covers several pages reach pages requiring passkeys. */
const connectionActor = async (c: Context<AppEnv>): Promise<ConnectionActor> => ({ userId: c.var.userId, passkey: await isPasskeySession(db(c), c.var.sessionId) });

/** Who is asking, on which page, for the services that check it themselves (webhooks). */
const actorOf = (c: Context<AppEnv>): Actor => ({ pageId: c.var.pageId, userId: c.var.userId, role: c.var.role });

/** Scan photos: the phone shrinks them first, so 2 MB each is plenty. */
const SCAN_PHOTO_BYTES = 2_000_000;
const SCAN_PHOTO_TOO_BIG = "Card photos can be at most 2 MB each. Try again from the camera.";

/** Which of a block's images a request is about: its picture (no slot), or a contact card's logo (?slot=logo). */
function imageSlot(c: Context<AppEnv>): svc.ImageSlot {
  const slot = c.req.query("slot");
  if (!slot) return "image";
  if (slot === "logo") return "logo";
  throw new ServiceError("invalid_input", "Use slot=logo for a contact card's logo, or no slot for the block's image.");
}

/** Selling routes don't exist until STORE_ENABLED. */
function requireStore(env: AppEnv["Bindings"]) {
  if (!storeEnabled(env)) throw new ServiceError("not_found", "Not found.");
}

/** Store settings and discount codes: owners and admins (roleGate refuses editors), once the tables exist. */
async function requireStoreTables(c: Context<AppEnv>) {
  requireStore(c.env);
  await requireStoreReady(db(c));
}

/** Connecting, replacing or disconnecting the page's Stripe account is for its owner alone, once the tables exist. */
async function requireStoreOwner(c: Context<AppEnv>) {
  requireStore(c.env);
  if (c.var.role !== "owner") throw new ServiceError("unauthorized", "Only the page's owner can connect or disconnect Stripe.");
  await requireStoreReady(db(c));
}

const page = new Hono<AppEnv>()
  .use(requireUser, requirePage, roleGate, hideSalesFromEditors)
  .get("/people", async (c) => {
    const { people, invites, handover, staff } = await listPeople(db(c), c.var.pageId);
    const admin = canAdmin(c.var.role);
    return c.json({ role: c.var.role, me: c.var.userId, people, invites: admin ? invites : [], handover: admin ? handover : null, staff, activity: await recentActivity(db(c), c.var.pageId) });
  })
  // Handing the page to a new owner, who accepts by email (services/members.ts): for the owner alone.
  .post("/handover", async (c) => {
    if (c.var.role !== "owner") throw new ServiceError("unauthorized", "Only the page's owner can hand it over.");
    return c.json(await offerHandover(c.env, c.var.pageId, c.var.userId, handoverInputSchema.parse(await c.req.json()), new URL(c.req.url).origin));
  })
  .delete("/handover", async (c) => {
    if (c.var.role !== "owner") throw new ServiceError("unauthorized", "Only the page's owner can cancel the handover.");
    await cancelHandover(db(c), c.var.pageId);
    return c.json({ ok: true });
  })
  .post("/people", async (c) => {
    if (!canAdmin(c.var.role)) throw new ServiceError("unauthorized", "Only the page's owner or an admin can invite people.");
    return c.json(await invitePerson(c.env, c.var.pageId, c.var.userId, inviteInputSchema.parse(await c.req.json()), new URL(c.req.url).origin, { viaStaff: !!c.var.staffOf }));
  })
  .patch("/people/:userId", async (c) => {
    const { role } = z.object({ role: z.enum(["editor", "admin"]) }).parse(await c.req.json());
    await changeMember(db(c), c.var.pageId, { userId: c.var.userId, role: c.var.role, staffOf: c.var.staffOf }, c.req.param("userId"), { role });
    return c.json({ ok: true });
  })
  .delete("/people/:userId", async (c) => {
    await changeMember(db(c), c.var.pageId, { userId: c.var.userId, role: c.var.role, staffOf: c.var.staffOf }, c.req.param("userId"), "remove");
    return c.json({ ok: true });
  })
  .delete("/invites/:id", async (c) => {
    if (!canAdmin(c.var.role)) throw new ServiceError("unauthorized", "Only the page's owner or an admin can cancel invites.");
    await revokeInvite(db(c), c.var.pageId, c.req.param("id"));
    return c.json({ ok: true });
  })
  .get("/", async (c) => c.json(await svc.getPageById(db(c), c.var.pageId)))
  .get("/stats", async (c) => {
    const range = await rangeFromQuery(db(c), c.var.pageId, c.req.query());
    if (!range) throw new ServiceError("invalid_input", "Pick a start date before the end date, within three years.");
    return c.json(await getStatsRange(db(c), c.var.pageId, range.from, range.to, c.req.query("block")?.slice(0, 64)));
  })
  // The same numbers as a spreadsheet (UTF-8 CSV that opens in Excel and Google Sheets).
  .get("/stats.csv", async (c) => {
    const range = await rangeFromQuery(db(c), c.var.pageId, c.req.query());
    if (!range) throw new ServiceError("invalid_input", "Pick a start date before the end date, within three years.");
    const page = await svc.getPageById(db(c), c.var.pageId);
    return new Response(await statsCsv(db(c), c.var.pageId, range.from, range.to), {
      headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${page.handle}-stats-${range.from}-to-${range.to}.csv"`, "cache-control": "no-store" },
    });
  })
  .patch("/profile", async (c) => c.json(await svc.updateProfile(db(c), c.var.pageId, profileUpdateSchema.parse(await c.req.json()))))
  .put("/theme", async (c) => {
    const current = await svc.getTheme(db(c), c.var.pageId);
    return c.json(await svc.setTheme(db(c), c.var.pageId, applyThemePatch(current, await c.req.json())));
  })
  .put("/badge", async (c) => {
    const { show } = z.object({ show: z.boolean() }).parse(await c.req.json());
    return c.json(await svc.setShowBadge(db(c), c.var.pageId, show));
  })
  .post("/blocks", async (c) => c.json((await addBlockFromInput(c.env, c.var.pageId, await c.req.json(), c.var.role)).page))
  .put("/blocks/order", async (c) => c.json(await svc.reorderBlocks(db(c), c.var.pageId, reorderSchema.parse(await c.req.json()).ids)))
  .patch("/blocks/:id", async (c) =>
    c.json(await svc.updateBlock(db(c), c.var.pageId, c.req.param("id"), blockPatchSchema.parse(await c.req.json()), c.env.MEDIA, c.var.role)),
  )
  .delete("/blocks/:id", async (c) => c.json(await svc.removeBlock(db(c), c.var.pageId, c.req.param("id"), c.env.MEDIA, { role: c.var.role, files: c.env.FILES })))
  // What removing a product would do right now (deleted, or kept for its buyers or an unpaid checkout), for the confirm.
  .get("/blocks/:id/removal", async (c) => {
    requireStore(c.env);
    return c.json(await svc.productRemoval(db(c), c.var.pageId, c.req.param("id"), c.var.role));
  })
  // A product's file (the raw body), streamed into the private FILES bucket: its name in x-file-name (URL-encoded),
  // its type in Content-Type, and its size in Content-Length. ?replace=<file id> uploads a new version of a file.
  .post("/blocks/:id/files", async (c) => {
    requireStore(c.env);
    const length = c.req.header("content-length");
    if (!length || !/^\d+$/.test(length)) throw new ServiceError("invalid_input", "Send the file's size (Content-Length).");
    let name = "";
    try {
      name = decodeURIComponent(c.req.header("x-file-name") ?? "");
    } catch {
      throw new ServiceError("invalid_input", "Send the file's name (x-file-name, URL-encoded).");
    }
    if (!name.trim()) throw new ServiceError("invalid_input", "Send the file's name (x-file-name, URL-encoded).");
    const upload = { name, type: c.req.header("content-type") ?? "", size: Number(length), body: c.req.raw.body, replace: c.req.query("replace") };
    return c.json(await addProductFile(c.env, { pageId: c.var.pageId, role: c.var.role, blockId: c.req.param("id"), ...upload }));
  })
  .delete("/blocks/:id/files/:fileId", async (c) => {
    requireStore(c.env);
    return c.json(await removeProductFile(c.env, { pageId: c.var.pageId, role: c.var.role, blockId: c.req.param("id"), fileId: c.req.param("fileId") }));
  })
  .post("/blocks/:id/image", async (c) => {
    const slot = imageSlot(c);
    if (Number(c.req.header("content-length") ?? 0) > MAX_IMAGE_INPUT_BYTES) throw new ServiceError("too_large", PHOTO_TOO_BIG);
    const body = await readCapped(c.req.raw.body, MAX_IMAGE_INPUT_BYTES, PHOTO_TOO_BIG);
    return c.json(await svc.setBlockImage(db(c), c.env.MEDIA, c.var.pageId, c.req.param("id"), c.req.header("content-type") ?? "", body, slot));
  })
  .post("/blocks/:id/gallery", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > MAX_IMAGE_INPUT_BYTES) throw new ServiceError("too_large", PHOTO_TOO_BIG);
    const body = await readCapped(c.req.raw.body, MAX_IMAGE_INPUT_BYTES, PHOTO_TOO_BIG);
    const alt = (c.req.query("alt") ?? "").slice(0, LIMITS.altText);
    return c.json(await svc.addGalleryImage(db(c), c.env.MEDIA, c.var.pageId, c.req.param("id"), c.req.header("content-type") ?? "", body, alt));
  })
  // Several photos at once, in order: multipart "photo" fields, up to GALLERY_PHOTOS_PER_UPLOAD of them and 20 MB in
  // all. They're checked side by side and added with one write; at the first that can't go in, the ones before it stay.
  .post("/blocks/:id/gallery/photos", async (c) => {
    const most = MAX_IMAGE_INPUT_BYTES + 64 * 1024;
    if (Number(c.req.header("content-length") ?? 0) > most) throw new ServiceError("too_large", PHOTO_TOO_BIG);
    const body = await readCapped(c.req.raw.body, most, PHOTO_TOO_BIG);
    const form = await new Response(body, { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData().catch(() => null);
    const photos = (form?.getAll("photo") ?? []).filter((p): p is File => p instanceof File);
    if (!photos.length || photos.length > GALLERY_PHOTOS_PER_UPLOAD) throw new ServiceError("invalid_input", `Send 1 to ${GALLERY_PHOTOS_PER_UPLOAD} photos as "photo" form fields.`);
    const uploads = await Promise.all(photos.map(async (p) => ({ contentType: p.type, body: await p.arrayBuffer() })));
    return c.json(await svc.addGalleryImages(db(c), c.env.MEDIA, c.var.pageId, c.req.param("id"), uploads));
  })
  .delete("/blocks/:id/image", async (c) => c.json(await svc.removeBlockImage(db(c), c.env.MEDIA, c.var.pageId, c.req.param("id"), imageSlot(c))))
  .post("/socials", async (c) => c.json(await svc.addSocial(db(c), c.var.pageId, socialInputSchema.parse(await c.req.json()).url)))
  .put("/socials/order", async (c) => c.json(await svc.reorderSocials(db(c), c.var.pageId, reorderSchema.parse(await c.req.json()).ids)))
  .delete("/socials/:id", async (c) => c.json(await svc.removeSocial(db(c), c.var.pageId, c.req.param("id"))))
  .post("/avatar", async (c) => {
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > MAX_IMAGE_INPUT_BYTES) throw new ServiceError("too_large", PHOTO_TOO_BIG);
    const key = await storeAvatar(c.env, c.var.pageId, c.req.header("content-type") ?? "", await readCapped(c.req.raw.body, MAX_IMAGE_INPUT_BYTES, PHOTO_TOO_BIG));
    return c.json(await svc.setAvatar(db(c), c.env.MEDIA, c.var.pageId, key));
  })
  // A short looping video as the profile photo: multipart "video" (MP4) and "image" (its first frame).
  .post("/avatar/video", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > MAX_VIDEO_BYTES + MAX_AVATAR_BYTES + 64 * 1024) throw new ServiceError("too_large", "Videos can be at most 8 MB. Try a shorter clip.");
    const form = await c.req.parseBody();
    const image = form.image instanceof File ? form.image : null;
    const video = form.video instanceof File ? form.video : null;
    if (!image || !video) throw new ServiceError("invalid_input", "Upload an MP4 video.");
    return c.json(
      await svc.setAvatarVideo(db(c), c.env.MEDIA, c.var.pageId, { type: image.type, body: await image.arrayBuffer() }, { type: video.type, body: await video.arrayBuffer() }),
    );
  })
  .get("/avatar/ai", async (c) => c.json({ left: await aiPhotosLeft(db(c), c.var.pageId) }))
  // Makes an AI photo (restyle the current one, or from a description). It isn't used until picked.
  .post("/avatar/ai", async (c) => {
    const input = z.object({ style: z.enum(AI_PHOTO_STYLE_IDS), description: z.string().max(AI_PHOTO_DESCRIPTION_MAX).optional() }).parse(await c.req.json());
    const page = await db(c).query.pages.findFirst({ columns: { id: true, avatarKey: true }, where: eq(pages.id, c.var.pageId) });
    return c.json(await makeAiPhoto(aiOf(c.env), db(c), c.env.MEDIA, page!, input));
  })
  .post("/avatar/use", async (c) => c.json(await svc.useAvatarCandidate(db(c), c.env.MEDIA, c.var.pageId, z.object({ key: z.string().max(200) }).parse(await c.req.json()).key)))
  .get("/reminders", async (c) => c.json(await pendingReminders(db(c), c.var.pageId)))
  // A store's newest products, for picking which ones show (prices formatted like on the page).
  .get("/shop-products", async (c) => {
    if (!(await allow(c.env.VISITOR_LIMITER, c.req.raw, "shop-products"))) throw new ServiceError("rate_limited", "That's a lot of stores at once. Wait a minute and try again.");
    const store = await readStore(c.req.query("url") ?? "");
    const views = shopItemViews({ currency: store.currency, items: store.products.map((p) => ({ ...p, url: `${store.origin}/products/${p.handle}` })) });
    return c.json({ origin: store.origin, name: store.name, products: views.map((v, i) => ({ handle: v.handle, title: v.title, price: v.price, compareAt: v.compareAt, soldOut: v.soldOut, image: store.products[i]!.image })) });
  })
  // The store: hidden until STORE_ENABLED, and "almost ready" until migration 0008 has run. Owners and admins see the
  // page's Stripe status (editors are refused by roleGate); only the owner connects or disconnects Stripe. `pricing` is
  // what selling costs on this deployment (services/fees.ts), so the editor says what checkout will charge.
  .get("/store", async (c) => {
    requireStore(c.env);
    const pricing = sellingTerms(c.env);
    if (!(await storeReady(db(c)))) return c.json({ ready: false, ...NOT_CONNECTED, settings: DEFAULT_STORE_SETTINGS, pro: NO_PRO, taxProblem: null, pricing });
    const settings = await readStoreSettings(db(c), c.var.pageId);
    return c.json({
      ready: true,
      ...(await sellerStatus(c.env, c.var.pageId)),
      settings,
      pro: await platformBilling(c.env).status(c.var.pageId),
      taxProblem: await taxProblem(c.env, c.var.pageId, settings),
      pricing,
    });
  })
  // The refund policy every buyer agrees to, and "Charge sales tax" (Stripe Tax on this page's checkouts).
  .patch("/store/settings", async (c) => {
    await requireStoreTables(c);
    return c.json({ settings: await updateStoreSettings(c.env, c.var.pageId, storeSettingsPatchSchema.parse(await c.req.json())) });
  })
  .get("/store/discounts", async (c) => {
    await requireStoreTables(c);
    return c.json({ discounts: await listDiscounts(db(c), c.var.pageId) });
  })
  .post("/store/discounts", async (c) => {
    await requireStoreTables(c);
    return c.json({ discounts: await addDiscount(db(c), c.var.pageId, discountInputSchema.parse(await c.req.json())) });
  })
  .delete("/store/discounts/:code", async (c) => {
    await requireStoreTables(c);
    return c.json({ discounts: await removeDiscount(db(c), c.var.pageId, c.req.param("code")) });
  })
  // Sales (services/sales.ts): owners and admins only, like everything under /store (roleGate refuses editors, so
  // buyers' emails never reach them). Never an order's download secret.
  .get("/store/orders", async (c) => {
    await requireStoreTables(c);
    return c.json(await listSales(c.env, c.var.pageId, listQuerySchema.parse({ cursor: c.req.query("cursor") || undefined, limit: c.req.query("limit") || undefined })));
  })
  .post("/store/orders/:id/resend", async (c) => {
    await requireStoreTables(c);
    return c.json(await resendSale(c.env, c.var.pageId, c.req.param("id"), new URL(c.req.url).origin));
  })
  .post("/store/orders/:id/shipped", async (c) => {
    await requireStoreTables(c);
    const body = await c.req.text();
    const input = shippedInputSchema.parse(body.trim() ? JSON.parse(body) : {});
    return c.json(await markShipped(c.env, c.var.pageId, c.req.param("id"), input, new URL(c.req.url).origin));
  })
  // A dispute's evidence, as a file to keep and paste into Stripe.
  .get("/store/orders/:id/evidence", async (c) => {
    await requireStoreTables(c);
    const evidence = await saleEvidence(c.env, c.var.pageId, c.req.param("id"));
    return new Response(JSON.stringify(evidence, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="stomp-order-${evidence.order.id}-evidence.json"`,
        "cache-control": "private, no-store",
      },
    });
  })
  // Pro (platform billing, billing/): no fee on the page's sales for a monthly price on the site's own Stripe account,
  // where the deployment sells it (services/fees.ts). Owners and admins buy it on Stripe's checkout and manage it in
  // Stripe's portal (roleGate refuses editors); the portal stays open to pages that have Pro after it stops selling.
  .post("/store/pro/checkout", async (c) => {
    if (c.var.staffOf) throw new ServiceError("unauthorized", STAFF_NO_PRO);
    await requireStoreTables(c);
    if (!sellingTerms(c.env).pro) throw new ServiceError("not_ready", "Pro isn't available yet.");
    // The screen Stripe sends the buyer back to: a name from the list, never an address (Settings → Selling unless said).
    const body = await c.req.text();
    const { back } = z.object({ back: z.enum(PRO_RETURN_SCREENS).optional() }).parse(body.trim() ? JSON.parse(body) : {});
    return c.json(await platformBilling(c.env).startCheckout({ pageId: c.var.pageId, userId: c.var.userId, origin: new URL(c.req.url).origin, back }));
  })
  .post("/store/pro/portal", async (c) => {
    if (c.var.staffOf) throw new ServiceError("unauthorized", STAFF_NO_PRO);
    await requireStoreTables(c);
    return c.json(await platformBilling(c.env).openPortal({ pageId: c.var.pageId, origin: new URL(c.req.url).origin }));
  })
  // The page's own domain (services/domains.ts), for owners and admins (roleGate refuses editors): 404 while custom
  // domains are off on this site.
  .get("/domain", async (c) => c.json(await domainState(c.env, c.var.pageId)))
  .put("/domain", async (c) => {
    const { hostname } = z.object({ hostname: z.string().max(300) }).parse(await c.req.json());
    return c.json(await connectDomain(c.env, c.var.pageId, c.var.userId, hostname));
  })
  .delete("/domain", async (c) => {
    await removeDomain(c.env, c.var.pageId);
    return c.json(await domainState(c.env, c.var.pageId));
  })
  // The domain plan (platform billing): a yearly price that covers a custom domain on a page no Agency account covers.
  // Owners and admins buy it on Stripe's checkout and manage it in Stripe's portal (roleGate refuses editors).
  .post("/domain/plan/checkout", async (c) => {
    if (c.var.staffOf) throw new ServiceError("unauthorized", STAFF_NO_DOMAIN_PLAN);
    return c.json(await domainPlanCheckout(c.env, { pageId: c.var.pageId, userId: c.var.userId, origin: new URL(c.req.url).origin }));
  })
  .post("/domain/plan/portal", async (c) => {
    if (c.var.staffOf) throw new ServiceError("unauthorized", STAFF_NO_DOMAIN_PLAN);
    return c.json(await domainPlanPortal(c.env, { pageId: c.var.pageId, origin: new URL(c.req.url).origin }));
  })
  .post("/store/connect", async (c) => {
    await requireStoreOwner(c);
    return c.json(await onboardingLink(c.env, c.var.pageId, c.var.userId, new URL(c.req.url).origin));
  })
  .post("/store/disconnect", async (c) => {
    await requireStoreOwner(c);
    return c.json({ ready: true, ...(await disconnectSeller(db(c), c.var.pageId)) });
  })
  // What the page uses of its plan's limits (Settings → Usage), for anyone who manages it.
  .get("/usage", async (c) => c.json(await pageUsage(c.env, c.var.pageId, c.var.userId)))
  // limit: how many the page's plan allows (services/plans.ts), so the editor knows when to stop offering more.
  .get("/connections", async (c) => {
    const [ready, contactsReady, connections, removed, { limits }] = await Promise.all([
      connectionsReady(c.env),
      contactKindsReady(c.env),
      connectionsWithProgress(c.env, c.var.pageId, c.var.userId, new URL(c.req.url).origin),
      connectionsRemovedFrom(db(c), c.var.pageId, c.var.userId),
      pageLimits(c.env, c.var.pageId),
    ]);
    return c.json({ ready, connections, removed, limit: limits.connections, counted: await countedConnections(c.env, c.var.pageId), contactsReady });
  })
  .post("/connections", async (c) => c.json(await addConnection(c.env, c.var.pageId, connectionInputSchema.parse(await c.req.json()), await connectionActor(c))))
  .patch("/connections/:id", async (c) => c.json(await updateConnection(c.env, c.var.pageId, c.req.param("id"), connectionOptionsSchema.parse(await c.req.json()), await connectionActor(c))))
  .post("/connections/:id/send-all", async (c) => c.json(await sendEveryoneSoFar(c.env, c.var.pageId, c.req.param("id"), await connectionActor(c), new URL(c.req.url).origin)))
  .post("/connections/:id/restore", async (c) => c.json(await restoreConnection(c.env, c.var.pageId, c.req.param("id"), c.var.userId)))
  .post("/connections/:id/test", async (c) => c.json(await testConnection(c.env, c.var.pageId, c.req.param("id"), c.var.userId)))
  .delete("/connections/:id", async (c) => {
    return c.json({ ok: true, removedFrom: await removeConnection(db(c), c.var.pageId, c.req.param("id"), c.var.userId) });
  })
  // Webhooks (services/webhooks.ts): the page's events, signed, to addresses its owner or an admin picks. limit is how
  // many the plan allows, and deliveries what the page has sent today of its daily number.
  .get("/webhooks", async (c) => {
    const [ready, endpoints, { limits }, today] = await Promise.all([webhooksReady(c.env), listEndpoints(c.env, actorOf(c)), pageLimits(c.env, c.var.pageId), usageToday(db(c), pageDeliveryKey(c.var.pageId))]);
    return c.json({ ready, endpoints, limit: limits.webhookEndpoints, deliveries: { today, limit: limits.webhookDeliveriesPerDay } });
  })
  .post("/webhooks", async (c) => c.json(await addEndpoint(c.env, actorOf(c), await c.req.json())))
  .patch("/webhooks/:id", async (c) => c.json(await updateEndpoint(c.env, actorOf(c), c.req.param("id"), await c.req.json())))
  .delete("/webhooks/:id", async (c) => {
    await removeEndpoint(c.env, actorOf(c), c.req.param("id"));
    return c.json({ ok: true });
  })
  .post("/webhooks/:id/test", async (c) => c.json(await sendTest(c.env, actorOf(c), c.req.param("id"))))
  .get("/webhooks/:id/deliveries", async (c) => c.json({ deliveries: await listDeliveries(c.env, actorOf(c), c.req.param("id")) }))
  .patch("/kit", async (c) => c.json(await svc.updateKit(db(c), c.var.pageId, kitPatchSchema.parse(await c.req.json()))))
  // The verified badge: pick a profile or website, get a code, then check (services/verify.ts).
  // These need only the page's social icons (what can be verified), not the whole page.
  .get("/settings/verify", async (c) => c.json(await verifyState(db(c), await svc.getPageSocials(db(c), c.var.pageId))))
  .post("/settings/verify", async (c) => {
    const target = z.object({ kind: z.enum(["website", ...VERIFY_PLATFORMS]), url: z.string().trim().min(1).max(2048) }).parse(await c.req.json());
    const page = await svc.getPageSocials(db(c), c.var.pageId);
    await startVerification(db(c), page, target);
    return c.json(await verifyState(db(c), page));
  })
  .post("/settings/verify/check", async (c) => {
    const result = await checkVerification(db(c), { id: c.var.pageId });
    return c.json({ ...result, page: await svc.getPageById(db(c), c.var.pageId) });
  })
  .delete("/settings/verify", async (c) => {
    await removeVerification(db(c), c.var.pageId);
    return c.json(await svc.getPageById(db(c), c.var.pageId));
  })
  .patch("/settings", async (c) => c.json(await svc.updateSettings(db(c), c.var.pageId, settingsPatchSchema.parse(await c.req.json()))))
  // "Require passkeys for everyone who manages this page": owners and admins (roleGate), and turning it on needs a
  // passkey sign-in, so nobody locks themselves out.
  .get("/settings/passkeys", async (c) => c.json(await requirePasskeyState(db(c), c.var.pageId, { sessionId: c.var.sessionId, role: c.var.role })))
  .put("/settings/passkeys", async (c) => {
    const { on } = z.object({ on: z.boolean() }).parse(await c.req.json());
    if (await setRequirePasskey(db(c), c.var.pageId, on, { userId: c.var.userId, sessionId: c.var.sessionId, role: c.var.role })) {
      // The page's owner and admins hear about it, whoever changed it.
      const by = (await db(c).query.users.findFirst({ columns: { email: true }, where: eq(users.id, c.var.userId) }))?.email ?? "Someone";
      c.executionCtx.waitUntil(notifyRequirePasskeyChanged(c.env, c.var.pageId, by, on, new URL(c.req.url).origin).catch((e: unknown) => console.error("Require passkeys email failed", e)));
    }
    return c.json(await requirePasskeyState(db(c), c.var.pageId, { sessionId: c.var.sessionId, role: c.var.role }));
  })
  .post("/share-image", async (c) => {
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > MAX_IMAGE_INPUT_BYTES) throw new ServiceError("too_large", PHOTO_TOO_BIG);
    return c.json(await svc.setShareImage(db(c), c.env.MEDIA, c.var.pageId, c.req.header("content-type") ?? "", await readCapped(c.req.raw.body, MAX_IMAGE_INPUT_BYTES, PHOTO_TOO_BIG)));
  })
  .post("/header/:which{cover|logo}", async (c) => {
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > MAX_IMAGE_INPUT_BYTES) throw new ServiceError("too_large", PHOTO_TOO_BIG);
    const field = c.req.param("which") === "cover" ? "coverKey" : "logoKey";
    return c.json(await svc.setHeaderImage(db(c), c.env.MEDIA, c.var.pageId, field, c.req.header("content-type") ?? "", await readCapped(c.req.raw.body, MAX_IMAGE_INPUT_BYTES, PHOTO_TOO_BIG)));
  })
  .delete("/header/:which{cover|logo}", async (c) => c.json(await svc.setHeaderImage(db(c), c.env.MEDIA, c.var.pageId, c.req.param("which") === "cover" ? "coverKey" : "logoKey", null, null)))
  // A photo background, or a short video with its still frame: multipart "image" (and "video").
  .post("/backdrop", async (c) => {
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > MAX_VIDEO_BYTES + MAX_IMAGE_INPUT_BYTES + 64 * 1024) throw new ServiceError("too_large", "Videos can be at most 8 MB. Try a shorter clip.");
    const form = await c.req.parseBody();
    const image = form.image instanceof File ? form.image : null;
    const video = form.video instanceof File ? form.video : null;
    if (!image) throw new ServiceError("invalid_input", "Upload a photo (or a video and its first frame).");
    return c.json(
      await svc.setBackdrop(db(c), c.env.MEDIA, c.var.pageId, {
        image: { type: image.type, body: await image.arrayBuffer() },
        ...(video && { video: { type: video.type, body: await video.arrayBuffer() } }),
      }),
    );
  })
  .delete("/backdrop", async (c) => c.json(await svc.setBackdrop(db(c), c.env.MEDIA, c.var.pageId, null)))
  .delete("/share-image", async (c) => c.json(await svc.setShareImage(db(c), c.env.MEDIA, c.var.pageId, null, null)))
  .post("/import", async (c) => {
    const { source, replace } = z.object({ source: z.string().min(1).max(300), replace: z.boolean().default(false) }).parse(await c.req.json());
    return c.json(await importFromLinktree(c.env, c.var.pageId, source, { replace }));
  })
  .get("/visitors", async (c) => {
    const [subs, messages] = await Promise.all([listSubscribers(db(c), c.var.pageId), listMessages(db(c), c.var.pageId)]);
    return c.json({
      subscribers: { confirmed: subs.filter((s) => s.status === "confirmed").length, pending: subs.filter((s) => s.status === "pending").length },
      messages,
    });
  })
  .put("/visitors", async (c) => {
    const settings = z.object({ allowSubscribe: z.boolean().optional(), allowMessages: z.boolean().optional() }).parse(await c.req.json());
    await setVisitorSettings(db(c), c.var.pageId, settings);
    return c.json(await svc.getPageById(db(c), c.var.pageId));
  })
  .get("/subscribers.csv", async (c) => {
    const page = await svc.getPageById(db(c), c.var.pageId);
    c.header("content-type", "text/csv; charset=utf-8");
    c.header("content-disposition", `attachment; filename="stomp-${page.handle}-subscribers.csv"`);
    return c.body(subscribersCsv(await listSubscribers(db(c), c.var.pageId)));
  })
  // Contacts (services/contacts.ts): the people the owner met. Owners and admins only, like messages (ADMIN_ONLY).
  .get("/contacts", async (c) => {
    const since = Number(c.req.query("since"));
    const q = { search: c.req.query("search")?.slice(0, 100), tag: c.req.query("tag")?.slice(0, 100), ...(Number.isFinite(since) && since > 0 && { since }) };
    const [list, tag] = await Promise.all([listContacts(db(c), c.var.pageId, q), readContactTag(db(c), c.var.pageId)]);
    return c.json({ contacts: list, tag });
  })
  // Added by hand, from a message (with the message as the note), or from a scan once it's checked: where it came from
  // (sourceDetail), and swapBack to send this page's card to the scanned stomp.to page too. swappedBack says whether it
  // went, and swapBackNote why not (sendCardBack has its own daily caps).
  .post("/contacts", async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const source = z.enum(["manual", "message", "scan"], { error: "Contacts are added by hand, from a message or from a scan." }).default("manual").parse(body.source);
    const { sourceDetail, swapBack } = z.object({ sourceDetail: z.string().max(CONTACT_LIMITS.sourceDetail).nullish(), swapBack: z.boolean().optional() }).parse(body);
    const contact = await addContact(c.env, c.var.pageId, body, source, { sourceDetail: source === "scan" ? sourceDetail : null });
    if (source !== "scan" || !swapBack || !sourceDetail) return c.json(contact);
    const page = await svc.getPageById(db(c), c.var.pageId);
    const back = await sendCardBack(c.env, page, sourceDetail, new URL(c.req.url).origin);
    return c.json({ ...contact, swappedBack: back.sent, ...(!back.sent && { swapBackNote: back.why }) });
  })
  // Scan: a QR code's text (JSON { qr }) or a card's photos (multipart "front", and "back" if it has one, up to 2 MB
  // each), read into a draft the owner checks before saving. Photos are read and never stored.
  .post("/contacts/scan", async (c) => {
    const page = await svc.getPageById(db(c), c.var.pageId);
    const origin = new URL(c.req.url).origin;
    if (!(c.req.header("content-type") ?? "").startsWith("multipart/form-data")) {
      const { qr } = z.object({ qr: z.string().trim().min(1, "That code was empty. Try scanning it again.").max(4000, "That code is too long to read.") }).parse(await c.req.json());
      return c.json(await resolveScan(c.env, db(c), c.var.userId, page, { qr }, { origin }));
    }
    if (Number(c.req.header("content-length") ?? 0) > 2 * SCAN_PHOTO_BYTES + 64 * 1024) throw new ServiceError("too_large", SCAN_PHOTO_TOO_BIG);
    const form = await c.req.parseBody();
    const files = [form.front, form.back].filter((f): f is File => f instanceof File && f.size > 0);
    if (!files.length) throw new ServiceError("invalid_input", "Add a photo of the card.");
    const images: Uint8Array[] = [];
    for (const f of files) {
      if (f.size > SCAN_PHOTO_BYTES) throw new ServiceError("too_large", SCAN_PHOTO_TOO_BIG);
      const bytes = new Uint8Array(await f.arrayBuffer());
      const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
      const png = bytes[0] === 0x89 && bytes[1] === 0x50;
      const webp = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57;
      if (!jpeg && !png && !webp) throw new ServiceError("invalid_input", "That isn't a photo. Try a JPEG or PNG.");
      images.push(bytes);
    }
    return c.json(await resolveScan(c.env, db(c), c.var.userId, page, { images }, { origin }));
  })
  .put("/contacts/tag", async (c) => {
    const { tag, until } = z.object({ tag: z.string().max(200).nullable(), until: z.number().nullable() }).parse(await c.req.json());
    await setContactTag(db(c), c.var.pageId, tag, until);
    return c.json({ tag: await readContactTag(db(c), c.var.pageId) });
  })
  .get("/contacts.csv", async (c) => {
    const page = await svc.getPageById(db(c), c.var.pageId);
    return new Response(contactsCsv(await listContacts(db(c), c.var.pageId)), {
      headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="stomp-${page.handle}-contacts.csv"`, "cache-control": "private, no-store" },
    });
  })
  .get("/contacts.vcf", async (c) => {
    const page = await svc.getPageById(db(c), c.var.pageId);
    return new Response(contactsVcf(await listContacts(db(c), c.var.pageId)), {
      headers: { "content-type": "text/vcard; charset=utf-8", "content-disposition": `attachment; filename="stomp-${page.handle}-contacts.vcf"`, "cache-control": "private, no-store" },
    });
  })
  .get("/contacts/:file{[A-Za-z0-9]+\\.vcf}", async (c) => {
    const contact = await getContact(db(c), c.var.pageId, c.req.param("file").slice(0, -4));
    // The name as the file's name, without characters a file name can't hold.
    const file = contact.name.replace(/[\\/:*?"<>|\r\n]+/g, " ").trim() || "contact";
    return new Response(contactVcf(contact), {
      headers: {
        "content-type": "text/vcard; charset=utf-8",
        "content-disposition": `attachment; filename="${file.replace(/[^\x20-\x7e]/g, "").trim() || "contact"}.vcf"; filename*=UTF-8''${encodeURIComponent(`${file}.vcf`)}`,
        "cache-control": "private, no-store",
      },
    });
  })
  .patch("/contacts/:id", async (c) => c.json(await updateContact(db(c), c.var.pageId, c.req.param("id"), await c.req.json())))
  .delete("/contacts/:id", async (c) => {
    await removeContact(db(c), c.var.pageId, c.req.param("id"));
    return c.json({ ok: true });
  })
  .post("/ai/draft", async (c) => {
    const { description } = z.object({ description: z.string().max(2000) }).parse(await c.req.json());
    return c.json(await buildFromDescription(c.env, db(c), c.var.userId, c.var.pageId, description));
  })
  // A church's page from the facts it types in: what was added, and what was skipped and why (services/starters.ts).
  .post("/starter/church", async (c) => c.json(await startChurchPage(c.env, db(c), c.var.userId, c.var.pageId, await c.req.json())))
  // A digital business card from a short form: the Full card first, with Swap contacts on (services/starters.ts).
  .post("/starter/card", async (c) => c.json(await startCardPage(c.env, db(c), c.var.userId, c.var.pageId, await c.req.json())))
  .get("/summary", async (c) => c.json({ summary: await latestSummary(db(c), c.var.pageId) }))
  .delete("/avatar", async (c) => c.json(await svc.setAvatar(db(c), c.env.MEDIA, c.var.pageId, null)));

const staffInputSchema = z.object({ email: z.string().trim().toLowerCase().max(254).pipe(z.email("Enter a valid email address.")) });

const rememberPage = (c: Context<AppEnv>, pageId: string) => setCookie(c, ACTIVE_PAGE_COOKIE, pageId, { path: "/", httpOnly: true, secure: true, sameSite: "Lax", maxAge: 60 * 60 * 24 * 365 });

export const apiRoutes = new Hono<AppEnv>()
  // A new page (the first, or another one): the editor works on it from now on.
  // Agency staff can make it for an account they're staff for (forAccount): the account owns it, a client page.
  .post("/api/page", requireUser, async (c) => {
    const { handle, forAccount } = handleInputSchema.extend({ forAccount: z.string().max(64).optional() }).parse(await c.req.json());
    const created = await svc.newPage(c.env, c.var.userId, handle, { forAccount });
    rememberPage(c, created.id);
    return c.json(created);
  })
  // All my pages: every page this person manages, with its numbers. Pages that require a passkey this session wasn't
  // signed in with show none.
  .get("/api/pages", requireUser, async (c) => {
    const database = db(c);
    const [links, passkeySession] = await Promise.all([staffAccountsOf(database, c.var.userId), isPasskeySession(database, c.var.sessionId)]);
    const lockedPages = await passkeyPageIds(database, c.var.userId, links);
    return c.json({ pages: await listMyPages(c.env, c.var.userId, async (id) => lockedPages.has(id) && !passkeySession, Date.now(), links) });
  })
  // People who manage several pages pick the one the editor works on.
  .post("/api/pages/active", requireUser, async (c) => {
    const { pageId } = z.object({ pageId: z.string().max(64) }).parse(await c.req.json());
    const list = await accessiblePages(db(c), c.var.userId);
    if (!list.some((p) => p.pageId === pageId)) throw new ServiceError("not_found", "You don't manage that page.");
    rememberPage(c, pageId);
    return c.json({ ok: true });
  })
  // The account's own plan (Agency) and its staff, for Settings → Plan and Staff (services/accountPlan.ts, staff.ts).
  .get("/api/account/plan", requireUser, async (c) => c.json(await accountPlan(c.env, c.var.userId)))
  .post("/api/account/plan/checkout", requireUser, async (c) => {
    const clients = (await clientPagesOf(db(c), c.var.userId)).length;
    return c.json(await platformBilling(c.env).startAgencyCheckout({ userId: c.var.userId, origin: new URL(c.req.url).origin, clients }));
  })
  .post("/api/account/plan/portal", requireUser, async (c) => c.json(await platformBilling(c.env).openAgencyPortal({ userId: c.var.userId, origin: new URL(c.req.url).origin })))
  .get("/api/account/staff", requireUser, async (c) => {
    const [list, limit, staffFor] = await Promise.all([listStaff(db(c), c.var.userId), staffLimit(c.env, c.var.userId), staffAccountsOf(db(c), c.var.userId)]);
    return c.json({ ...list, limit, staffFor });
  })
  .post("/api/account/staff", requireUser, async (c) => {
    const { email } = staffInputSchema.parse(await c.req.json());
    return c.json(await inviteStaff(c.env, c.var.userId, email, new URL(c.req.url).origin));
  })
  .delete("/api/account/staff/invites/:id", requireUser, async (c) => {
    await revokeStaffInvite(db(c), c.var.userId, c.req.param("id"));
    return c.json({ ok: true });
  })
  .delete("/api/account/staff/:userId", requireUser, async (c) => {
    await removeStaff(db(c), c.var.userId, c.req.param("userId"));
    return c.json({ ok: true });
  })
  .post("/api/account/staff/leave", requireUser, async (c) => {
    const { accountId } = z.object({ accountId: z.string().min(1).max(64) }).parse(await c.req.json());
    await leaveAgency(db(c), c.var.userId, accountId);
    return c.json({ ok: true });
  })
  // API keys for the REST API (services/apiKeys.ts), in Settings → API keys: a person's own, whatever their role. Signed-in
  // sessions only: a key can't make, list or revoke keys. `pages` is what a new key can reach, and which need a passkey.
  .get("/api/account/keys", requireUser, async (c) => {
    const [ready, keys, passkeySession, managed, locked] = await Promise.all([
      apiKeysReady(db(c)),
      listApiKeys(db(c), c.var.userId),
      isPasskeySession(db(c), c.var.sessionId),
      accessiblePages(db(c), c.var.userId),
      passkeyPageIds(db(c), c.var.userId),
    ]);
    return c.json({
      ready,
      keys,
      passkeySession,
      pages: managed.map((p) => ({ id: p.pageId, handle: p.handle, name: p.displayName || p.handle, role: p.role, requiresPasskey: locked.has(p.pageId) })),
    });
  })
  .post("/api/account/keys", requireUser, async (c) => c.json(await createApiKey(c.env, { userId: c.var.userId, sessionId: c.var.sessionId }, await c.req.json())))
  .delete("/api/account/keys/:id", requireUser, async (c) => {
    await revokeApiKey(db(c), c.var.userId, c.req.param("id"));
    return c.json({ ok: true });
  })
  // Settings → Connected apps (services/connectedApps.ts): the OAuth apps this person let in, and Disconnect, which
  // revokes the app's access and removes the webhooks it added for them.
  .get("/api/account/apps", requireUser, async (c) => c.json({ apps: await listConnectedApps(c.env, c.var.userId), can: CONNECTED_APP_CAN }))
  .delete("/api/account/apps/:clientId", requireUser, async (c) => c.json(await disconnectApp(c.env, c.var.userId, c.req.param("clientId"))))
  .get("/api/handle-available", requireUser, async (c) => c.json(await svc.isHandleAvailable(db(c), c.req.query("h") ?? "")))
  // Switches the editor needs before sign-in. The store stays hidden until STORE_ENABLED is "1".
  // Google shows only once its client id and secret are set; passkeys once migration 0010 has added their tables.
  // And the site itself: the host pages live on (as people type it), its help pages and contact address (null without),
  // its sentence for the sign-in screen (options.ts pitch), and whether pages can have their own domains.
  .get("/api/config", async (c) =>
    c.json({
      storeEnabled: storeEnabled(c.env),
      google: googleConfigured(c.env),
      passkeys: await passkeysReady(db(c)),
      host: new URL(c.req.url).host,
      help: c.var.site?.links?.help ?? null,
      contact: contactEmail(c.env),
      signInNote: c.var.site?.pitch?.signInNote ?? null,
      customDomains: !!domainsConfig(c.env),
    }),
  )
  .route("/api/page", page)
  .get("/media/*", (c) => serveMedia(c.env, c.req.path.slice("/media/".length), c.req.header("range")));
