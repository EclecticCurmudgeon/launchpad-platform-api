import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../config.js";
import { scaffoldService } from "../../orchestrator.js";
import { KNOWN_RESOURCES, LOCATIONS } from "../../types.js";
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
        `all reached passwordless), deployed at https://<app>-ci.${config.BASE_DOMAIN}. Every later push to ` +
        "<app>-src redeploys ci. If an earlier scaffold of the same name stopped partway, this " +
        "resumes it. Returns a job id immediately; follow it with get_job (typically 8-12 minutes).",
      inputSchema: {
        appName: z
          .string()
          .regex(/^[a-z][a-z0-9-]*$/, "lowercase, starts with a letter, hyphens allowed")
          .describe("The application's name. Becomes <appName>-src and <appName>-infra, or one repo <appName> (repoLayout single)."),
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
        secrets: z
          .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits, hyphens"))
          .optional()
          .describe("Named secrets the app reads as files /mnt/secrets/<name> (needs keyvault); set their values later with set_secret."),
        location: z
          .enum(LOCATIONS)
          .optional()
          .describe("Azure region for the app's environments (default eastus). SQL servers stay in centralus."),
        pipelines: z
          .enum(["azure-devops", "github"])
          .optional()
          .describe(
            `Where the app's pipelines (build, environments, promote) run: azure-devops or github. ` +
              `Repos are on GitHub either way. Default: the platform's setting (${config.NEW_APP_PIPELINES}).`,
          ),
        repoLayout: z
          .enum(["split", "single"])
          .optional()
          .describe(
            `split: two repos, <appName>-src (code) and <appName>-infra (infrastructure). single: one repo <appName> ` +
              `with the infrastructure in infrastructure/. Default: the platform's setting (${config.NEW_APP_REPO_LAYOUT}).`,
          ),
      },
    },
    async ({ appName, resources, port, secrets, location, pipelines, repoLayout }) => {
      const job = await scaffoldService(config, { appName, resources, port, secrets, location, pipelines, repoLayout });
      return jobStarted(job, `Scaffolding ${appName}`);
    },
  );
}
