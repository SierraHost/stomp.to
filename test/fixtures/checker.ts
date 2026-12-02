import { getDb } from "../../src/worker/db/client";
import { type ContentChecker, setContentChecker } from "../../src/worker/services/guard";

/**
 * The content checker tests use instead of Workers AI: text containing "unsafe-test" and photos whose bytes start
 * with "UNSAFE" are refused; "unchecked-test" stands for a check that couldn't run.
 */
export const fakeChecker: ContentChecker = {
  text: async (_pageId, text) => (text.includes("unsafe-test") ? "unsafe" : text.includes("unchecked-test") ? "unchecked" : "safe"),
  image: async (_pageId, _type, body) => (new TextDecoder().decode(body.slice(0, 6)) === "UNSAFE" ? "unsafe" : "safe"),
};

/**
 * Puts in the fake checker, counting each AI text check and keeping the words it was sent. Call `restore` after
 * (setting a checker also empties the words already passed, so counts start clean).
 */
export function countTextChecks() {
  const texts: string[] = [];
  setContentChecker({
    ...fakeChecker,
    text: async (pageId, text) => {
      texts.push(text);
      return fakeChecker.text(pageId, text);
    },
  });
  return { texts, restore: () => setContentChecker(fakeChecker) };
}

/**
 * A database that counts its round trips to D1: each statement run on its own, and each batch, is one. Pass `db` to
 * the code under test (or `d1`, as env.DB, to code that takes an env) and read `trips` after.
 */
export function countRoundTrips(d1: D1Database) {
  const counter = { trips: 0 };
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (prop === "bind") return (...args: unknown[]) => wrap(value.apply(target, args));
        if (prop === "all" || prop === "run" || prop === "first" || prop === "raw")
          return (...args: unknown[]) => {
            counter.trips++;
            return value.apply(target, args);
          };
        return value.bind(target);
      },
    });
    real.set(proxy, stmt);
    return proxy;
  };
  const counted = new Proxy(d1, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "prepare") return (sql: string) => wrap(value.call(target, sql));
      if (prop === "batch")
        return (stmts: D1PreparedStatement[]) => {
          counter.trips++;
          return value.call(
            target,
            stmts.map((s) => real.get(s) ?? s),
          );
        };
      return value.bind(target);
    },
  });
  return { db: getDb(counted), d1: counted, get trips() {
    return counter.trips;
  }, reset() {
    counter.trips = 0;
  } };
}
