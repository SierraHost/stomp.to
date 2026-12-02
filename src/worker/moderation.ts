import { AsyncLocalStorage } from "node:async_hooks";
import { type CompiledRules, compileModerationRules, setRulesLookup } from "../shared/moderation";
import type { SiteOptions } from "./options";

/**
 * A site's moderation rules (options.ts `moderation.rules`) apply to the requests and cron runs of the app or Worker
 * built with them, and nowhere else: createApp and createWorker run each request inside `withSiteRules`, and the
 * checks in shared/moderation.ts read the rules from here. Two apps in one isolate (a test's, say) keep their own.
 * Outside any of them, the checks use the default rules: the core's, or what setModerationRules installed.
 */
const scope = new AsyncLocalStorage<CompiledRules>();
setRulesLookup(() => scope.getStore());

/** The site's rules compiled once (the core's plus its own), or null when it has none and the defaults apply. */
export const siteRules = (site: SiteOptions): CompiledRules | null => (site.moderation?.rules ? compileModerationRules(site.moderation.rules) : null);

/** Runs `run` with `rules` in force for every check inside it, awaited work and waitUntil work included. */
export function withSiteRules<T>(rules: CompiledRules | null, run: () => T): T {
  return rules ? scope.run(rules, run) : run();
}
