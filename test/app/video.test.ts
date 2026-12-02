import { describe, expect, it } from "vitest";
import { MAX_STORED_VIDEO_BYTES, VIDEO_USES, keepOriginal, videoPlan } from "../../src/app/video";

describe("shrinking a video before upload", () => {
  it("makes a profile video a 480-pixel square of its first 10 seconds", () => {
    expect(videoPlan("profile", { width: 1080, height: 1920, seconds: 42 })).toEqual({ width: 480, height: 480, fit: "cover", end: 10, bitrate: 1_000_000 });
  });

  it("keeps a background video's shape, at most 1280 pixels on its long side, and its first 15 seconds", () => {
    expect(videoPlan("background", { width: 3840, height: 2160, seconds: 60 })).toEqual({ width: 1280, height: 720, fit: "cover", end: 15, bitrate: 2_500_000 });
    // Portrait phone video: the long side is the height.
    expect(videoPlan("background", { width: 1080, height: 1920, seconds: 8 })).toEqual({ width: 720, height: 1280, fit: "cover", end: 8, bitrate: 2_500_000 });
  });

  it("never makes a small video bigger, and keeps both sides even (H.264 needs them even)", () => {
    expect(videoPlan("background", { width: 641, height: 359, seconds: 5 })).toMatchObject({ width: 640, height: 358 });
    expect(videoPlan("background", { width: 1000, height: 3001, seconds: 5 })).toMatchObject({ width: 426, height: 1280 });
  });

  it("fits inside the stored size limit at the longest length", () => {
    for (const use of ["profile", "background"] as const) {
      const { bitrate, seconds } = { ...VIDEO_USES[use] };
      // Video bitrate plus about 10% for the file's own overhead, well under the server's limit.
      expect((bitrate * seconds * 1.1) / 8).toBeLessThan(MAX_STORED_VIDEO_BYTES);
    }
  });

  it("uploads the original only when it's already an MP4 that's short and small enough", () => {
    const mp4 = (size: number) => ({ type: "video/mp4", size });
    expect(keepOriginal("profile", mp4(5_000_000), 9)).toBe(true);
    expect(keepOriginal("profile", mp4(5_000_000), 12)).toBe(false);
    expect(keepOriginal("background", mp4(MAX_STORED_VIDEO_BYTES + 1), 5)).toBe(false);
    expect(keepOriginal("background", { type: "video/quicktime", size: 1_000_000 }, 5)).toBe(false);
  });
});
