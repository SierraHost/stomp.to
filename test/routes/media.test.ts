import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { fetchImage, parseRange } from "../../src/worker/services/media";
import { call } from "../helpers";

const BYTES = Uint8Array.from({ length: 100 }, (_, i) => i);

describe("media byte ranges (Safari won't play video without them)", () => {
  beforeAll(async () => {
    await env.MEDIA.put("videos/test.mp4", BYTES, { httpMetadata: { contentType: "video/mp4" } });
    await env.MEDIA.put("secret/x.mp4", BYTES);
  });

  it("parses single byte ranges and refuses ones past the end", () => {
    expect(parseRange("bytes=0-1", 100)).toEqual({ start: 0, end: 1 });
    expect(parseRange("bytes=10-", 100)).toEqual({ start: 10, end: 99 });
    expect(parseRange("bytes=-5", 100)).toEqual({ start: 95, end: 99 });
    expect(parseRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable");
    // Malformed, reversed or multi-part ranges are ignored and the whole file is sent.
    expect(parseRange("bytes=5-2", 100)).toBeNull();
    expect(parseRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
  });

  it("serves a whole video and says it accepts ranges", async () => {
    const res = await call("/media/videos/test.mp4");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-length")).toBe("100");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES);
  });

  it("answers Safari's first probe with 206 and two bytes", async () => {
    const res = await call("/media/videos/test.mp4", { headers: { range: "bytes=0-1" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 0-1/100");
    expect(res.headers.get("content-length")).toBe("2");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([0, 1]);
  });

  it("serves open-ended and suffix ranges", async () => {
    const tail = await call("/media/videos/test.mp4", { headers: { range: "bytes=-3" } });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe("bytes 97-99/100");
    expect([...new Uint8Array(await tail.arrayBuffer())]).toEqual([97, 98, 99]);
    const rest = await call("/media/videos/test.mp4", { headers: { range: "bytes=98-" } });
    expect(rest.headers.get("content-range")).toBe("bytes 98-99/100");
  });

  it("returns 416 for a range past the end", async () => {
    const res = await call("/media/videos/test.mp4", { headers: { range: "bytes=200-300" } });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */100");
  });

  it("still only serves the public folders", async () => {
    expect((await call("/media/secret/x.mp4")).status).toBe(404);
    expect((await call("/media/videos/../secret/x.mp4")).status).toBe(404);
    expect((await call("/media/videos/missing.mp4", { headers: { range: "bytes=0-1" } })).status).toBe(404);
  });
});

describe("downloading an image from a link", () => {
  const respond = (body: BodyInit | null, type: string, status = 200) => async () => new Response(body, { status, headers: { "content-type": type } });
  it("accepts https images and refuses everything else", async () => {
    const img = await fetchImage("https://cdn.example/a.webp", respond(new Uint8Array([1, 2]), "image/webp; charset=binary"));
    expect(img.type).toBe("image/webp");
    expect(img.body.byteLength).toBe(2);
    await expect(fetchImage("http://cdn.example/a.png", respond("x", "image/png"))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(fetchImage("https://cdn.example/a.svg", respond("<svg/>", "image/svg+xml"))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(fetchImage("https://cdn.example/gone.png", respond(null, "image/png", 404))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(fetchImage("https://cdn.example/big.png", respond(new Uint8Array(20 * 1024 * 1024 + 1), "image/png"))).rejects.toMatchObject({ code: "too_large" });
  });
});
