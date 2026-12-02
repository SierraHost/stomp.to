/** @jsxImportSource hono/jsx */
import { raw } from "hono/html";
import { validateHandle } from "../../shared/handles";
import { useSite } from "./chrome";

/** A handle with no page: "example.com/handle is available" when it can be claimed, a plain not-found otherwise. */
export function NotFoundPage({ handle }: { handle: string }) {
  const claimable = validateHandle(handle).ok;
  const site = useSite();
  // The host the visitor typed, so the address reads the way they'd share it.
  const host = site.host ?? "";
  const address = `${host}/${handle}`;
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{claimable ? `${address} is available` : "Page not found | stomp.to"}</title>
        <link rel="icon" href="/favicon.svg" />
        <style>{raw(`body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0b0b10;color:#f5f5f7;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:center;padding:24px}h1{font-size:28px;margin:0 0 8px;letter-spacing:-.02em;overflow-wrap:anywhere}p{opacity:.75;margin:0 0 28px}a{display:inline-block;background:#c6ff3d;color:#0b0b10;font-weight:700;text-decoration:none;padding:14px 24px;border-radius:999px}`)}</style>
      </head>
      <body>
        <div>
          {claimable ? (
            <>
              <h1>{address} is available</h1>
              <p>{site.pitch?.claimNote ?? "Your link in bio, built for AI."}</p>
              <a href={`/login?handle=${encodeURIComponent(handle)}`}>Claim {handle}</a>
            </>
          ) : (
            <>
              <h1>Page not found</h1>
              <p>There's nothing at this address.</p>
              <a href="/">Go to {host || "the home page"}</a>
            </>
          )}
        </div>
      </body>
    </html>
  );
}
