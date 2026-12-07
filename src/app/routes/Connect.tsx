import { blocksOnPage } from "../../shared/blocks";
import { isUpcoming } from "../../shared/music";
import type { PageView } from "../api";
import { Card, CopyButton, UiIcon } from "../components/ui";

function UrlRow({ url }: { url: string }) {
  return (
    <div className="flex items-center gap-2 rounded-xl bg-neutral-100 py-1.5 pl-3.5 pr-1.5">
      <code className="min-w-0 flex-1 truncate text-sm font-semibold">{url}</code>
      <CopyButton text={url} />
    </div>
  );
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <li className="flex gap-3 text-sm leading-relaxed text-neutral-700">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-neutral-950 text-xs font-bold text-white">{n}</span>
      <span className="pt-0.5">{children}</span>
    </li>
  );
}

/** `store`: the store is on (STORE_ENABLED), so the owner server has its selling tools. */
export function Connect({ page, store }: { page: PageView; store: boolean }) {
  const origin = location.origin;
  const ownerUrl = `${origin}/mcp`;
  const publicUrl = `${origin}/${page.handle}/mcp`;
  const cli = `claude mcp add --transport http stomp ${ownerUrl}`;
  const json = JSON.stringify({ mcpServers: { stomp: { url: ownerUrl } } }, null, 2);
  const cursor = `cursor://anysphere.cursor-deeplink/mcp/install?name=stomp&config=${btoa(JSON.stringify({ url: ownerUrl }))}`;
  const vscode = `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: "stomp", type: "http", url: ownerUrl }))}`;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
      <div>
        <h1 className="text-2xl font-extrabold tracking-tight">Connect your AI</h1>
        <p className="text-sm text-neutral-500">stomp.to speaks MCP, the open standard AI assistants use to work with apps.</p>
      </div>

      <Card title="Let your AI run your page" description="Then just ask: “add my new video to the top of my stomp page”, “switch to a dark theme”, “how did my links do this week?”, “how did all my pages do this week?”">
        <UrlRow url={ownerUrl} />
        <div className="mt-5 grid grid-cols-1 gap-5 md:grid-cols-2">
          <div>
            <h3 className="mb-2 text-sm font-bold">Claude, ChatGPT and other chat apps</h3>
            <ol className="flex flex-col gap-2">
              <Step n={1}>Open settings and find connectors (or apps / integrations).</Step>
              <Step n={2}>Add a custom connector and paste the URL above.</Step>
              <Step n={3}>When it asks, sign in with your stomp.to email and click Allow.</Step>
            </ol>
            <p className="mt-3 text-sm text-neutral-500">
              In ChatGPT you can give the connector a logo.{" "}
              <a href="/icon-512.png" download="stomp-to-icon.png" className="font-semibold text-neutral-800 underline">
                Download the stomp.to icon
              </a>{" "}
              to use there.
            </p>
          </div>
          <div>
            <h3 className="mb-2 text-sm font-bold">Claude Code, Cursor and other dev tools</h3>
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap gap-2">
                <a href={cursor} className="inline-flex items-center rounded-full bg-neutral-950 px-3.5 py-2 text-sm font-semibold text-white hover:bg-neutral-800">
                  Add to Cursor
                </a>
                <a href={vscode} className="inline-flex items-center rounded-full bg-neutral-950 px-3.5 py-2 text-sm font-semibold text-white hover:bg-neutral-800">
                  Add to VS Code
                </a>
              </div>
              <UrlRow url={cli} />
              <pre className="overflow-x-auto rounded-xl bg-neutral-950 p-3 text-xs text-neutral-100">{json}</pre>
            </div>
          </div>
        </div>
        <p className="mt-4 text-sm text-neutral-500">
          If you're the page's owner or an admin, it can look after your contacts too: <code className="font-semibold text-neutral-800">list_contacts</code>,{" "}
          <code className="font-semibold text-neutral-800">add_contact</code>, <code className="font-semibold text-neutral-800">update_contact</code> and{" "}
          <code className="font-semibold text-neutral-800">remove_contact</code>. Ask it “who did I meet at SXSW?”
        </p>
        {store && (
          <p className="mt-4 text-sm text-neutral-500">
            It can run your shop too, if you're the page's owner or an admin: <code className="font-semibold text-neutral-800">add_product</code>,{" "}
            <code className="font-semibold text-neutral-800">list_sales</code>, <code className="font-semibold text-neutral-800">resend_purchase</code> and{" "}
            <code className="font-semibold text-neutral-800">export_dispute_evidence</code>. It's asked to confirm a price with you before it sets one, and refunds stay in Stripe.
          </p>
        )}
      </Card>

      <Card title="Let anyone's AI read your page" description="Your page is also a public MCP server. When someone asks their assistant about you, it can get your links straight from the source, accurate and up to date.">
        <UrlRow url={publicUrl} />
        <div className="mt-4 flex flex-wrap gap-2 text-sm">
          {[
            [`${origin}/${page.handle}/profile.json`, "profile.json"],
            [`${origin}/${page.handle}/llms.txt`, "llms.txt"],
          ].map(([href, label]) => (
            <a key={href} href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-full bg-neutral-100 px-3 py-1.5 font-semibold hover:bg-neutral-200">
              {label} <UiIcon name="external" className="size-3.5" />
            </a>
          ))}
        </div>
        <p className="mt-4 text-sm text-neutral-500">
          Tools agents get: <code className="font-semibold text-neutral-800">get_profile</code>, <code className="font-semibold text-neutral-800">list_links</code> and{" "}
          <code className="font-semibold text-neutral-800">find_link</code> (e.g. “where's {page.displayName || page.handle}'s newsletter?”)
          {page.allowSubscribe && (
            <>
              , <code className="font-semibold text-neutral-800">subscribe</code>
            </>
          )}
          {page.allowMessages && (
            <>
              , <code className="font-semibold text-neutral-800">send_message</code>
            </>
          )}
          {page.blocks.some((b) => b.type === "music" && b.visible && isUpcoming(b)) && (
            <>
              , <code className="font-semibold text-neutral-800">remind_me</code> (one email when your next release is out)
            </>
          )}
          {/* As the visitor server does: only while the store is on, for a product on sale on the page. */}
          {store && blocksOnPage(page.blocks).some((b) => b.type === "product") && (
            <>
              , <code className="font-semibold text-neutral-800">buy</code> (a product's page, where the buyer pays on Stripe)
            </>
          )}
          . Hidden links are never shared. Turn sign-ups and messages on or off under Audience in the editor.
        </p>
      </Card>
    </div>
  );
}
