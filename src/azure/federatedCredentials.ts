import { ClientSecretCredential, WorkloadIdentityCredential, type TokenCredential } from "@azure/identity";
import type { Config } from "../config.js";
import { log } from "../util/log.js";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const AZURE_AD_TOKEN_EXCHANGE_AUDIENCE = "api://AzureADTokenExchange";

let cachedCredential: TokenCredential | undefined;

// In AKS: workload identity (the pod's ServiceAccount is federated to the
// orchestrator app; cluster/platform-api.tf), so no secret exists. Outside
// AKS (local dev): the orchestrator's client secret from .env or Key Vault.
/** The orchestrator identity (also used for Azure DevOps, src/azureDevOps). */
export function getGraphCredential(config: Config): TokenCredential {
  if (!cachedCredential) {
    cachedCredential = config.AZURE_FEDERATED_TOKEN_FILE
      ? new WorkloadIdentityCredential({
          tenantId: config.AZURE_TENANT_ID,
          clientId: config.ORCHESTRATOR_AZURE_CLIENT_ID,
          tokenFilePath: config.AZURE_FEDERATED_TOKEN_FILE,
        })
      : new ClientSecretCredential(
          config.AZURE_TENANT_ID,
          config.ORCHESTRATOR_AZURE_CLIENT_ID,
          config.ORCHESTRATOR_AZURE_CLIENT_SECRET as string,
        );
  }
  return cachedCredential;
}

async function graphRequest<T>(
  config: Config,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const credential = getGraphCredential(config);
  const token = await credential.getToken("https://graph.microsoft.com/.default");
  if (!token) {
    throw new Error(
      "Failed to acquire a Microsoft Graph access token for the orchestrator identity " +
        "(ORCHESTRATOR_AZURE_CLIENT_ID/ORCHESTRATOR_AZURE_CLIENT_SECRET) — check the secret " +
        "hasn't expired and Application.ReadWrite.OwnedBy has been granted admin consent.",
    );
  }

  // Back-to-back writes to the same application object (e.g. deleting its
  // two federated credentials one after another) can get a 409
  // Directory_ConcurrencyViolation, which Graph documents as "wait briefly
  // and retry"; 429/503 are its throttling responses. Seen live on the
  // second of two consecutive deletes.
  let res: Response;
  for (let attempt = 1; ; attempt++) {
    res = await fetch(`${GRAPH_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token.token}`,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const transient =
      res.status === 429 ||
      res.status === 503 ||
      (res.status === 409 && (await res.clone().text()).includes("Directory_ConcurrencyViolation"));
    if (!transient || attempt === 5) break;
    log.info("Microsoft Graph transient error, retrying", { method, path, status: res.status, attempt });
    await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Microsoft Graph ${method} ${path} returned ${res.status}: ${text}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

interface FederatedCredentialListResponse {
  value: Array<{ id: string; name: string; issuer: string; subject: string; audiences: string[] }>;
}

/**
 * Ensures the shared "generated app workflow" Entra app registration
 * (APP_WORKFLOWS_OBJECT_ID) trusts OIDC tokens from this specific repo's
 * GitHub Actions workflows on `branch`. Idempotent — safe to call on every
 * scaffold_service invocation, including retries against an app that was
 * already bootstrapped once.
 *
 * The subject format below assumes this GitHub account/org presents
 * ID-based OIDC subjects (`owner-login@owner-id/repo-name@repo-id`), not
 * the plain `owner/repo` form — see launchpad-platform-infra's
 * docs/cluster.md ("Gotcha: GitHub may present an ID-based subject") for
 * why, and note that a wildcard subject (`owner/*`) is NOT an option:
 * Entra federated credentials require an exact match against the token's
 * `sub` claim, which is exactly why this has to run per-repo, per-repo,
 * right after each repo is created — not once, ahead of time, for "any
 * future repo." `ownerId`/`repoId` come straight off the repo-creation
 * response (see createRepoFromTemplate) so this needs no extra GitHub API
 * call to determine them.
 */
export async function ensureFederatedCredentialForRepo(
  config: Config,
  params: {
    ownerLogin: string;
    ownerId: number;
    repoName: string;
    repoId: number;
    branch: string;
  },
): Promise<void> {
  const { ownerLogin, ownerId, repoName, repoId, branch } = params;
  const name = federatedCredentialName(ownerLogin, repoName);
  const subject = `repo:${ownerLogin}@${ownerId}/${repoName}@${repoId}:ref:refs/heads/${branch}`;

  const existing = await graphRequest<FederatedCredentialListResponse>(
    config,
    "GET",
    `/applications/${config.APP_WORKFLOWS_OBJECT_ID}/federatedIdentityCredentials`,
  );

  const match = existing.value.find((c) => c.name === name);
  const payload = { name, issuer: GITHUB_OIDC_ISSUER, subject, audiences: [AZURE_AD_TOKEN_EXCHANGE_AUDIENCE] };

  if (match) {
    if (match.subject === subject && match.issuer === GITHUB_OIDC_ISSUER) {
      log.info("federated credential already up to date", { repoName, name });
      return;
    }
    // Subject changed (e.g. the repo was deleted and recreated, getting a
    // new numeric ID) — update in place rather than accumulate stale
    // credentials with a repeated name.
    await graphRequest(
      config,
      "PATCH",
      `/applications/${config.APP_WORKFLOWS_OBJECT_ID}/federatedIdentityCredentials/${match.id}`,
      payload,
    );
    log.info("federated credential updated", { repoName, name, subject });
    await waitForPropagation(repoName);
    return;
  }

  await graphRequest(
    config,
    "POST",
    `/applications/${config.APP_WORKFLOWS_OBJECT_ID}/federatedIdentityCredentials`,
    payload,
  );
  log.info("federated credential created", { repoName, name, subject });
  await waitForPropagation(repoName);
}

// Entra accepts a new or changed federated credential immediately, but a
// token exchange against it can still fail with AADSTS700213 for a while
// afterwards. Every caller triggers that repo's workflow (and so its first
// OIDC login) within seconds, so without this wait the first build/apply
// races propagation. Seen live: credential created, build login failed 15 s
// later with the exact matching subject. Same idea as the time_sleep after
// RBAC grants in the Terraform.
const PROPAGATION_WAIT_MS = 60_000;

async function waitForPropagation(repoName: string): Promise<void> {
  log.info("waiting for federated credential to propagate", { repoName, ms: PROPAGATION_WAIT_MS });
  await new Promise((resolve) => setTimeout(resolve, PROPAGATION_WAIT_MS));
}

/** The credential name ensureFederatedCredentialForRepo uses for a repo. */
export function federatedCredentialName(ownerLogin: string, repoName: string): string {
  return sanitizeCredentialName(`gh-${ownerLogin}-${repoName}`);
}

/** Whether the credential ensureFederatedCredentialForRepo would create for this repo exists. */
export async function federatedCredentialExists(
  config: Config,
  ownerLogin: string,
  repoName: string,
): Promise<boolean> {
  return (await findCredential(config, federatedCredentialName(ownerLogin, repoName))) !== undefined;
}

/**
 * Removes the credential ensureFederatedCredentialForRepo created for this
 * repo (matched by its deterministic name only, so credentials made any
 * other way are never touched). Returns false if it was already gone.
 */
export async function deleteFederatedCredentialForRepo(
  config: Config,
  ownerLogin: string,
  repoName: string,
): Promise<boolean> {
  const name = federatedCredentialName(ownerLogin, repoName);
  const match = await findCredential(config, name);
  if (!match) return false;
  await graphRequest(
    config,
    "DELETE",
    `/applications/${config.APP_WORKFLOWS_OBJECT_ID}/federatedIdentityCredentials/${match.id}`,
  );
  log.info("federated credential deleted", { repoName, name });
  return true;
}

async function findCredential(config: Config, name: string) {
  const existing = await graphRequest<FederatedCredentialListResponse>(
    config,
    "GET",
    `/applications/${config.APP_WORKFLOWS_OBJECT_ID}/federatedIdentityCredentials`,
  );
  return existing.value.find((c) => c.name === name);
}

function sanitizeCredentialName(raw: string): string {
  // Graph federated credential names: letters, numbers, hyphens, underscores.
  return raw.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 120);
}
