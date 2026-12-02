import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, mcp-session-id, mcp-protocol-version, last-event-id",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
};

export function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
  return out;
}

export const preflight = () => new Response(null, { status: 204, headers: CORS });

export function methodNotAllowed(): Response {
  return withCors(
    Response.json(
      { error: "method_not_allowed", message: "This is a Model Context Protocol endpoint (streamable HTTP). Send JSON-RPC with POST." },
      { status: 405, headers: { allow: "POST, OPTIONS" } },
    ),
  );
}

/** Serves one MCP request statelessly: a fresh server and transport per request, JSON responses, no sessions. */
export async function handleMcp(request: Request, server: McpServer): Promise<Response> {
  if (request.method === "OPTIONS") return preflight();
  if (request.method !== "POST") return methodNotAllowed();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return withCors(await transport.handleRequest(request));
  } finally {
    await server.close();
  }
}
