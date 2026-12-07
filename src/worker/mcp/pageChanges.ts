import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { later } from "../later";

/**
 * The owner tools that change what visitors see on the page: each one that succeeds is a page.changed webhook event
 * (services/webhooks.ts emitPageChange), like the same change in the editor. test/mcp/pageChanges.test.ts checks that
 * every tool that writes is in this set or the next, so a new tool can't be missed.
 */
export const PAGE_CHANGE_TOOLS: ReadonlySet<string> = new Set([
  "update_profile",
  "add_link",
  "add_header",
  "add_embed",
  "add_posts",
  "update_media_kit",
  "add_book",
  "add_feed",
  "add_faq",
  "add_gallery",
  "add_music",
  "add_app",
  "add_shop",
  "add_contact_card",
  "update_block",
  "remove_block",
  "reorder_blocks",
  "add_social",
  "remove_social",
  "set_theme",
  "import_from_linktree",
  "start_church_page",
  "start_business_card",
  "add_product",
]);

/** Owner tools that write without changing the page: pages, contacts and sales. */
export const NOT_PAGE_CHANGE_TOOLS: ReadonlySet<string> = new Set(["claim_handle", "choose_page", "add_contact", "update_contact", "remove_contact", "resend_purchase"]);

type ToolOutcome = { isError?: boolean };

/**
 * Calls `onChange` after each tool in PAGE_CHANGE_TOOLS that worked, after the answer (later.ts), with the tool's name
 * and title. Wraps registerTool like titlesInAnnotations, so it must come before the tools are registered.
 */
export function pageChangesFrom(server: McpServer, onChange: (tool: { name: string; title: string }) => Promise<void>): McpServer {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, config: { title?: string }, handler: (...args: unknown[]) => unknown) => {
    if (!PAGE_CHANGE_TOOLS.has(name)) return register(name, config, handler);
    return register(name, config, async (...args: unknown[]) => {
      const result = (await handler(...args)) as ToolOutcome;
      if (!result?.isError) await later(`page.changed after ${name}`, () => onChange({ name, title: config.title ?? name }));
      return result;
    });
  }) as McpServer["registerTool"];
  return server;
}
