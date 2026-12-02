export function randomToken(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Six random digits, every value equally likely. */
export function sixDigits(): string {
  const limit = 4_294_967_296 - (4_294_967_296 % 1_000_000);
  for (;;) {
    const [n] = crypto.getRandomValues(new Uint32Array(1));
    if (n! < limit) return String(n! % 1_000_000).padStart(6, "0");
  }
}

/** Compares two strings in time that depends only on their length, so a wrong guess can't be timed closer. */
export function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** True when a D1 error says a table doesn't exist yet (its migration hasn't been applied). */
export const missingTable = (e: unknown) => /no such table/i.test(String((e as { cause?: unknown })?.cause ?? e)) || /no such table/i.test(String(e));

/** Runs a read of a newer table, treating "no such table" as `empty`. */
export async function orEmpty<T>(run: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (missingTable(e)) return empty;
    throw e;
  }
}
