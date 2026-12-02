const EMAIL = /^[^\s@/:]+@[^\s@/:]+\.[a-z]{2,}$/i;

/**
 * Turns user input into a safe link target, or null. Only http(s) and mailto survive;
 * bare domains get https:// and bare email addresses get mailto:.
 */
export function normalizeUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value || /\s/.test(value) || value.length > 2048) return null;
  if (EMAIL.test(value)) return `mailto:${value}`;
  if (/^mailto:/i.test(value)) {
    const address = value.slice(7);
    return EMAIL.test(address.split("?")[0] ?? "") ? `mailto:${address}` : null;
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^(javascript|data|vbscript|file):/i.test(value);
  let url: URL;
  try {
    url = new URL(hasScheme ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname.includes(".") || url.username || url.password) return null;
  return url.toString();
}

/** Hostname without common mobile/www prefixes. */
export function bareHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^(www|m|mobile)\./, "");
}
