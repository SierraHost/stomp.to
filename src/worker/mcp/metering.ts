import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env } from "../env";
import { type Bucket, dayQuotaMessage, takeQuota } from "../services/plans";

/**
 * Counts every tool call an AI app makes toward the daily cap it shares with the REST API (services/plans.ts), so a
 * runaway script can't cost money.
 * Each tool registered after this takes one action from `bucket(tool)`'s count before it runs (the tool's name, for
 * tools about no one page); with none left today it answers a tool error instead, and doesn't run. Listing tools costs
 * nothing.
 */
export function meteredTools(server: McpServer, bucket: (tool: string) => Promise<Bucket>, env: Env): McpServer {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, config: unknown, handler: (...args: unknown[]) => unknown) =>
    register(name, config, async (...args: unknown[]) => {
      const b = await bucket(name);
      if (!(await takeQuota(env, b)).ok) return { isError: true, content: [{ type: "text" as const, text: dayQuotaMessage(env, b) }] };
      return handler(...args);
    })) as McpServer["registerTool"];
  return server;
}
