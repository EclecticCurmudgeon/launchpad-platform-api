import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import { dispatchWorkflowAndGetRunId, getFileText, listDirectoryFiles, waitForWorkflowRun } from "./github/templates.js";
import {
  adoEnabled,
  environmentExists,
  failureSummary,
  findPipeline,
  listBuilds,
  runPipeline,
  waitForBuild,
  type AdoBuild,
} from "./azureDevOps/client.js";
import type { JobContext } from "./jobs.js";
import { instanceName } from "./naming.js";
import { appRepos, type RepoLayout } from "./repoLayout.js";
import { log } from "./util/log.js";

// Where an app's operations run (evolution Phase 3, step A5). Until an app
// is cut over (A6) its operations are GitHub workflows in <app>-infra /
// <app>-src; afterwards they are Azure DevOps pipelines <app>-<operation>
// created by launchpad-platform-infra's provision-pipelines workflow. Every
// caller goes through here, so each operation is written once.

export type PipelineBackend = "github" | "azure-devops";

/** The environment operations both systems have (GitHub workflow <op>.yml, pipeline <app>-<op>). */
export type EnvOperation = "create-environment" | "promote" | "destroy-environment" | "apply-settings";

/** The placeholder the template callers carry until scaffold/bump fills in the app name. */
export const APP_NAME_PLACEHOLDER = "replace-me-app-name";

/**
 * An app runs on Azure DevOps when its create-environment pipeline exists
 * and <app>-infra has the filled-in caller for it. Both are needed: a
 * definition without the caller can't run, and a caller without the
 * definition is just a template file.
 */
export async function pipelineBackend(config: Config, app: string): Promise<PipelineBackend> {
  if (!adoEnabled(config)) return "github";
  const { infra } = await appRepos(config, app);
  const caller = await getFileText(createGithubClient(config), config.GITHUB_OWNER, infra, "pipelines/create-environment.yaml");
  if (!caller || caller.includes(APP_NAME_PLACEHOLDER)) return "github";
  return (await findPipeline(config, `${app}-create-environment`)) ? "azure-devops" : "github";
}

/**
 * Where a new app's pipelines go (backlog 19): the caller's choice, else the
 * platform default (NEW_APP_PIPELINES). A resumed scaffold whose repos
 * already lost their GitHub workflows was started on Azure DevOps and stays
 * there; switching it would leave it with neither system.
 */
export function choosePipelines(opts: {
  requested?: PipelineBackend;
  platformDefault: PipelineBackend;
  adoEnabled: boolean;
  /** Set when a resumed scaffold's repos show Azure DevOps was chosen before. */
  resumedOn?: "azure-devops";
}): PipelineBackend {
  const { requested, platformDefault, adoEnabled, resumedOn } = opts;
  if (resumedOn && requested === "github") {
    throw new Error("This app's earlier scaffold put its pipelines on Azure DevOps (its GitHub workflows are gone); resume it with pipelines azure-devops, or decommission it first.");
  }
  const chosen = resumedOn ?? requested ?? platformDefault;
  if (chosen === "azure-devops" && !adoEnabled) {
    throw new Error("Azure DevOps isn't configured on this platform (AZURE_DEVOPS_ORG_URL / AZURE_DEVOPS_PROJECT); use pipelines github.");
  }
  return chosen;
}

/** GitHub input names (snake_case) to the pipelines' runtime parameter names (camelCase). */
export function toPipelineParameters(inputs: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), v]));
}

/** Queues pipeline <name>, records it on the job, waits, and fails with the run's own reason. */
export async function runAdoPipeline(
  config: Config,
  ctx: JobContext,
  app: string,
  name: string,
  parameters: Record<string, string>,
  timeoutMs = 45 * 60_000,
): Promise<void> {
  const def = await findPipeline(config, name);
  if (!def) throw new Error(`Azure DevOps pipeline ${name} not found; re-run provision-pipelines for ${app}.`);
  const run = await runPipeline(config, def.id, parameters);
  await followAdoRun(config, ctx, app, name, run.id, run.url, timeoutMs);
}

async function followAdoRun(config: Config, ctx: JobContext, app: string, name: string, runId: number, url: string, timeoutMs: number) {
  ctx.run({ system: "azure-devops", repo: (await appRepos(config, app)).infra, workflow: name, runId, url });
  ctx.step(`queued ${name} (${url})`);
  const result = await waitForBuild(config, runId, timeoutMs);
  if (result !== "succeeded" && result !== "partiallySucceeded") {
    const why = await failureSummary(config, runId);
    throw new Error(`${name} did not succeed (${result})${why ? `: ${why}` : ""}. See ${url}`);
  }
  ctx.step(`${name} succeeded`);
}

/**
 * Runs one environment operation where the app's pipelines live. `inputs`
 * use the GitHub workflow input names; for Azure DevOps they are renamed to
 * the callers' parameters. Creating an environment Azure DevOps doesn't
 * know yet provisions it first (environment, lock, authorizations).
 */
export async function runEnvironmentOperation(
  config: Config,
  ctx: JobContext,
  app: string,
  op: EnvOperation,
  inputs: Record<string, string>,
  opts: { backend?: PipelineBackend; timeoutMs?: number } = {},
): Promise<void> {
  const backend = opts.backend ?? (await pipelineBackend(config, app));
  const timeoutMs = opts.timeoutMs ?? 30 * 60_000;
  if (backend === "github") {
    await runGithubWorkflow(config, ctx, (await appRepos(config, app)).infra, `${op}.yml`, inputs, timeoutMs);
    return;
  }
  const env = op === "promote" ? inputs.to : inputs.env;
  if (op === "create-environment" && env && !(await environmentExists(config, instanceName(app, env)))) {
    ctx.step(`Azure DevOps environment ${instanceName(app, env)} doesn't exist yet; provisioning it`);
    await provisionPipelines(config, ctx, app, { addEnv: env });
  }
  await runAdoPipeline(config, ctx, app, `${app}-${op}`, toPipelineParameters(inputs), Math.max(timeoutMs, 45 * 60_000));
}

/** Dispatches a workflow in one of the app's repos and waits, recording the run on the job. */
export async function runGithubWorkflow(
  config: Config,
  ctx: JobContext,
  repo: string,
  workflow: string,
  inputs: Record<string, string>,
  timeoutMs = 30 * 60_000,
): Promise<void> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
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
 * Creates/updates (or destroys) the app's Azure DevOps pipelines,
 * environments and authorizations: launchpad-platform-infra's
 * provision-pipelines workflow (Terraform, root azure-devops/app). Its
 * environments are the app's resource groups plus ci plus `addEnv`.
 */
export async function provisionPipelines(
  config: Config,
  ctx: JobContext,
  app: string,
  opts: { addEnv?: string; action?: "apply" | "destroy"; repoLayout?: RepoLayout } = {},
): Promise<void> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const repo = "launchpad-platform-infra";
  const action = opts.action ?? "apply";
  const repoLayout = opts.repoLayout ?? (await appRepos(config, app)).layout;
  const runId = await dispatchWorkflowAndGetRunId(octokit, owner, repo, "provision-pipelines.yml", config.PLATFORM_INFRA_REF, {
    target: "app",
    app,
    add_env: opts.addEnv ?? "",
    action,
    // Only when single: a provision-pipelines from before v0.10.0 rejects the input.
    ...(repoLayout === "single" ? { repo_layout: repoLayout } : {}),
  });
  const url = `https://github.com/${owner}/${repo}/actions/runs/${runId}`;
  ctx.run({ repo, workflow: "provision-pipelines.yml", runId, url });
  ctx.step(`provision-pipelines ${action} for ${app}${opts.addEnv ? ` (+${opts.addEnv})` : ""} (${url})`);
  const conclusion = await waitForWorkflowRun(octokit, owner, repo, runId, { timeoutMs: 20 * 60_000 });
  if (conclusion !== "success") throw new Error(`provision-pipelines ${action} for ${app} did not succeed (${conclusion}). See ${url}`);
  ctx.step(`Azure DevOps pipelines ${action === "destroy" ? "removed" : "provisioned"} for ${app}`);
}

/** Whether Azure DevOps has any pipeline of the app (decommission). */
export async function appHasAdoPipelines(config: Config, app: string): Promise<boolean> {
  if (!adoEnabled(config)) return false;
  return (await findPipeline(config, `${app}-build`)) !== undefined || (await findPipeline(config, `${app}-create-environment`)) !== undefined;
}

/** Whether the app's infra repo can destroy environments (GitHub workflow or Azure DevOps caller). */
export async function infraCanDestroy(config: Config, app: string): Promise<boolean> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const { infra } = await appRepos(config, app);
  const workflows = await listDirectoryFiles(octokit, owner, infra, ".github/workflows");
  if (workflows.some((f) => f.path.endsWith("/destroy-environment.yml"))) return true;
  const callers = await listDirectoryFiles(octokit, owner, infra, "pipelines");
  return callers.some((f) => f.path.endsWith("/destroy-environment.yaml"));
}

// --- Builds (<app>-build) ---------------------------------------------------

async function buildPipeline(config: Config, app: string) {
  const def = await findPipeline(config, `${app}-build`);
  if (!def) throw new Error(`Azure DevOps pipeline ${app}-build not found; re-run provision-pipelines for ${app}.`);
  return def;
}

/** Runs <app>-build for one commit of main (deploy) and waits. */
export async function runAdoBuild(config: Config, ctx: JobContext, app: string, commit: string): Promise<void> {
  const def = await buildPipeline(config, app);
  const run = await runPipeline(config, def.id, { commit });
  ctx.run({ system: "azure-devops", repo: (await appRepos(config, app)).src, workflow: def.name, runId: run.id, url: run.url });
  ctx.step(`building/deploying ${commit.slice(0, 7)} to ci (${run.url})`);
  const result = await waitForBuild(config, run.id);
  if (result !== "succeeded" && result !== "partiallySucceeded") {
    const why = await failureSummary(config, run.id);
    throw new Error(`${def.name} for ${commit.slice(0, 7)} did not succeed (${result})${why ? `: ${why}` : ""}. See ${run.url}`);
  }
}

/** Waits for the build a push of `sha` triggered (update_service). Returns its result. */
export async function waitForAdoBuildOfCommit(config: Config, ctx: JobContext, app: string, sha: string): Promise<string> {
  const def = await buildPipeline(config, app);
  for (let i = 0; i < 40; i++) {
    const run = (await listBuilds(config, def.id, { top: 10 })).find((b) => b.sourceVersion === sha);
    if (run) {
      ctx.run({ system: "azure-devops", repo: (await appRepos(config, app)).src, workflow: def.name, runId: run.id, url: run.url });
      ctx.step(`build running (${run.url})`);
      const result = await waitForBuild(config, run.id);
      return result === "succeeded" || result === "partiallySucceeded" ? "success" : result;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`No ${def.name} run started for ${sha.slice(0, 7)}.`);
}

/** If a build handed ci to <app>-create-environment (descriptor change) since `since`, waits for it. */
export async function followAdoCiHandOff(config: Config, ctx: JobContext, app: string, since: string): Promise<void> {
  const name = `${app}-create-environment`;
  const def = await findPipeline(config, name);
  const run: AdoBuild | undefined = def ? (await listBuilds(config, def.id, { minTime: since, top: 1 }))[0] : undefined;
  if (!run) {
    ctx.step("deployed to ci (no resource change)");
    return;
  }
  ctx.step(`ci's resources change; ${name} ci running`);
  await followAdoRun(config, ctx, app, name, run.id, run.url, 45 * 60_000);
}

/**
 * The template's pipelines/*.yaml callers with the app name filled in, from
 * `templateRepo` at TEMPLATE_REF (what bump-platform-ref.sh does for an
 * existing app). Empty if the template has none at that ref.
 */
export async function filledPipelineCallers(config: Config, templateRepo: string, app: string): Promise<Record<string, string>> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  let entries: Array<{ name: string; path: string; type: string }> = [];
  try {
    const { data } = await octokit.repos.getContent({ owner, repo: templateRepo, path: "pipelines", ref: config.TEMPLATE_REF });
    entries = Array.isArray(data) ? data : [];
  } catch (err: any) {
    if (err?.status !== 404) throw err;
  }
  const out: Record<string, string> = {};
  for (const e of entries.filter((x) => x.type === "file" && x.name.endsWith(".yaml"))) {
    const text = await getFileText(octokit, owner, templateRepo, e.path, config.TEMPLATE_REF);
    if (text !== undefined) out[e.path] = text.split(APP_NAME_PLACEHOLDER).join(app);
  }
  log.info("pipeline callers from template", { templateRepo, ref: config.TEMPLATE_REF, files: Object.keys(out) });
  return out;
}

/**
 * The template's GitHub workflows at TEMPLATE_REF. A repo made from a
 * template gets the template's default branch (main); scaffold commits these
 * over them so TEMPLATE_REF decides the workflows too, not just the
 * pipelines/ callers (it differs from main only while testing develop).
 */
/**
 * Files a template repo keeps for itself (its own Dependabot config and
 * security checks): GitHub copies them into every repo generated from the
 * template, so scaffold deletes them from new app repos, and
 * templateWorkflows() never copies template-*.yml workflows.
 */
export const TEMPLATE_ONLY_FILES = [".github/dependabot.yml", ".github/workflows/template-security.yml"] as const;
const isTemplateOnlyWorkflow = (name: string) => name.startsWith("template-");

/** Deletions for commitFiles(): removes the template-only files (no-op when absent). */
export function templateOnlyDeletions(): Record<string, null> {
  return Object.fromEntries(TEMPLATE_ONLY_FILES.map((f) => [f, null]));
}

export async function templateWorkflows(config: Config, templateRepo: string): Promise<Record<string, string>> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  let entries: Array<{ name: string; path: string; type: string }> = [];
  try {
    const { data } = await octokit.repos.getContent({ owner, repo: templateRepo, path: ".github/workflows", ref: config.TEMPLATE_REF });
    entries = Array.isArray(data) ? data : [];
  } catch (err: any) {
    if (err?.status !== 404) throw err;
  }
  const out: Record<string, string> = {};
  for (const e of entries.filter((x) => x.type === "file" && x.name.endsWith(".yml") && !isTemplateOnlyWorkflow(x.name))) {
    const text = await getFileText(octokit, owner, templateRepo, e.path, config.TEMPLATE_REF);
    if (text !== undefined) out[e.path] = text;
  }
  return out;
}

/**
 * The app's default region for a NEW environment on Azure DevOps: the
 * APP_LOCATION variable scaffold sets on <app>-infra (as for GitHub), unless
 * environments/<env>.tfvars sets one. The GitHub workflow reads that
 * variable itself; the pipelines' variable group only has the platform's
 * default, so platform-api passes it as `location`. Empty = platform default.
 */
export async function newEnvironmentLocation(config: Config, app: string, env: string): Promise<string> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const { infra: repo, infraDir } = await appRepos(config, app);
  const tfvars = await getFileText(octokit, owner, repo, `${infraDir}environments/${env}.tfvars`);
  if (tfvars && /^\s*location\s*=/m.test(tfvars)) return "";
  try {
    const { data } = await octokit.actions.getRepoVariable({ owner, repo, name: "APP_LOCATION" });
    return data.value;
  } catch (err: any) {
    if (err?.status === 404) return "";
    throw err;
  }
}
