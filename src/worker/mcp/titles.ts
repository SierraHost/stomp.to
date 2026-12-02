import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Copies each tool's title into its annotations as it's registered. Clients read the top-level title, but the Claude
 * directory and other listings read annotations.title, so every tool states it in both places without each
 * registerTool call repeating it.
 */
export function titlesInAnnotations(server: McpServer): McpServer {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, config: { title?: string; annotations?: Record<string, unknown> }, ...rest: unknown[]) =>
    register(name, config.title ? { ...config, annotations: { title: config.title, ...config.annotations } } : config, ...rest)) as McpServer["registerTool"];
  return server;
}
