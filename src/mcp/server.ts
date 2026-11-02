import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { registerScaffoldServiceTool } from "./tools/scaffoldService.js";
import { registerGetServiceStatusTool } from "./tools/getServiceStatus.js";
import { registerDecommissionServiceTool } from "./tools/decommissionService.js";
import { registerEnvironmentTools } from "./tools/environments.js";
import { registerOperationTools } from "./tools/operations.js";

export function createLaunchpadMcpServer(config: Config): McpServer {
  const server = new McpServer({
    name: "launchpad-platform-api",
    version: "0.1.0",
  });

  registerScaffoldServiceTool(server, config);
  registerGetServiceStatusTool(server, config);
  registerDecommissionServiceTool(server, config);
  registerEnvironmentTools(server, config);
  registerOperationTools(server, config);

  return server;
}
