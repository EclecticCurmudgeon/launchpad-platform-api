import yaml from "js-yaml";
import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import {
  deleteFile,
  deleteRepoIfExists,
  dispatchWorkflowAndGetRunId,
  getFileText,
  listDirectoryFiles,
  repoExists,
  waitForWorkflowRun,
} from "./github/templates.js";
import {
  deleteFederatedCredentialForRepo,
  federatedCredentialExists,
} from "./azure/federatedCredentials.js";
import { infraRepoName, sourceRepoName } from "./gitops/renderer.js";
import { log } from "./util/log.js";

// The reverse of scaffold_service. Every step is idempotent (it skips what
// is already gone), so unlike scaffold_service a failed run can simply be
// re-run. Order matters: the Terraform destroy runs inside <app>-infra using
// its federated credential, so the repo and credential must outlive it.

export type RepoState = "absent" | "scaffolded" | "foreign";

/** What exists for an app, as found by discover(). */
export interface DecommissionFindings {
  gitopsFiles: string[];
  sourceRepo: RepoState;
  infraRepo: RepoState;
  /** Whether <app>-infra's plan-apply.yml has the `destroy` input. */
  infraSupportsDestroy: boolean;
  sourceCredential: boolean;
  infraCredential: boolean;
}

export type StepName =
  | "remove-gitops-folder"
  | "terraform-destroy"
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
export function planDecommission(app: string, f: DecommissionFindings): DecommissionPlan {
  const src = sourceRepoName(app);
  const infra = infraRepoName(app);
  const blockers: string[] = [];

  if (f.sourceRepo === "foreign") {
    blockers.push(`${src} exists but has no descriptor.yaml for "${app}", so it wasn't made by scaffold_service; refusing to delete it.`);
  }
  if (f.infraRepo === "foreign") {
    blockers.push(`${infra} exists but has no plan-apply.yml, so it wasn't made by scaffold_service; refusing to delete it.`);
  }
  if (f.infraRepo === "scaffolded" && !f.infraSupportsDestroy) {
    blockers.push(
      `${infra}'s .github/workflows/plan-apply.yml predates the destroy input. Copy the current one from ` +
        `launchpad-app-infra-template into ${infra}, push it, and re-run.`,
    );
  }

  const creds = [f.sourceCredential && src, f.infraCredential && infra].filter(Boolean);
  const steps: PlannedStep[] = [
    f.gitopsFiles.length
      ? { step: "remove-gitops-folder", action: "run", detail: `delete ${f.gitopsFiles.join(", ")}` }
      : { step: "remove-gitops-folder", action: "skip", detail: `no manifests/${app}/ in the GitOps repo` },
    f.infraRepo === "scaffolded"
      ? { step: "terraform-destroy", action: "run", detail: `plan-apply.yml destroy=true in ${infra}` }
      : { step: "terraform-destroy", action: "skip", detail: `no ${infra} repo to run Terraform from` },
    creds.length
      ? { step: "delete-federated-credentials", action: "run", detail: `credentials for ${creds.join(", ")}` }
      : { step: "delete-federated-credentials", action: "skip", detail: "none found" },
    f.infraRepo === "scaffolded"
      ? { step: "delete-infra-repo", action: "run", detail: infra }
      : { step: "delete-infra-repo", action: "skip", detail: `${infra} not found` },
    f.sourceRepo === "scaffolded"
      ? { step: "delete-source-repo", action: "run", detail: src }
      : { step: "delete-source-repo", action: "skip", detail: `${src} not found` },
  ];

  const leftovers = [
    `ACR images ${src}:* (platform-api has no ACR credentials; harmless, a re-scaffold adds new tags)`,
    `Terraform state blob ${app}.tfstate (emptied by the destroy; a re-scaffold of the same name reuses it)`,
    `Kubernetes namespace ${app} (ArgoCD's CreateNamespace never deletes it; it is empty)`,
  ];
  if (f.infraRepo === "absent") {
    leftovers.push(`Resource group ${app}-rg, if it still exists: there was no ${infra} repo to destroy it from`);
  }

  return { steps, blockers, leftovers };
}

async function discover(config: Config, app: string): Promise<DecommissionFindings> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const src = sourceRepoName(app);
  const infra = infraRepoName(app);

  const gitopsFiles = (await listDirectoryFiles(octokit, owner, config.GITOPS_REPO, `manifests/${app}`)).map(
    (f) => f.path,
  );

  let sourceRepo: RepoState = "absent";
  if (await repoExists(octokit, owner, src)) {
    const descriptor = await getFileText(octokit, owner, src, "descriptor.yaml");
    const parsed = descriptor ? (yaml.load(descriptor) as { app?: string } | undefined) : undefined;
    sourceRepo = parsed?.app === app ? "scaffolded" : "foreign";
  }

  let infraRepo: RepoState = "absent";
  let infraSupportsDestroy = false;
  if (await repoExists(octokit, owner, infra)) {
    const workflow = await getFileText(octokit, owner, infra, ".github/workflows/plan-apply.yml");
    infraRepo = workflow ? "scaffolded" : "foreign";
    if (workflow) {
      const parsed = yaml.load(workflow) as Record<string, any>;
      // YAML 1.1 parsers read a bare `on:` key as boolean true; js-yaml 4 keeps "on".
      const on = parsed?.on ?? parsed?.true;
      infraSupportsDestroy = Boolean(on?.workflow_dispatch?.inputs?.destroy);
    }
  }

  return {
    gitopsFiles,
    sourceRepo,
    infraRepo,
    infraSupportsDestroy,
    sourceCredential: await federatedCredentialExists(config, owner, src),
    infraCredential: await federatedCredentialExists(config, owner, infra),
  };
}

export interface DecommissionResult {
  appName: string;
  dryRun: boolean;
  findings: DecommissionFindings;
  steps: Array<PlannedStep & { status: "done" | "skipped" | "would run" }>;
  leftovers: string[];
  summary: string;
}

export async function decommissionService(
  config: Config,
  input: { appName: string; dryRun: boolean; confirm?: string },
): Promise<DecommissionResult> {
  const app = input.appName;
  if (app.startsWith("launchpad")) {
    throw new Error(`Refusing to decommission "${app}": launchpad-* names belong to the platform itself.`);
  }

  const findings = await discover(config, app);
  const plan = planDecommission(app, findings);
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

  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const src = sourceRepoName(app);
  const infra = infraRepoName(app);
  const done: DecommissionResult["steps"] = [];

  for (const step of plan.steps) {
    if (step.action === "skip") {
      done.push({ ...step, status: "skipped" });
      continue;
    }
    log.info(`decommission_service: ${step.step}`, { app });
    try {
      switch (step.step) {
        case "remove-gitops-folder":
          // The ApplicationSet then deletes the Application, and its
          // resources-finalizer prunes the app's workloads.
          for (const file of await listDirectoryFiles(octokit, owner, config.GITOPS_REPO, `manifests/${app}`)) {
            await deleteFile(octokit, owner, config.GITOPS_REPO, file, `Decommission ${app}: remove ${file.path}`);
          }
          break;
        case "terraform-destroy": {
          const runId = await dispatchWorkflowAndGetRunId(octokit, owner, infra, "plan-apply.yml", "main", {
            app_name: app,
            enabled_resources: "",
            aks_oidc_issuer_url: config.AKS_OIDC_ISSUER_URL,
            location: "eastus",
            apply: "false",
            destroy: "true",
          });
          // Key Vault deletion + purge can be slow.
          const conclusion = await waitForWorkflowRun(octokit, owner, infra, runId, { timeoutMs: 25 * 60_000 });
          if (conclusion !== "success") {
            throw new Error(`Terraform destroy did not succeed (conclusion: ${conclusion}). See run ${runId} in ${owner}/${infra}.`);
          }
          break;
        }
        case "delete-federated-credentials":
          await deleteFederatedCredentialForRepo(config, owner, src);
          await deleteFederatedCredentialForRepo(config, owner, infra);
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

  const result: DecommissionResult = {
    appName: app,
    dryRun: false,
    findings,
    steps: done,
    leftovers: plan.leftovers,
    summary: `Decommissioned ${app}: ${done.filter((s) => s.status === "done").map((s) => s.step).join(", ")}.`,
  };
  log.info("decommission_service: complete", { app, steps: done.map((s) => `${s.step}:${s.status}`) });
  return result;
}
