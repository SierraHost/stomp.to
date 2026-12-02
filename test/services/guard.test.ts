import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { reports, usageCounters } from "../../src/worker/db/schema";
import { guardVerdict, IMAGE_REFUSED, TEXT_REFUSED, visionVerdict, workersAiChecker } from "../../src/worker/services/guard";
import { addBlock, createPage, setBlockImage, updateProfile } from "../../src/worker/services/pages";
import { CAPS, today } from "../../src/worker/services/usage";
import { db, makeUser, uniqueHandle } from "../helpers";

const PNG = (head: string) => new TextEncoder().encode(`${head}\x89PNG`).buffer as ArrayBuffer;

describe("content checks", () => {
  it("read Llama Guard's answers, refusing only the categories that break PG-13", () => {
    expect(guardVerdict("safe")).toBe("safe");
    expect(guardVerdict("\n\nunsafe\nS12")).toBe("unsafe");
    expect(guardVerdict("unsafe\nS10,S1")).toBe("unsafe");
    expect(guardVerdict("unsafe\nS8")).toBe("safe");
    expect(guardVerdict("I can't help with that")).toBe("unchecked");
    expect(visionVerdict(" SAFE.")).toBe("safe");
    expect(visionVerdict("UNSAFE")).toBe("unsafe");
    expect(visionVerdict("It is a cat")).toBe("unchecked");
  });

  it("refuse unsafe text and photos with a clear reason, before anything is stored", async () => {
    const page = await createPage(db(), await makeUser(), uniqueHandle("guard"));
    await expect(updateProfile(db(), page.id, { bio: "unsafe-test bio" })).rejects.toMatchObject({ code: "content_blocked", message: TEXT_REFUSED });
    await expect(addBlock(db(), page.id, { type: "header", text: "unsafe-test" })).rejects.toMatchObject({ code: "content_blocked" });
    const id = (await addBlock(db(), page.id, { type: "link", title: "Shop", url: "https://shop.example.com/" })).blocks[0]!.id;
    await expect(setBlockImage(db(), env.MEDIA, page.id, id, "image/png", PNG("UNSAFE"))).rejects.toMatchObject({ code: "content_blocked", message: IMAGE_REFUSED });
    expect((await env.MEDIA.list({ prefix: `thumbs/${page.id}/` })).objects).toHaveLength(0);
    const ok = await setBlockImage(db(), env.MEDIA, page.id, id, "image/png", PNG("hello!"));
    expect(ok.blocks[0]).toMatchObject({ imageUrl: expect.stringContaining(`/media/thumbs/${page.id}/`) });
  });

  it("accept and flag for review when the day's checks are used up or the model gives no clear answer", async () => {
    const answers: unknown[] = [{ response: "unsafe\nS10" }, { response: "hmm" }];
    const fake = { DB: env.DB, AI: { run: async () => answers.shift() } } as unknown as typeof env;
    const checker = workersAiChecker(fake)!;
    expect(await checker.text("pageA", "something hateful")).toBe("unsafe");
    expect(await checker.text("pageA", "something odd")).toBe("unchecked");
    await db().insert(usageCounters).values({ key: "ai:guard:image", day: today(), count: CAPS.aiImageChecksTotal }).onConflictDoUpdate({ target: [usageCounters.key, usageCounters.day], set: { count: CAPS.aiImageChecksTotal } });
    expect(await checker.image("pageA", "image/png", PNG("hello!"))).toBe("unchecked");
    const flags = await db().select().from(reports).where(eq(reports.handle, "page:pageA"));
    expect(flags.map((f) => f.details).sort()).toEqual(["A photo (daily limit reached)", "Text (unclear answer): something odd"]);
  });
});
