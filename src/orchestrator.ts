import yaml from "js-yaml";
import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import {
  commitFiles,
  createRepoFromTemplate,
  getExistingRepo,
  getFileText,
  listDirectoryFiles,
  setRepoSecret,
  setRepoVariable,
  waitForRepoReady,
} from "./github/templates.js";
import { APP_NAME_PLACEHOLDER, choosePipelines, filledPipelineCallers, pipelineBackend, provisionPipelines, templateOnlyDeletions, templateWorkflows, waitForAdoBuildOfCommit } from "./appPipelines.js";
import { appRepos, chooseRepoLayout, isTemplateBornRepo, reposFor, singleRepoInfraFiles, type RepoLayout } from "./repoLayout.js";
import { adoEnabled } from "./azureDevOps/client.js";
import { ensureFederatedCredentialForRepo } from "./azure/federatedCredentials.js";
import { liveApplicationStatus, liveStatusAvailable } from "./argocd.js";
import { ensureCollaborators, ensureEnvDispatch, environmentInputs, listEnvironments, readDescriptor, runInfraWorkflow } from "./environments.js";
import { startJob, type Job } from "./jobs.js";
import { infraRepoName, instanceName, singleRepoName, sourceRepoName, validateAppName } from "./naming.js";
import { log } from "./util/log.js";
import { SECRET_NAME, type Descriptor, type KnownResource, type ScaffoldServiceInput } from "./types.js";

export { validateAppName };

/**
 * scaffold_service (Phase 3): creates and configures the app's two repos,
 * then dispatches `create-environment ci` in <app>-infra, which provisions
 * the ci environment's Azure resources and commits its deployment
 * (wf-create-environment.yml in launchpad-platform-infra). Returns a job at
 * once; the work continues in the background (get_job).
 *
 * The first image builds on its own: committing descriptor.yaml is a push
 * to <app>-src main, which runs wf-build-and-deploy. create-environment
 * waits for that exact image (the descriptor commit) to appear in ACR.
 *
 * With pipelines azure-devops (input.pipelines, default NEW_APP_PIPELINES;
 * evolution step A5, backlog 19) the app runs on
 * Azure DevOps instead: no GitHub credentials or repo secrets; the
 * pipelines, the ci environment and their authorizations are provisioned
 * (provision-pipelines) before the descriptor commit, so that push runs
 * <app>-build; the repos get the template's pipelines/*.yaml callers with
 * the app name filled in, and their GitHub workflows are removed (one
 * system per app, as in the cut-over). Both modes fill in the callers.
 */
export async function scaffoldService(config: Config, input: ScaffoldServiceInput): Promise<Job> {
  validateAppName(input.appName);
  const app = input.appName;
  const secrets = [...new Set(input.secrets ?? [])].sort();
  const badSecret = secrets.find((n) => !SECRET_NAME.test(n));
  if (badSecret) throw new Error(`"${badSecret}" isn't a valid secret name (lowercase letters, digits, hyphens; up to 63).`);
  if (secrets.length && !input.resources.includes("keyvault")) throw new Error("Named secrets need the keyvault resource; add keyvault too.");

  // Resume (Phase 8 item 8.6): a half-finished scaffold (repos made, ci not
  // created) is continued; a finished one is refused.
  const octokit0 = createGithubClient(config);
  const [splitSrc, splitInfra, singleRepo, envs] = await Promise.all([
    getExistingRepo(octokit0, config.GITHUB_OWNER, sourceRepoName(app)),
    getExistingRepo(octokit0, config.GITHUB_OWNER, infraRepoName(app)),
    getExistingRepo(octokit0, config.GITHUB_OWNER, singleRepoName(app)),
    listEnvironments(config, app),
  ]);
  // Repo layout (evolution Phase 2): the caller's choice, else the platform
  // default; a resumed scaffold keeps the layout its repos show. A repo
  // named <app> that didn't come from the source template is someone
  // else's, and blocks the single layout.
  const singleIsOurs = singleRepo ? await isTemplateBornRepo(config, app, APP_NAME_PLACEHOLDER) : false;
  const resumedLayout: RepoLayout | undefined = splitSrc || splitInfra ? "split" : singleIsOurs ? "single" : undefined;
  const layout = chooseRepoLayout({ requested: input.repoLayout, platformDefault: config.NEW_APP_REPO_LAYOUT, resumedOn: resumedLayout });
  if (layout === "single" && singleRepo && !singleIsOurs) {
    throw new Error(`A repo named ${singleRepoName(app)} already exists and isn't a Launchpad app; choose another app name or repoLayout split.`);
  }
  const repos = reposFor(app, layout);
  const single = layout === "single";
  const srcExists = single ? singleRepo : splitSrc;
  const infraExists = single ? singleRepo : splitInfra;
  if (srcExists && infraExists && envs.some((e) => e.env === "ci")) {
    throw new Error(`${app} is already scaffolded (repos and ci exist). Use update_service, deploy or create_environment; or decommission_service first.`);
  }

  // Azure DevOps scaffolds remove the repos' GitHub workflows, so a resumed
  // one whose repos have none left stays on Azure DevOps.
  const [srcWorkflows, infraWorkflows] = await Promise.all([
    srcExists ? listDirectoryFiles(octokit0, config.GITHUB_OWNER, repos.src, ".github/workflows") : null,
    infraExists && !single ? listDirectoryFiles(octokit0, config.GITHUB_OWNER, repos.infra, ".github/workflows") : null,
  ]);
  const resumedOnAdo = [srcWorkflows, infraWorkflows].some((w) => w !== null && w.length === 0);
  const pipelines = choosePipelines({
    requested: input.pipelines,
    platformDefault: config.NEW_APP_PIPELINES,
    adoEnabled: adoEnabled(config),
    resumedOn: resumedOnAdo ? "azure-devops" : undefined,
  });
  const ado = pipelines === "azure-devops";
  // Single layout: the infra template's files, placed for one repo.
  const singleInfra = single ? await singleRepoInfraFiles(config, app, { includeGithubWorkflows: !ado, placeholder: APP_NAME_PLACEHOLDER }) : {};
  // GitHub mode: the templates' workflows at TEMPLATE_REF too (a repo made
  // from a template starts with its main branch's).
  const [srcCallers, infraCallers, srcWorkflowFiles, infraWorkflowFiles] = await Promise.all([
    filledPipelineCallers(config, config.SOURCE_TEMPLATE_REPO, app),
    filledPipelineCallers(config, config.INFRA_TEMPLATE_REPO, app),
    ado ? {} : templateWorkflows(config, config.SOURCE_TEMPLATE_REPO),
    ado || single ? {} : templateWorkflows(config, config.INFRA_TEMPLATE_REPO),
  ]);
  if (ado && (!srcCallers["pipelines/build.yaml"] || !infraCallers["pipelines/create-environment.yaml"])) {
    throw new Error(
      `Azure DevOps pipelines were chosen, but the templates have no pipelines/*.yaml at "${config.TEMPLATE_REF}" ` +
        `(${config.SOURCE_TEMPLATE_REPO}, ${config.INFRA_TEMPLATE_REPO}); set TEMPLATE_REF to a ref that has them.`,
    );
  }

  return startJob({ kind: "scaffold_service", app, env: "ci" }, async (ctx) => {
    const descriptor: Descriptor = {
      app,
      resources: input.resources,
      port: input.port ?? 8080,
      ...(secrets.length ? { secrets } : {}),
    };
    const octokit = createGithubClient(config);
    const owner = config.GITHUB_OWNER;
    const { src, infra } = repos;
    if (srcExists || infraExists) ctx.step(`resuming an earlier scaffold of ${app}: reusing what exists`);
    ctx.step(`pipelines: ${ado ? "Azure DevOps" : "GitHub Actions"}${input.pipelines ? "" : resumedOnAdo ? " (as the earlier scaffold)" : " (platform default)"}`);
    ctx.step(`repo layout: ${single ? `single (${src}, infrastructure/)` : `split (${src}, ${infra})`}${input.repoLayout ? "" : resumedLayout ? " (as the earlier scaffold)" : " (platform default)"}`);

    // --- 1. Source repo ---
    let source = srcExists;
    if (source) {
      ctx.step(`${src} exists; re-applying its settings`);
    } else {
      ctx.step(`creating ${src} from ${config.SOURCE_TEMPLATE_REPO}`);
      source = await createRepoFromTemplate(octokit, owner, config.SOURCE_TEMPLATE_REPO, src);
      await waitForRepoReady(octokit, owner, src, source.defaultBranch);
    }
    if (!ado) {
      // Before anything triggers the repo's workflow: its first Azure login
      // needs this credential (and ensureFederatedCredentialForRepo waits for
      // it to propagate).
      await ensureFederatedCredentialForRepo(config, {
        ownerLogin: source.ownerLogin,
        ownerId: source.ownerId,
        repoName: src,
        repoId: source.repoId,
        branch: source.defaultBranch,
      });
      for (const [name, value] of Object.entries({
        APP_NAME: app,
        ACR_NAME: config.ACR_NAME,
        AZURE_CLIENT_ID: config.APP_AZURE_CLIENT_ID,
        AZURE_TENANT_ID: config.AZURE_TENANT_ID,
        AZURE_SUBSCRIPTION_ID: config.AZURE_SUBSCRIPTION_ID,
        GITOPS_WRITER_APP_ID: config.GITOPS_WRITER_APP_ID,
      })) {
        await setRepoVariable(octokit, owner, src, name, value);
      }
      await setRepoSecret(octokit, owner, src, "GITOPS_WRITER_PRIVATE_KEY", config.GITOPS_WRITER_PRIVATE_KEY);
    }

    // This commit fills in the real descriptor (and the build caller) and,
    // being a push to main, starts the first build. Its SHA is the image tag
    // ci deploys. On a resume with the same content, main's head is that
    // commit already.
    const commitSource = async (): Promise<string> => {
      // Single layout on GitHub: the infra files arrive with the descriptor,
      // once the repo's settings exist (on Azure DevOps they came earlier).
      const srcChanges: Record<string, string | null> = {
        "descriptor.yaml": yaml.dump(descriptor, { noRefs: true }),
        ...srcCallers,
        ...srcWorkflowFiles,
        ...(single && !ado ? singleInfra : {}),
        ...templateOnlyDeletions(),
      };
      if (ado) for (const f of await listDirectoryFiles(octokit, owner, src, ".github/workflows")) srcChanges[f.path] = null;
      const committed = await commitFiles(
        octokit, owner, src, srcChanges,
        `Bootstrap ${app}: set descriptor (${descriptor.resources.join(", ") || "no resources"})`,
        source!.defaultBranch,
      );
      if (committed) {
        ctx.step(`descriptor committed; first build of ${src}:${committed.commitSha} started`);
        return committed.commitSha;
      }
      const head = (await octokit.repos.getBranch({ owner, repo: src, branch: source!.defaultBranch })).data.commit.sha;
      ctx.step(`descriptor already committed; ci will use ${src}:${head}`);
      return head;
    };
    // GitHub: start the first build now, while the infra repo is set up.
    let imageTag = ado ? "" : await commitSource();

    // --- 2. Infra repo ---
    // (single layout: the same repo; the infrastructure is its infrastructure/ folder)
    let infraRepo = single ? source! : infraExists;
    if (!infraRepo) {
      ctx.step(`creating ${infra} from ${config.INFRA_TEMPLATE_REPO}`);
      infraRepo = await createRepoFromTemplate(octokit, owner, config.INFRA_TEMPLATE_REPO, infra);
      await waitForRepoReady(octokit, owner, infra, infraRepo.defaultBranch);
    } else if (!single) {
      ctx.step(`${infra} exists; re-applying its settings`);
    }
    // On Azure DevOps only APP_LOCATION is read (platform-api passes it
    // to a new environment's create-environment); the rest is in the
    // launchpad-platform variable groups.
    if (ado) {
      if (input.location) await setRepoVariable(octokit, owner, infra, "APP_LOCATION", input.location);
    } else for (const [name, value] of Object.entries({
      APP_NAME: app,
      ACR_NAME: config.ACR_NAME,
      AZURE_CLIENT_ID: config.APP_AZURE_CLIENT_ID,
      AZURE_TENANT_ID: config.AZURE_TENANT_ID,
      AZURE_SUBSCRIPTION_ID: config.AZURE_SUBSCRIPTION_ID,
      AKS_OIDC_ISSUER_URL: config.AKS_OIDC_ISSUER_URL,
      TF_STATE_RG: config.TF_STATE_RG,
      TF_STATE_SA: config.TF_STATE_SA,
      TF_STATE_CONTAINER: config.TF_STATE_CONTAINER,
      MODULE_READER_APP_ID: config.MODULE_READER_APP_ID,
      GITOPS_WRITER_APP_ID: config.GITOPS_WRITER_APP_ID,
      // The app's default region for every environment (Phase 8 item 8.4).
      ...(input.location ? { APP_LOCATION: input.location } : {}),
    })) {
      await setRepoVariable(octokit, owner, infra, name, value);
    }
    // The callers (and, on Azure DevOps, no GitHub workflows) in one commit
    // per repo. On Azure DevOps this must come before the pipelines are
    // defined: Azure DevOps creates the environments a pipeline's YAML names
    // when the pipeline is defined, and the templates' placeholder YAML made
    // replace-me-app-name-ci (ledger 74). Nothing runs on these pushes:
    // <app>-build doesn't exist yet, and the GitHub workflows are gone.
    const infraChanges: Record<string, string | null> = { ...infraCallers, ...infraWorkflowFiles, ...templateOnlyDeletions() };
    if (ado) for (const f of await listDirectoryFiles(octokit, owner, infra, ".github/workflows")) infraChanges[f.path] = null;
    if (!single && await commitFiles(octokit, owner, infra, infraChanges, `Bootstrap ${app}: pipeline callers${ado ? " (runs on Azure DevOps)" : ""}`, infraRepo.defaultBranch)) {
      ctx.step(`${infra}: pipeline callers committed${ado ? ", GitHub workflows removed" : ""}`);
    }
    if (ado) {
      // Single layout: the infrastructure/ folder and every caller come in
      // this same commit, before the pipelines are defined (ledger 74).
      const srcPre: Record<string, string | null> = { ...srcCallers, ...singleInfra, ...templateOnlyDeletions() };
      for (const f of await listDirectoryFiles(octokit, owner, src, ".github/workflows")) srcPre[f.path] = null;
      const what = single ? "infrastructure/ and pipeline callers" : "pipeline caller";
      if (await commitFiles(octokit, owner, src, srcPre, `Bootstrap ${app}: ${what} (runs on Azure DevOps)`, source!.defaultBranch)) {
        ctx.step(`${src}: ${what} committed, GitHub workflows removed`);
      }
    }
    if (!ado) {
      await setRepoSecret(octokit, owner, infra, "MODULE_READER_PRIVATE_KEY", config.MODULE_READER_PRIVATE_KEY);
      await setRepoSecret(octokit, owner, infra, "GITOPS_WRITER_PRIVATE_KEY", config.GITOPS_WRITER_PRIVATE_KEY);
      // (single layout: the same repo, whose credential exists already)
      if (!single) await ensureFederatedCredentialForRepo(config, {
        ownerLogin: infraRepo.ownerLogin,
        ownerId: infraRepo.ownerId,
        repoName: infra,
        repoId: infraRepo.repoId,
        branch: infraRepo.defaultBranch,
      });
      // Lets a descriptor change in <app>-src update ci's resources by itself.
      if (await ensureEnvDispatch(config, app)) ctx.step("env-dispatcher access set up (descriptor changes update ci)");
    } else {
      await ensureCollaborators(config, app);
      // Pipelines, the ci environment and authorizations exist before the
      // first push, so that push runs <app>-build.
      await provisionPipelines(config, ctx, app, { addEnv: "ci", repoLayout: layout });
    }

    // On Azure DevOps the first push comes only now, once <app>-build exists.
    // Then wait for that build: on the free tier one job runs at a time, and
    // a create-environment queued alongside could take the agent and wait for
    // an image that can't be built until it finishes (ledger 73).
    if (ado) {
      imageTag = await commitSource();
      let built: string | undefined;
      try {
        built = await waitForAdoBuildOfCommit(config, ctx, app, imageTag);
      } catch (err) {
        // No run for this commit (e.g. a resume long after): create-environment
        // still waits for the image itself.
        ctx.step(`couldn't follow the first build (${(err as Error).message}); continuing`);
      }
      if (built && built !== "success") {
        throw new Error(`The first build of ${src}:${imageTag.slice(0, 7)} did not succeed (${built}); fix it, then run scaffold_service again to resume.`);
      }
    }

    // --- 3. The ci environment ---
    await runInfraWorkflow(config, ctx, app, "create-environment.yml", environmentInputs(descriptor, {
      env: "ci",
      image_tag: imageTag,
      image_from: "",
      ...(ado && input.location ? { location: input.location } : {}),
    }), undefined, ado ? "azure-devops" : "github");

    return {
      appName: app,
      repoLayout: layout,
      sourceRepoUrl: source.htmlUrl,
      infraRepoUrl: single ? `${infraRepo.htmlUrl}/tree/${infraRepo.defaultBranch}/infrastructure` : infraRepo.htmlUrl,
      imageTag,
      environments: { ci: `https://${instanceName(app, "ci")}.launchpad.grot.io` },
      resourcesProvisioned: descriptor.resources,
      summary:
        `Bootstrapped ${app}: source and infra repos created, image ${imageTag} built, ` +
        `ci environment provisioned (${descriptor.resources.join(" + ") || "no Azure resources"}) and deployed. ` +
        `Every push to ${src} main now redeploys ci; use create_environment and promote for more.`,
    };
  });
}

/** What's declared in launchpad-gitops for each of the app's environments,
 *  plus live ArgoCD sync/health per environment when available. */
export async function getServiceStatus(config: Config, appName: string) {
  validateAppName(appName);
  const environments = await listEnvironments(config, appName);
  if (environments.length === 0) {
    return {
      appName,
      found: false as const,
      message: `No environments found for "${appName}" in ${config.GITOPS_REPO} (applications/${appName}/ or manifests/${appName}/).`,
    };
  }

  const live = liveStatusAvailable(config);
  const withLive = await Promise.all(
    environments.map(async (e) => {
      if (!live) return e;
      const status = await liveApplicationStatus(config, instanceName(appName, e.env)).catch((err) => {
        log.warn("failed to read live ArgoCD status", { appName, env: e.env, error: String(err) });
        return null;
      });
      return { ...e, live: status && { syncStatus: status.syncStatus, healthStatus: status.healthStatus } };
    }),
  );

  // The app's declared resource types (descriptor.yaml on <app>-src main),
  // what "change resources" starts from; environments show what they have.
  const declaredResources = await readDescriptor(config, appName).then(
    (d) => d.resources,
    () => undefined,
  );

  // Which system runs the app's pipelines (backlog 19), and its repos (Phase 2).
  const pipelines = await pipelineBackend(config, appName).catch((err) => {
    log.warn("failed to work out the app's pipelines", { appName, error: String(err) });
    return undefined;
  });
  const repos = await appRepos(config, appName).catch(() => undefined);

  return {
    appName,
    found: true as const,
    pipelines,
    repoLayout: repos?.layout,
    repos: repos && (repos.layout === "single" ? [repos.src] : [repos.src, repos.infra]),
    declaredResources,
    environments: withLive,
    liveStatusNote: live
      ? undefined
      : "No ArgoCD access (not in the cluster, ARGOCD_SERVER_URL/ARGOCD_AUTH_TOKEN unset): reporting declared (committed) state only, not live sync/health.",
  };
}

export type { KnownResource };
