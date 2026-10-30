import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../config.js";
import { scaffoldService } from "../../orchestrator.js";
import { KNOWN_RESOURCES } from "../../types.js";
import { jobStarted } from "./jobResponse.js";

export function registerScaffoldServiceTool(server: McpServer, config: Config) {
  server.registerTool(
    "scaffold_service",
    {
      title: "Scaffold a new Launchpad application",
      description:
        "Bootstraps a brand-new application end to end: generates its source and infra repos " +
        "from the Launchpad templates, builds its container image, and creates its first " +
        "environment, ci (its own Azure resource group, identity and the declared resources: " +
        "storage, keyvault, sql (serverless Azure SQL), servicebus, redis (Azure Managed Redis); " +
        "all reached passwordless), deployed at https://<app>-ci.launchpad.grot.io. Every later push to " +
        "<app>-src redeploys ci. Returns a job id immediately; follow it with get_job " +
        "(typically 8-12 minutes).",
      inputSchema: {
        appName: z
          .string()
          .regex(/^[a-z][a-z0-9-]*$/, "lowercase, starts with a letter, hyphens allowed")
          .describe("The application's name. Becomes <appName>-src and <appName>-infra."),
        resources: z
          .array(z.enum(KNOWN_RESOURCES))
          .default([])
          .describe("Which Azure resources each environment of this app gets: any subset of storage, keyvault, sql, servicebus, redis."),
        port: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Port the app listens on inside its container. Defaults to 8080."),
      },
    },
    async ({ appName, resources, port }) => {
      const job = scaffoldService(config, { appName, resources, port });
      return jobStarted(job, `Scaffolding ${appName}`);
    },
  );
}
