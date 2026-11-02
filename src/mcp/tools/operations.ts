import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../config.js";
import { getAppLogs } from "../../appLogs.js";
import { getCosts } from "../../costs.js";
import { getEnvironmentSettings, updateEnvironmentSettings } from "../../envSettings.js";
import { listSecrets, setSecret } from "../../secrets.js";
import { jobStarted, json } from "./jobResponse.js";

// Phase 8 tools: app logs, costs, named secrets, environment settings.

const appName = z.string().regex(/^[a-z][a-z0-9-]*$/, "lowercase, starts with a letter, hyphens allowed").describe("The application name.");
const envName = z.string().regex(/^[a-z][a-z0-9]{1,7}$/, "2-8 lowercase letters/digits").describe("Environment, e.g. ci, qa.");
const cpu = z.string().regex(/^(\d+m|\d+(\.\d+)?)$/, 'like "250m" or "0.5"');
const memory = z.string().regex(/^\d+(Mi|Gi)$/, 'like "256Mi" or "1Gi"');
const probe = z
  .object({
    enabled: z.boolean().optional().describe("false turns this probe off"),
    path: z.string().regex(/^\/[\w\-./]*$/, "a URL path like /healthz").optional(),
    port: z.number().int().min(1).max(65535).optional(),
    initialDelaySeconds: z.number().int().min(0).max(600).optional(),
    periodSeconds: z.number().int().min(1).max(300).optional(),
    timeoutSeconds: z.number().int().min(1).max(60).optional(),
    failureThreshold: z.number().int().min(1).max(60).optional(),
  })
  .strict();

export function registerOperationTools(server: McpServer, config: Config) {
  server.registerTool(
    "get_app_logs",
    {
      title: "Read an environment's app output",
      description:
        "The last lines each of an environment's pods printed (its container output, read live from the " +
        "cluster), with ready state, restarts and the last exit reason. previous=true shows the output of " +
        "the container that crashed before the current one. Nothing is stored; output is gone when a pod is replaced.",
      inputSchema: {
        appName,
        env: envName,
        lines: z.number().int().min(1).max(1000).optional().describe("Lines per pod (default 100)."),
        previous: z.boolean().optional().describe("Output of the previous (crashed) container instead."),
      },
    },
    async ({ appName, env, lines, previous }) => json(await getAppLogs({ app: appName, env, lines, previous })),
  );

  server.registerTool(
    "get_costs",
    {
      title: "What the platform and apps cost",
      description:
        "Actual Azure cost, month to date and for the latest day Azure has data for, per app environment " +
        "(its resource group) and for the shared platform (AKS, registry, Key Vault...). From Azure Cost " +
        "Management, about 8-24 hours behind; cached for an hour.",
      inputSchema: { appName: appName.optional().describe("Only this app's environments.") },
    },
    async ({ appName }) => json(await getCosts(config, appName)),
  );

  server.registerTool(
    "list_secrets",
    {
      title: "List an environment's secrets",
      description:
        "The named secrets an environment has (from the app's descriptor.yaml, plus the platform's " +
        "db-connection-string): each one's file path in the pods and whether it is set. Never shows values.",
      inputSchema: { appName, env: envName },
    },
    async ({ appName, env }) => json(await listSecrets(config, { app: appName, env })),
  );

  server.registerTool(
    "set_secret",
    {
      title: "Set a secret's value",
      description:
        "Writes the value of one of an environment's declared secrets into its Key Vault. The value is " +
        "never shown again or logged. The app sees it as /mnt/secrets/<name> within about 2 minutes.",
      inputSchema: {
        appName,
        env: envName,
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "a declared secret name").describe("Secret name (see list_secrets)."),
        value: z.string().min(1).describe("The secret value (write-only)."),
      },
    },
    async ({ appName, env, name, value }) => json(await setSecret(config, { app: appName, env, name, value })),
  );

  server.registerTool(
    "get_environment_settings",
    {
      title: "An environment's Kubernetes settings",
      description:
        "The Kubernetes settings saved for an environment (environments/<env>.k8s.yaml in <app>-infra): " +
        "replicas, resources, health probes, autoscaling, extra env vars; anything not set uses the platform defaults.",
      inputSchema: { appName, env: envName },
    },
    async ({ appName, env }) => json(await getEnvironmentSettings(config, { app: appName, env })),
  );

  server.registerTool(
    "update_environment_settings",
    {
      title: "Change an environment's Kubernetes settings",
      description:
        "Saves the complete Kubernetes settings for one environment (replaces what was there; leave a " +
        "field out for the default) and applies them: replicas (1-3), resources (up to 1 CPU / 1Gi per pod), " +
        "readiness/liveness/startup probes, CPU autoscaling (up to 3 replicas), plain env vars (no secrets: " +
        "use set_secret). Committed to <app>-infra as environments/<env>.k8s.yaml; ArgoCD rolls it out. " +
        "Returns a job id; follow it with get_job.",
      inputSchema: {
        appName,
        env: envName,
        replicas: z.number().int().min(1).max(3).optional().describe("Pods to run (ignored while autoscaling is on)."),
        resources: z
          .object({
            requests: z.object({ cpu: cpu.optional(), memory: memory.optional() }).strict().optional(),
            limits: z.object({ cpu: cpu.optional(), memory: memory.optional() }).strict().optional(),
          })
          .strict()
          .optional()
          .describe("CPU and memory per pod."),
        probes: z
          .object({ readiness: probe.optional(), liveness: probe.optional(), startup: probe.optional() })
          .strict()
          .optional()
          .describe("Health checks (default: readiness and liveness on /healthz)."),
        autoscaling: z
          .object({
            enabled: z.boolean(),
            minReplicas: z.number().int().min(1).max(3).optional(),
            maxReplicas: z.number().int().min(1).max(3).optional(),
            cpuPercent: z.number().int().min(10).max(95).optional(),
          })
          .strict()
          .optional()
          .describe("Scale on CPU between min and max replicas."),
        envVars: z
          .array(z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), value: z.string() }).strict())
          .max(30)
          .optional()
          .describe("Extra plain environment variables for the app (no secrets)."),
      },
    },
    async ({ appName, env, envVars, ...rest }) =>
      jobStarted(
        await updateEnvironmentSettings(config, { app: appName, env, settings: { ...rest, ...(envVars ? { env: envVars } : {}) } }),
        `Applying ${appName}-${env} settings`,
      ),
  );
}
