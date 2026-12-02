import { type BookStore, toIsbn10, toIsbn13 } from "../../shared/books";
import { ServiceError } from "../errors";
import { assertTextAllowed } from "./guard";
import { fetchImage, readCapped, storeImage } from "./media";

/**
 * Book buttons, looked up without API keys: Open Library gives the title, author and cover for an ISBN
 * (and finds the ISBN for a title or an Apple Books page). Store links are built from the ISBN; the
 * cover is copied to R2 through the photo check.
 */
export type BookData = { isbn: string; title: string; author: string; coverKey: string | null; stores: { store: BookStore; url: string }[] };

const TIMEOUT_MS = 8000;
const USER_AGENT = "Mozilla/5.0 (compatible; stomp.to; +https://stomp.to)";
const NOT_FOUND = "We couldn't find that book. Try its ISBN: it's on the back cover and the copyright page.";

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher = (url, init) => fetch(url, init);
/** Tests swap in a fake so nothing goes to the network. */
export function setBookFetcher(next: Fetcher) {
  fetcher = next;
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetcher(url, { headers: { accept: "application/json", "user-agent": USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    return JSON.parse(new TextDecoder().decode(await readCapped(res.body, 2 * 1024 * 1024))) as T;
  } catch {
    return null;
  }
}

type Meta = { title: string; author: string; cover: string | null };

async function byIsbn(isbn: string): Promise<Meta | null> {
  type Book = { title?: string; authors?: { name?: string }[]; cover?: { large?: string; medium?: string } };
  const data = await getJson<Record<string, Book>>(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
  const book = data?.[`ISBN:${isbn}`];
  if (!book?.title) return null;
  return { title: book.title, author: (book.authors ?? []).map((a) => a.name).filter(Boolean).join(", "), cover: book.cover?.large ?? book.cover?.medium ?? null };
}

/** The first match with an ISBN-13, for a title (and author) search. */
async function search(params: Record<string, string>): Promise<{ isbn: string; meta: Meta } | null> {
  type Doc = { title?: string; author_name?: string[]; isbn?: string[]; cover_i?: number };
  const q = new URLSearchParams({ ...params, limit: "5", fields: "title,author_name,isbn,cover_i" });
  const data = await getJson<{ docs?: Doc[] }>(`https://openlibrary.org/search.json?${q}`);
  for (const d of data?.docs ?? []) {
    const isbn = (d.isbn ?? []).filter((i) => i.length === 13).map(toIsbn13).find((i): i is string => !!i);
    if (isbn && d.title) return { isbn, meta: { title: d.title, author: (d.author_name ?? []).join(", "), cover: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : null } };
  }
  return null;
}

/** Works out the ISBN from what the owner pasted: an ISBN, a store link, or a title. */
async function identify(text: string): Promise<{ isbn: string; meta: Meta | null; apple: string | null; amazonHost: string }> {
  const isbn = toIsbn13(text);
  if (isbn) return { isbn, meta: null, apple: null, amazonHost: "www.amazon.com" };
  if (!/^https?:\/\//i.test(text)) {
    const found = await search({ q: text });
    if (!found) throw new ServiceError("invalid_input", NOT_FOUND);
    return { isbn: found.isbn, meta: found.meta, apple: null, amazonHost: "www.amazon.com" };
  }
  const url = new URL(text);
  const host = url.hostname.toLowerCase();
  if (/(^|\.)amazon\.[a-z.]+$/.test(host)) {
    const asin = url.pathname.match(/\/(?:dp|gp\/product|ASIN)\/(\w{10})/i)?.[1];
    const fromAsin = asin ? toIsbn13(asin) : null;
    if (!fromAsin) throw new ServiceError("invalid_input", "That Amazon page isn't a printed book (Kindle pages don't have an ISBN). Paste the paperback or hardcover link, or the ISBN.");
    return { isbn: fromAsin, meta: null, apple: null, amazonHost: host };
  }
  if (host.endsWith("bookshop.org")) {
    const found = toIsbn13(url.searchParams.get("ean") ?? "") ?? toIsbn13(url.pathname.match(/97[89]\d{10}/)?.[0] ?? "");
    if (found) return { isbn: found, meta: null, apple: null, amazonHost: "www.amazon.com" };
    try {
      const res = await fetcher(text, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const html = new TextDecoder().decode((await readCapped(res.body, 2 * 1024 * 1024)).slice(0, 800_000));
      const onPage = toIsbn13(html.match(/97[89]\d{10}/)?.[0] ?? "");
      if (onPage) return { isbn: onPage, meta: null, apple: null, amazonHost: "www.amazon.com" };
    } catch {
      // Fall through to the message below.
    }
    throw new ServiceError("invalid_input", NOT_FOUND);
  }
  if (host === "books.apple.com") {
    const id = url.pathname.match(/id(\d+)/)?.[1];
    type Result = { trackName?: string; artistName?: string };
    const found = id ? (await getJson<{ results?: Result[] }>(`https://itunes.apple.com/lookup?id=${id}`))?.results?.[0] : undefined;
    const match = found?.trackName ? await search({ title: found.trackName, ...(found.artistName && { author: found.artistName }) }) : null;
    if (!match) throw new ServiceError("invalid_input", NOT_FOUND);
    return { isbn: match.isbn, meta: match.meta, apple: `https://books.apple.com${url.pathname}`, amazonHost: "www.amazon.com" };
  }
  throw new ServiceError("invalid_input", "Paste an Amazon, Apple Books or Bookshop.org link to the book, or its ISBN or title.");
}

/** Looks a book up and copies its cover. */
/** The cover, copied and checked; null when there's none or the photo check refused it, so the button shows a plain book. */
async function storedCover(media: R2Bucket, pageId: string, url: string): Promise<string | null> {
  try {
    const image = await fetchImage(url, (u, init) => fetcher(String(u), { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }));
    return await storeImage(media, "covers", pageId, image.type, image.body);
  } catch {
    return null;
  }
}

export async function resolveBook(media: R2Bucket, pageId: string, input: string): Promise<BookData> {
  const { isbn, meta: guessed, apple, amazonHost } = await identify(input.trim());
  const meta = (await byIsbn(isbn)) ?? guessed;
  if (!meta) throw new ServiceError("invalid_input", NOT_FOUND);
  const title = meta.title.trim().slice(0, 200);
  const author = meta.author.trim().slice(0, 120);
  // The cover is fetched and checked while the title and author are; a refused book doesn't keep its cover.
  const cover = meta.cover?.startsWith("https://") ? storedCover(media, pageId, meta.cover) : Promise.resolve(null);
  try {
    await assertTextAllowed(pageId, title, author);
  } catch (e) {
    const key = await cover;
    if (key) await media.delete(key);
    throw e;
  }
  const coverKey = await cover;
  const isbn10 = toIsbn10(isbn);
  const stores: BookData["stores"] = [
    { store: "amazon", url: isbn10 ? `https://${amazonHost}/dp/${isbn10}` : `https://${amazonHost}/s?k=${isbn}` },
    { store: "bookshop", url: `https://bookshop.org/book/${isbn}` },
    ...(apple ? [{ store: "apple" as const, url: apple }] : []),
    { store: "bn", url: `https://www.barnesandnoble.com/s/${isbn}` },
    { store: "library", url: `https://www.worldcat.org/isbn/${isbn}` },
  ];
  return { isbn, title, author, coverKey, stores };
}
