/** @jsxImportSource hono/jsx */
import { Band, ClaimForm, SiteShell } from "./site";

/**
 * The core's home page: what stomp.to is, the way in (claim a handle, sign in, open the editor) and where AI agents
 * start. A site with its own "/" route (options.ts) shows that instead.
 */
export function HomePage({ origin }: { origin: string }) {
  return (
    <SiteShell
      origin={origin}
      path="/"
      title="stomp.to: a link-in-bio page you can run from your AI"
      description="Make a link-in-bio page for your links, socials and more. Edit it here or from your AI assistant, and any AI can read it."
    >
      <Band hero>
        <div class="grid">
          <div class="c-8">
            <span class="eyebrow">Link in bio</span>
            <h1 class="display">One page for everything you share</h1>
            <p class="lede">Your links, socials, music, videos and contact card on one page. Edit it here, or ask your AI assistant to.</p>
            <ClaimForm />
            <div class="actions">
              <a class="btn" href="/edit">
                Open the editor
              </a>
              <a class="btn light" href="/login">
                Sign in
              </a>
            </div>
          </div>
        </div>
      </Band>
      <Band tone="white">
        <div class="grid top">
          <div class="c-4">
            <h2 class="h3">Edit from your AI</h2>
            <p>
              Add <code>{origin}/mcp</code> to Claude, ChatGPT, Cursor or any MCP client as a custom connector, sign in, and ask it to change your page.
            </p>
          </div>
          <div class="c-4">
            <h2 class="h3">Read by any AI</h2>
            <p>
              Every page is also an MCP server at <code>{origin}/yourname/mcp</code>, with <code>llms.txt</code> and <code>profile.json</code> beside it.
            </p>
          </div>
          <div class="c-4">
            <h2 class="h3">For AI agents</h2>
            <p>
              Start with <a href="/llms.txt">llms.txt</a> or the <a href="/.well-known/mcp/server-card.json">MCP server card</a>, which lists every tool.
            </p>
          </div>
        </div>
      </Band>
    </SiteShell>
  );
}
