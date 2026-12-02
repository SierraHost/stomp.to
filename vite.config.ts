import { existsSync, lstatSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// Lets a Cloudflare quick tunnel (`cloudflared tunnel --url ...`) reach the local server, for testing from a phone.
const allowedHosts = [".trycloudflare.com"];

/** A path next to this file, so the config works from any working directory. */
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * The hosted stomp.to's private layer, cloud/, when this checkout has it: its production config (main is
 * cloud/worker.ts) and its own static files in cloud/public/, which replace public/'s files of the same name (its
 * og.png and site.webmanifest). Without it, or with STOMP_CORE=1, the core alone with the template wrangler.jsonc.
 */
const hosted = !process.env.STOMP_CORE && existsSync(here("./cloud/wrangler.jsonc"));

/**
 * The Cloudflare plugin reads .dev.vars from the folder of the wrangler config it runs, so hosted dev
 * (cloud/wrangler.jsonc) would miss the root .dev.vars (DEV_MODE and the rest). cloud/.dev.vars links to it, made
 * here when it's missing; like the root one, it's gitignored.
 */
function linkDevVars() {
  const root = here("./.dev.vars");
  const link = here("./cloud/.dev.vars");
  let present = false;
  try {
    lstatSync(link);
    present = true;
  } catch {}
  if (present || !existsSync(root)) return;
  symlinkSync("../.dev.vars", link);
  console.log("Linked cloud/.dev.vars to the root .dev.vars, for hosted dev.");
}

const TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webmanifest": "application/manifest+json",
};

function filesIn(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesIn(path) : [path];
  });
}

/**
 * A second public folder: served like public/ in dev, and copied into the client build next to public/'s files. A file
 * here wins over public/'s of the same name: in dev its middleware answers first, and in a build its files are written
 * after Vite copies public/.
 */
function extraPublic(folder: string): Plugin {
  const root = resolve(folder);
  return {
    name: "stomp-extra-public",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = resolve(root, `.${decodeURIComponent((req.url ?? "/").split("?")[0]!)}`);
        if (!path.startsWith(root + sep) || !existsSync(path) || !statSync(path).isFile()) return next();
        res.setHeader("content-type", TYPES[extname(path).toLowerCase()] ?? "application/octet-stream");
        res.end(readFileSync(path));
      });
    },
    generateBundle() {
      if (this.environment.name !== "client") return;
      for (const file of filesIn(root)) this.emitFile({ type: "asset", fileName: relative(root, file).split(sep).join("/"), source: readFileSync(file) });
    },
  };
}

export default defineConfig(({ command }) => {
  if (hosted && command === "serve") linkDevVars();
  return {
    plugins: [react(), tailwindcss(), ...(hosted ? [extraPublic(here("./cloud/public"))] : []), cloudflare(hosted ? { configPath: here("./cloud/wrangler.jsonc") } : {})],
    // Keep license headers (/*! … */, @license) through minifying: mediabunny's MPL 2.0 notice, among others, has to
    // travel with the built editor (NOTICE.md).
    build: { rolldownOptions: { output: { comments: { legal: true } } } },
    server: { allowedHosts },
    preview: { allowedHosts },
  };
});
