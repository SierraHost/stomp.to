import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "../../src/worker/db/client";
import { blocks } from "../../src/worker/db/schema";
import { addBlockFromInput } from "../../src/worker/services/blockInput";
import { setBookFetcher } from "../../src/worker/services/books";
import { createPage } from "../../src/worker/services/pages";
import { db, makeUser, uniqueHandle } from "../helpers";

const newPage = async () => (await createPage(db(), await makeUser(), uniqueHandle("input"))).id;

afterEach(() => setBookFetcher(async () => new Response("no network in tests", { status: 503 })));

describe("adding a block from what a client sent", () => {
  it("adds it at the top, or at the bottom, and says its id", async () => {
    const pageId = await newPage();
    const first = await addBlockFromInput(env, pageId, { type: "header", text: "First" }, "owner");
    expect(first.page.blocks[0]!.id).toBe(first.id);
    const top = await addBlockFromInput(env, pageId, { type: "link", title: "Shop", url: "https://shop.example.com/" }, "owner");
    expect(top.page.blocks.map((b) => b.id)).toEqual([top.id, first.id]);
    const bottom = await addBlockFromInput(env, pageId, { type: "header", text: "Last", position: "bottom" }, "editor");
    expect(bottom.page.blocks.at(-1)!.id).toBe(bottom.id);
  });

  it("checks the input and the page's text rules", async () => {
    const pageId = await newPage();
    await expect(addBlockFromInput(env, pageId, { type: "link", title: "x" }, "owner")).rejects.toMatchObject({ name: "ZodError" });
    await expect(addBlockFromInput(env, pageId, { type: "header", text: "badword" }, "owner")).rejects.toMatchObject({ code: "content_blocked" });
    await expect(addBlockFromInput(env, pageId, { type: "header", text: "Fine", position: "middle" }, "owner")).rejects.toMatchObject({ name: "ZodError" });
  });

  it("refuses a full page before any slow lookup", async () => {
    const pageId = await newPage();
    for (let chunk = 0; chunk < 10; chunk++) {
      await db()
        .insert(blocks)
        .values(Array.from({ length: 10 }, (_, i) => ({ id: newId(), pageId, type: "header" as const, position: chunk * 10 + i, dataJson: '{"text":"x"}' })));
    }
    let looked = 0;
    setBookFetcher(async () => {
      looked++;
      return new Response("down", { status: 503 });
    });
    await expect(addBlockFromInput(env, pageId, { type: "book", url: "9780593135204" }, "owner")).rejects.toMatchObject({ code: "limit_reached", message: "A page can have at most 100 blocks." });
    expect(looked).toBe(0);
  });
});
