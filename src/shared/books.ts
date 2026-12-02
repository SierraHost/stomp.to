/**
 * Book buttons: one button for a book that opens a list of stores. Links are built from the ISBN;
 * the owner's affiliate tags (Amazon Associates, Bookshop.org) go only on those stores' links.
 */
export const BOOK_STORES = [
  { id: "amazon", name: "Amazon" },
  { id: "bookshop", name: "Bookshop.org" },
  { id: "apple", name: "Apple Books" },
  { id: "bn", name: "Barnes & Noble" },
  { id: "library", name: "Find it at a library" },
] as const;
export type BookStore = (typeof BOOK_STORES)[number]["id"];
export const bookStoreName = (id: string) => BOOK_STORES.find((s) => s.id === id)?.name ?? "Store";
export const BOOK_SOURCES = "Amazon, Apple Books or Bookshop.org link, an ISBN, or the title";

export type Affiliates = { amazon: string; bookshop: string };
export const AMAZON_TAG = /^[\w-]{1,40}$/;
export const BOOKSHOP_ID = /^\d{1,10}$/;

const digits = (s: string) => s.replace(/[\s-]/g, "").toUpperCase();

/** ISBN-13 from a 10- or 13-digit ISBN, checking its check digit; null when it isn't one. */
export function toIsbn13(raw: string): string | null {
  const s = digits(raw);
  if (/^97[89]\d{10}$/.test(s)) {
    const sum = [...s.slice(0, 12)].reduce((t, d, i) => t + Number(d) * (i % 2 ? 3 : 1), 0);
    return (10 - (sum % 10)) % 10 === Number(s[12]) ? s : null;
  }
  if (/^\d{9}[\dX]$/.test(s)) {
    const sum = [...s].reduce((t, d, i) => t + (d === "X" ? 10 : Number(d)) * (10 - i), 0);
    if (sum % 11 !== 0) return null;
    const core = `978${s.slice(0, 9)}`;
    const check = (10 - ([...core].reduce((t, d, i) => t + Number(d) * (i % 2 ? 3 : 1), 0) % 10)) % 10;
    return core + check;
  }
  return null;
}

/** ISBN-10 for an ISBN-13 that starts with 978 (Amazon's book pages use it); null otherwise. */
export function toIsbn10(isbn13: string): string | null {
  if (!/^978\d{10}$/.test(isbn13)) return null;
  const core = isbn13.slice(3, 12);
  const sum = [...core].reduce((t, d, i) => t + Number(d) * (10 - i), 0);
  const check = (11 - (sum % 11)) % 11;
  return core + (check === 10 ? "X" : String(check));
}

/** A pasted ISBN on its own (with or without dashes). */
export const looksLikeIsbn = (text: string) => toIsbn13(text.trim()) !== null;

/** Book pages we know: Amazon /dp/ pages with an ISBN-10, Bookshop.org and Apple Books. */
export function isBookLink(url: string): boolean {
  return /amazon\.[a-z.]+\/(.*\/)?(dp|gp\/product)\/\d{9}[\dX]\b/i.test(url) || /^https?:\/\/(www\.)?bookshop\.org\/(p\/books|book|a\/\d+)\//i.test(url) || /^https?:\/\/books\.apple\.com\//i.test(url);
}

/** A store link with the owner's affiliate tag, when that store has one. */
export function withAffiliate(store: string, url: string, isbn13: string, affiliates: Affiliates | null | undefined): string {
  if (store === "amazon" && affiliates?.amazon) {
    try {
      const u = new URL(url);
      u.searchParams.set("tag", affiliates.amazon);
      return u.toString();
    } catch {
      return url;
    }
  }
  if (store === "bookshop" && affiliates?.bookshop) return `https://bookshop.org/a/${affiliates.bookshop}/${isbn13}`;
  return url;
}
