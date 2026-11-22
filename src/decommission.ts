import * as yaml from "js-yaml";
import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import { deleteRepoIfExists, getFileText, repoExists } from "./github/templates.js";
import {
  deleteFederatedCredentialForRepo,
  federatedCredentialExists,
} from "./azure/federatedCredentials.js";
import { destroyEnvironmentSteps, infraHasEnvironmentWorkflows, listEnvironments } from "./environments.js";
import { startJob, type Job } from "./jobs.js";
import { imageName } from "./naming.js";
import { appRepos, reposFor, type AppRepos, type RepoLayout } from "./repoLayout.js";
import { log } from "./util/log.js";
import { APP_NAME_PLACEHOLDER, appHasAdoPipelines, provisionPipelines } from "./appPipelines.js";

// The reverse of scaffold_service. Every step is idempotent (it skips what
// is already gone), so a failed run can simply be re-run. Order matters:
// each environment's destroy runs inside <app>-infra using its federated
// credential (or, on Azure DevOps, as the pipeline <app>-destroy-environment,
// which reads the repo), so the repo, credential and pipelines must outlive
// them. Azure DevOps apps' environments are destroyed there: their state is
// written by a newer Terraform than the GitHub workflows run.

export type RepoState = "absent" | "scaffolded" | "foreign";

/** What exists for an app, as found by discover(). */
export interface DecommissionFindings {
  /** Environments declared in launchpad-gitops (applications/<app>/<env>/). */
  environments: string[];
  sourceRepo: RepoState;
  infraRepo: RepoState;
  /** Whether <app>-infra has the environment workflows (destroy-environment.yml) or pipeline callers. */
  infraSupportsDestroy: boolean;
  /** Whether Azure DevOps has pipelines for the app (evolution step A5). */
  adoPipelines?: boolean;
  sourceCredential: boolean;
  infraCredential: boolean;
  /** split (<app>-src + <app>-infra) or single (one repo <app>; evolution Phase 2). */
  repoLayout?: RepoLayout;
}

export type StepName =
  | "destroy-environments"
  | "delete-pipelines"
  | "delete-federated-credentials"
  | "delete-infra-repo"
  | "delete-source-repo";

export interface PlannedStep {
  step: StepName;
  action: "run" | "skip";
  detail: string;
}

export interface DecommissionPlan {
  steps: PlannedStep[];
  /** Reasons the plan must not run at all. */
  blockers: string[];
  /** Things this tool deliberately or necessarily leaves behind. */
  leftovers: string[];
}

/** Pure: turns findings into the ordered steps (and any blockers). */
export function planDecommission(app: string, f: DecommissionFindings, repos: AppRepos = reposFor(app, f.repoLayout ?? "split")): DecommissionPlan {
  const { src, infra } = repos;
  const single = repos.layout === "single";
  const blockers: string[] = [];

  if (f.sourceRepo === "foreign") {
    blockers.push(`${src} exists but has no descriptor.yaml for "${app}", so it wasn't made by scaffold_service; refusing to delete it.`);
  }
  if (f.infraRepo === "foreign" && !single) {
    blockers.push(`${infra} exists but has no environment workflows, so it wasn't made by scaffold_service; refusing to delete it.`);
  }
  if (f.environments.length > 0 && f.infraRepo !== "scaffolded") {
    blockers.push(
      `${app} still has environments (${f.environments.join(", ")}) but no ${infra} repo to destroy them from; ` +
        `remove applications/${app}/ (and any old manifests/${app}/) from the GitOps repo and the resource groups by hand.`,
    );
  }

  const creds = [...new Set([f.sourceCredential && src, f.infraCredential && infra].filter(Boolean))];
  const steps: PlannedStep[] = [
    f.environments.length && f.infraRepo === "scaffolded"
      ? { step: "destroy-environments", action: "run", detail: `destroy-environment for ${f.environments.join(", ")}` }
      : { step: "destroy-environments", action: "skip", detail: "no environments" },
    f.adoPipelines
      ? { step: "delete-pipelines", action: "run", detail: `Azure DevOps pipelines and environments of ${app} (provision-pipelines destroy)` }
      : { step: "delete-pipelines", action: "skip", detail: "no Azure DevOps pipelines" },
    creds.length
      ? { step: "delete-federated-credentials", action: "run", detail: `credentials for ${creds.join(", ")}` }
      : { step: "delete-federated-credentials", action: "skip", detail: "none found" },
    single
      ? { step: "delete-infra-repo", action: "skip", detail: `single repo layout: ${infra} is deleted as the source repo` }
      : f.infraRepo === "scaffolded"
        ? { step: "delete-infra-repo", action: "run", detail: infra }
        : { step: "delete-infra-repo", action: "skip", detail: `${infra} not found` },
    f.sourceRepo === "scaffolded"
      ? { step: "delete-source-repo", action: "run", detail: src }
      : { step: "delete-source-repo", action: "skip", detail: `${src} not found` },
  ];

  const leftovers = [
    `ACR images ${imageName(app)}:* (platform-api has no ACR credentials; harmless, a re-scaffold adds new tags)`,
    `Terraform state blobs ${app}/<env>.tfstate (emptied by each destroy; a re-scaffold of the same name reuses them)`,
  ];
  if (f.infraRepo === "absent") {
    leftovers.push(`Resource groups ${app}-<env>-rg, if any still exist: there was no ${infra} repo to destroy them from`);
  }

  return { steps, blockers, leftovers };
}

async function discover(config: Config, app: string): Promise<{ findings: DecommissionFindings; repos: AppRepos }> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const repos = await appRepos(config, app);
  const { src, infra } = repos;

  const environments = (await listEnvironments(config, app)).map((e) => e.env);

  let sourceRepo: RepoState = "absent";
  if (await repoExists(octokit, owner, src)) {
    const descriptor = await getFileText(octokit, owner, src, "descriptor.yaml");
    const parsed = descriptor ? (yaml.load(descriptor) as { app?: string } | undefined) : undefined;
    // A single repo is only detected with infrastructure/main.tf; a scaffold
    // that stopped before the descriptor commit still has the placeholder.
    const ours = parsed?.app === app || (repos.layout === "single" && parsed?.app === APP_NAME_PLACEHOLDER);
    sourceRepo = ours ? "scaffolded" : "foreign";
  }

  let infraRepo: RepoState = "absent";
  let infraSupportsDestroy = false;
  if (await repoExists(octokit, owner, infra)) {
    infraSupportsDestroy = await infraHasEnvironmentWorkflows(config, app);
    infraRepo = infraSupportsDestroy ? "scaffolded" : "foreign";
  }

  const sourceCredential = await federatedCredentialExists(config, owner, src);
  const findings: DecommissionFindings = {
    environments,
    sourceRepo,
    infraRepo,
    infraSupportsDestroy,
    adoPipelines: await appHasAdoPipelines(config, app),
    sourceCredential,
    infraCredential: src === infra ? sourceCredential : await federatedCredentialExists(config, owner, infra),
    repoLayout: repos.layout,
  };
  return { findings, repos };
}

export interface DecommissionResult {
  appName: string;
  dryRun: boolean;
  findings: DecommissionFindings;
  steps: Array<PlannedStep & { status: "done" | "skipped" | "would run" }>;
  leftovers: string[];
  summary: string;
  /** Set when the real (non-dry) run was started as a job. */
  jobId?: string;
}

export async function decommissionService(
  config: Config,
  input: { appName: string; dryRun: boolean; confirm?: string },
): Promise<DecommissionResult> {
  const app = input.appName;
  if (app.startsWith("launchpad")) {
    throw new Error(`Refusing to decommission "${app}": launchpad-* names belong to the platform itself.`);
  }

  const { findings, repos } = await discover(config, app);
  const plan = planDecommission(app, findings, repos);
  log.info("decommission_service: plan", { app, dryRun: input.dryRun, findings, blockers: plan.blockers });

  if (plan.blockers.length) {
    throw new Error(`Cannot decommission ${app}:\n- ${plan.blockers.join("\n- ")}`);
  }

  if (input.dryRun) {
    const toRun = plan.steps.filter((s) => s.action === "run").length;
    return {
      appName: app,
      dryRun: true,
      findings,
      steps: plan.steps.map((s) => ({ ...s, status: s.action === "run" ? "would run" : "skipped" })),
      leftovers: plan.leftovers,
      summary: toRun
        ? `Dry run: ${toRun} step(s) would run. Nothing was changed. To proceed, call again with dryRun=false and confirm="${app}".`
        : `Nothing to decommission for ${app}.`,
    };
  }

  if (input.confirm !== app) {
    throw new Error(`To actually delete ${app}, pass confirm="${app}" (exactly the app name) along with dryRun=false.`);
  }

  // The real teardown can take a while (one Terraform destroy per
  // environment), so it runs as a job (get_job).
  const job = startJob({ kind: "decommission_service", app }, (ctx) => runDecommission(config, app, plan, findings, repos, ctx));
  return {
    appName: app,
    dryRun: false,
    findings,
    steps: plan.steps.map((s) => ({ ...s, status: s.action === "run" ? "would run" : "skipped" })),
    leftovers: plan.leftovers,
    summary: `Decommission of ${app} started as job ${job.id}; follow it with get_job.`,
    jobId: job.id,
  };
}

async function runDecommission(
  config: Config,
  app: string,
  plan: DecommissionPlan,
  findings: DecommissionFindings,
  repos: AppRepos,
  ctx: Parameters<Parameters<typeof startJob>[1]>[0],
): Promise<DecommissionResult> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const { src, infra } = repos;
  const done: DecommissionResult["steps"] = [];

  for (const step of plan.steps) {
    if (step.action === "skip") {
      done.push({ ...step, status: "skipped" });
      continue;
    }
    ctx.step(step.step);
    try {
      switch (step.step) {
        case "destroy-environments":
          // One at a time: each removes its deployment, then its Azure
          // resources, from inside <app>-infra.
          for (const env of findings.environments) {
            ctx.step(`destroying ${app}-${env}`);
            await destroyEnvironmentSteps(config, ctx, app, env);
          }
          break;
        case "delete-pipelines":
          await provisionPipelines(config, ctx, app, { action: "destroy", repoLayout: repos.layout });
          break;
        case "delete-federated-credentials":
          for (const repo of new Set([src, infra])) await deleteFederatedCredentialForRepo(config, owner, repo);
          break;
        case "delete-infra-repo":
          await deleteRepoIfExists(octokit, owner, infra);
          break;
        case "delete-source-repo":
          await deleteRepoIfExists(octokit, owner, src);
          break;
      }
    } catch (err) {
      const completed = done.filter((s) => s.status === "done").map((s) => s.step);
      throw new Error(
        `decommission_service failed at ${step.step} for ${app} (completed: ${completed.join(", ") || "none"}). ` +
          `Every step is idempotent, so fix the cause and re-run. ${(err as Error).message}`,
      );
    }
    done.push({ ...step, status: "done" });
  }

  log.info("decommission_service: complete", { app, steps: done.map((s) => `${s.step}:${s.status}`) });
  return {
    appName: app,
    dryRun: false,
    findings,
    steps: done,
    leftovers: plan.leftovers,
    summary: `Decommissioned ${app}: ${done.filter((s) => s.status === "done").map((s) => s.step).join(", ")}.`,
  };
}
