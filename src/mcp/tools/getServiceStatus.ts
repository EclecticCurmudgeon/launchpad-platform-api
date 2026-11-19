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
        "Lists an application's environments as declared in the GitOps repo, and where its pipelines " +
        "run (pipelines: azure-devops or github) and its repos (repoLayout: split or single). For each environment: its URL, " +
        "the exact image it runs, its Azure resource types and namespace, plus live ArgoCD " +
        "sync/health when ArgoCD API access is configured.",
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
