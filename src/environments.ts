import yaml from "js-yaml";
import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import { dispatchWorkflowAndGetRunId, getFileText, listDirectoryFiles, waitForWorkflowRun } from "./github/templates.js";
import { startJob, type Job, type JobContext } from "./jobs.js";
import { infraRepoName, instanceName, sourceRepoName, validateAppName, validateEnvName } from "./naming.js";
import type { Descriptor, KnownResource } from "./types.js";

// Environment operations (Phase 3, launchpad-platform-infra
// docs/architecture/10-phase3-plan.md). Each one dispatches a workflow in
// the app's <app>-infra repo (thin callers of the reusable wf-*.yml in
// launchpad-platform-infra) and tracks it as a job. All the work happens in
// GitHub Actions; the API only starts and watches it.

const BASE_DOMAIN = "launchpad.grot.io";

export interface EnvironmentSummary {
  env: string;
  url: string;
  image?: string;
  resources?: KnownResource[];
  namespace?: string;
}

/** The app's environments, as declared in launchpad-gitops/manifests/<app>/<env>/. */
export async function listEnvironments(config: Config, app: string): Promise<EnvironmentSummary[]> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  let dirs: Array<{ name: string; type: string }> = [];
  try {
    const { data } = await octokit.repos.getContent({ owner, repo: config.GITOPS_REPO, path: `manifests/${app}` });
    dirs = Array.isArray(data) ? data.map((e) => ({ name: e.name, type: e.type })) : [];
  } catch (err: any) {
    if (err?.status !== 404) throw err;
  }
  const envs = dirs.filter((d) => d.type === "dir").map((d) => d.name);
  return Promise.all(
    envs.map(async (env) => {
      const [valuesText, instanceText] = await Promise.all([
        getFileText(octokit, owner, config.GITOPS_REPO, `manifests/${app}/${env}/values.yaml`),
        getFileText(octokit, owner, config.GITOPS_REPO, `manifests/${app}/${env}/instance.yaml`),
      ]);
      const values = (valuesText ? yaml.load(valuesText) : {}) as any;
      const instance = (instanceText ? yaml.load(instanceText) : {}) as any;
      const img = values?.components?.[0]?.image;
      return {
        env,
        url: `https://${instanceName(app, env)}.${BASE_DOMAIN}`,
        image: img ? `${img.repository}:${img.tag}` : undefined,
        resources: instance?.resources,
        namespace: instance?.namespace,
      };
    }),
  );
}

/** The app's descriptor (resource types, port) from <app>-src main. */
export async function readDescriptor(config: Config, app: string): Promise<Descriptor> {
  const octokit = createGithubClient(config);
  const text = await getFileText(octokit, config.GITHUB_OWNER, sourceRepoName(app), "descriptor.yaml");
  if (!text) throw new Error(`${sourceRepoName(app)}/descriptor.yaml not found; is "${app}" scaffolded?`);
  const d = yaml.load(text) as Partial<Descriptor>;
  return { app, resources: (d.resources ?? []) as KnownResource[], port: d.port ?? 8080 };
}

/** Dispatches a workflow in <app>-infra and waits for it, recording the run on the job. */
export async function runInfraWorkflow(
  config: Config,
  ctx: JobContext,
  app: string,
  workflow: string,
  inputs: Record<string, string>,
  timeoutMs = 30 * 60_000,
): Promise<void> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const repo = infraRepoName(app);
  const runId = await dispatchWorkflowAndGetRunId(octokit, owner, repo, workflow, "main", inputs);
  const run = { repo, workflow, runId, url: `https://github.com/${owner}/${repo}/actions/runs/${runId}` };
  ctx.run(run);
  ctx.step(`dispatched ${workflow} (${run.url})`);
  const conclusion = await waitForWorkflowRun(octokit, owner, repo, runId, { timeoutMs });
  if (conclusion !== "success") {
    throw new Error(`${workflow} in ${repo} did not succeed (conclusion: ${conclusion}). See ${run.url}`);
  }
  ctx.step(`${workflow} succeeded`);
}

/**
 * Creates (or reconciles) an environment. The image is copied from
 * `imageFrom` (default "ci"), or an exact `imageTag` can be given.
 */
export async function createEnvironment(
  config: Config,
  input: { app: string; env: string; imageFrom?: string; imageTag?: string },
): Promise<Job> {
  validateAppName(input.app);
  validateEnvName(input.env);
  const descriptor = await readDescriptor(config, input.app);
  const imageFrom = input.imageTag ? "" : (input.imageFrom ?? "ci");
  if (imageFrom === input.env) throw new Error(`An environment can't copy its image from itself; pass imageFrom or imageTag.`);
  if (imageFrom) {
    const envs = await listEnvironments(config, input.app);
    if (!envs.some((e) => e.env === imageFrom)) {
      throw new Error(`${input.app} has no "${imageFrom}" environment to copy the image from (has: ${envs.map((e) => e.env).join(", ") || "none"}).`);
    }
  }
  return startJob({ kind: "create_environment", app: input.app, env: input.env }, async (ctx) => {
    await runInfraWorkflow(config, ctx, input.app, "create-environment.yml", {
      env: input.env,
      resources: descriptor.resources.join(","),
      port: String(descriptor.port),
      image_tag: input.imageTag ?? "",
      image_from: imageFrom,
    });
    return { app: input.app, env: input.env, url: `https://${instanceName(input.app, input.env)}.${BASE_DOMAIN}` };
  });
}

/** Moves env `to` onto the exact image env `from` runs. */
export async function promote(config: Config, input: { app: string; from: string; to: string }): Promise<Job> {
  validateAppName(input.app);
  validateEnvName(input.from);
  validateEnvName(input.to);
  if (input.from === input.to) throw new Error("from and to must differ.");
  const envs = (await listEnvironments(config, input.app)).map((e) => e.env);
  for (const e of [input.from, input.to]) {
    if (!envs.includes(e)) throw new Error(`${input.app} has no "${e}" environment (has: ${envs.join(", ") || "none"}).`);
  }
  return startJob({ kind: "promote", app: input.app, env: input.to }, async (ctx) => {
    await runInfraWorkflow(config, ctx, input.app, "promote.yml", { from: input.from, to: input.to });
    return { app: input.app, from: input.from, to: input.to };
  });
}

/**
 * Removes one environment (deployment, then Azure resources). `ci` is the
 * build target, so it needs `force`; decommission_service removes it.
 */
export async function destroyEnvironment(
  config: Config,
  input: { app: string; env: string; confirm: string; force?: boolean },
): Promise<Job> {
  validateAppName(input.app);
  validateEnvName(input.env);
  const name = instanceName(input.app, input.env);
  if (input.confirm !== name) throw new Error(`To destroy ${name}, pass confirm="${name}".`);
  if (input.env === "ci" && !input.force) {
    throw new Error(`ci is where every build deploys; destroy it only with force=true (or decommission the whole app).`);
  }
  return startJob({ kind: "destroy_environment", app: input.app, env: input.env }, (ctx) =>
    destroyEnvironmentSteps(config, ctx, input.app, input.env),
  );
}

/** The destroy itself, reusable inside other jobs (decommission). */
export async function destroyEnvironmentSteps(config: Config, ctx: JobContext, app: string, env: string) {
  await runInfraWorkflow(config, ctx, app, "destroy-environment.yml", { env, confirm: instanceName(app, env) });
  return { app, env, destroyed: true };
}

/** Whether <app>-infra has the v2 environment workflows. */
export async function infraHasEnvironmentWorkflows(config: Config, app: string): Promise<boolean> {
  const files = await listDirectoryFiles(createGithubClient(config), config.GITHUB_OWNER, infraRepoName(app), ".github/workflows");
  return files.some((f) => f.path.endsWith("/destroy-environment.yml"));
}
