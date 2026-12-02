import { describe, expect, it } from "vitest";

// Every source file, as text, keyed "src/…".
const SOURCES = Object.fromEntries(
  Object.entries(import.meta.glob("../../src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>).map(([path, text]) => [
    path.replace(/^\.\.\/\.\.\//, ""),
    text,
  ]),
);

/**
 * The files a source file imports (static, re-exports and dynamic), resolved to "src/…" paths. Packages are skipped,
 * and so are `import type` lines, which the bundler drops.
 */
function importsOf(file: string): string[] {
  const dir = file.split("/").slice(0, -1);
  const specs = [...SOURCES[file]!.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^;]*?from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1] ?? m[2]!);
  return specs
    .filter((s) => s.startsWith("."))
    .map((spec) => {
      const parts = [...dir];
      for (const p of spec.split("/")) if (p === "..") parts.pop();
      else if (p !== ".") parts.push(p);
      const base = parts.join("/");
      return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((c) => c in SOURCES) ?? base;
    });
}

/** Every source file the editor's bundle can reach from src/app/main.tsx, with the file that first imported it. */
function editorFiles(): Map<string, string> {
  const seen = new Map<string, string>();
  const queue: [string, string][] = [["src/app/main.tsx", ""]];
  while (queue.length) {
    const [file, from] = queue.shift()!;
    if (seen.has(file) || !(file in SOURCES)) continue;
    seen.set(file, from);
    for (const next of importsOf(file)) queue.push([next, file]);
  }
  return seen;
}

/** How the editor reaches a file: main.tsx → … → file. */
function chain(files: Map<string, string>, file: string): string {
  const path = [file];
  for (let f = files.get(file); f; f = files.get(f)) path.unshift(f);
  return path.join(" → ");
}

describe("the editor's bundle", () => {
  it("reaches the app's own files", () => {
    const files = editorFiles();
    expect(files.has("src/app/App.tsx")).toBe(true);
    expect(files.size).toBeGreaterThan(20);
  });

  // later.ts makes an AsyncLocalStorage when it loads, which throws in the browser and left /edit blank (2026-12-01).
  it("never pulls in server-only code that breaks in the browser", () => {
    const files = editorFiles();
    const serverOnly = [...files.keys()].filter((f) => /from\s+"node:/.test(SOURCES[f]!) || ["src/worker/services/guard.ts", "src/worker/db/schema.ts"].includes(f));
    expect(serverOnly.map((f) => chain(files, f))).toEqual([]);
  });
});
