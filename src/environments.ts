import yaml from "js-yaml";
import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import type { Octokit } from "@octokit/rest";
import { addRepoToAppInstallation } from "./github/appInstallation.js";
import {
  dispatchWorkflowAndGetRunId,
  getFileText,
  putFileContents,
  setRepoSecret,
  setRepoVariable,
  waitForWorkflowRun,
} from "./github/templates.js";
import {
  followAdoCiHandOff,
  infraCanDestroy,
  newEnvironmentLocation,
  pipelineBackend,
  runAdoBuild,
  runEnvironmentOperation,
  waitForAdoBuildOfCommit,
  type EnvOperation,
  type PipelineBackend,
} from "./appPipelines.js";
import { liveApplicationStatus, liveStatusAvailable } from "./argocd.js";
import { confirmRemoval, resourceDiff, sameResources, wantedResources } from "./resourceChanges.js";
import { startJob, type Job, type JobContext } from "./jobs.js";
import { instanceName, validateAppName, validateEnvName } from "./naming.js";
import { appRepos, scaffoldedAppRepos } from "./repoLayout.js";
import { KNOWN_RESOURCES, SECRET_NAME, type Descriptor, type KnownResource } from "./types.js";

// Environment operations (Phase 3, launchpad-platform-infra
// docs/architecture/10-phase3-plan.md). Each one runs an operation of the
// app's <app>-infra repo and tracks it as a job: a GitHub workflow (thin
// callers of the reusable wf-*.yml) or, once the app is on Azure DevOps
// (evolution step A5), the pipeline <app>-<operation> (src/appPipelines.ts).
// All the work happens there; the API only starts and watches it.

const BASE_DOMAIN = "launchpad.grot.io";

/** An app environment's Application in the ArgoCD UI. */
export const argocdAppUrl = (app: string, env: string): string =>
  `https://argocd.${BASE_DOMAIN}/applications/argocd/${instanceName(app, env)}`;

export interface EnvironmentSummary {
  env: string;
  url: string;
  /** This environment's Application in the ArgoCD UI. */
  argocdUrl: string;
  image?: string;
  /** Applied resource types (including any pending removal). */
  resources?: KnownResource[];
  /** Applied but no longer wanted; removed only with update_service confirmRemove. */
  pendingRemoval?: KnownResource[];
  /** Named secrets applied in this environment (instance.yaml). */
  secrets?: string[];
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
        argocdUrl: argocdAppUrl(app, env),
        image: img ? `${img.repository}:${img.tag}` : undefined,
        resources: instance?.resources,
        ...(instance?.pendingRemoval?.length ? { pendingRemoval: instance.pendingRemoval } : {}),
        ...(instance?.secrets?.length ? { secrets: instance.secrets } : {}),
        namespace: instance?.namespace,
      };
    }),
  );
}

/** The app's descriptor (resource types, port) from its source repo's main, or at `ref` (an image's commit). */
export async function readDescriptor(config: Config, app: string, ref?: string): Promise<Descriptor> {
  const octokit = createGithubClient(config);
  const { src } = await appRepos(config, app);
  const text = await getFileText(octokit, config.GITHUB_OWNER, src, "descriptor.yaml", ref);
  if (!text) throw new Error(`${src}/descriptor.yaml not found${ref ? ` at ${ref}` : ""}; is "${app}" scaffolded?`);
  const d = yaml.load(text) as Partial<Descriptor>;
  return { app, resources: (d.resources ?? []) as KnownResource[], port: d.port ?? 8080, secrets: d.secrets ?? [] };
}

/**
 * create-environment inputs from a descriptor. secret_names only when the
 * app declares secrets: an <app>-infra caller from before v0.8.0 doesn't
 * accept that input, and GitHub rejects unknown inputs.
 */
export function environmentInputs(descriptor: Descriptor, extra: Record<string, string>): Record<string, string> {
  return {
    resources: descriptor.resources.join(","),
    port: String(descriptor.port),
    ...(descriptor.secrets?.length ? { secret_names: descriptor.secrets.join(",") } : {}),
    ...extra,
  };
}

/**
 * Runs an <app>-infra operation (GitHub workflow `<op>.yml` or Azure DevOps
 * pipeline `<app>-<op>`) and waits, recording the run on the job.
 * `workflow` is the GitHub file name.
 */
export async function runInfraWorkflow(
  config: Config,
  ctx: JobContext,
  app: string,
  workflow: string,
  inputs: Record<string, string>,
  timeoutMs = 30 * 60_000,
  backend?: PipelineBackend,
): Promise<void> {
  const op = workflow.replace(/\.yml$/, "") as EnvOperation;
  await runEnvironmentOperation(config, ctx, app, op, inputs, { timeoutMs, backend });
}

/** On Azure DevOps, a new environment's region (APP_LOCATION) has to be passed explicitly. */
async function withNewEnvLocation(config: Config, backend: PipelineBackend, app: string, env: string, inputs: Record<string, string>) {
  if (backend !== "azure-devops" || inputs.location) return inputs;
  const location = await newEnvironmentLocation(config, app, env);
  return location ? { ...inputs, location } : inputs;
}

/** A commit of `repo` main, by full or short SHA, as its full SHA; fails if it isn't on main. */
async function resolveMainCommit(octokit: Octokit, owner: string, repo: string, ref: string, verb: string): Promise<string> {
  const { data } = await octokit.repos.getCommit({ owner, repo, ref }).catch((err: any) => {
    throw new Error(err?.status === 404 || err?.status === 422 ? `${repo} has no commit "${ref}".` : String(err));
  });
  const { data: cmp } = await octokit.repos.compareCommits({ owner, repo, base: data.sha, head: "main" });
  if (cmp.status !== "ahead" && cmp.status !== "identical") {
    throw new Error(`${data.sha.slice(0, 7)} is not on ${repo} main (only commits of main can be ${verb}).`);
  }
  return data.sha;
}

/**
 * Creates (or reconciles) an environment. The image is copied from
 * `imageFrom` (default "ci"), or an exact `imageTag` can be given.
 */
export async function createEnvironment(
  config: Config,
  input: { app: string; env: string; imageFrom?: string; imageTag?: string; location?: string },
): Promise<Job> {
  validateAppName(input.app);
  validateEnvName(input.env);
  if (input.imageTag && input.imageFrom) throw new Error("Pass imageFrom or imageTag, not both.");
  const descriptor = await readDescriptor(config, input.app);
  // An exact build (backlog 20): a commit of <app>-src main, as a full SHA
  // (the image tag). It must have been built already; create-environment
  // waits for the image and fails if it never appears.
  const imageTag = input.imageTag
    ? await resolveMainCommit(createGithubClient(config), config.GITHUB_OWNER, (await appRepos(config, input.app)).src, input.imageTag, "used")
    : undefined;
  const imageFrom = imageTag ? "" : (input.imageFrom ?? "ci");
  if (imageFrom === input.env) throw new Error(`An environment can't copy its image from itself; pass imageFrom or imageTag.`);
  if (imageFrom) {
    const envs = await listEnvironments(config, input.app);
    if (!envs.some((e) => e.env === imageFrom)) {
      throw new Error(`${input.app} has no "${imageFrom}" environment to copy the image from (has: ${envs.map((e) => e.env).join(", ") || "none"}).`);
    }
  }
  const backend = await pipelineBackend(config, input.app);
  const isNew = !(await listEnvironments(config, input.app)).some((e) => e.env === input.env);
  return startJob({ kind: "create_environment", app: input.app, env: input.env }, async (ctx) => {
    // Repo settings newer features need (e.g. secret-write access for this
    // API); on Azure DevOps the variable groups carry them.
    if (backend === "github") await ensureEnvDispatch(config, input.app);
    else await ensureCollaborators(config, input.app);
    let inputs = environmentInputs(descriptor, {
      env: input.env,
      image_tag: imageTag ?? "",
      image_from: imageFrom,
      ...(input.location ? { location: input.location } : {}),
    });
    if (isNew) inputs = await withNewEnvLocation(config, backend, input.app, input.env, inputs);
    await runInfraWorkflow(config, ctx, input.app, "create-environment.yml", inputs, undefined, backend);
    return { app: input.app, env: input.env, url: `https://${instanceName(input.app, input.env)}.${BASE_DOMAIN}` };
  });
}

/**
 * Moves env `to` onto the exact image env `from` runs. If that image's
 * descriptor has different resource types than `to`, `to`'s resources change
 * too (create-environment: additions first; removals wait for
 * update_service confirmRemove). Otherwise only the image tag moves.
 */
export async function promote(config: Config, input: { app: string; from: string; to: string }): Promise<Job> {
  validateAppName(input.app);
  validateEnvName(input.from);
  validateEnvName(input.to);
  if (input.from === input.to) throw new Error("from and to must differ.");
  const envs = await listEnvironments(config, input.app);
  const byName = new Map(envs.map((e) => [e.env, e]));
  if (!byName.has(input.from)) {
    throw new Error(`${input.app} has no "${input.from}" environment (has: ${envs.map((x) => x.env).join(", ") || "none"}).`);
  }
  const from = byName.get(input.from)!;
  const to = byName.get(input.to);
  const tag = from.image?.split(":").pop();
  if (!tag) throw new Error(`${input.app}-${input.from} has no image to promote.`);
  const descriptor = await readDescriptor(config, input.app, tag);
  if (!to) {
    // Backlog 18: promoting to an environment that doesn't exist creates it
    // with that build and that build's resource types.
    return startJob({ kind: "promote", app: input.app, env: input.to }, async (ctx) => {
      ctx.step(`${input.app}-${input.to} doesn't exist yet; creating it with ${input.from}'s image ${tag}`);
      const backend = await pipelineBackend(config, input.app);
      await runInfraWorkflow(config, ctx, input.app, "create-environment.yml", await withNewEnvLocation(config, backend, input.app, input.to,
        environmentInputs(descriptor, { env: input.to, image_tag: "", image_from: input.from })), undefined, backend);
      return {
        app: input.app, from: input.from, to: input.to, image: tag, created: true,
        url: `https://${instanceName(input.app, input.to)}.${BASE_DOMAIN}`,
      };
    });
  }
  const have = wantedResources(to);
  // Named secrets need the target vault's placeholders too.
  const changes = !sameResources(descriptor.resources, have) || !sameResources(descriptor.secrets ?? [], to.secrets ?? []);
  return startJob({ kind: "promote", app: input.app, env: input.to }, async (ctx) => {
    if (!changes) {
      await runInfraWorkflow(config, ctx, input.app, "promote.yml", { from: input.from, to: input.to });
      return { app: input.app, from: input.from, to: input.to, image: tag };
    }
    const { added, removed } = resourceDiff(have, descriptor.resources);
    ctx.step(`image ${tag} changes ${input.app}-${input.to}'s resources: +[${added.join(", ")}] -[${removed.join(", ")}]`);
    await runInfraWorkflow(config, ctx, input.app, "create-environment.yml", environmentInputs(descriptor, {
      env: input.to,
      image_tag: "",
      image_from: input.from,
    }));
    return {
      app: input.app,
      from: input.from,
      to: input.to,
      image: tag,
      added,
      pendingRemoval: removed,
      ...(removed.length
        ? { next: `Removing ${removed.join(", ")} deletes their data; when ${input.app}-${input.to} is healthy, run update_service with env "${input.to}" and confirmRemove [${removed.map((r) => `"${r}"`).join(", ")}].` }
        : {}),
    };
  });
}

/**
 * Gives an app's repos what the platform's newer features need, idempotently:
 * platform-api's identity on <app>-infra (PLATFORM_API_PRINCIPAL_ID, so
 * environments grant it secret-write access: set_secret), and for a
 * descriptor-driven ci update the env-dispatcher app id + key on <app>-src
 * and <app>-infra on the app's installation (no-op without the app, P10).
 * Returns whether the env-dispatcher part was set up.
 */
export async function ensureEnvDispatch(config: Config, app: string): Promise<boolean> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const { src, infra } = await appRepos(config, app);
  if (config.ORCHESTRATOR_PRINCIPAL_ID) {
    await setRepoVariable(octokit, owner, infra, "PLATFORM_API_PRINCIPAL_ID", config.ORCHESTRATOR_PRINCIPAL_ID);
  }
  await ensureCollaborators(config, app);
  if (!config.envDispatcher) return false;
  await setRepoVariable(octokit, owner, src, "ENV_DISPATCHER_APP_ID", config.envDispatcher.appId);
  await setRepoSecret(octokit, owner, src, "ENV_DISPATCHER_PRIVATE_KEY", config.envDispatcher.privateKey);
  // The repo the build dispatches create-environment in (the same repo in
  // the single layout).
  await addRepoToAppInstallation(octokit, config.envDispatcher, owner, infra);
  return true;
}

/** Platform admins' GitHub logins get write access to the app's repos (both backends). */
export async function ensureCollaborators(config: Config, app: string): Promise<void> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  // Platform admins' GitHub logins (variable PLATFORM_GITHUB_COLLABORATORS on
  // launchpad-platform-infra, a JSON list kept by add-platform-admin.sh) get
  // write access to the app's repos; an existing collaborator or pending
  // invitation is left as is.
  let collaborators: string[] = [];
  try {
    const { data } = await octokit.actions.getRepoVariable({ owner, repo: "launchpad-platform-infra", name: "PLATFORM_GITHUB_COLLABORATORS" });
    collaborators = (JSON.parse(data.value) as unknown[]).map(String).filter((l) => /^[A-Za-z0-9-]+$/.test(l));
  } catch (err: any) {
    if (err?.status !== 404) throw err;
  }
  const { src, infra } = await appRepos(config, app);
  for (const login of collaborators) {
    for (const repo of new Set([src, infra])) {
      await octokit.repos.addCollaborator({ owner, repo, username: login, permission: "push" });
    }
  }
}

/**
 * Changes an app's resource types (commit to <app>-src descriptor.yaml; its
 * build then updates ci), or confirms a pending removal in one environment.
 */
export async function updateService(
  config: Config,
  input: { app: string; resources?: string[]; secrets?: string[]; env?: string; confirmRemove?: string[] },
): Promise<Job> {
  validateAppName(input.app);
  const confirming = (input.confirmRemove?.length ?? 0) > 0;
  const changing = input.resources !== undefined || input.secrets !== undefined;
  if (confirming === changing) {
    throw new Error("Give either resources and/or secrets (change what the app declares) or env + confirmRemove (delete pending ones), not both.");
  }
  return confirming
    ? confirmPendingRemoval(config, input.app, input.env, input.confirmRemove!)
    : changeResources(config, input.app, input.resources, input.secrets);
}

async function changeResources(config: Config, app: string, resourcesIn?: string[], secretsIn?: string[]): Promise<Job> {
  const current = await readDescriptor(config, app);
  const resources = resourcesIn ?? current.resources;
  const unknown = resources.filter((r) => !(KNOWN_RESOURCES as readonly string[]).includes(r));
  if (unknown.length) throw new Error(`Unknown resource type(s) ${unknown.join(", ")}; supported: ${KNOWN_RESOURCES.join(", ")}.`);
  const secrets = [...new Set(secretsIn ?? current.secrets ?? [])].sort();
  const badSecret = secrets.find((n) => !SECRET_NAME.test(n));
  if (badSecret) throw new Error(`"${badSecret}" isn't a valid secret name (lowercase letters, digits, hyphens; up to 63).`);
  const wanted = [...new Set(resources)].sort() as KnownResource[];
  if (secrets.length && !wanted.includes("keyvault")) throw new Error("Named secrets need the keyvault resource; add keyvault too.");
  if (sameResources(current.resources, wanted) && sameResources(current.secrets ?? [], secrets)) {
    throw new Error(`${app} already declares resources [${wanted.join(", ")}] and secrets [${secrets.join(", ")}].`);
  }
  const { added, removed } = resourceDiff(current.resources, wanted);
  const secretDiff = resourceDiff(current.secrets ?? [], secrets);
  const backend = await pipelineBackend(config, app);
  return startJob({ kind: "update_service", app, env: "ci" }, async (ctx) => {
    if (backend === "github" && (await ensureEnvDispatch(config, app))) ctx.step("env-dispatcher access ensured for this app");
    const octokit = createGithubClient(config);
    const owner = config.GITHUB_OWNER;
    const { src } = await appRepos(config, app);
    const text = await getFileText(octokit, owner, src, "descriptor.yaml");
    const doc: Record<string, unknown> = { ...((text ? yaml.load(text) : {}) as object), app, resources: wanted };
    if (secrets.length) doc.secrets = secrets;
    else delete doc.secrets;
    const committedAt = new Date(Date.now() - 5000).toISOString();
    const { commitSha } = await putFileContents(
      octokit, owner, src, "descriptor.yaml", yaml.dump(doc, { noRefs: true }),
      `Resources: +[${added.join(", ")}] -[${removed.join(", ")}]` +
        (secretDiff.added.length || secretDiff.removed.length ? `; secrets: +[${secretDiff.added.join(", ")}] -[${secretDiff.removed.join(", ")}]` : "") +
        " (update_service)",
    );
    ctx.step(`descriptor committed (${commitSha}); its build updates ci`);
    const build = backend === "azure-devops"
      ? await waitForAdoBuildOfCommit(config, ctx, app, commitSha)
      : await waitForRunOfCommit(config, ctx, src, commitSha);
    if (build !== "success") throw new Error(`The build of ${commitSha} in ${src} did not succeed (${build}); ci was not updated.`);
    if (backend === "azure-devops") await followAdoCiHandOff(config, ctx, app, committedAt);
    else await followCiHandOff(config, ctx, app, committedAt);
    return {
      app,
      image: commitSha,
      added,
      pendingRemoval: removed,
      ...(secretDiff.added.length || secretDiff.removed.length ? { secretsAdded: secretDiff.added, secretsRemoved: secretDiff.removed } : {}),
      next:
        (removed.length
          ? `ci keeps ${removed.join(", ")} until you confirm: update_service env "ci" confirmRemove [${removed.map((r) => `"${r}"`).join(", ")}] (deletes their data). `
          : "") + "Other environments change when this build is promoted to them.",
    };
  });
}

async function waitForRunOfCommit(config: Config, ctx: JobContext, repo: string, sha: string): Promise<string> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  for (let i = 0; i < 40; i++) {
    const { data } = await octokit.actions.listWorkflowRunsForRepo({ owner, repo, head_sha: sha, per_page: 1 });
    const run = data.workflow_runs[0];
    if (run) {
      ctx.run({ repo, workflow: run.path ?? "build", runId: run.id, url: run.html_url });
      ctx.step(`build running (${run.html_url})`);
      return waitForWorkflowRun(octokit, owner, repo, run.id, { timeoutMs: 30 * 60_000 });
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`No build started for ${sha} in ${repo}.`);
}

async function confirmPendingRemoval(config: Config, app: string, env: string | undefined, confirm: string[]): Promise<Job> {
  if (!env) throw new Error("confirmRemove needs env (the environment to delete them from).");
  validateEnvName(env);
  const e = (await listEnvironments(config, app)).find((x) => x.env === env);
  if (!e) throw new Error(`${app} has no "${env}" environment.`);
  const resources = confirmRemoval(e, confirm);
  // Decision U2: delete only once the env is healthy on code that no longer uses them.
  const name = instanceName(app, env);
  if (!liveStatusAvailable(config)) throw new Error(`Can't check ${name}'s health (no ArgoCD access), so nothing is removed.`);
  const live = await liveApplicationStatus(config, name);
  const tag = e.image?.split(":").pop() ?? "";
  if (!live || live.syncStatus !== "Synced" || live.healthStatus !== "Healthy" || !live.images.some((i) => i.endsWith(`:${tag}`))) {
    throw new Error(
      `${name} isn't Synced and Healthy on its image ${tag} (now: ${live ? `${live.syncStatus}/${live.healthStatus}, running ${live.images.join(", ") || "nothing"}` : "no Application"}); nothing removed. Try again once it is.`,
    );
  }
  const descriptor = await readDescriptor(config, app, tag);
  return startJob({ kind: "update_service", app, env }, async (ctx) => {
    ctx.step(`${name} is Synced/Healthy on ${tag}; removing ${confirm.join(", ")} (their data is deleted)`);
    await runInfraWorkflow(config, ctx, app, "create-environment.yml", environmentInputs(descriptor, {
      env,
      resources: resources.join(","),
      image_tag: "",
      image_from: env,
      confirm_remove: confirm.join(","),
    }));
    return { app, env, removed: confirm, resources };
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
  await scaffoldedAppRepos(config, input.app);
  return startJob({ kind: "destroy_environment", app: input.app, env: input.env }, (ctx) =>
    destroyEnvironmentSteps(config, ctx, input.app, input.env),
  );
}

/** The destroy itself, reusable inside other jobs (decommission). */
export async function destroyEnvironmentSteps(config: Config, ctx: JobContext, app: string, env: string) {
  await runInfraWorkflow(config, ctx, app, "destroy-environment.yml", { env, confirm: instanceName(app, env) });
  return { app, env, destroyed: true };
}

/** Whether <app>-infra can destroy environments (GitHub workflows or Azure DevOps callers). */
export async function infraHasEnvironmentWorkflows(config: Config, app: string): Promise<boolean> {
  return infraCanDestroy(config, app);
}

/** Apps with at least one environment, from launchpad-gitops/manifests/. */
export async function listApps(config: Config): Promise<string[]> {
  const octokit = createGithubClient(config);
  try {
    const { data } = await octokit.repos.getContent({ owner: config.GITHUB_OWNER, repo: config.GITOPS_REPO, path: "manifests" });
    return Array.isArray(data) ? data.filter((e) => e.type === "dir").map((e) => e.name).sort() : [];
  } catch (err: any) {
    if (err?.status === 404) return [];
    throw err;
  }
}

/**
 * Backlog 17: builds (if needed) and deploys a commit of <app>-src main to
 * ci, without a push, by running its Build and deploy workflow with
 * `commit`. Default: main's latest commit. Resource changes in that
 * commit's descriptor follow Phase 4b (the build hands them to
 * create-environment ci).
 */
export async function deploy(config: Config, input: { app: string; commit?: string }): Promise<Job> {
  validateAppName(input.app);
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const { src } = await appRepos(config, input.app);
  const backend = await pipelineBackend(config, input.app);
  const workflow = backend === "github" ? await getFileText(octokit, owner, src, ".github/workflows/build-push.yml") : "  commit:";
  if (!workflow) throw new Error(`${src} has no build-push.yml; is "${input.app}" scaffolded?`);
  if (!/^\s+commit:/m.test(workflow)) {
    throw new Error(`${src} predates platform v0.6.0 (its Build and deploy has no commit input); move it with bump-platform-ref.sh first.`);
  }
  const sha = input.commit
    ? await resolveMainCommit(octokit, owner, src, input.commit, "deployed")
    : (await octokit.repos.getBranch({ owner, repo: src, branch: "main" })).data.commit.sha;
  return startJob({ kind: "deploy", app: input.app, env: "ci" }, async (ctx) => {
    const startedAt = new Date(Date.now() - 5000).toISOString();
    if (backend === "azure-devops") {
      await runAdoBuild(config, ctx, input.app, sha);
      await followAdoCiHandOff(config, ctx, input.app, startedAt);
      return { app: input.app, env: "ci", image: sha, url: `https://${instanceName(input.app, "ci")}.${BASE_DOMAIN}` };
    }
    const runId = await dispatchWorkflowAndGetRunId(octokit, owner, src, "build-push.yml", "main", { commit: sha });
    const url = `https://github.com/${owner}/${src}/actions/runs/${runId}`;
    ctx.run({ repo: src, workflow: "build-push.yml", runId, url });
    ctx.step(`building/deploying ${sha.slice(0, 7)} to ci (${url})`);
    const conclusion = await waitForWorkflowRun(octokit, owner, src, runId, { timeoutMs: 30 * 60_000 });
    if (conclusion !== "success") throw new Error(`Build and deploy of ${sha.slice(0, 7)} did not succeed (${conclusion}). See ${url}`);
    await followCiHandOff(config, ctx, input.app, startedAt);
    return { app: input.app, env: "ci", image: sha, url: `https://${instanceName(input.app, "ci")}.${BASE_DOMAIN}` };
  });
}

/** If a build handed ci to create-environment (resource change), waits for that run. */
async function followCiHandOff(config: Config, ctx: JobContext, app: string, since: string): Promise<void> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const { infra } = await appRepos(config, app);
  const { data } = await octokit.actions.listWorkflowRuns({
    owner, repo: infra, workflow_id: "create-environment.yml", created: `>=${since}`, per_page: 1,
  });
  const run = data.workflow_runs[0];
  if (!run) {
    ctx.step("deployed to ci (no resource change)");
    return;
  }
  ctx.run({ repo: infra, workflow: "create-environment.yml", runId: run.id, url: run.html_url });
  ctx.step(`ci's resources change; create-environment ci running (${run.html_url})`);
  const conclusion = await waitForWorkflowRun(octokit, owner, infra, run.id, { timeoutMs: 30 * 60_000 });
  if (conclusion !== "success") throw new Error(`create-environment ci did not succeed (${conclusion}). See ${run.html_url}`);
}
