/** @jsxImportSource hono/jsx */
import { and, eq, exists, not, or, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { normalizeHandle } from "../../shared/handles";
import { getDb } from "../db/client";
import { blocks, pageDomains, pageSettings, pages, socials } from "../db/schema";
import type { AppEnv } from "../env";
import { ServiceError } from "../errors";
import { allow } from "../limits";
import { isSameOrigin } from "../origin";
import { contentSitemapXml, pagesSitemapXml, robotsTxt, serverCard, siteLlmsTxt, SITEMAP_LIMIT } from "../render/discovery";
import { ConfirmActionPage, HumanStepPage, MessageFormPage, ReportFormPage, SwapFormPage, SwapSentPage, type SwapValues } from "../render/forms";
import { receiveSwap, swapCard } from "../services/contacts";
import { HomePage } from "../render/home";
import { llmsTxt, privateView, publicProfile } from "../render/machine";
import { NotFoundPage } from "../render/notfound";
import { KitPage, type KitNumbers, PrivatePage, ProfilePage } from "../render/profile";
import { ProductPage, ReceiptPage, type SheetState, ThanksPage } from "../render/product";
import {
  buy, type BuyFields, bumpFor, isPaid, logged, type OrderRow, orderBySession, orderByToken, orderDownloads, type OrderSnapshot, OUTSIDE_US, productAt, type ProductView, providerCheckout, purchaseRef,
} from "../services/checkout";
import { BUSY, findDownload, logDownload, parseRange, playsInParts, underDailyLimit } from "../services/downloads";
import { finishSession } from "../services/orders";
import { readStoreSettings } from "../services/storeSettings";
import { storeEnabled } from "../services/store";
import { sellingTerms } from "../services/fees";
import { kitPdf } from "../render/kitPdf";
import { type C, homePathOf, html, notice, originOf, type Status, xml } from "./respond";
import { unsubscribeDigest } from "../services/digest";
import { stopStartEmails } from "../services/startEmails";
import { qrGif, qrSvg } from "../render/qr";
import { domainsConfig } from "../services/hostnames";
import { clickTarget, recordClick as recordEmailClick, recordOpen as recordEmailOpen } from "../services/emailLog";

/** A 1x1 transparent GIF: the open pixel in tracked emails. */
const OPEN_PIXEL = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (ch) => ch.charCodeAt(0));
import { sendNewSubscriber } from "../services/connections";
import { acceptInvite, ACTIVE_PAGE_COOKIE, peekInvite } from "../services/members";
import { acceptStaffInvite, peekStaffInvite } from "../services/staff";
import { deviceOf, languagesOf } from "../../shared/personalize";
import { checkPagePasscode, getPageByHandle, getPageById, type PageView, unlockLink } from "../services/pages";
import { isLive } from "../../shared/blocks";
import { savedPhotoUrl, vcard } from "../../shared/contact";
import { contactPhotoBase64 } from "../services/contactCards";
import { liveRedirect, readSettings, unlockCookieName, unlockCookieValue, withUtm } from "../services/settings";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { PurchasesCodePage, PurchasesEmailPage, PurchasesListPage } from "../render/purchases";
import { buyerEmail, checkCode, endSession, PURCHASES_COOKIE, purchasesOf, requestCode, SESSION_SECONDS, sessionEmail } from "../services/purchases";
import { storeReady } from "../services/store";
import { currentSession, sessionUserId } from "../auth/session";
import { isPasskeySession, pageRequiresPasskey } from "../auth/passkeys";
import { REMINDER_SAVED, remindMe } from "../services/releases";
import { getStats, isBot, recordClick, recordQrScan, recordView } from "../services/stats";
import { confirmSubscription, fileReport, peekSubscription, removeSubscription, sendMessage, SUBSCRIBE_SENT, subscribe } from "../services/visitors";
import { isHuman, NOT_HUMAN, TURNSTILE_FIELD, type TurnstileAction, turnstileSiteKey } from "../services/turnstile";
import { liveDomainOf } from "../services/pageDomain";

const country = (req: Request) => ((req as Request & { cf?: { country?: string } }).cf?.country ?? "").slice(0, 2);

/** The user-facing message for a failed visitor action, or null for unexpected errors (rethrown). */
function problem(e: unknown): { message: string; status: 400 | 404 | 429 } | null {
  if (e instanceof ServiceError) return { message: e.message, status: e.status === 429 ? 429 : e.status === 404 ? 404 : 400 };
  if (e instanceof z.ZodError) return { message: e.issues[0]?.message ?? "Some of that isn't valid.", status: 400 };
  return null;
}

/**
 * Whether a cross-site form post came from the page's own live domain (services/domains.ts): its Origin is exactly
 * https://<that domain>. Browsers set Origin themselves, so another site can't claim it.
 */
async function fromOwnDomain(c: C): Promise<boolean> {
  const origin = c.req.header("origin");
  if (!origin || !origin.startsWith("https://") || isSameOrigin(c.req.raw)) return false;
  let host: string;
  try {
    const url = new URL(origin);
    if (url.origin !== origin) return false;
    host = url.host;
  } catch {
    return false;
  }
  const db = getDb(c.env.DB);
  const row = await db.select({ id: pages.id }).from(pages).where(eq(pages.handle, normalizeHandle(c.req.param("handle") ?? ""))).get();
  return !!row && (await liveDomainOf(db, row.id)) === host;
}

/**
 * Form posts from our own pages only, with the honeypot empty, the visitor rate limit respected and the Turnstile check
 * passed (services/turnstile.ts). A turned-down check gets `again` (the form back, with what was typed) or a notice.
 * Forms that a page's own domain shows (subscribe, remind) pass `fromDomain`: a post from that domain is taken too,
 * and while Turnstile is on it gets that page instead (one more tap, here, with the check), since Turnstile can't run
 * on the domain.
 */
async function visitorForm(
  c: C,
  action: TurnstileAction,
  again?: (fields: Record<string, string>) => Response | Promise<Response>,
  fromDomain?: (fields: Record<string, string>) => Response | Promise<Response>,
): Promise<Record<string, string> | Response> {
  const own = !isSameOrigin(c.req.raw) && !!fromDomain && (await fromOwnDomain(c));
  if (!isSameOrigin(c.req.raw) && !own) return notice(c, "That didn't work", "Please use the form on the page.", 403);
  const form = await c.req.parseBody();
  const fields = Object.fromEntries(Object.entries(form).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])));
  if (fields.website) return notice(c, "Thanks", "Got it.");
  if (!(await allow(c.env.VISITOR_LIMITER, c.req.raw, "visitor"))) return notice(c, "Slow down", "Too many requests. Try again in a minute.", 429);
  if (own) return turnstileSiteKey(c.env) ? fromDomain!(fields) : fields;
  if (!(await isHuman(c.env, fields[TURNSTILE_FIELD], c.req.raw, action))) return again ? again(fields) : notice(c, "That didn't work", "We couldn't check that you're a person. Go back and try again.", 403);
  return fields;
}

/** The step page for a form sent from the page's own domain while Turnstile is on (visitorForm's `fromDomain`). */
const stepPage = (c: C, form: "subscribe" | "remind", button: string) => async (fields: Record<string, string>) => {
  const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle") ?? "");
  if (!page) return notice(c, "Page not found", "That page doesn't exist.", 404);
  return html(c, <HumanStepPage origin={originOf(c)} page={page} action={`/${page.handle}/${form}`} fields={fields} button={button} />);
};

/** The media kit, when it's on and this visitor may see the page (a private page needs its passcode first). */
async function openKit(c: C): Promise<{ page: PageView; numbers: KitNumbers } | Response> {
  const db = getDb(c.env.DB);
  const page = await getPageByHandle(db, c.req.param("handle") ?? "");
  if (!page || !page.settings.kit.on) return html(c, <NotFoundPage handle={normalizeHandle(c.req.param("handle") ?? "")} />, 404);
  if (page.settings.private && !(await isPageOwner(c, db, page.id))) {
    const expected = await unlockCookieValue(page.id, (await readSettings(db, page.id)).stored);
    if (!expected || getCookie(c, unlockCookieName(page.id)) !== expected) return c.redirect(`/${page.handle}`, 302);
  }
  let numbers: KitNumbers = null;
  if (page.settings.kit.showPageStats) {
    const { totals } = await getStats(db, page.id, 30);
    if (totals.views > 0) numbers = { views: totals.views, clicks: totals.clicks };
  }
  return { page, numbers };
}

/** The product a report is about (its link's slug), or "" when it's about the page. */
const reportedProduct = (raw: string | undefined) => (/^[a-z0-9-]{1,60}$/.test(raw ?? "") ? raw! : "");

/** A private page's passcode, as the profile asks for it: its owner gets in, and so does a device that has the passcode. */
async function passesPasscode(c: C, db: ReturnType<typeof getDb>, page: PageView): Promise<boolean> {
  if (!page.settings.private || (await isPageOwner(c, db, page.id))) return true;
  const expected = await unlockCookieValue(page.id, (await readSettings(db, page.id)).stored);
  return !!expected && getCookie(c, unlockCookieName(page.id)) === expected;
}

/**
 * The product at /:handle/p/:slug, for its page and its buy sheet: 404 while the store is off, or when there's no
 * such product to sell; a private page sends visitors to its passcode first.
 */
async function openProduct(c: C, redirect: 302 | 303): Promise<{ page: PageView; product: ProductView; bump: ProductView | null; policy: string; salesTax: boolean } | Response> {
  if (!storeEnabled(c.env)) return notice(c, "Page not found", "There's nothing at this address.", 404);
  const db = getDb(c.env.DB);
  const page = await getPageByHandle(db, c.req.param("handle") ?? "");
  if (!page) return html(c, <NotFoundPage handle={normalizeHandle(c.req.param("handle") ?? "")} />, 404);
  if (!(await passesPasscode(c, db, page))) return c.redirect(`/${page.handle}`, redirect);
  const product = await productAt(db, page, c.req.param("slug") ?? "");
  if (!product) return notice(c, "Product not found", `${page.displayName || page.handle} isn't selling anything at this address.`, 404, `@${page.handle}`);
  const settings = await readStoreSettings(db, page.id);
  return { page, product, bump: bumpFor(page, product), policy: settings.policyText, salesTax: settings.chargeTax };
}

type OpenProduct = Exclude<Awaited<ReturnType<typeof openProduct>>, Response>;
const productHtml = (c: C, p: OpenProduct, state: SheetState = {}, status: Status = 200) => {
  c.header("cache-control", "private, max-age=0, must-revalidate");
  return html(c, <ProductPage {...p} origin={originOf(c)} country={country(c.req.raw)} state={state} />, status);
};

/** A download's Content-Disposition: always saved as a file, its name in UTF-8 (RFC 5987). */
const attachment = (name: string) => `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/** The thank-you page's cookie: the order's token, only for /<handle>/thanks, for an hour. */
const THANKS_COOKIE = "stomp_order";
const THANKS_COOKIE_SECONDS = 60 * 60;

/**
 * The order of a Checkout Session, recorded as paid if Stripe says so (and if this is what recorded it, its delivery
 * email goes out). When Stripe doesn't answer, the order as it stands (still being finished: the page looks again in
 * a moment). Nothing secret goes to the log.
 */
async function finishOrder(c: C, sessionId: string): Promise<OrderRow | null> {
  try {
    return await finishSession(c.env, sessionId, { origin: originOf(c), defer: (work) => c.executionCtx.waitUntil(work) });
  } catch (e) {
    const order = providerCheckout(c.env, sessionId) ? ((await orderBySession(getDb(c.env.DB), sessionId)) ?? null) : null;
    console.error(`thank-you page: finishing order ${order?.id ?? "(unknown)"} failed: ${logged(e)}`);
    return order;
  }
}

/**
 * The purchases library's door: gone while the store is off, "almost ready" before migration 0008. Its pages are never
 * cached, indexed or sent on as a referrer: the list carries each order's download secret.
 */
async function libraryClosed(c: C): Promise<Response | null> {
  c.header("cache-control", "private, no-store");
  c.header("referrer-policy", "no-referrer");
  c.header("x-robots-tag", "noindex");
  if (!storeEnabled(c.env)) return notice(c, "Page not found", "There's nothing at this address.", 404);
  if (!(await storeReady(getDb(c.env.DB)))) return notice(c, "Almost ready", "Your purchases are almost ready to see here. Your receipt emails have your downloads meanwhile.", 503);
  return null;
}

/**
 * True when the signed-in person owns this page (the editor's preview of a private page). A page that requires passkeys
 * needs a passkey sign-in for this too.
 */
async function isPageOwner(c: C, db: ReturnType<typeof getDb>, pageId: string): Promise<boolean> {
  const session = await currentSession(c);
  if (!session) return false;
  const row = await db.query.pages.findFirst({ columns: { userId: true }, where: eq(pages.id, pageId) });
  if (row?.userId !== session.userId) return false;
  return !(await pageRequiresPasskey(db, pageId)) || (await isPasskeySession(db, session.id));
}

export const publicRoutes = new Hono<AppEnv>()
  // The core's plain home page; a site's own "/" route (options.ts) comes first and replaces it.
  .get("/", (c) => html(c, <HomePage origin={originOf(c)} />))
  .get("/robots.txt", (c) => c.text(robotsTxt(originOf(c))))
  .get("/llms.txt", (c) => {
    c.header("access-control-allow-origin", "*");
    return c.text(siteLlmsTxt(originOf(c), storeEnabled(c.env) ? sellingTerms(c.env) : null, c.var.site, new Date(), !!domainsConfig(c.env)));
  })
  .get("/.well-known/mcp/server-card.json", async (c) => {
    c.header("access-control-allow-origin", "*");
    c.header("cache-control", "public, max-age=3600");
    return c.json(await serverCard(c.env, originOf(c), c.var.site));
  })
  .get("/.well-known/mcp.json", (c) => c.redirect("/.well-known/mcp/server-card.json", 301))
  .get("/sitemap.xml", (c) => xml(c, contentSitemapXml(originOf(c), c.var.site?.discovery)))
  .get("/pages_sitemap.xml", async (c) => {
    const db = getDb(c.env.DB);
    // The same rule as the noindex tag on profiles: only pages with a visible block or a social icon,
    // and never private pages.
    const hasContent = or(
      exists(db.select({ id: blocks.id }).from(blocks).where(and(eq(blocks.pageId, pages.id), eq(blocks.visible, true)))),
      exists(db.select({ id: socials.id }).from(socials).where(eq(socials.pageId, pages.id))),
    );
    const isPrivate = exists(db.select({ id: pageSettings.pageId }).from(pageSettings).where(and(eq(pageSettings.pageId, pages.id), sql`json_extract(${pageSettings.settingsJson}, '$.lock') is not null`)));
    // A page with its own live domain is listed in that domain's sitemap instead.
    const onItsDomain = exists(db.select({ id: pageDomains.pageId }).from(pageDomains).where(and(eq(pageDomains.pageId, pages.id), eq(pageDomains.status, "live"))));
    const list = (where: SQL | undefined) => db.select({ handle: pages.handle, updatedAt: pages.updatedAt }).from(pages).where(where).orderBy(pages.createdAt).limit(SITEMAP_LIMIT);
    // Before migration 0018 there's no page_domains table, and before 0003 no settings table, so no page can be private.
    const rows = await list(and(hasContent, not(isPrivate), not(onItsDomain)))
      .catch(() => list(and(hasContent, not(isPrivate))))
      .catch(() => list(hasContent));
    return xml(c, pagesSitemapXml(originOf(c), rows));
  })
  // A product's own page links here with ?product=<its slug>: the report is about that product (services/takedowns.ts).
  .get("/report", (c) => html(c, <ReportFormPage origin={originOf(c)} handle={(c.req.query("handle") ?? "").slice(0, 64)} product={reportedProduct(c.req.query("product"))} />))
  .post("/report", async (c) => {
    const fields = await visitorForm(c, "report", (f) =>
      html(c, <ReportFormPage origin={originOf(c)} handle={(f.handle ?? "").slice(0, 64)} product={reportedProduct(f.product)} error={NOT_HUMAN} values={f} />, 403),
    );
    if (fields instanceof Response) return fields;
    const product = reportedProduct(fields.product);
    try {
      await fileReport(
        c.env,
        { handle: normalizeHandle((fields.handle ?? "").replace(/^(https?:\/\/)?(www\.)?stomp\.to\//i, "")), product, reason: fields.reason as never, details: fields.details, contact: fields.contact },
        originOf(c),
        // hello@ has the report already; the products' checks run after the reporter has their answer.
        (start) => c.executionCtx.waitUntil(start()),
      );
    } catch (e) {
      const p = problem(e);
      if (!p) throw e;
      return html(c, <ReportFormPage origin={originOf(c)} handle={fields.handle ?? ""} product={product} error={p.message} />, p.status);
    }
    return notice(c, "Report sent", "Thank you. We'll review it, usually within a day.", 200, "Received");
  })

  // The purchases library (services/purchases.ts): an email, then the six-digit code sent to it, then everything bought
  // with it. The email travels in the forms and the session in a cookie on /purchases; neither ever goes in an address.
  .get("/purchases", async (c) => {
    const closed = await libraryClosed(c);
    if (closed) return closed;
    const token = getCookie(c, PURCHASES_COOKIE);
    const email = await sessionEmail(c.env, token);
    if (!email) {
      if (token) deleteCookie(c, PURCHASES_COOKIE, { path: "/purchases", httpOnly: true, secure: true, sameSite: "Lax" });
      return html(c, <PurchasesEmailPage origin={originOf(c)} />);
    }
    return html(c, <PurchasesListPage origin={originOf(c)} email={email} purchases={await purchasesOf(c.env, email)} />);
  })
  .post("/purchases", async (c) => {
    const closed = await libraryClosed(c);
    if (closed) return closed;
    const fields = await visitorForm(c, "purchases", (f) => html(c, <PurchasesEmailPage origin={originOf(c)} error={NOT_HUMAN} email={(f.email ?? "").slice(0, 254)} />, 403));
    if (fields instanceof Response) return fields;
    let email: string;
    try {
      email = buyerEmail(fields.email ?? "");
    } catch (e) {
      const p = problem(e);
      if (!p) throw e;
      return html(c, <PurchasesEmailPage origin={originOf(c)} error={p.message} email={(fields.email ?? "").slice(0, 254)} />, 400);
    }
    // The same answer for every address, and it doesn't wait for the lookup or the email (so its timing says nothing).
    const work = requestCode(c.env, email, originOf(c));
    if (c.env.DEV_MODE === "1") return html(c, <PurchasesCodePage origin={originOf(c)} email={email} devCode={(await work).devCode} />);
    c.executionCtx.waitUntil(work.catch((e) => console.error(`Purchases: sending a code failed: ${logged(e)}`)));
    return html(c, <PurchasesCodePage origin={originOf(c)} email={email} />);
  })
  .post("/purchases/code", async (c) => {
    const closed = await libraryClosed(c);
    if (closed) return closed;
    const fields = await visitorForm(c, "purchases-code", (f) => html(c, <PurchasesCodePage origin={originOf(c)} email={(f.email ?? "").slice(0, 254)} error={NOT_HUMAN} />, 403));
    if (fields instanceof Response) return fields;
    let email: string;
    try {
      email = buyerEmail(fields.email ?? "");
    } catch (e) {
      const p = problem(e);
      if (!p) throw e;
      return html(c, <PurchasesEmailPage origin={originOf(c)} error={p.message} />, 400);
    }
    let token: string;
    try {
      token = await checkCode(c.env, email, (fields.code ?? "").slice(0, 20));
    } catch (e) {
      const p = problem(e);
      if (!p) throw e;
      return html(c, <PurchasesCodePage origin={originOf(c)} email={email} error={p.message} />, 400);
    }
    setCookie(c, PURCHASES_COOKIE, token, { path: "/purchases", httpOnly: true, secure: true, sameSite: "Lax", maxAge: SESSION_SECONDS });
    return c.redirect("/purchases", 303);
  })
  .post("/purchases/signout", async (c) => {
    const closed = await libraryClosed(c);
    if (closed) return closed;
    if (!isSameOrigin(c.req.raw)) return notice(c, "That didn't work", "Please use the button on the page.", 403);
    await endSession(c.env, getCookie(c, PURCHASES_COOKIE));
    deleteCookie(c, PURCHASES_COOKIE, { path: "/purchases", httpOnly: true, secure: true, sameSite: "Lax" });
    return c.redirect("/purchases", 303);
  })

  // An invite to help manage a page, to take it over (a handover), or to join an Agency account's staff: sign in with
  // the invited address, then accept.
  .get("/invite", async (c) => {
    const token = c.req.query("t") ?? "";
    const db = getDb(c.env.DB);
    const invite = await peekInvite(db, token);
    const staff = invite ? null : await peekStaffInvite(db, token);
    if (!invite && !staff) return notice(c, "Invite expired", "That invite has expired or was already used. Ask for a new one.", 404);
    if (!(await sessionUserId(c))) return c.redirect(`/login?next=${encodeURIComponent(`/invite?t=${token}`)}`, 302);
    if (!invite) {
      const body = `${staff!.accountEmail} invited you to help run their pages on stomp.to. You'll have their role on every page they run, as an admin at most. They can remove you at any time.`;
      return html(c, <ConfirmActionPage origin={originOf(c)} title={`Join ${staff!.accountEmail}'s team?`} body={body} action="/invite" token={token} button="Join the team" />);
    }
    if (invite.role === "owner") {
      const body = `You'll own ${new URL(c.req.url).host}/${invite.handle} and what comes with it: the page and its settings, its stats, its subscribers and messages, and the people who help with it. Its current owner stays on as an admin, and can leave any time.`;
      return html(c, <ConfirmActionPage origin={originOf(c)} title={`Take over ${invite.pageName}?`} body={body} action="/invite" token={token} button="Accept the page" />);
    }
    const what = invite.role === "admin" ? "change its content, look and settings, and see its subscribers" : "change its content and look";
    return html(c, <ConfirmActionPage origin={originOf(c)} title={`Help manage ${invite.pageName}?`} body={`You'll be able to ${what}. The owner can remove you at any time.`} action="/invite" token={token} button="Accept" />);
  })
  .post("/invite", async (c) => {
    if (!isSameOrigin(c.req.raw)) return notice(c, "That didn't work", "Please use the button on the invite page.", 403);
    const userId = await sessionUserId(c);
    if (!userId) return c.redirect("/login", 302);
    const form = await c.req.parseBody();
    const token = String(form.t ?? "");
    try {
      // A staff invite: off to every page they can help run now.
      if (!(await peekInvite(getDb(c.env.DB), token)) && (await peekStaffInvite(getDb(c.env.DB), token))) {
        await acceptStaffInvite(c.env, userId, token);
        return c.redirect("/edit/pages", 302);
      }
      const { pageId } = await acceptInvite(c.env, userId, token);
      setCookie(c, ACTIVE_PAGE_COOKIE, pageId, { path: "/", httpOnly: true, secure: true, sameSite: "Lax", maxAge: 60 * 60 * 24 * 365 });
      return c.redirect("/edit", 302);
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      const status = e.code === "unauthorized" ? 403 : e.code === "invalid_token" ? 404 : e.code === "limit_reached" ? 422 : e.code === "not_ready" ? 503 : 400;
      return notice(c, "Couldn't accept the invite", e.message, status);
    }
  })
  .get("/s/confirm", async (c) => {
    const token = c.req.query("t") ?? "";
    const sub = await peekSubscription(getDb(c.env.DB), token);
    if (!sub) return notice(c, "Link expired", "That link isn't valid any more. Subscribe again from the page.", 404);
    if (sub.status === "confirmed") return notice(c, "You're subscribed", `You'll get updates from ${sub.pageName}.`, 200, `@${sub.handle}`);
    return html(c, <ConfirmActionPage origin={originOf(c)} title={`Subscribe to ${sub.pageName}?`} body={`${sub.pageName} will get your email address and send you updates.`} action="/s/confirm" token={token} button="Confirm subscription" />);
  })
  .post("/s/confirm", async (c) => {
    const form = await c.req.parseBody();
    try {
      const sub = await confirmSubscription(getDb(c.env.DB), String(form.t ?? ""));
      // Off to the owner's newsletter tools, if they connected any.
      if (sub.justConfirmed) c.executionCtx.waitUntil(sendNewSubscriber(c.env, sub.id, originOf(c)).catch((e) => console.error("connections", e)));
      return notice(c, "You're subscribed", `You'll get updates from ${sub.pageName}. Every email from them should let you unsubscribe.`, 200, `@${sub.handle}`);
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      return notice(c, "Link expired", "That link isn't valid any more. Subscribe again from the page.", 404);
    }
  })
  .get("/s/remove", async (c) => {
    const token = c.req.query("t") ?? "";
    const sub = await peekSubscription(getDb(c.env.DB), token);
    if (!sub) return notice(c, "Already removed", "That address isn't on the list.");
    return html(c, <ConfirmActionPage origin={originOf(c)} title={`Leave ${sub.pageName}'s list?`} body={`We'll delete your address from ${sub.pageName}'s subscribers.`} action="/s/remove" token={token} button="Remove me" />);
  })
  .post("/s/remove", async (c) => {
    const form = await c.req.parseBody();
    try {
      const sub = await removeSubscription(c.env, String(form.t ?? ""));
      return notice(c, "Removed", `Your address is off ${sub.pageName}'s list. If they already exported it, ask them to remove it too.`);
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      return notice(c, "Already removed", "That address isn't on the list.");
    }
  })

  .get("/digest/off", (c) =>
    html(
      c,
      <ConfirmActionPage
        origin={originOf(c)}
        title="Stop the Monday emails?"
        body="You won't get the weekly summary of your page's stats. You can turn it back on in Analytics."
        action={`/digest/off?u=${encodeURIComponent(c.req.query("u") ?? "")}`}
        token={c.req.query("t") ?? ""}
        button="Stop the emails"
      />,
    ),
  )
  // Also the one-click target of the List-Unsubscribe header, which mail apps POST to directly.
  .post("/digest/off", async (c) => {
    const form = await c.req.parseBody();
    try {
      await unsubscribeDigest(getDb(c.env.DB), c.req.query("u") ?? "", String(form.t ?? c.req.query("t") ?? ""));
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      return notice(c, "Link expired", "That link isn't valid. Turn the emails off in Analytics instead.", 404);
    }
    return notice(c, "Done", "No more Monday emails. Turn them back on any time in Analytics.");
  })

  .get("/start-emails/off", (c) =>
    html(
      c,
      <ConfirmActionPage
        origin={originOf(c)}
        title="Stop getting-started emails?"
        body="You won't get any more tips about setting up your stomp.to page."
        action={`/start-emails/off?u=${encodeURIComponent(c.req.query("u") ?? "")}`}
        token={c.req.query("t") ?? ""}
        button="Stop the emails"
      />,
    ),
  )
  // Also the one-click target of the List-Unsubscribe header, which mail apps POST to directly.
  .post("/start-emails/off", async (c) => {
    const form = await c.req.parseBody();
    try {
      await stopStartEmails(getDb(c.env.DB), c.req.query("u") ?? "", String(form.t ?? c.req.query("t") ?? ""));
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      return notice(c, "Link expired", "That link isn't valid.", 404);
    }
    return notice(c, "Done", "No more getting-started emails.");
  })

  // The email log (services/emailLog.ts): a tracked email's open pixel and its click links. Both answer the same way
  // for unknown ids, and a click only ever leads to a page on stomp.to.
  .get("/mail/o/:file", async (c) => {
    if (c.req.method === "GET") await recordEmailOpen(getDb(c.env.DB), c.req.param("file").replace(/\.gif$/, "")).catch(() => {});
    return c.body(OPEN_PIXEL, 200, { "content-type": "image/gif", "cache-control": "no-store, max-age=0" });
  })
  .get("/mail/c/:id", async (c) => {
    if (c.req.method === "GET") await recordEmailClick(getDb(c.env.DB), c.req.param("id")).catch(() => {});
    c.header("cache-control", "no-store");
    return c.redirect(clickTarget(originOf(c), c.req.query("u")), 302);
  })

  .post("/t/c", async (c) => {
    if (isBot(c.req.header("user-agent")) || !isSameOrigin(c.req.raw)) return c.body(null, 204);
    let body: { p?: unknown; b?: unknown };
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return c.body(null, 204);
    }
    if (typeof body.p === "string" && typeof body.b === "string" && body.p.length < 40 && body.b.length < 50) {
      if (!(await allow(c.env.HIT_LIMITER, c.req.raw, body.p))) return c.body(null, 204);
      await recordClick(getDb(c.env.DB), body.p, body.b, country(c.req.raw));
    }
    return c.body(null, 204);
  })
  // A buyer's download (services/downloads.ts): streamed from the private bucket while the order is paid. The address
  // holds the order's secret, so nothing here is cached, indexed or sent on as a referrer.
  .get("/d/:token/:fileId", async (c) => {
    const quiet = { "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex" };
    for (const [name, value] of Object.entries(quiet)) c.header(name, value);
    if (!storeEnabled(c.env)) return notice(c, "Page not found", "There's nothing at this address.", 404);
    const fileId = c.req.param("fileId").slice(0, 100);
    const found = await findDownload(c.env, c.req.param("token").slice(0, 100), fileId);
    if (found.kind === "missing") {
      // Only misses count here, so someone guessing links is slowed and buyers aren't.
      if (!(await allow(c.env.VISITOR_LIMITER, c.req.raw, "download"))) return notice(c, "Slow down", "Too many tries. Wait a minute and try again.", 429);
      return notice(c, "Download not found", "We couldn't find that download. Check the link in your receipt.", 404);
    }
    if (found.kind === "stopped") return notice(c, "Downloads stopped", found.message, 410);

    const media = playsInParts(found.type);
    const range = media ? parseRange(c.req.header("range"), found.size) : null;
    const headers = new Headers({ ...quiet, "content-type": found.type, "content-disposition": attachment(found.name), "x-content-type-options": "nosniff" });
    if (media) headers.set("accept-ranges", "bytes");
    if (range === "unsatisfiable") {
      headers.set("content-range", `bytes */${found.size}`);
      return new Response(null, { status: 416, headers });
    }
    // A download counts (and is logged, before it streams) when it starts at the first byte; the rest of a file that's
    // playing doesn't count, but stops with the link.
    const head = c.req.method === "HEAD";
    const counted = !head && (!range || range.offset === 0);
    if (counted && !(await allow(c.env.VISITOR_LIMITER, c.req.raw, `download:${found.order.id}:${fileId}`))) {
      return notice(c, "Slow down", "Too many tries. Wait a minute and try again.", 429);
    }
    const who = { ip: c.req.header("cf-connecting-ip") ?? "", userAgent: c.req.header("user-agent") ?? "" };
    const allowed = counted ? await logDownload(c.env, found.order.id, found.key, who) : await underDailyLimit(c.env, found.order.id);
    if (!allowed) return notice(c, "Used a lot today", BUSY, 429);
    headers.set("content-length", String(range ? range.length : found.size));
    if (range) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${found.size}`);
    if (head) return new Response(null, { status: range ? 206 : 200, headers });
    const object = await c.env.FILES.get(found.key, range ? { range } : undefined);
    if (!object) return notice(c, "Download not found", "We couldn't find that download. Check the link in your receipt.", 404);
    return new Response(object.body, { status: range ? 206 : 200, headers });
  })
  // The page's QR code for the share sheet: scans arrive with ?src=qr, so they count in Stats like the owner's code.
  .get("/:handle/qr.svg", async (c) => {
    const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle"));
    if (!page) return c.notFound();
    return c.body(qrSvg(`${originOf(c)}/${page.handle}?src=qr`), 200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" });
  })
  // The same code as a GIF, for email signatures (mail apps don't show SVG).
  .get("/:handle/qr.gif", async (c) => {
    const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle"));
    if (!page) return c.notFound();
    return c.body(qrGif(`${originOf(c)}/${page.handle}?src=qr`).buffer as ArrayBuffer, 200, { "content-type": "image/gif", "cache-control": "public, max-age=86400" });
  })
  .get("/:handle/profile.json", async (c) => {
    const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle"));
    c.header("access-control-allow-origin", "*");
    if (!page) return c.json({ error: "not_found" }, 404);
    return c.json(publicProfile(page.settings.private ? privateView(page) : page, originOf(c)));
  })
  .get("/:handle/kit", async (c) => {
    const kit = await openKit(c);
    if (kit instanceof Response) return kit;
    c.header("cache-control", "public, max-age=0, must-revalidate");
    return html(c, <KitPage page={kit.page} origin={originOf(c)} numbers={kit.numbers} />);
  })
  .get("/:handle/kit.pdf", async (c) => {
    const kit = await openKit(c);
    if (kit instanceof Response) return kit;
    return new Response(kitPdf(kit.page, originOf(c), kit.numbers).buffer as ArrayBuffer, {
      headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="${kit.page.handle}-media-kit.pdf"`, "cache-control": "private, max-age=300" },
    });
  })
  // The contact card as a vCard, for the phone's contacts. A private page needs its passcode first.
  .get("/:handle/contact.vcf", async (c) => {
    const db = getDb(c.env.DB);
    const page = await getPageByHandle(db, c.req.param("handle"));
    if (!page) return c.text("Not found", 404);
    if (page.settings.private && !(await isPageOwner(c, db, page.id))) {
      const expected = await unlockCookieValue(page.id, (await readSettings(db, page.id)).stored);
      if (!expected || getCookie(c, unlockCookieName(page.id)) !== expected) return c.redirect(homePathOf(c, page.handle), 302);
    }
    const block = page.blocks.find((b) => b.type === "contact" && isLive(b));
    if (!block || block.type !== "contact") return c.text("Not found", 404);
    // The contact QR code from Share: a scan counts as a QR scan and as a click on the card.
    if (c.req.query("src") === "qr" && !isBot(c.req.header("user-agent")) && (await allow(c.env.HIT_LIMITER, c.req.raw, page.id))) {
      c.executionCtx.waitUntil(Promise.all([recordQrScan(db, page.id, country(c.req.raw)), recordClick(db, page.id, block.id, country(c.req.raw))]));
    }
    return new Response(vcard(block.card, await contactPhotoBase64(c.env, savedPhotoUrl(block, page.avatarUrl))), {
      headers: {
        "content-type": "text/vcard; charset=utf-8",
        "content-disposition": `attachment; filename="${page.handle}.vcf"`,
        "cache-control": "private, max-age=300",
        "x-robots-tag": "noindex",
      },
    });
  })
  // A product's own page, and its buy sheet: a paid product goes on to Stripe's checkout page (303), a free one
  // straight to the thank-you page. Problems come back on the product's page, in plain words.
  .get("/:handle/p/:slug", async (c) => {
    const found = await openProduct(c, 302);
    if (found instanceof Response) return found;
    return productHtml(c, found);
  })
  // The buy sheet only posts here; a reload of this address (after a refused try) goes back to the product's page.
  .get("/:handle/p/:slug/buy", (c) => c.redirect(`/${encodeURIComponent(c.req.param("handle"))}/p/${encodeURIComponent(c.req.param("slug"))}`, 302))
  .post("/:handle/p/:slug/buy", async (c) => {
    const found = await openProduct(c, 303);
    if (found instanceof Response) return found;
    if (!isSameOrigin(c.req.raw)) return notice(c, "That didn't work", "Please use the form on the page.", 403);
    if (!(await allow(c.env.VISITOR_LIMITER, c.req.raw, "buy"))) return notice(c, "Slow down", "Too many tries. Wait a minute and try again.", 429);
    const form = await c.req.parseBody();
    // Cut long enough that a too-long answer is refused, not quietly shortened.
    const fields = Object.fromEntries(Object.entries(form).flatMap(([k, v]) => (typeof v === "string" ? [[k, v.slice(0, 2000)]] : []))) as BuyFields & { website?: string };
    if (fields.website) return notice(c, "Thanks", "Got it.");
    if (!(await isHuman(c.env, form[TURNSTILE_FIELD], c.req.raw, "buy"))) return productHtml(c, found, { values: fields, error: NOT_HUMAN }, 403);
    // US only: buying a paid product is refused for anyone Cloudflare doesn't place in the US.
    if (isPaid(found.product) && country(c.req.raw) !== "US") return productHtml(c, found, { error: OUTSIDE_US }, 403);
    try {
      const result = await buy(c.env, { ...found, fields, country: country(c.req.raw), origin: originOf(c), defer: (work) => c.executionCtx.waitUntil(work) });
      if (result.kind === "checkout") return c.redirect(result.url, 303);
      if (result.kind === "delivered") return c.redirect(`/${found.page.handle}/thanks?order=${encodeURIComponent(result.token)}`, 303);
      return productHtml(c, found, { values: { ...fields, code: result.code }, askEmail: true });
    } catch (e) {
      const status = e instanceof ServiceError ? (e.status === 422 || e.status === 503 || e.status === 429 || e.status === 404 ? e.status : 400) : e instanceof z.ZodError ? 400 : null;
      if (!status) throw e;
      const message = e instanceof ServiceError ? e.message : ((e as z.ZodError).issues[0]?.message ?? "Some of that isn't valid.");
      return productHtml(c, found, { values: fields, error: message }, status);
    }
  })
  // After Stripe's checkout (?session=) or a free order (?order=): what the buyer got. Asking Stripe here means a
  // buyer who's back before Stripe's webhook still gets their order, and an error never shows for a known order.
  // Those links carry the order's secret, so they only leave it in a cookie and go on to the plain /<handle>/thanks:
  // that's the address the page (and Meta Pixel or Google Analytics, if the buyer accepts them) ever sees.
  .get("/:handle/thanks", async (c) => {
    c.header("referrer-policy", "no-referrer");
    c.header("cache-control", "private, no-store");
    if (!storeEnabled(c.env)) return notice(c, "Page not found", "There's nothing at this address.", 404);
    const db = getDb(c.env.DB);
    const sessionId = (c.req.query("session") ?? "").slice(0, 300);
    const linkToken = (c.req.query("order") ?? "").slice(0, 100);
    const arriving = !!(sessionId || linkToken);
    let order: OrderRow | null = null;
    if (sessionId) order = await finishOrder(c, sessionId);
    else if (linkToken) order = (await orderByToken(db, linkToken)) ?? null;
    else {
      const token = getCookie(c, THANKS_COOKIE);
      order = token ? ((await orderByToken(db, token.slice(0, 100))) ?? null) : null;
      if (order?.status === "open") order = (await finishOrder(c, order.checkoutSessionId)) ?? order;
    }
    const page = order?.pageId ? await getPageById(db, order.pageId).catch(() => null) : null;
    if (!order || !page) {
      // The plain address without a usable cookie (the browser refuses cookies, say): never an error after paying.
      const here = arriving ? null : await getPageByHandle(db, c.req.param("handle"));
      if (here) return html(c, <ReceiptPage page={here} origin={originOf(c)} />);
      return notice(c, "Order not found", "We couldn't find that order. Check the link in your receipt.", 404);
    }
    if (arriving || page.handle !== normalizeHandle(c.req.param("handle"))) {
      // The order's own page, under its handle now (a link from another page, or a handle changed since checkout).
      setCookie(c, THANKS_COOKIE, order.token, { path: `/${page.handle}/thanks`, httpOnly: true, secure: true, sameSite: "Lax", maxAge: THANKS_COOKIE_SECONDS });
      return c.redirect(`/${page.handle}/thanks`, 303);
    }
    const snapshot = JSON.parse(order.productJson) as OrderSnapshot;
    const purchaseId = await purchaseRef(order);
    if (order.status === "open") {
      // About a minute of looking again every 3 seconds, then a note that the receipt comes by email.
      const n = Math.min(Math.max(Number.parseInt(c.req.query("n") ?? "0", 10) || 0, 0), 20);
      const next = n < 20 ? `/${page.handle}/thanks?n=${n + 1}` : null;
      return html(c, <ThanksPage page={page} origin={originOf(c)} order={order} snapshot={snapshot} files={[]} purchaseId={purchaseId} pending={{ next }} />);
    }
    const files = order.status === "paid" ? await orderDownloads(db, order) : [];
    return html(c, <ThanksPage page={page} origin={originOf(c)} order={order} snapshot={snapshot} files={files} purchaseId={purchaseId} />);
  })
  .get("/:handle/llms.txt", async (c) => {
    const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle"));
    c.header("access-control-allow-origin", "*");
    if (!page) return c.text("Not found", 404);
    return c.text(llmsTxt(page, originOf(c)));
  })
  .post("/:handle/subscribe", async (c) => {
    const fields = await visitorForm(c, "subscribe", undefined, stepPage(c, "subscribe", "Subscribe"));
    if (fields instanceof Response) return fields;
    const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle"));
    if (!page) return notice(c, "Page not found", "That page doesn't exist.", 404);
    try {
      await subscribe(c.env, page, fields.email ?? "", "web", originOf(c), fields.phone ? { dialCode: fields.dial ?? "+1", number: fields.phone, consent: fields.smsConsent === "1" } : undefined);
    } catch (e) {
      const p = problem(e);
      if (!p) throw e;
      return notice(c, "Couldn't subscribe", p.message, p.status);
    }
    return notice(c, "Almost there", SUBSCRIBE_SENT, 200, `@${page.handle}`);
  })
  .post("/:handle/remind", async (c) => {
    const fields = await visitorForm(c, "remind", undefined, stepPage(c, "remind", "Remind me"));
    if (fields instanceof Response) return fields;
    const db = getDb(c.env.DB);
    const page = await getPageByHandle(db, c.req.param("handle"));
    if (!page) return notice(c, "Page not found", "That page doesn't exist.", 404);
    // A private page's releases are only for visitors who have its passcode.
    if (page.settings.private && !(await isPageOwner(c, db, page.id))) {
      const expected = await unlockCookieValue(page.id, (await readSettings(db, page.id)).stored);
      if (!expected || getCookie(c, unlockCookieName(page.id)) !== expected) return notice(c, "Page not found", "That page doesn't exist.", 404);
    }
    const alsoSubscribe = fields.updates === "1";
    try {
      await remindMe(c.env, page, fields.block ?? "", fields.email ?? "", "web", originOf(c), { alsoSubscribe });
    } catch (e) {
      const p = problem(e);
      if (!p) throw e;
      return notice(c, "Couldn't save that", p.message, p.status);
    }
    return notice(c, "You're on the list", alsoSubscribe && page.allowSubscribe ? `${REMINDER_SAVED} To get other updates too, confirm with the link we just emailed you.` : REMINDER_SAVED, 200, `@${page.handle}`);
  })
  .get("/:handle/message", async (c) => {
    const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle"));
    if (!page) return html(c, <NotFoundPage handle={normalizeHandle(c.req.param("handle"))} />, 404);
    if (!page.allowMessages) return notice(c, "Messages are off", `${page.displayName || page.handle} isn't taking messages right now.`, 404);
    return html(c, <MessageFormPage origin={originOf(c)} page={page} />);
  })
  .post("/:handle/message", async (c) => {
    const typed = (f: Record<string, string>) => ({ fromName: f.fromName ?? "", fromEmail: f.fromEmail ?? "", message: f.message ?? "" });
    const fields = await visitorForm(c, "message", async (f) => {
      const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle"));
      if (!page) return notice(c, "Page not found", "That page doesn't exist.", 404);
      return html(c, <MessageFormPage origin={originOf(c)} page={page} error={NOT_HUMAN} values={typed(f)} />, 403);
    });
    if (fields instanceof Response) return fields;
    const page = await getPageByHandle(getDb(c.env.DB), c.req.param("handle"));
    if (!page) return notice(c, "Page not found", "That page doesn't exist.", 404);
    const values = typed(fields);
    try {
      await sendMessage(c.env, page, values, "web", originOf(c));
    } catch (e) {
      const p = problem(e);
      if (!p) throw e;
      return html(c, <MessageFormPage origin={originOf(c)} page={page} error={p.message} values={values} />, p.status);
    }
    return notice(c, "Message sent", `${page.displayName || page.handle} will get it by email and can reply to you directly.`, 200, `@${page.handle}`);
  })
  // Swap contacts: a visitor who saved the page's card sends theirs back (services/contacts.ts), while the card has swap on.
  // A private page's form is behind its passcode, like the page itself.
  .get("/:handle/swap", async (c) => {
    const db = getDb(c.env.DB);
    const page = await getPageByHandle(db, c.req.param("handle"));
    if (!page) return html(c, <NotFoundPage handle={normalizeHandle(c.req.param("handle"))} />, 404);
    if (!(await passesPasscode(c, db, page))) return c.redirect(`/${page.handle}`, 302);
    const found = swapCard(page);
    const cardName = found?.block.card.name || page.displayName || page.handle;
    if (!found?.open) return notice(c, "Swapping is off", `${cardName} isn't swapping contacts right now.`, 404, `@${page.handle}`);
    return html(c, <SwapFormPage origin={originOf(c)} page={page} cardName={cardName} country={country(c.req.raw)} />);
  })
  .post("/:handle/swap", async (c) => {
    const db = getDb(c.env.DB);
    const page = await getPageByHandle(db, c.req.param("handle"));
    if (!page || !(await passesPasscode(c, db, page))) return notice(c, "Page not found", "That page doesn't exist.", 404);
    const cardName = swapCard(page)?.block.card.name || page.displayName || page.handle;
    const typed = (f: Record<string, string>): SwapValues => ({ name: f.name ?? "", email: f.email ?? "", phone: f.phone ?? "", dial: f.dial ?? "", company: f.company ?? "", note: f.note ?? "" });
    const form = (f: Record<string, string>, error: string, status: Status) =>
      html(c, <SwapFormPage origin={originOf(c)} page={page} cardName={cardName} country={country(c.req.raw)} error={error} values={typed(f)} />, status);
    const fields = await visitorForm(c, "swap", (f) => form(f, NOT_HUMAN, 403));
    if (fields instanceof Response) return fields;
    const v = typed(fields);
    try {
      const swapped = await receiveSwap(c.env, page, { name: v.name, email: v.email, phone: v.phone, dialCode: v.dial, company: v.company, note: v.note }, originOf(c), { unlocked: true });
      return html(c, <SwapSentPage origin={originOf(c)} page={page} cardName={cardName} emailed={swapped.emailed} />);
    } catch (e) {
      const p = problem(e);
      if (!p) throw e;
      if (p.status === 404) return notice(c, "Swapping is off", p.message, 404, `@${page.handle}`);
      return form(fields, p.message, e instanceof ServiceError && e.code === "not_ready" ? 503 : p.status);
    }
  })
  // A private page's passcode: the right one remembers this device for a year; a wrong one goes back with a note.
  .post("/:handle/unlock-page", async (c) => {
    const db = getDb(c.env.DB);
    const page = await getPageByHandle(db, c.req.param("handle"));
    if (!page) return html(c, <NotFoundPage handle={normalizeHandle(c.req.param("handle"))} />, 404);
    if (!(await allow(c.env.VISITOR_LIMITER, c.req.raw, `unlock:${page.id}`))) return notice(c, "Slow down", "Too many tries. Wait a minute and try again.", 429);
    const form = await c.req.parseBody();
    const code = typeof form.code === "string" ? form.code.slice(0, 64) : "";
    // On the page's own domain its address is "/", and the cookie goes with that.
    const home = homePathOf(c, page.handle);
    if (!code || !(await checkPagePasscode(db, page.id, code))) return c.redirect(`${home}?wrong=1`, 303);
    const value = await unlockCookieValue(page.id, (await readSettings(db, page.id)).stored);
    if (value) setCookie(c, unlockCookieName(page.id), value, { path: home, httpOnly: true, secure: true, sameSite: "Lax", maxAge: 60 * 60 * 24 * 365 });
    return c.redirect(home, 303);
  })
  // A locked link: the right code sends the visitor on (and counts the click); a wrong one goes back to
  // the page with the code field open and a note. Tries are rate-limited per visitor.
  .post("/:handle/unlock/:blockId", async (c) => {
    const db = getDb(c.env.DB);
    const page = await getPageByHandle(db, c.req.param("handle"));
    if (!page) return html(c, <NotFoundPage handle={normalizeHandle(c.req.param("handle"))} />, 404);
    const blockId = c.req.param("blockId").slice(0, 50);
    if (!(await allow(c.env.VISITOR_LIMITER, c.req.raw, `unlock:${page.id}`))) return notice(c, "Slow down", "Too many tries. Wait a minute and try again.", 429);
    const form = await c.req.parseBody();
    const code = typeof form.code === "string" ? form.code.slice(0, 64) : "";
    const url = code ? await unlockLink(db, page.id, blockId, code) : null;
    if (!url) return c.redirect(`${homePathOf(c, page.handle)}?unlock=${encodeURIComponent(blockId)}#b-${encodeURIComponent(blockId)}`, 303);
    c.executionCtx.waitUntil(recordClick(db, page.id, blockId, country(c.req.raw)));
    return c.redirect(withUtm(url, page.settings.utm), 303);
  })
  .get("/:handle", async (c) => {
    const db = getDb(c.env.DB);
    const page = await getPageByHandle(db, c.req.param("handle"));
    if (!page) return html(c, <NotFoundPage handle={normalizeHandle(c.req.param("handle"))} />, 404);
    // A QR code scan: count it, then drop the marker from the address (the visit itself counts as a view next).
    if (c.req.query("src") === "qr") {
      if (!isBot(c.req.header("user-agent")) && (await allow(c.env.HIT_LIMITER, c.req.raw, page.id))) c.executionCtx.waitUntil(recordQrScan(db, page.id, country(c.req.raw)));
      const clean = new URL(c.req.url);
      clean.searchParams.delete("src");
      return c.redirect(homePathOf(c, page.handle) + clean.search, 302);
    }
    const preview = c.req.query("preview") === "1";
    // A private page shows its front door until this device has the passcode (the owner's preview always opens).
    if (page.settings.private && !(preview && (await isPageOwner(c, db, page.id)))) {
      const expected = await unlockCookieValue(page.id, (await readSettings(db, page.id)).stored);
      if (!expected || getCookie(c, unlockCookieName(page.id)) !== expected) {
        c.header("cache-control", "no-store");
        return html(c, <PrivatePage page={page} origin={originOf(c)} wrong={c.req.query("wrong") === "1"} />);
      }
    }
    // "Send everyone to one link": people go straight there; search engines and the editor preview still see the page.
    const target = preview ? null : liveRedirect(page.settings);
    if (target && !isBot(c.req.header("user-agent"))) {
      if (await allow(c.env.HIT_LIMITER, c.req.raw, page.id)) c.executionCtx.waitUntil(recordView(db, page.id, country(c.req.raw)));
      c.header("cache-control", "no-store");
      return c.redirect(withUtm(target, page.settings.utm), 302);
    }
    const unlock = c.req.query("unlock")?.slice(0, 50);
    // Coming back from a wrong code isn't a new visit.
    if (!preview && !unlock && !isBot(c.req.header("user-agent")) && (await allow(c.env.HIT_LIMITER, c.req.raw, page.id))) {
      c.executionCtx.waitUntil(recordView(db, page.id, country(c.req.raw)));
    }
    c.header("cache-control", preview || unlock ? "no-store" : "public, max-age=0, must-revalidate");
    // Personalized links are chosen here; the page varies by these headers, so it isn't shared between visitors.
    const visitor = preview ? undefined : { country: country(c.req.raw), device: deviceOf(c.req.header("user-agent") ?? ""), languages: languagesOf(c.req.header("accept-language") ?? "") };
    if (page.blocks.some((b) => b.type === "link" && b.rules.length)) c.header("vary", "Accept-Language, User-Agent");
    return html(c, <ProfilePage page={page} origin={originOf(c)} preview={preview} unlock={unlock} visitorCountry={country(c.req.raw)} visitor={visitor} />);
  });
