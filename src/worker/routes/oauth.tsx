/** @jsxImportSource hono/jsx */
import { raw } from "hono/html";
import { prettyHtml } from "../render/pretty";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { isPasskeySession, pageRequiresPasskey, sessionPasskey } from "../auth/passkeys";
import { currentSession } from "../auth/session";
import { type Db, getDb } from "../db/client";
import type { AppEnv } from "../env";
import { accessiblePages } from "../services/members";

/** "stomp.to/a", "stomp.to/a and stomp.to/b" (with the site's host), or the first three and how many more. */
function pageList(host: string, handles: string[]): string {
  const named = handles.slice(0, 3).map((h) => `${host}/${h}`);
  const more = handles.length - named.length;
  if (more > 0) return `${named.join(", ")} and ${more} more`;
  return named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : (named[0] ?? "");
}


/** Handles of this person's pages that require passkeys, which an app approved without one can't reach. */
async function closedPages(db: Db, userId: string): Promise<string[]> {
  const out: string[] = [];
  for (const p of await accessiblePages(db, userId)) if (await pageRequiresPasskey(db, p.pageId)) out.push(p.handle);
  return out;
}

function ConsentPage(props: { clientName: string; redirectHost: string; handles: string[]; consentHandle: string; origin: string; closed: string[]; passkeyLogin: string }) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>Connect {props.clientName} to stomp.to</title>
        <link rel="icon" href="/favicon.svg" />
        <style>{raw(`body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#f6f6f4;color:#111;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:20px}
.card{background:#fff;max-width:420px;width:100%;border-radius:24px;padding:32px;box-shadow:0 1px 2px rgb(0 0 0/.05),0 12px 40px rgb(0 0 0/.08)}
h1{font-size:22px;margin:0 0 8px;letter-spacing:-.01em;overflow-wrap:anywhere}p{color:#555;margin:0 0 16px;line-height:1.5}
ul{margin:0 0 24px;padding-left:20px;color:#333;line-height:1.7}.page{font-weight:700;color:#111}
.warn{background:#fff7e0;color:#5c4400;border-radius:14px;padding:12px 14px;font-size:14px}.warn a{color:inherit;font-weight:700}
.row{display:flex;gap:10px}button{flex:1;font:inherit;font-weight:700;padding:14px;border-radius:999px;border:0;cursor:pointer}
.approve{background:#111;color:#fff}.deny{background:#eee;color:#111}.note{font-size:13px;color:#777;margin-top:16px}`)}</style>
      </head>
      <body>
        <form class="card" method="post" action="/oauth/authorize">
          <h1>Let {props.clientName} manage your stomp.to {props.handles.length > 1 ? "pages" : "page"}?</h1>
          <p>
            {props.handles.length ? (
              <>
                It will be able to edit <span class="page">{pageList(new URL(props.origin).host, props.handles)}</span>:
              </>
            ) : (
              <>You haven't claimed a handle yet. It will be able to claim one for you and then edit your page:</>
            )}
          </p>
          <ul>
            <li>change your name, bio and look</li>
            <li>add, edit, reorder and remove links and social icons</li>
            <li>read your page analytics</li>
            <li>on pages where you're the owner or an admin: read your subscribers, messages, contacts and sales, and send new ones to an address it chooses (webhooks)</li>
          </ul>
          {props.closed.length > 0 && (
            <p class="warn">
              {props.closed.map((h) => `${new URL(props.origin).host}/${h}`).join(", ")} {props.closed.length === 1 ? "requires" : "require"} a passkey, so {props.clientName} won't reach{" "}
              {props.closed.length === 1 ? "it" : "them"}. <a href={props.passkeyLogin}>Sign in with a passkey</a> first to include {props.closed.length === 1 ? "it" : "them"}.
            </p>
          )}
          <input type="hidden" name="handle" value={props.consentHandle} />
          <div class="row">
            <button class="deny" type="submit" name="action" value="deny">
              Cancel
            </button>
            <button class="approve" type="submit" name="action" value="approve">
              Allow
            </button>
          </div>
          <p class="note">You'll be sent back to {props.redirectHost}. You can disconnect it anytime in Settings → Connected apps.</p>
        </form>
      </body>
    </html>
  );
}

function errorPage(message: string, status: 400 | 401 = 400) {
  return new Response(`<!doctype html><meta charset="utf-8"><title>Authorization error</title><p style="font-family:system-ui;padding:40px">${message}</p>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export const oauthRoutes = new Hono<AppEnv>()
  .get("/oauth/authorize", async (c) => {
    let authRequest: AuthRequest;
    try {
      authRequest = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
    } catch {
      return errorPage("This sign-in request is invalid. Try connecting again from your AI app.");
    }
    const session = await currentSession(c);
    const url = new URL(c.req.url);
    if (!session) return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, 302);
    const userId = session.userId;
    const db = getDb(c.env.DB);

    const [description, consent, managed, closed] = await Promise.all([
      c.env.OAUTH_PROVIDER.describeConsent(authRequest),
      c.env.OAUTH_PROVIDER.beginConsent(authRequest),
      accessiblePages(db, userId),
      isPasskeySession(db, session.id).then((yes) => (yes ? [] : closedPages(db, userId))),
    ]);
    const html = "<!doctype html>" + (
      <ConsentPage
        clientName={description.clientName}
        redirectHost={description.redirectHost}
        handles={managed.map((p) => p.handle)}
        consentHandle={consent.handle}
        origin={url.origin}
        closed={closed}
        passkeyLogin={`/login?passkey=1&next=${encodeURIComponent(url.pathname + url.search)}`}
      />
    );
    const headers = new Headers(consent.headers);
    headers.set("content-type", "text/html; charset=utf-8");
    return new Response(prettyHtml(html), { headers });
  })
  .post("/oauth/authorize", async (c) => {
    const session = await currentSession(c);
    if (!session) return errorPage("Your session expired. Start again from your AI app.", 401);
    const userId = session.userId;
    const form = await c.req.formData();
    const handle = String(form.get("handle") ?? "");
    const passkeyId = await sessionPasskey(getDb(c.env.DB), session.id);
    try {
      if (form.get("action") !== "approve") {
        const denied = await c.env.OAUTH_PROVIDER.denyConsent(c.req.raw, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await c.env.OAUTH_PROVIDER.approveConsent(c.req.raw, handle);
      const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
        request: approved.request,
        userId,
        metadata: { connectedAt: Date.now() },
        scope: approved.request.scope,
        // passkeyId: approved in a sign-in with that passkey, so the app may reach pages that require passkeys while
        // the passkey is still saved.
        props: { userId, ...(passkeyId && { passkey: true, passkeyId }) },
      });
      const headers = new Headers(approved.headers);
      headers.set("location", redirectTo);
      return new Response(null, { status: 302, headers });
    } catch {
      return errorPage("This approval link expired or was already used. Start again from your AI app.");
    }
  });
