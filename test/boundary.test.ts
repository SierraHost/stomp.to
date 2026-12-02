import { describe, expect, it } from "vitest";

/**
 * The core (src/, its tests in test/) is the open-source part and must run with cloud/ gone, so nothing in it may import
 * from cloud/: a site plugs in through the options of createApp and createWorker (src/worker/options.ts) instead.
 */
const FILES = {
  ...(import.meta.glob("../src/**/*.{ts,tsx,mjs,js}", { query: "?raw", import: "default", eager: true }) as Record<string, string>),
  ...(import.meta.glob("./**/*.{ts,tsx,mjs,js}", { query: "?raw", import: "default", eager: true }) as Record<string, string>),
};

/** Every module path a file names: static and dynamic imports, re-exports, import.meta.glob patterns and ?raw imports. */
function specifiers(text: string): string[] {
  const patterns = [/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/g, /\bimport\(\s*["']([^"']+)["']\s*\)/g, /import\.meta\.glob\(\s*["']([^"']+)["']/g, /(?:^|\n)\s*import\s+["']([^"']+)["']/g];
  return patterns.flatMap((re) => [...text.matchAll(re)].map((m) => m[1]!));
}

/** The path a relative specifier points at, from the repo root ("../src/x" from test/ → "src/x"). */
function resolveFrom(file: string, spec: string): string {
  const parts: string[] = [];
  for (const p of ["test", ...file.split("/").slice(0, -1), ...spec.split("/")]) {
    if (p === "..") parts.pop();
    else if (p !== ".") parts.push(p);
  }
  return parts.join("/");
}

describe("the core and the hosted layer", () => {
  it("reads every core file, and sees an import of cloud/ for what it is", () => {
    expect(Object.keys(FILES).some((f) => f.startsWith("../src/worker/"))).toBe(true);
    expect(Object.keys(FILES)).toContain("./helpers.ts");
    expect(resolveFrom("../src/worker/app.ts", "../../cloud/site")).toBe("cloud/site");
    expect(resolveFrom("./routes/public.test.ts", "../../cloud/test/setup")).toBe("cloud/test/setup");
    expect(specifiers('import { HOSTED } from "../../cloud/site";\nconst x = await import("../cloud/worker");')).toEqual(["../../cloud/site", "../cloud/worker"]);
  });

  it("never imports from cloud/", () => {
    const offenders: string[] = [];
    // (import.meta.glob leaves out this file, whose checks above name cloud/ paths.)
    for (const [file, text] of Object.entries(FILES)) {
      for (const spec of specifiers(text)) {
        if (!spec.startsWith(".")) continue;
        if (resolveFrom(file, spec).split("/")[0] === "cloud") offenders.push(`${file} imports ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
