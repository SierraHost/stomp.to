import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Mutate } from "../../src/app/api";
import { uploadPhotos } from "../../src/app/components/blockPanels";

/**
 * The editor's gallery upload, with the server played here. This test runtime can't shrink photos (no canvas), so
 * each photo goes as it is, as on a browser that can't open it.
 */
function editor(answer: (call: number) => Response = () => Response.json({ blocks: [] })) {
  const sent: string[][] = [];
  const toasts: string[] = [];
  let refreshed = 0;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path === "/api/page") {
      refreshed++;
      return Response.json({ blocks: [] });
    }
    expect(path).toBe("/api/page/blocks/g1/gallery/photos");
    const photos = (init.body as FormData).getAll("photo") as File[];
    sent.push(await Promise.all(photos.map(async (p) => (p.size > 100 ? `${p.size} bytes` : p.text()))));
    return answer(sent.length);
  });
  // Like the editor's: runs the save, shows the success words or the error's.
  const mutate: Mutate = async (fn, success) => {
    try {
      await fn();
      if (success) toasts.push(success);
      return true;
    } catch (e) {
      toasts.push(e instanceof ApiError ? e.message : "Couldn't save that. Check your connection.");
      return false;
    }
  };
  return { mutate, sent, toasts, refreshed: () => refreshed };
}

const photo = (name: string) => new File([name], `${name}.jpg`, { type: "image/jpeg" });
const photos = (n: number) => Array.from({ length: n }, (_, i) => photo(`p${i + 1}`));

afterEach(() => vi.unstubAllGlobals());

describe("adding several photos to a gallery", () => {
  it("sends them four at a time, in order, and says so once at the end", async () => {
    const e = editor();
    await uploadPhotos(e.mutate, "g1", photos(10));
    expect(e.sent).toEqual([
      ["p1", "p2", "p3", "p4"],
      ["p5", "p6", "p7", "p8"],
      ["p9", "p10"],
    ]);
    expect(e.toasts).toEqual(["10 photos added"]);
    const one = editor();
    await uploadPhotos(one.mutate, "g1", photos(1));
    expect(one.toasts).toEqual(["Photo added"]);
  });

  it("stops at a refused upload with its message, and shows the photos before it that went in", async () => {
    const e = editor((call) => (call === 2 ? Response.json({ error: "content_blocked", message: "That photo isn't allowed." }, { status: 422 }) : Response.json({ blocks: [] })));
    await uploadPhotos(e.mutate, "g1", photos(10));
    expect(e.sent).toHaveLength(2);
    expect(e.toasts).toEqual(["That photo isn't allowed."]);
    expect(e.refreshed()).toBe(1);
  });

  it("sends the photos before one it can't send, then says what went wrong", async () => {
    const e = editor();
    const files = photos(6);
    // Over 20 MB and not shrinkable here: the same message as when photos went one by one.
    files[5] = new File([new Uint8Array(20 * 1024 * 1024 + 1)], "huge.tif");
    await uploadPhotos(e.mutate, "g1", files);
    expect(e.sent).toEqual([
      ["p1", "p2", "p3", "p4"],
      ["p5"],
    ]);
    expect(e.toasts).toEqual(["Couldn't save that. Check your connection."]);
  });

  it("keeps each upload to 20 MB", async () => {
    const e = editor();
    const big = (n: number) => new File([new Uint8Array(8 * 1024 * 1024)], `big${n}.tif`);
    await uploadPhotos(e.mutate, "g1", [big(1), big(2), big(3)]);
    expect(e.sent.map((group) => group.length)).toEqual([2, 1]);
    expect(e.toasts).toEqual(["3 photos added"]);
  });
});
