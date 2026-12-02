import type { Icon } from "@modelcontextprotocol/sdk/types.js";

/**
 * stomp.to's icons, as the MCP servers list them in their Implementation info (MCP spec 2025-11-25) and the server
 * card lists them. Files in public/ (scripts/images/icons.mjs renders the PNGs), at the site's own origin, next to the
 * servers. Claude's custom connectors didn't read these yet in December 2026 (anthropics/claude-ai-mcp#152): they show
 * the site's favicon as Google has it.
 */
export function mcpIcons(origin: string): Icon[] {
  return [
    { src: `${origin}/icon-48.png`, mimeType: "image/png", sizes: ["48x48"] },
    { src: `${origin}/icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
    { src: `${origin}/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] },
    { src: `${origin}/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
  ];
}
