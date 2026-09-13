import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../config.js";
import { getServiceStatus } from "../../orchestrator.js";

export function registerGetServiceStatusTool(server: McpServer, config: Config) {
  server.registerTool(
    "get_service_status",
    {
      title: "Get a Launchpad application's status",
      description:
        "Reports what's committed for a bootstrapped application in the GitOps repo (its " +
        "declared resources, namespace, and rendered chart values), plus live ArgoCD sync/health " +
        "status when ArgoCD API access is configured.",
      inputSchema: {
        appName: z.string().describe("The application name passed to scaffold_service."),
      },
    },
    async ({ appName }) => {
      const status = await getServiceStatus(config, appName);
      return {
        content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
      };
    },
  );
}
