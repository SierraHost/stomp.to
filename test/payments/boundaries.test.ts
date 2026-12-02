/**
 * The payment seams hold: only the Stripe adapters touch the Stripe SDK, business code reaches seller payments
 * through payments/index.ts alone, and nothing outside billing/ reaches past billing/index.ts (so platform billing can
 * move out of this repository).
 */
import { describe, expect, it } from "vitest";

const SOURCES = import.meta.glob("../../src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/** "../../src/worker/x.ts" → "src/worker/x.ts" */
const files = Object.entries(SOURCES).map(([key, text]) => ({ path: key.replace(/^(\.\.\/)+/, ""), text }));

/** Every module a file imports or re-exports: static, side-effect and dynamic imports. */
function specifiers(text: string): string[] {
  const found: string[] = [];
  for (const re of [/\bfrom\s*["']([^"']+)["']/g, /^\s*import\s*["']([^"']+)["']/gm, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const m of text.matchAll(re)) found.push(m[1]!);
  }
  return found;
}

/** A relative import as a path from the repository's root, without its extension or a trailing /index. */
function resolve(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const parts = from.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/").replace(/\.(ts|tsx|js)$/, "").replace(/\/index$/, "");
}

const PAYMENTS = "src/worker/payments";
const BILLING = "src/worker/billing";
const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

/** [importing file, what it imports] for every import in the source tree. */
const imports = files.flatMap((f) => specifiers(f.text).map((spec) => ({ file: f.path, spec, target: resolve(f.path, spec) })));

describe("the payment seams", () => {
  it("scans the source tree", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.some((f) => f.path === `${PAYMENTS}/stripe/index.ts`)).toBe(true);
  });

  it("only the Stripe adapters import the stripe package", () => {
    const users = imports.filter((i) => i.spec === "stripe" || i.spec.startsWith("stripe/"));
    // Both adapters do use it, so this test can't pass by finding nothing.
    expect(users.some((i) => inside(i.file, `${PAYMENTS}/stripe`))).toBe(true);
    expect(users.some((i) => inside(i.file, `${BILLING}/stripe`))).toBe(true);
    const outside = users.filter((i) => !inside(i.file, `${PAYMENTS}/stripe`) && !inside(i.file, `${BILLING}/stripe`)).map((i) => i.file);
    expect(outside, "import Stripe only in src/worker/payments/stripe/ or src/worker/billing/stripe/; everything else goes through paymentsFor or platformBilling").toEqual([]);
  });

  it("business code reaches seller payments through payments/index.ts only", () => {
    const reaching = imports.filter(
      (i) => i.target && inside(i.target, PAYMENTS) && i.target !== PAYMENTS && !inside(i.file, PAYMENTS) && !inside(i.file, `${BILLING}/stripe`),
    );
    expect(reaching.map((i) => `${i.file} imports ${i.spec}`), "import from src/worker/payments (its index), not its files").toEqual([]);
  });

  it("nothing outside billing/ reaches past billing/index.ts", () => {
    const reaching = imports.filter((i) => i.target && inside(i.target, BILLING) && i.target !== BILLING && !inside(i.file, BILLING));
    expect(reaching.map((i) => `${i.file} imports ${i.spec}`), "import from src/worker/billing (its index), not its files").toEqual([]);
  });

  it("seller payments don't depend on platform billing", () => {
    const reaching = imports.filter((i) => inside(i.file, PAYMENTS) && i.target && inside(i.target, BILLING));
    expect(reaching.map((i) => `${i.file} imports ${i.spec}`)).toEqual([]);
  });
});
