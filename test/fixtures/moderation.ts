import type { ModerationRules } from "../../src/shared/moderation";

/**
 * Stand-in word lists for the core's tests (test/setup.ts installs them). The core ships no list for page text and a
 * hosted site keeps its own private, so tests of the checks use these made-up words: "badword" (with letter swaps:
 * "b4dw0rd"), the phrase "bad slogan" (with or without spaces) and "zzz" (matched as typed).
 */
export const TEST_RULES: Partial<ModerationRules> = { words: ["badword"], exactWords: ["zzz"], phrases: ["badslogan"] };
