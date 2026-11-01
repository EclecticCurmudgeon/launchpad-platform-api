import yaml from "js-yaml";
import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import {
  createRepoFromTemplate,
  putFileContents,
  setRepoSecret,
  setRepoVariable,
  waitForRepoReady,
} from "./github/templates.js";
import { ensureFederatedCredentialForRepo } from "./azure/federatedCredentials.js";
import { liveApplicationStatus, liveStatusAvailable } from "./argocd.js";
import { ensureEnvDispatch, listEnvironments, readDescriptor, runInfraWorkflow } from "./environments.js";
import { startJob, type Job } from "./jobs.js";
import { infraRepoName, instanceName, sourceRepoName, validateAppName } from "./naming.js";
import { log } from "./util/log.js";
import type { Descriptor, KnownResource, ScaffoldServiceInput } from "./types.js";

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
 */
export function scaffoldService(config: Config, input: ScaffoldServiceInput): Job {
  validateAppName(input.appName);
  const app = input.appName;

  return startJob({ kind: "scaffold_service", app, env: "ci" }, async (ctx) => {
    const descriptor: Descriptor = { app, resources: input.resources, port: input.port ?? 8080 };
    const octokit = createGithubClient(config);
    const owner = config.GITHUB_OWNER;
    const src = sourceRepoName(app);
    const infra = infraRepoName(app);

    // --- 1. Source repo ---
    ctx.step(`creating ${src} from ${config.SOURCE_TEMPLATE_REPO}`);
    const source = await createRepoFromTemplate(octokit, owner, config.SOURCE_TEMPLATE_REPO, src);
    await waitForRepoReady(octokit, owner, src, source.defaultBranch);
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

    // This commit fills in the real descriptor and, being a push to main,
    // starts the first build. Its SHA is the image tag ci deploys.
    const { commitSha: imageTag } = await putFileContents(
      octokit,
      owner,
      src,
      "descriptor.yaml",
      yaml.dump(descriptor, { noRefs: true }),
      `Bootstrap ${app}: set descriptor (${descriptor.resources.join(", ") || "no resources"})`,
      source.defaultBranch,
    );
    ctx.step(`descriptor committed; first build of ${src}:${imageTag} started`);

    // --- 2. Infra repo ---
    ctx.step(`creating ${infra} from ${config.INFRA_TEMPLATE_REPO}`);
    const infraRepo = await createRepoFromTemplate(octokit, owner, config.INFRA_TEMPLATE_REPO, infra);
    await waitForRepoReady(octokit, owner, infra, infraRepo.defaultBranch);
    for (const [name, value] of Object.entries({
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
    })) {
      await setRepoVariable(octokit, owner, infra, name, value);
    }
    await setRepoSecret(octokit, owner, infra, "MODULE_READER_PRIVATE_KEY", config.MODULE_READER_PRIVATE_KEY);
    await setRepoSecret(octokit, owner, infra, "GITOPS_WRITER_PRIVATE_KEY", config.GITOPS_WRITER_PRIVATE_KEY);
    await ensureFederatedCredentialForRepo(config, {
      ownerLogin: infraRepo.ownerLogin,
      ownerId: infraRepo.ownerId,
      repoName: infra,
      repoId: infraRepo.repoId,
      branch: infraRepo.defaultBranch,
    });

    // Lets a descriptor change in <app>-src update ci's resources by itself.
    if (await ensureEnvDispatch(config, app)) ctx.step("env-dispatcher access set up (descriptor changes update ci)");

    // --- 3. The ci environment ---
    await runInfraWorkflow(config, ctx, app, "create-environment.yml", {
      env: "ci",
      resources: descriptor.resources.join(","),
      port: String(descriptor.port),
      image_tag: imageTag,
      image_from: "",
    });

    return {
      appName: app,
      sourceRepoUrl: source.htmlUrl,
      infraRepoUrl: infraRepo.htmlUrl,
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
      message: `No environments found for "${appName}" in ${config.GITOPS_REPO}/manifests/${appName}/.`,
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

  return {
    appName,
    found: true as const,
    declaredResources,
    environments: withLive,
    liveStatusNote: live
      ? undefined
      : "No ArgoCD access (not in the cluster, ARGOCD_SERVER_URL/ARGOCD_AUTH_TOKEN unset): reporting declared (committed) state only, not live sync/health.",
  };
}

export type { KnownResource };
