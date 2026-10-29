import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../config.js";
import { decommissionService } from "../../decommission.js";

export function registerDecommissionServiceTool(server: McpServer, config: Config) {
  server.registerTool(
    "decommission_service",
    {
      title: "Decommission a Launchpad application",
      description:
        "Tears down an application created by scaffold_service: removes its GitOps folder (ArgoCD " +
        "then deletes the deployment), destroys its Azure resources via its infra repo's Terraform, " +
        "deletes its federated credentials, and deletes its source and infra repos. Defaults to a " +
        "dry run that only reports what exists and what would be deleted. Deleting requires " +
        "dryRun=false AND confirm set to exactly the app name. Safe to re-run after a failure.",
      inputSchema: {
        appName: z
          .string()
          .regex(/^[a-z][a-z0-9-]*$/, "lowercase, starts with a letter, hyphens allowed")
          .describe("The application name passed to scaffold_service."),
        dryRun: z
          .boolean()
          .default(true)
          .describe("When true (the default), only report what would be deleted."),
        confirm: z
          .string()
          .optional()
          .describe("Must equal appName exactly for a real (dryRun=false) decommission."),
      },
    },
    async ({ appName, dryRun, confirm }) => {
      const result = await decommissionService(config, { appName, dryRun, confirm });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );
}
