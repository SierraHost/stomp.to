import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { aiPhotoPrompt } from "../../src/shared/aiPhoto";
import { reports } from "../../src/worker/db/schema";
import { ServiceError } from "../../src/worker/errors";
import type { AiLike } from "../../src/worker/services/ai";
import { IMAGE_MODEL, makeAiPhoto } from "../../src/worker/services/aiPhoto";
import { setContentChecker } from "../../src/worker/services/guard";
import { createPage, getPageById, setAvatar, setAvatarVideo, useAvatarCandidate } from "../../src/worker/services/pages";
import { CAPS } from "../../src/worker/services/usage";
import { db, makeUser, uniqueHandle } from "../helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** A fake image model that records what it was sent and answers with `bytes`. */
function fakeAi(bytes: Uint8Array | "fail" = PNG) {
  const calls: { model: string; form: FormData }[] = [];
  const ai: AiLike = {
    async run(model, input) {
      const m = input.multipart as { body: ReadableStream; contentType: string };
      calls.push({ model, form: await new Response(m.body, { headers: { "content-type": m.contentType } }).formData() });
      if (bytes === "fail") throw new Error("model down");
      return { image: b64(bytes) };
    },
  };
  return { ai, calls };
}

async function freshPage() {
  const page = await createPage(db(), await makeUser(), uniqueHandle("ai"));
  return { id: page.id, avatarKey: null as string | null };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
  return "no error";
};

describe("AI profile photos", () => {
  it("draws a new photo from a description and keeps it as an unused candidate", async () => {
    const page = await freshPage();
    const { ai, calls } = fakeAi();
    const made = await makeAiPhoto(ai, db(), env.MEDIA, page, { style: "watercolor", description: "a golden retriever at the beach" });
    expect(made.key).toMatch(new RegExp(`^avatars/${page.id}/.+\\.png$`));
    expect(made.left).toBe(CAPS.aiPhotosPerPage - 1);
    expect(calls[0]!.model).toBe(IMAGE_MODEL);
    expect(calls[0]!.form.get("prompt")).toBe(aiPhotoPrompt("watercolor", "a golden retriever at the beach"));
    expect(calls[0]!.form.has("input_image_0")).toBe(false);
    expect(await env.MEDIA.head(made.key)).not.toBeNull();
    expect((await getPageById(db(), page.id)).avatarUrl).toBeNull();
  });

  it("restyles the current photo, sending it to the model", async () => {
    const page = await freshPage();
    await env.MEDIA.put(`avatars/${page.id}/me.png`, PNG, { httpMetadata: { contentType: "image/png" } });
    const { ai, calls } = fakeAi();
    await makeAiPhoto(ai, db(), env.MEDIA, { ...page, avatarKey: `avatars/${page.id}/me.png` }, { style: "pop-art" });
    const sent = calls[0]!.form.get("input_image_0") as File;
    expect(new Uint8Array(await sent.arrayBuffer())).toEqual(PNG);
    expect(calls[0]!.form.get("prompt")).toContain("Redraw the person in this photo");
  });

  it("refuses with nothing to restyle, blocked words, unsafe results, and past the daily limit", async () => {
    const page = await freshPage();
    expect(await code(makeAiPhoto(fakeAi().ai, db(), env.MEDIA, page, { style: "sketch" }))).toBe("invalid_input");
    expect(await code(makeAiPhoto(fakeAi().ai, db(), env.MEDIA, page, { style: "sketch", description: "unsafe-test" }))).toBe("content_blocked");
    expect(await code(makeAiPhoto(null, db(), env.MEDIA, page, { style: "sketch", description: "a cat" }))).toBe("ai_unavailable");
    // Something that isn't an image (here the fake checker's marker) never gets stored.
    expect(await code(makeAiPhoto(fakeAi(new TextEncoder().encode("UNSAFE")).ai, db(), env.MEDIA, page, { style: "sketch", description: "a cat" }))).toBe("ai_failed");
  });

  it("runs every AI photo through the PG-13 photo check and stores nothing it refuses", async () => {
    const page = await freshPage();
    const seen: string[] = [];
    setContentChecker({ text: async () => "safe", image: async (_p, type) => (seen.push(type), "unsafe") });
    try {
      expect(await code(makeAiPhoto(fakeAi().ai, db(), env.MEDIA, page, { style: "studio", description: "a cat" }))).toBe("content_blocked");
    } finally {
      setContentChecker({
        text: async (_pageId, text) => (text.includes("unsafe-test") ? "unsafe" : text.includes("unchecked-test") ? "unchecked" : "safe"),
        image: async (_pageId, _type, body) => (new TextDecoder().decode(body.slice(0, 6)) === "UNSAFE" ? "unsafe" : "safe"),
      });
    }
    expect(seen).toEqual(["image/png"]);
    expect((await env.MEDIA.list({ prefix: `avatars/${page.id}/` })).objects).toHaveLength(0);
  });

  it("gives the use back when the model fails, and stops at the daily limit", async () => {
    const page = await freshPage();
    expect(await code(makeAiPhoto(fakeAi("fail").ai, db(), env.MEDIA, page, { style: "studio", description: "a cat" }))).toBe("ai_failed");
    for (let i = 0; i < CAPS.aiPhotosPerPage; i++) await makeAiPhoto(fakeAi().ai, db(), env.MEDIA, page, { style: "studio", description: "a cat" });
    expect(await code(makeAiPhoto(fakeAi().ai, db(), env.MEDIA, page, { style: "studio", description: "a cat" }))).toBe("rate_limited");
  });

  it("uses a picked candidate and cleans up the others; refuses another page's photo", async () => {
    const page = await freshPage();
    const other = await freshPage();
    const a = await makeAiPhoto(fakeAi().ai, db(), env.MEDIA, page, { style: "studio", description: "a cat" });
    const b = await makeAiPhoto(fakeAi().ai, db(), env.MEDIA, page, { style: "studio", description: "a dog" });
    const theirs = await makeAiPhoto(fakeAi().ai, db(), env.MEDIA, other, { style: "studio", description: "a fox" });
    expect(await code(useAvatarCandidate(db(), env.MEDIA, page.id, theirs.key))).toBe("not_found");
    const used = await useAvatarCandidate(db(), env.MEDIA, page.id, b.key);
    expect(used.avatarUrl).toBe(`/media/${b.key}`);
    expect(await env.MEDIA.head(a.key)).toBeNull();
    expect(await env.MEDIA.head(theirs.key)).not.toBeNull();
  });
});

describe("video profile photos", () => {
  it("sets the frame as the photo and the video in the header, flags it, and a new photo removes it", async () => {
    const page = await freshPage();
    let view = await setAvatarVideo(db(), env.MEDIA, page.id, { type: "image/png", body: PNG.buffer }, { type: "video/mp4", body: new Uint8Array([0, 0, 0, 24]).buffer });
    const video = view.theme.header!.videoKey!;
    expect(video).toMatch(new RegExp(`^motion/${page.id}/`));
    expect(view.avatarUrl).toMatch(new RegExp(`^/media/avatars/${page.id}/`));
    expect((await db().select().from(reports).where(eq(reports.handle, `page:${page.id}`))).length).toBe(1);
    expect(await code(setAvatarVideo(db(), env.MEDIA, page.id, { type: "image/png", body: PNG.buffer }, { type: "video/webm", body: PNG.buffer }))).toBe("invalid_input");
    await env.MEDIA.put(`avatars/${page.id}/new.png`, PNG);
    view = await setAvatar(db(), env.MEDIA, page.id, `avatars/${page.id}/new.png`);
    expect(view.theme.header?.videoKey).toBeUndefined();
    expect(await env.MEDIA.head(video)).toBeNull();
    view = await setAvatar(db(), env.MEDIA, page.id, null);
    expect(view.avatarUrl).toBeNull();
    expect((await env.MEDIA.list({ prefix: `avatars/${page.id}/` })).objects).toHaveLength(0);
  });
});
