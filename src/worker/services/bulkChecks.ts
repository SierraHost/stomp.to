import { ServiceError } from "../errors";
import { assertTextAllowed, assertWordsAllowed } from "./guard";

/**
 * Checks the words of many things at once: a page draft's links and headers, a starter's blocks. Each thing is a
 * group of words, judged as assertTextAllowed judges one block's words. The word list runs on each group, as before.
 * The AI check then reads all the groups in one call, so a page of 25 blocks waits for one answer and uses one of the
 * day's checks, not 25.
 *
 * When that call refuses, each group in it is checked on its own to find which to refuse, and the rest still go on.
 * That's rare, so the extra checks are fine.
 */

/** The AI check reads the first 4,000 characters it's sent (guard.ts), so more words than that go in another call. */
const MAX_CHARS = 4000;

/** The ServiceError that refuses something, or null when it went through. Any other error is thrown. */
export async function refusalOf(work: Promise<unknown>): Promise<ServiceError | null> {
  try {
    await work;
    return null;
  } catch (e) {
    if (e instanceof ServiceError) return e;
    throw e;
  }
}

/** One AI call: its words, each said once, and the groups they came from. `size` is their joined length plus one. */
type Call = { texts: Set<string>; groups: number[]; size: number };

/** Packs the groups into as few calls as fit. A group stays in one call, so a refusal traces back to it. */
function pack(words: string[][], todo: number[]): Call[] {
  const calls: Call[] = [];
  for (const i of todo) {
    let call = calls[calls.length - 1];
    const extra = (c: Call) => words[i]!.filter((w, n, all) => !c.texts.has(w) && all.indexOf(w) === n);
    const fits = (c: Call) => c.size + extra(c).reduce((n, w) => n + w.length + 1, 0) <= MAX_CHARS + 1;
    // A group longer than one call goes alone, and is read as far as it was before.
    if (!call || (call.groups.length && !fits(call))) calls.push((call = { texts: new Set(), groups: [], size: 0 }));
    for (const w of extra(call)) {
      call.texts.add(w);
      call.size += w.length + 1;
    }
    call.groups.push(i);
  }
  return calls;
}

/**
 * One answer per group, in order: null when its words are allowed, or the ServiceError that refuses them (the reason
 * assertTextAllowed gives for that group alone). Groups with no words pass without a check.
 */
export async function checkWordsTogether(pageId: string, groups: (string | undefined)[][]): Promise<(ServiceError | null)[]> {
  const words = groups.map((g) => g.filter((t): t is string => !!t && t.trim().length > 0));
  // The word list first, on each group: it's instant, and its reason names what it found.
  const results = words.map((w): ServiceError | null => {
    try {
      assertWordsAllowed(...w);
      return null;
    } catch (e) {
      if (e instanceof ServiceError) return e;
      throw e;
    }
  });
  const todo = words.flatMap((w, i) => (w.length && !results[i] ? [i] : []));

  await Promise.all(
    pack(words, todo).map(async (call) => {
      const refused = await refusalOf(assertTextAllowed(pageId, ...call.texts));
      if (!refused) return;
      if (call.groups.length === 1) {
        results[call.groups[0]!] = refused;
        return;
      }
      // Something in this call was refused: each group on its own, and the same words only once.
      const alone = new Map<string, Promise<ServiceError | null>>();
      await Promise.all(
        call.groups.map(async (i) => {
          const key = words[i]!.join("\n");
          if (!alone.has(key)) alone.set(key, refusalOf(assertTextAllowed(pageId, ...words[i]!)));
          results[i] = await alone.get(key)!;
        }),
      );
    }),
  );
  return results;
}
