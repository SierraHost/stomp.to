/**
 * Which requests reached the app through a page's own domain (domainHost.ts). The mark lives in a WeakMap keyed by the
 * Request object the app sees, set only by serveOnDomain: no header or URL can fake it. Kept apart from domainHost.ts
 * so routes/respond.tsx can read it without importing the routing.
 */
export type DomainRequest = { hostname: string; pageId: string; handle: string };

const marks = new WeakMap<Request, DomainRequest>();

/** Marks a request as coming through a page's own domain. */
export function markDomainRequest(request: Request, mark: DomainRequest): Request {
  marks.set(request, mark);
  return request;
}

/** The domain a request came through, or null for the site's own host. */
export const domainRequestOf = (request: Request): DomainRequest | null => marks.get(request) ?? null;
