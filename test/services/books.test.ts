import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { toIsbn10, toIsbn13, withAffiliate } from "../../src/shared/books";
import { settingsPatchSchema } from "../../src/shared/schema";
import { ServiceError } from "../../src/worker/errors";
import { resolveBook, setBookFetcher } from "../../src/worker/services/books";
import { addBlock, createPage, updateBlock } from "../../src/worker/services/pages";
import { db, makeUser, uniqueHandle } from "../helpers";

const HAIL_MARY = "9780593135204";
const OL_BOOK = { [`ISBN:${HAIL_MARY}`]: { title: "Project Hail Mary", authors: [{ name: "Andy Weir" }], cover: { large: "https://covers.openlibrary.org/b/id/12455001-L.jpg" } } };

function answer(routes: Record<string, unknown>) {
  const asked: string[] = [];
  setBookFetcher(async (url) => {
    asked.push(url);
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    if (!hit) return new Response("{}", { status: 404 });
    return hit[1] instanceof Uint8Array ? new Response(hit[1].slice().buffer as ArrayBuffer, { headers: { "content-type": "image/jpeg" } }) : Response.json(hit[1]);
  });
  return asked;
}
afterEach(() => setBookFetcher(async () => new Response("no network in tests", { status: 503 })));

const pageId = async () => (await createPage(db(), await makeUser(), uniqueHandle("book"))).id;
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
  return "no error";
};
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);

describe("ISBNs and affiliate links", () => {
  it("converts and checks ISBNs", () => {
    expect(toIsbn13("0-593-13520-2")).toBe(HAIL_MARY);
    expect(toIsbn13("978-0-593-13520-4")).toBe(HAIL_MARY);
    expect(toIsbn13("9780593135205")).toBeNull();
    expect(toIsbn13("B08FHBV4ZX")).toBeNull();
    expect(toIsbn10(HAIL_MARY)).toBe("0593135202");
    expect(toIsbn10("9791032305690")).toBeNull();
  });

  it("puts tags only on the matching stores", () => {
    const a = { amazon: "maya-20", bookshop: "4321" };
    expect(withAffiliate("amazon", "https://www.amazon.co.uk/dp/0593135202", HAIL_MARY, a)).toBe("https://www.amazon.co.uk/dp/0593135202?tag=maya-20");
    expect(withAffiliate("bookshop", `https://bookshop.org/book/${HAIL_MARY}`, HAIL_MARY, a)).toBe(`https://bookshop.org/a/4321/${HAIL_MARY}`);
    expect(withAffiliate("bn", `https://www.barnesandnoble.com/s/${HAIL_MARY}`, HAIL_MARY, a)).toBe(`https://www.barnesandnoble.com/s/${HAIL_MARY}`);
    expect(withAffiliate("amazon", "https://www.amazon.com/dp/0593135202", HAIL_MARY, { amazon: "", bookshop: "" })).toBe("https://www.amazon.com/dp/0593135202");
    expect(settingsPatchSchema.safeParse({ amazonTag: "bad tag!" }).success).toBe(false);
    expect(settingsPatchSchema.safeParse({ bookshopId: "abc" }).success).toBe(false);
    expect(settingsPatchSchema.safeParse({ amazonTag: "", bookshopId: "" }).success).toBe(true);
  });
});

describe("book buttons", () => {
  it("looks up an Amazon paperback link: cover, title, author and every store", async () => {
    const id = await pageId();
    answer({ "https://openlibrary.org/api/books": OL_BOOK, "https://covers.openlibrary.org/": JPEG });
    const book = await resolveBook(env.MEDIA, id, "https://www.amazon.co.uk/Project-Hail-Mary/dp/0593135202/ref=x");
    expect(book).toMatchObject({ isbn: HAIL_MARY, title: "Project Hail Mary", author: "Andy Weir" });
    expect(book.coverKey).toMatch(new RegExp(`^covers/${id}/`));
    expect(book.stores.map((s) => s.store)).toEqual(["amazon", "bookshop", "bn", "library"]);
    expect(book.stores[0]!.url).toBe("https://www.amazon.co.uk/dp/0593135202");
    const page = await addBlock(db(), id, { type: "book", ...book, spotlight: true });
    expect(page.blocks[0]).toMatchObject({ type: "book", title: "Project Hail Mary", coverUrl: `/media/${book.coverKey}`, spotlight: true });
    const renamed = await updateBlock(db(), id, page.blocks[0]!.id, { title: "Project Hail Mary (paperback)" });
    expect(renamed.blocks[0]).toMatchObject({ title: "Project Hail Mary (paperback)" });
  });

  it("finds a book by title, and by its Apple Books page", async () => {
    const id = await pageId();
    const search = { docs: [{ title: "Project Hail Mary", author_name: ["Andy Weir"], isbn: ["0593135202", HAIL_MARY], cover_i: 12455001 }] };
    answer({ "https://openlibrary.org/search.json": search, "https://openlibrary.org/api/books": OL_BOOK, "https://itunes.apple.com/lookup": { results: [{ trackName: "Project Hail Mary", artistName: "Andy Weir" }] } });
    expect((await resolveBook(env.MEDIA, id, "project hail mary weir")).isbn).toBe(HAIL_MARY);
    const apple = await resolveBook(env.MEDIA, id, "https://books.apple.com/us/book/project-hail-mary/id1517220155");
    expect(apple.stores.find((s) => s.store === "apple")?.url).toBe("https://books.apple.com/us/book/project-hail-mary/id1517220155");
  });

  it("explains Kindle links, unknown books, other sites and blocked words", async () => {
    const id = await pageId();
    answer({ "https://openlibrary.org/api/books": { [`ISBN:${HAIL_MARY}`]: { title: "unsafe-test" } } });
    expect(await code(resolveBook(env.MEDIA, id, "https://www.amazon.com/dp/B08FHBV4ZX"))).toBe("invalid_input");
    expect(await code(resolveBook(env.MEDIA, id, "9780140449136"))).toBe("invalid_input");
    expect(await code(resolveBook(env.MEDIA, id, "https://example.com/book"))).toBe("invalid_input");
    expect(await code(resolveBook(env.MEDIA, id, HAIL_MARY))).toBe("content_blocked");
  });
});
