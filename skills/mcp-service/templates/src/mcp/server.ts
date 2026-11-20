import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { registerExampleTools } from "./tools/example.js";
import { registerJobTools } from "./tools/jobs.js";

/** One server per MCP session (cheap); also used in-process by tests and docs. */
export function createMcpServer(config: Config): McpServer {
  const server = new McpServer({ name: "my-mcp-service", version: "0.1.0" });
  registerExampleTools(server, config);
  registerJobTools(server);
  return server;
}
