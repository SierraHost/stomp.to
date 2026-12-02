// Runs before every deploy and says which config it will use. `pnpm run deploy` builds with vite.config.ts's choice: a
// site's own config in cloud/wrangler.jsonc when this checkout has one, else the core with wrangler.jsonc. STOMP_CORE
// with cloud/ here is a mix-up (a core build next to a site's config), so the deploy stops rather than guess.
// `pnpm run deploy:core` (--core) always builds the core with wrangler.jsonc.
import { existsSync } from "node:fs";

const site = existsSync(new URL("../cloud/wrangler.jsonc", import.meta.url));
const core = process.argv.includes("--core");

if (core) {
  console.log("Deploying the core with wrangler.jsonc.");
} else if (site && process.env.STOMP_CORE) {
  console.error("STOMP_CORE is set, but this checkout has cloud/wrangler.jsonc, so it's unclear which to deploy.");
  console.error("To deploy the site in cloud/, unset STOMP_CORE. To deploy the core with wrangler.jsonc: pnpm run deploy:core");
  process.exit(1);
} else if (site) {
  console.log("Deploying the site in cloud/ with cloud/wrangler.jsonc.");
} else {
  console.log("Deploying the core with wrangler.jsonc.");
}
