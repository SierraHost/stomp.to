import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

export type Db = ReturnType<typeof getDb>;

export function getDb(d1: D1Database) {
  return drizzle(d1, { schema });
}

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** 14-character random base62 id (~83 bits). */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(14));
  let id = "";
  for (const b of bytes) id += ALPHABET[b % 62];
  return id;
}
