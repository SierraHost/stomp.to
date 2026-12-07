/**
 * Who a REST API call comes from and which pages it may touch. A bearer token is an API key (stomp_sk_…, services/
 * apiKeys.ts) or an OAuth access token from this site's provider (what Zapier and AI apps hold). Both become one
 * Credential. Which pages it reaches is worked out live on every call from the person's access now: a revoked key, a
 * person removed from a page, a page handed over, a page that turns on Require passkeys or a passkey that's removed all
 * take effect on the next call. Nothing is cached.
 */
import { MCP_PASSKEY_REQUIRED, pageRequiresPasskey, passkeyPageIds, passkeyStillSaved } from "../auth/passkeys";
import { getDb } from "../db/client";
import type { Env } from "../env";
import { ServiceError } from "../errors";
import { normalizeHandle } from "../../shared/handles";
import { API_KEY_PREFIX, type Credential, credentialForKey } from "./apiKeys";
import { type AccessiblePage, accessiblePages } from "./members";
import { grantRevoked } from "./revokedGrants";

export type { Credential };

/** Tokens longer than this aren't ours (keys are 52 characters; OAuth tokens far under). */
const MAX_TOKEN = 1000;

type OAuthProps = { userId?: unknown; passkey?: unknown; passkeyId?: unknown };

/**
 * The credential a bearer token stands for, or null: a live API key, or a live, unexpired OAuth access token this site
 * issued, whose grant names a person. OAuth tokens always read and write, on every page the person manages (as AI
 * apps do over MCP), and reach pages that require passkeys only when approved in a passkey sign-in.
 */
export async function credentialFor(env: Env, bearer: string): Promise<Credential | null> {
  if (!bearer || bearer.length > MAX_TOKEN) return null;
  if (bearer.startsWith(API_KEY_PREFIX)) return credentialForKey(getDb(env.DB), bearer);
  const provider = env.OAUTH_PROVIDER as Env["OAUTH_PROVIDER"] | undefined;
  if (!provider?.unwrapToken) return null;
  let summary: Awaited<ReturnType<Env["OAUTH_PROVIDER"]["unwrapToken"]>>;
  try {
    summary = await provider.unwrapToken<OAuthProps>(bearer);
  } catch {
    return null;
  }
  const props = (summary?.grant?.props ?? {}) as OAuthProps;
  if (!summary || typeof props.userId !== "string" || !props.userId) return null;
  if (typeof summary.userId === "string" && summary.userId !== props.userId) return null;
  // Disconnected in Settings → Connected apps: refused at once, even while the provider's storage still has the token.
  if (await grantRevoked(getDb(env.DB), summary.grantId)) return null;
  return {
    kind: "oauth",
    id: summary.grantId,
    userId: props.userId,
    access: "write",
    pageIds: null,
    passkeyId: props.passkey === true && typeof props.passkeyId === "string" ? props.passkeyId : null,
    name: null,
    clientId: summary.grant.clientId,
  };
}

/** A page the person manages, and whether this credential can work on it now (false: it requires a passkey it lacks). */
export type ReachablePage = AccessiblePage & { reachable: boolean; requiresPasskey: boolean };

/** The pages a credential can see: the person's pages now, kept to the key's own when it was made for chosen pages. */
export async function reachablePages(env: Env, cred: Credential): Promise<ReachablePage[]> {
  const db = getDb(env.DB);
  const [all, locked] = await Promise.all([accessiblePages(db, cred.userId), passkeyPageIds(db, cred.userId)]);
  const list = cred.pageIds ? all.filter((p) => cred.pageIds!.includes(p.pageId)) : all;
  const withPasskey = list.some((p) => locked.has(p.pageId)) && (await passkeyStillSaved(db, cred.userId, cred.passkeyId ?? undefined));
  return list.map((p) => ({ ...p, requiresPasskey: locked.has(p.pageId), reachable: !locked.has(p.pageId) || withPasskey }));
}

/**
 * The page a call names (its id, its handle or @handle), if this credential may work on it now: the person manages it,
 * the key includes it, and any passkey it requires is still saved. Otherwise a ServiceError that says which.
 */
export async function pageForCredential(env: Env, cred: Credential, ref: string): Promise<AccessiblePage> {
  const db = getDb(env.DB);
  const handle = normalizeHandle(ref.replace(/^@/, ""));
  const page = (await accessiblePages(db, cred.userId)).find((p) => p.pageId === ref || p.handle === handle);
  if (!page) throw new ServiceError("not_found", "You don't manage that page.");
  if (cred.pageIds && !cred.pageIds.includes(page.pageId)) {
    throw new ServiceError("unauthorized", `This key can't reach @${page.handle}. Make a key that includes it in Settings → API keys.`);
  }
  if ((await pageRequiresPasskey(db, page.pageId)) && !(await passkeyStillSaved(db, cred.userId, cred.passkeyId ?? undefined))) {
    throw new ServiceError("passkey_required", cred.kind === "key" ? `@${page.handle} requires a passkey. Make a new key after signing in with a passkey.` : MCP_PASSKEY_REQUIRED);
  }
  return page;
}

/** How page activity names the caller: `API key "Zap"`, the app's registered name, or "an app". */
export async function describeCredential(env: Env, cred: Credential): Promise<string> {
  if (cred.kind === "key") return `API key "${cred.name ?? "unnamed"}"`;
  if (!cred.clientId) return "an app";
  try {
    const client = await env.OAUTH_PROVIDER.lookupClient(cred.clientId);
    return client?.clientName?.trim().slice(0, 60) || "an app";
  } catch {
    return "an app";
  }
}
