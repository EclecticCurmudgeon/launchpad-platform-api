import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../config.js";
import { scaffoldService } from "../../orchestrator.js";
import { KNOWN_RESOURCES } from "../../types.js";

export function registerScaffoldServiceTool(server: McpServer, config: Config) {
  server.registerTool(
    "scaffold_service",
    {
      title: "Scaffold a new Launchpad application",
      description:
        "Bootstraps a brand-new application end to end: generates its source and infra repos " +
        "from the Launchpad templates, builds and pushes its container image, provisions " +
        "whichever Azure resources it declares (storage, keyvault), and wires the result into " +
        "the GitOps repo so ArgoCD deploys it. This is the single entry point that replaces the " +
        "three-team, months-long manual bootstrap process the platform exists to eliminate.",
      inputSchema: {
        appName: z
          .string()
          .regex(/^[a-z][a-z0-9-]*$/, "lowercase, starts with a letter, hyphens allowed")
          .describe("The application's name. Becomes <appName>-src and <appName>-infra."),
        resources: z
          .array(z.enum(KNOWN_RESOURCES))
          .default([])
          .describe("Which Azure resources this app needs: any subset of storage, keyvault."),
        port: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Port the app listens on inside its container. Defaults to 8080."),
      },
    },
    async ({ appName, resources, port }) => {
      const result = await scaffoldService(config, { appName, resources, port });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );
}
