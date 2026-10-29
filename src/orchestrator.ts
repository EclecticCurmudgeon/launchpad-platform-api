import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import {
  createRepoFromTemplate,
  dispatchWorkflowAndGetRunId,
  downloadJsonArtifact,
  putFileContents,
  setRepoSecret,
  setRepoVariable,
  waitForRepoReady,
  waitForWorkflowRun,
} from "./github/templates.js";
import { buildChartValues, buildInstanceMetadata, infraRepoName, sourceRepoName } from "./gitops/renderer.js";
import { commitInstanceToGitops } from "./gitops/commit.js";
import { ensureFederatedCredentialForRepo } from "./azure/federatedCredentials.js";
import { log } from "./util/log.js";
import type {
  Descriptor,
  KnownResource,
  ScaffoldServiceInput,
  ScaffoldServiceResult,
  TerraformOutputs,
} from "./types.js";
import yaml from "js-yaml";

const APP_NAME_RE = /^[a-z][a-z0-9-]*$/;

export function validateAppName(appName: string): void {
  if (!APP_NAME_RE.test(appName)) {
    throw new Error(
      `Invalid app name "${appName}": must be lowercase, start with a letter, and contain only letters, digits, and hyphens.`,
    );
  }
}

/**
 * The end-to-end bootstrap flow described across the plan's component map
 * and build order, points 1 through 6, as one orchestrated pass instead of
 * three uncoordinated teams: generate both repos from their templates,
 * configure them, build the image, provision the app's declared Azure
 * resources, render the chart values, and wire the result into
 * launchpad-gitops.
 */
export async function scaffoldService(
  config: Config,
  input: ScaffoldServiceInput,
): Promise<ScaffoldServiceResult> {
  validateAppName(input.appName);
  const descriptor: Descriptor = {
    app: input.appName,
    resources: input.resources,
    port: input.port ?? 8080,
  };

  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const sourceRepo = sourceRepoName(input.appName);
  const infraRepo = infraRepoName(input.appName);

  // --- 1. Source repo: generate from template, write real descriptor.yaml ---
  log.info("scaffold_service: creating source repo", { appName: input.appName, sourceRepo });
  const source = await createRepoFromTemplate(octokit, owner, config.SOURCE_TEMPLATE_REPO, sourceRepo);
  await waitForRepoReady(octokit, owner, sourceRepo, source.defaultBranch);

  // Must happen before anything below triggers this repo's own workflow —
  // build-push.yml's very first OIDC login attempt needs this credential
  // to already exist. See azure/federatedCredentials.ts for why this can't
  // be a single one-time credential set up ahead of time instead.
  await ensureFederatedCredentialForRepo(config, {
    ownerLogin: source.ownerLogin,
    ownerId: source.ownerId,
    repoName: sourceRepo,
    repoId: source.repoId,
    branch: source.defaultBranch,
  });

  await setRepoVariable(octokit, owner, sourceRepo, "ACR_NAME", config.ACR_NAME);
  await setRepoVariable(octokit, owner, sourceRepo, "AZURE_CLIENT_ID", config.APP_AZURE_CLIENT_ID);
  await setRepoVariable(octokit, owner, sourceRepo, "AZURE_TENANT_ID", config.AZURE_TENANT_ID);
  await setRepoVariable(octokit, owner, sourceRepo, "AZURE_SUBSCRIPTION_ID", config.AZURE_SUBSCRIPTION_ID);

  // This commit both fills in the real descriptor and, being a real push
  // to main, is what triggers the source repo's build-push.yml.
  const descriptorYaml = yaml.dump(descriptor, { noRefs: true });
  const { commitSha: imageTag } = await putFileContents(
    octokit,
    owner,
    sourceRepo,
    "descriptor.yaml",
    descriptorYaml,
    `Bootstrap ${input.appName}: set descriptor (${descriptor.resources.join(", ") || "no resources"})`,
    source.defaultBranch,
  );

  // --- 2. Wait for the image build the descriptor commit just triggered ---
  log.info("scaffold_service: waiting for image build", { sourceRepo, imageTag });
  const buildRunId = await waitForRunMatchingCommit(
    octokit,
    owner,
    sourceRepo,
    "build-push.yml",
    imageTag,
  );
  const buildConclusion = await waitForWorkflowRun(octokit, owner, sourceRepo, buildRunId, {
    timeoutMs: 10 * 60_000,
  });
  if (buildConclusion !== "success") {
    throw new Error(
      `Image build for ${input.appName} did not succeed (conclusion: ${buildConclusion}). See run ${buildRunId} in ${owner}/${sourceRepo}.`,
    );
  }

  // --- 3. Infra repo: generate from template, configure, apply ---
  log.info("scaffold_service: creating infra repo", { appName: input.appName, infraRepo });
  const infra = await createRepoFromTemplate(octokit, owner, config.INFRA_TEMPLATE_REPO, infraRepo);
  await waitForRepoReady(octokit, owner, infraRepo, infra.defaultBranch);

  // Lets this repo's own plan-apply.yml git-clone the shared storage/
  // keyvault modules out of launchpad-platform-infra — a different,
  // private repo the ambient per-run GITHUB_TOKEN can't reach. The workflow
  // mints a short-lived token from the launchpad-module-reader GitHub App
  // with these. Must exist before dispatchWorkflowAndGetRunId triggers
  // terraform init below.
  await setRepoVariable(octokit, owner, infraRepo, "MODULE_READER_APP_ID", config.MODULE_READER_APP_ID);
  await setRepoSecret(octokit, owner, infraRepo, "MODULE_READER_PRIVATE_KEY", config.MODULE_READER_PRIVATE_KEY);

  // Same reasoning as the source repo above — plan-apply.yml's OIDC login
  // needs this credential to exist before dispatchWorkflowAndGetRunId runs.
  await ensureFederatedCredentialForRepo(config, {
    ownerLogin: infra.ownerLogin,
    ownerId: infra.ownerId,
    repoName: infraRepo,
    repoId: infra.repoId,
    branch: infra.defaultBranch,
  });

  await setRepoVariable(octokit, owner, infraRepo, "AZURE_CLIENT_ID", config.APP_AZURE_CLIENT_ID);
  await setRepoVariable(octokit, owner, infraRepo, "AZURE_TENANT_ID", config.AZURE_TENANT_ID);
  await setRepoVariable(octokit, owner, infraRepo, "AZURE_SUBSCRIPTION_ID", config.AZURE_SUBSCRIPTION_ID);
  await setRepoVariable(octokit, owner, infraRepo, "TF_STATE_RG", config.TF_STATE_RG);
  await setRepoVariable(octokit, owner, infraRepo, "TF_STATE_SA", config.TF_STATE_SA);
  await setRepoVariable(octokit, owner, infraRepo, "TF_STATE_CONTAINER", config.TF_STATE_CONTAINER);

  log.info("scaffold_service: dispatching terraform apply", { infraRepo });
  const applyRunId = await dispatchWorkflowAndGetRunId(
    octokit,
    owner,
    infraRepo,
    "plan-apply.yml",
    infra.defaultBranch,
    {
      app_name: input.appName,
      enabled_resources: descriptor.resources.join(","),
      aks_oidc_issuer_url: config.AKS_OIDC_ISSUER_URL,
      location: "eastus",
      apply: "true",
    },
  );
  const applyConclusion = await waitForWorkflowRun(octokit, owner, infraRepo, applyRunId, {
    timeoutMs: 15 * 60_000,
  });
  if (applyConclusion !== "success") {
    throw new Error(
      `Terraform apply for ${input.appName} did not succeed (conclusion: ${applyConclusion}). See run ${applyRunId} in ${owner}/${infraRepo}.`,
    );
  }

  // --- 4. Pull Terraform outputs back out of the completed run ---
  const tfOutputsRaw = await downloadJsonArtifact<
    Record<string, { value: unknown }>
  >(octokit, owner, infraRepo, applyRunId, "tf-outputs");
  const tfOutputs = flattenTerraformOutputs(tfOutputsRaw);

  // --- 5. Render chart values + instance metadata, commit to GitOps repo ---
  log.info("scaffold_service: rendering values and committing to gitops", { appName: input.appName });
  const values = buildChartValues(
    descriptor,
    tfOutputs,
    imageTag,
    config.ACR_LOGIN_SERVER,
    config.AZURE_TENANT_ID,
  );
  const instance = buildInstanceMetadata(descriptor, tfOutputs.namespace);
  const { commitUrl } = await commitInstanceToGitops(octokit, config, input.appName, values, instance);

  const result: ScaffoldServiceResult = {
    appName: input.appName,
    sourceRepoUrl: source.htmlUrl,
    infraRepoUrl: infra.htmlUrl,
    imageTag,
    namespace: tfOutputs.namespace,
    resourcesProvisioned: descriptor.resources,
    gitopsCommitUrl: commitUrl,
    summary:
      `Bootstrapped ${input.appName}: source and infra repos created, image built (${imageTag}), ` +
      `${descriptor.resources.length ? descriptor.resources.join(" + ") : "no"} Azure resource(s) provisioned, ` +
      `and deployment manifests committed to launchpad-gitops. ArgoCD's ApplicationSet will deploy it on its next reconcile.`,
  };

  log.info("scaffold_service: complete", result as unknown as Record<string, unknown>);
  return result;
}

/** launchpad-app-infra-template's terraform output -json produces
 *  { "name": { "value": ... }, ... } — flatten to a plain object matching
 *  the TerraformOutputs interface. */
function flattenTerraformOutputs(
  raw: Record<string, { value: unknown }>,
): TerraformOutputs {
  const get = (key: string): unknown => raw[key]?.value ?? null;
  return {
    resource_group_name: String(get("resource_group_name") ?? ""),
    namespace: String(get("namespace") ?? ""),
    identity_client_id: String(get("identity_client_id") ?? ""),
    identity_principal_id: String(get("identity_principal_id") ?? ""),
    storage_account_name: (get("storage_account_name") as string | null) ?? null,
    storage_primary_blob_endpoint: (get("storage_primary_blob_endpoint") as string | null) ?? null,
    keyvault_name: (get("keyvault_name") as string | null) ?? null,
    keyvault_uri: (get("keyvault_uri") as string | null) ?? null,
  };
}

async function waitForRunMatchingCommit(
  octokit: ReturnType<typeof createGithubClient>,
  owner: string,
  repo: string,
  workflowFile: string,
  headSha: string,
): Promise<number> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const { data } = await octokit.actions.listWorkflowRuns({
        owner,
        repo,
        workflow_id: workflowFile,
        head_sha: headSha,
        per_page: 5,
      });
      if (data.workflow_runs[0]) return data.workflow_runs[0].id;
    } catch (err: any) {
      // Same Actions-indexing lag as dispatchWorkflowAndGetRunId (see
      // templates.ts) — a 404 here right after repo creation just means
      // "not recognized yet," not "will never exist." Keep polling.
      if (err?.status !== 404) throw err;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(
    `Timed out waiting for ${workflowFile} to start for commit ${headSha} in ${owner}/${repo}.`,
  );
}

/** Only what get_service_status needs to read; separate from the write
 *  path above so it stays a cheap, side-effect-free lookup. */
export async function getServiceStatus(config: Config, appName: string) {
  validateAppName(appName);
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;

  const [instanceRes, valuesRes] = await Promise.allSettled([
    octokit.repos.getContent({
      owner,
      repo: config.GITOPS_REPO,
      path: `manifests/${appName}/instance.yaml`,
    }),
    octokit.repos.getContent({
      owner,
      repo: config.GITOPS_REPO,
      path: `manifests/${appName}/values.yaml`,
    }),
  ]);

  if (instanceRes.status === "rejected" || valuesRes.status === "rejected") {
    return {
      appName,
      found: false as const,
      message: `No instance metadata found for "${appName}" in ${config.GITOPS_REPO} — it may not have been bootstrapped yet.`,
    };
  }

  const instanceContent = decodeContent(instanceRes.value.data);
  const valuesContent = decodeContent(valuesRes.value.data);
  const instance = yaml.load(instanceContent) as Record<string, unknown>;
  const values = yaml.load(valuesContent) as Record<string, unknown>;

  let liveStatus: { syncStatus: string; healthStatus: string } | null = null;
  if (config.argocd) {
    liveStatus = await fetchArgoCdStatus(config.argocd, appName).catch((err) => {
      log.warn("failed to fetch live ArgoCD status, returning desired state only", {
        appName,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
  }

  return {
    appName,
    found: true as const,
    desiredState: { instance, values },
    liveStatus,
    liveStatusNote: config.argocd
      ? undefined
      : "ARGOCD_SERVER_URL/ARGOCD_AUTH_TOKEN not configured — reporting desired (committed) state only, not live sync/health status.",
  };
}

function decodeContent(data: unknown): string {
  const d = data as { content?: string; encoding?: string };
  if (!d.content) throw new Error("Expected file content, got a directory listing");
  return Buffer.from(d.content, (d.encoding as BufferEncoding) ?? "base64").toString("utf-8");
}

async function fetchArgoCdStatus(
  argocd: { serverUrl: string; authToken: string },
  appName: string,
): Promise<{ syncStatus: string; healthStatus: string }> {
  const res = await fetch(`${argocd.serverUrl}/api/v1/applications/${appName}`, {
    headers: { Authorization: `Bearer ${argocd.authToken}` },
  });
  if (!res.ok) {
    throw new Error(`ArgoCD API returned ${res.status} for application ${appName}`);
  }
  const data = (await res.json()) as {
    status?: { sync?: { status?: string }; health?: { status?: string } };
  };
  return {
    syncStatus: data.status?.sync?.status ?? "Unknown",
    healthStatus: data.status?.health?.status ?? "Unknown",
  };
}

export type { KnownResource };
