const LOCAL = "https://stomp.local";

/**
 * Where to go after signing in: only same-site paths. Control characters and backslashes are rejected outright because
 * browsers strip or rewrite them ("/\t/evil.com" becomes "//evil.com"). Used by the worker and the sign-in page.
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || /[\x00-\x1f\x7f\\]/.test(next)) return "/edit";
  let url: URL;
  try {
    url = new URL(next, LOCAL);
  } catch {
    return "/edit";
  }
  if (url.origin !== LOCAL || url.pathname.startsWith("//")) return "/edit";
  return url.pathname + url.search;
}
