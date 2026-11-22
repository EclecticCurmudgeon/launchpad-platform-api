import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../config.js";
import { createEnvironment, deploy, destroyEnvironment, listApps, promote, updateService } from "../../environments.js";
import { getServiceStatus } from "../../orchestrator.js";
import { getJobActivity } from "../../activity.js";
import { KNOWN_RESOURCES, LOCATIONS } from "../../types.js";
import { getJob, listJobs } from "../../jobs.js";
import { jobStarted, json } from "./jobResponse.js";

const appName = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/, "lowercase, starts with a letter, hyphens allowed")
  .describe("The application name passed to scaffold_service.");
const envName = (what: string) =>
  z.string().regex(/^[a-z][a-z0-9]{1,7}$/, "2-8 lowercase letters/digits, starting with a letter").describe(what);

export function registerEnvironmentTools(server: McpServer, config: Config) {
  server.registerTool(
    "create_environment",
    {
      title: "Create an environment of an app",
      description:
        "Creates (or reconciles) another environment of an app, e.g. qa or staging: its own " +
        "namespace, Azure resource group, identity and resources (the app's declared types), " +
        `deployed at https://<app>-<env>.${config.BASE_DOMAIN}. The image is copied from another ` +
        "environment (imageFrom, default ci) so the same build is promoted, not rebuilt; or " +
        "imageTag picks an exact build (a commit of <app>-src main that has been built). " +
        "Returns a job id; follow it with get_job.",
      inputSchema: {
        appName,
        env: envName("Environment name, e.g. qa, staging."),
        imageFrom: envName("Copy the image from this existing environment (default ci).").optional(),
        imageTag: z
          .string()
          .regex(/^[0-9a-f]{7,40}$/, "a commit SHA (7-40 hex characters)")
          .optional()
          .describe("Use the image built from this commit of <app>-src main instead of copying (not with imageFrom). It must already be built; use deploy to build one."),
        location: z.enum(LOCATIONS).optional().describe("Azure region for this environment (default: the app's region)."),
      },
    },
    async ({ appName, env, imageFrom, imageTag, location }) =>
      jobStarted(await createEnvironment(config, { app: appName, env, imageFrom, imageTag, location }), `Creating ${appName}-${env}`),
  );

  server.registerTool(
    "promote",
    {
      title: "Promote a build between environments",
      description:
        "Moves environment `to` onto the exact image environment `from` runs (build once, " +
        "promote). If `to` doesn't exist yet, it is created with that image. If that build's descriptor has different " +
        "resource types, `to` gets the added ones first; removed ones stay as pendingRemoval " +
        "until confirmed with update_service. Returns a job id; follow it with get_job.",
      inputSchema: {
        appName,
        from: envName("Source environment, e.g. ci."),
        to: envName("Target environment, e.g. qa (created if it doesn't exist)."),
      },
    },
    async ({ appName, from, to }) =>
      jobStarted(await promote(config, { app: appName, from, to }), `Promoting ${appName} ${from} -> ${to}`),
  );

  server.registerTool(
    "deploy",
    {
      title: "Deploy a version to ci",
      description:
        "Builds (only if that image isn't in the registry yet) and deploys a commit of the app's " +
        "<app>-src main branch to its ci environment, without a push. Default: main's latest " +
        "commit. Only commits on main. Resource changes in that commit's descriptor are applied " +
        "first, as on a push. Returns a job id; follow it with get_job.",
      inputSchema: {
        appName,
        commit: z
          .string()
          .regex(/^[0-9a-f]{7,40}$/, "a commit SHA (7-40 hex characters)")
          .optional()
          .describe("Commit SHA on main; default latest main."),
      },
    },
    async ({ appName, commit }) =>
      jobStarted(await deploy(config, { app: appName, commit }), `Deploying ${appName}${commit ? ` ${commit.slice(0, 7)}` : ""} to ci`),
  );

  server.registerTool(
    "list_apps",
    {
      title: "List apps and their environments",
      description:
        "Every app with at least one environment, where its pipelines run (azure-devops or github), and per environment: URL, image, applied " +
        "resource types, pending removals and live ArgoCD sync/health.",
      inputSchema: {},
    },
    async () => {
      const apps = await listApps(config);
      return json(await Promise.all(apps.map((a) => getServiceStatus(config, a))));
    },
  );

  server.registerTool(
    "update_service",
    {
      title: "Change an app's resource types",
      description:
        "Two uses. (1) resources: the full new list of resource types for the app " +
        `(${KNOWN_RESOURCES.join(", ")}). Commits it to <app>-src descriptor.yaml; that build ` +
        "creates added resources in ci, then deploys. Other environments change when the build " +
        "is promoted. Removed types are NOT deleted: they stay as pendingRemoval. " +
        "(2) env + confirmRemove: deletes pending-removal types from one environment, with " +
        "their data, once it is Synced/Healthy on its current image. Returns a job id; follow " +
        "it with get_job.",
      inputSchema: {
        appName,
        resources: z.array(z.enum(KNOWN_RESOURCES)).optional().describe("The complete new list of resource types."),
        secrets: z
          .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/))
          .optional()
          .describe("The complete new list of named secrets (files /mnt/secrets/<name>; needs keyvault). Values: set_secret."),
        env: envName("With confirmRemove: the environment to delete them from.").optional(),
        confirmRemove: z
          .array(z.enum(KNOWN_RESOURCES))
          .optional()
          .describe("Pending-removal types to delete now in env (their data is lost)."),
      },
    },
    async ({ appName, resources, secrets, env, confirmRemove }) =>
      jobStarted(
        await updateService(config, { app: appName, resources, secrets, env, confirmRemove }),
        confirmRemove?.length ? `Removing ${confirmRemove.join(", ")} from ${appName}-${env}` : `Updating ${appName}'s resources`,
      ),
  );

  server.registerTool(
    "destroy_environment",
    {
      title: "Destroy an environment of an app",
      description:
        "Removes one environment: its deployment first, then its Azure resources (data in its " +
        "storage/vault is deleted). Requires confirm set to exactly <app>-<env>. ci is the " +
        "build target and also needs force=true; to remove the whole app use " +
        "decommission_service. Returns a job id; follow it with get_job.",
      inputSchema: {
        appName,
        env: envName("Environment to destroy."),
        confirm: z.string().describe("Must equal <app>-<env> exactly."),
        force: z.boolean().optional().describe("Required to destroy ci."),
      },
    },
    async ({ appName, env, confirm, force }) =>
      jobStarted(await destroyEnvironment(config, { app: appName, env, confirm, force }), `Destroying ${appName}-${env}`),
  );

  server.registerTool(
    "get_job_activity",
    {
      title: "Watch what a job is doing",
      description:
        "Live detail of a job: for each GitHub workflow run it started, the jobs and steps with " +
        "their status and timing and the last lines of each job's log (GitHub serves a job's " +
        "log once it finishes); for operations on an environment, that environment's ArgoCD " +
        "sync/health, its pods and recent Kubernetes events. Read-only; nothing is stored.",
      inputSchema: {
        jobId: z.string().describe("The id a tool returned."),
        logLines: z.number().int().min(0).max(400).optional().describe("Log lines per GitHub job (default 60)."),
      },
    },
    async ({ jobId, logLines }) => {
      const activity = await getJobActivity(config, jobId, logLines);
      return json(activity ?? { jobId, found: false, message: "Unknown job (the API may have restarted); check get_service_status." });
    },
  );

  server.registerTool(
    "get_job",
    {
      title: "Get a job's progress",
      description:
        "Status of a job started by scaffold_service, create_environment, promote, deploy, update_service, " +
        "destroy_environment or decommission_service: running/succeeded/failed, its steps, the " +
        "GitHub workflow runs it dispatched (with links), and its result or error. Without a " +
        "jobId, lists recent jobs (optionally for one app). Jobs are kept in memory, so an API " +
        "restart forgets them (the work itself continues; check get_service_status).",
      inputSchema: {
        jobId: z.string().optional().describe("The id a tool returned."),
        appName: appName.optional(),
      },
    },
    async ({ jobId, appName }) => {
      if (jobId) {
        const job = getJob(jobId);
        return json(job ?? { jobId, found: false, message: "Unknown job (the API may have restarted); check get_service_status." });
      }
      return json(listJobs(appName).map((j) => ({ jobId: j.id, kind: j.kind, app: j.app, env: j.env, status: j.status, startedAt: j.startedAt })));
    },
  );
}
