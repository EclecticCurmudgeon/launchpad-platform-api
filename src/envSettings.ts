import * as yaml from "js-yaml";
import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import { getFileText, listDirectoryFiles, putFileContents, waitForWorkflowRun } from "./github/templates.js";
import { startJob, type Job } from "./jobs.js";
import { pipelineBackend, runAdoPipeline } from "./appPipelines.js";
import { instanceName, validateAppName, validateEnvName } from "./naming.js";
import { scaffoldedAppRepos } from "./repoLayout.js";

// Per-environment Kubernetes settings (Phase 8 item 8.9):
// <app>-infra/environments/<env>.k8s.yaml (replicas, resources, probes,
// autoscaling, env vars). Saving commits that file; the push runs the infra
// repo's apply-settings workflow, which validates it (caps for the POC
// cluster) and re-renders the deployment; ArgoCD rolls it out. Settings
// belong to the environment: promotion doesn't carry them. On Azure DevOps
// (evolution A5) a push doesn't run <app>-apply-settings yet, so the API
// queues it after the commit.

export interface K8sSettings {
  replicas?: number;
  resources?: { requests?: { cpu?: string; memory?: string }; limits?: { cpu?: string; memory?: string } };
  probes?: Partial<Record<"readiness" | "liveness" | "startup", Record<string, unknown>>>;
  autoscaling?: { enabled: boolean; minReplicas?: number; maxReplicas?: number; cpuPercent?: number };
  env?: Array<{ name: string; value: string }>;
}

/** The settings file inside the infra repo ("" or "infrastructure/" first, by layout). */
const settingsPath = (infraDir: string, env: string) => `${infraDir}environments/${env}.k8s.yaml`;

export async function getEnvironmentSettings(config: Config, input: { app: string; env: string }) {
  validateAppName(input.app);
  validateEnvName(input.env);
  const { infra, infraDir } = await scaffoldedAppRepos(config, input.app);
  const text = await getFileText(createGithubClient(config), config.GITHUB_OWNER, infra, settingsPath(infraDir, input.env));
  return {
    app: input.app,
    env: input.env,
    file: `${infra}/${settingsPath(infraDir, input.env)}`,
    exists: text !== undefined,
    settings: (text ? yaml.load(text) : {}) as K8sSettings,
    defaults: "1 replica; requests 50m CPU / 64Mi, limits 250m / 256Mi; readiness and liveness probes on /healthz; no autoscaling",
  };
}

/** Drops empty values so the file holds only what was set. */
export function pruneSettings(s: K8sSettings): K8sSettings {
  const clean = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.length ? v : undefined;
    if (v && typeof v === "object") {
      const o = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]).filter(([, x]) => x !== undefined && x !== ""));
      return Object.keys(o).length ? o : undefined;
    }
    return v;
  };
  return (clean(s) as K8sSettings) ?? {};
}

export async function updateEnvironmentSettings(config: Config, input: { app: string; env: string; settings: K8sSettings }): Promise<Job> {
  validateAppName(input.app);
  validateEnvName(input.env);
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const { infra, infraDir } = await scaffoldedAppRepos(config, input.app);
  const backend = await pipelineBackend(config, input.app);
  const workflows = backend === "github" ? await listDirectoryFiles(octokit, owner, infra, ".github/workflows") : [];
  if (backend === "github" && !workflows.some((f) => f.path.endsWith("/apply-settings.yml"))) {
    throw new Error(`${infra} predates platform v0.8.0 (no apply-settings workflow); move it with bump-platform-ref.sh first.`);
  }
  const settings = pruneSettings(input.settings);
  const path = settingsPath(infraDir, input.env);
  const current = await getFileText(octokit, owner, infra, path);
  const body =
    `# Kubernetes settings for ${instanceName(input.app, input.env)} (validated and applied by apply-settings;\n` +
    `# see environments/README.md). Saved from the Launchpad portal / MCP.\n` +
    (Object.keys(settings).length ? yaml.dump(settings, { noRefs: true }) : "{}\n");
  if (current === body) throw new Error(`${instanceName(input.app, input.env)} already has exactly these settings.`);

  return startJob({ kind: "update_environment_settings", app: input.app, env: input.env }, async (ctx) => {
    const { commitSha } = await putFileContents(octokit, owner, infra, path, body, `Kubernetes settings for ${input.env} (update_environment_settings)`);
    ctx.step(`settings committed to ${infra}/${path} (${commitSha.slice(0, 7)}); applying`);
    if (backend === "azure-devops") {
      await runAdoPipeline(config, ctx, input.app, `${input.app}-apply-settings`, { env: input.env }, 20 * 60_000);
      return { app: input.app, env: input.env, settings, applied: true, note: "ArgoCD rolls it out within a minute or two." };
    }
    for (let i = 0; i < 40; i++) {
      const { data } = await octokit.actions.listWorkflowRunsForRepo({ owner, repo: infra, head_sha: commitSha, per_page: 5 });
      const run = data.workflow_runs.find((r) => r.path?.endsWith("apply-settings.yml"));
      if (run) {
        ctx.run({ repo: infra, workflow: "apply-settings.yml", runId: run.id, url: run.html_url });
        ctx.step(`apply-settings running (${run.html_url})`);
        const conclusion = await waitForWorkflowRun(octokit, owner, infra, run.id, { timeoutMs: 20 * 60_000 });
        if (conclusion !== "success") throw new Error(`apply-settings did not succeed (${conclusion}); the run's log says why (e.g. a value over the cluster's caps). See ${run.html_url}`);
        return { app: input.app, env: input.env, settings, applied: true, note: "ArgoCD rolls it out within a minute or two." };
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    throw new Error(`No apply-settings run started for ${commitSha.slice(0, 7)} in ${infra}.`);
  });
}
