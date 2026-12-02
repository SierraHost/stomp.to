/** @jsxImportSource hono/jsx */
import { Hono } from "hono";
import { sessionUserId } from "../auth/session";
import type { AppEnv } from "../env";
import { AdminPage } from "../render/admin";
import { NotFoundPage } from "../render/notfound";
import { prettyHtml } from "../render/pretty";
import { getDb } from "../db/client";
import { adminRange, isStaff, platformStats } from "../services/admin";
import { emailStats } from "../services/emailLog";

/**
 * /admin: stomp.to's own growth and health dashboard, for the emails in ADMIN_EMAILS only. Signed-out visitors are
 * sent to sign in; anyone else signed in gets the ordinary "page not found", so the page doesn't announce itself.
 */
export const adminRoutes = new Hono<AppEnv>().get("/admin", async (c) => {
  const userId = await sessionUserId(c);
  if (!userId) return c.redirect(`/login?next=${encodeURIComponent("/admin")}`, 302);
  c.header("cache-control", "private, no-store");
  c.header("x-robots-tag", "noindex, nofollow");
  if (!(await isStaff(c.env, userId))) return c.html(prettyHtml("<!doctype html>" + String(<NotFoundPage handle="admin" />)), 404);
  const days = adminRange(c.req.query("days"));
  const [stats, emails] = await Promise.all([platformStats(c.env, days), emailStats(getDb(c.env.DB), Date.now() - days * 86_400_000).catch((e) => {
      // Before migration 0012 (the email_log table) runs, the rest of the dashboard still shows.
      console.error("Email stats failed", e);
      return { kinds: [], recent: [] };
    }),
  ]);
  return c.html(prettyHtml("<!doctype html>" + String(<AdminPage stats={stats} emails={emails} />)));
});
