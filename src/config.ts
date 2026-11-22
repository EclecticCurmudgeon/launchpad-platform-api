import { z } from "zod";
import { hydrateSecretsFromKeyVault } from "./azure/keyVaultSecrets.js";

// Fails fast, with a clear message, if the environment isn't set up
// correctly — better than a confusing runtime error three calls deep into
// a scaffold_service invocation.
export const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),

  // Set to pull ORCHESTRATOR_AZURE_CLIENT_ID/SECRET, GITHUB_TOKEN,
  // MODULE_READER_APP_ID/MODULE_READER_PRIVATE_KEY and ARGOCD_AUTH_TOKEN from Key Vault
  // automatically instead of requiring them in .env — see
  // resolveConfig() below and launchpad-platform-infra/docs/secrets.md.
  // Any of those still set directly in the environment take precedence.
  AZURE_KEY_VAULT_URI: z.string().url().optional().or(z.literal("")),

  GITHUB_TOKEN: z.string().min(1, "GITHUB_TOKEN is required"),
  GITHUB_OWNER: z.string().min(1),
  SOURCE_TEMPLATE_REPO: z.string().min(1),
  INFRA_TEMPLATE_REPO: z.string().min(1),
  GITOPS_REPO: z.string().min(1),

  ACR_NAME: z.string().min(1),
  ACR_LOGIN_SERVER: z.string().min(1),
  AZURE_TENANT_ID: z.string().uuid(),
  AZURE_SUBSCRIPTION_ID: z.string().uuid(),
  AKS_OIDC_ISSUER_URL: z.string().url(),
  CHART_VERSION: z.string().min(1),
  // The platform's DNS base: an app environment is https://<app>-<env>.<BASE_DOMAIN>
  // and ArgoCD https://argocd.<BASE_DOMAIN>. In the cluster it comes from
  // Terraform's base_domain (cluster/platform-api.tf).
  BASE_DOMAIN: z
    .string()
    .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, "BASE_DOMAIN must be a DNS name such as launchpad.example.com"),

  APP_AZURE_CLIENT_ID: z.string().uuid(),

  // --- Azure / this API's own outbound identity, for managing federated
  //     credentials on the app above via Microsoft Graph (see
  //     src/azure/federatedCredentials.ts and docs/auth.md) ---
  ORCHESTRATOR_AZURE_CLIENT_ID: z.string().uuid(),
  // Only needed outside AKS. In AKS the pod authenticates as the
  // orchestrator app through workload identity (AZURE_FEDERATED_TOKEN_FILE,
  // injected by the workload identity webhook), so there is no secret.
  ORCHESTRATOR_AZURE_CLIENT_SECRET: z.string().optional().or(z.literal("")),
  AZURE_FEDERATED_TOKEN_FILE: z.string().optional(),
  APP_WORKFLOWS_OBJECT_ID: z.string().uuid(),
  // The launchpad-module-reader GitHub App (Contents: Read on
  // launchpad-platform-infra only). Its id and private key are handed to
  // every generated <app>-infra repo (variable + secret); that repo's
  // plan-apply.yml mints a 1-hour installation token per run so terraform
  // init can `git clone` the shared modules from this private repo. This
  // replaced a fine-grained PAT, which expired. See docs/auth.md.
  MODULE_READER_APP_ID: z.string().regex(/^\d+$/, "MODULE_READER_APP_ID must be the numeric GitHub App ID"),
  MODULE_READER_PRIVATE_KEY: z.string().includes("PRIVATE KEY", { message: "MODULE_READER_PRIVATE_KEY must be the app's PEM private key" }),
  // The launchpad-gitops-writer GitHub App (Contents: Read & write on
  // launchpad-gitops only). Handed to every generated repo so its workflows
  // can commit deployments (wf-create-environment, wf-build-and-deploy, ...).
  GITOPS_WRITER_APP_ID: z.string().regex(/^\d+$/, "GITOPS_WRITER_APP_ID must be the numeric GitHub App ID"),
  GITOPS_WRITER_PRIVATE_KEY: z.string().includes("PRIVATE KEY", { message: "GITOPS_WRITER_PRIVATE_KEY must be the app's PEM private key" }),
  // The launchpad-env-dispatcher GitHub App (Actions: Read & write, installed
  // on app infra repos only). Handed to every <app>-src repo so a build whose
  // descriptor changes ci's resources can dispatch create-environment in
  // <app>-infra; each new <app>-infra is added to its installation. Optional:
  // without it, descriptor changes need create_environment by hand
  // (launchpad-platform-infra docs/prerequisites.md P10).
  ENV_DISPATCHER_APP_ID: z.string().regex(/^\d+$/, "ENV_DISPATCHER_APP_ID must be the numeric GitHub App ID").optional().or(z.literal("")),
  ENV_DISPATCHER_PRIVATE_KEY: z.string().includes("PRIVATE KEY", { message: "ENV_DISPATCHER_PRIVATE_KEY must be the app's PEM private key" }).optional().or(z.literal("")),

  TF_STATE_RG: z.string().min(1),
  TF_STATE_SA: z.string().min(1),
  TF_STATE_CONTAINER: z.string().min(1),

  PLATFORM_API_AUDIENCE: z.string().min(1),
  PLATFORM_API_ALLOWED_CLIENTS: z
    .string()
    .min(1)
    .transform((s) => s.split(",").map((v) => v.trim()).filter(Boolean)),

  // Portal users (Phase 5): delegated tokens issued to the launchpad-portal
  // app (via oauth2-proxy) with scope Platform.Operate, for these user
  // object ids only. Both unset = no user sign-in (agents only).
  PORTAL_CLIENT_ID: z.string().optional().or(z.literal("")),
  PLATFORM_API_ALLOWED_USERS: z
    .string()
    .optional()
    .transform((s) => (s ?? "").split(",").map((v) => v.trim()).filter(Boolean)),

  // Chat panel (Phase 6). The key comes from Key Vault (anthropic-api-key,
  // prerequisite P9); without it, or without storage, chat is off.
  ANTHROPIC_API_KEY: z.string().optional().or(z.literal("")),
  // platform-api's own service principal (cluster/platform-api.tf); set on
  // each <app>-infra so environments grant it secret-write access (Phase 8).
  ORCHESTRATOR_PRINCIPAL_ID: z.string().optional().or(z.literal("")),
  // Members of this Entra group (platform admins, prerequisite P11) may use
  // the API from the portal, like the users above.
  PLATFORM_API_ALLOWED_GROUPS: z
    .string()
    .optional()
    .transform((s) => (s ?? "").split(",").map((v) => v.trim()).filter(Boolean)),
  CHAT_MODEL: z.string().default("claude-sonnet-5"),
  CHAT_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  CHAT_STORAGE_URL: z.string().url().optional().or(z.literal("")),
  CHAT_CONTAINER: z.string().optional().or(z.literal("")),

  // Azure DevOps Pipelines (evolution Phase 3, step A5). Both set = apps
  // whose <app>-create-environment pipeline exists (and whose <app>-infra
  // has the pipelines/ callers) run their operations there instead of in
  // GitHub Actions; see src/appPipelines.ts. Unset = GitHub only.
  AZURE_DEVOPS_ORG_URL: z.string().url().optional().or(z.literal("")),
  AZURE_DEVOPS_PROJECT: z.string().optional().or(z.literal("")),
  // Where scaffold_service puts a NEW app's pipelines when the caller doesn't
  // choose (its `pipelines` input, backlog 19). Existing apps keep theirs.
  NEW_APP_PIPELINES: z.enum(["github", "azure-devops"]).default("github"),
  // The repo layout scaffold_service gives a new app when the caller doesn't
  // choose (its `repoLayout` input, evolution Phase 2): split = <app>-src +
  // <app>-infra, single = one repo <app>.
  NEW_APP_REPO_LAYOUT: z.enum(["split", "single"]).default("split"),
  // Branch/tag of launchpad-platform-infra whose provision-pipelines.yml
  // runs (the workflow file must also exist on its default branch).
  PLATFORM_INFRA_REF: z.string().min(1).default("main"),
  // Ref of the template repos the pipelines/*.yaml callers are copied from
  // when scaffolding into Azure DevOps (like bump-platform-ref.sh TEMPLATE_REF).
  TEMPLATE_REF: z.string().min(1).default("main"),

  ARGOCD_SERVER_URL: z.string().url().optional().or(z.literal("")),
  ARGOCD_AUTH_TOKEN: z.string().optional().or(z.literal("")),
});

export type Config = z.infer<typeof envSchema> & {
  argocd: { serverUrl: string; authToken: string } | null;
  envDispatcher: { appId: string; privateKey: string } | null;
  azureDevOps: { orgUrl: string; project: string } | null;
};

let cached: Config | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (cached) return cached;

  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(
      `Invalid/missing environment configuration:\n${issues}\n\nSee .env.example for the full list of required variables.`,
    );
  }

  const data = parsed.data;
  if (!data.ORCHESTRATOR_AZURE_CLIENT_SECRET && !data.AZURE_FEDERATED_TOKEN_FILE) {
    throw new Error(
      "Invalid/missing environment configuration:\n  - ORCHESTRATOR_AZURE_CLIENT_SECRET: required unless running " +
        "with AKS workload identity (AZURE_FEDERATED_TOKEN_FILE)\n\nSee .env.example for the full list of required variables.",
    );
  }
  const argocd =
    data.ARGOCD_SERVER_URL && data.ARGOCD_AUTH_TOKEN
      ? { serverUrl: data.ARGOCD_SERVER_URL, authToken: data.ARGOCD_AUTH_TOKEN }
      : null;

  const envDispatcher =
    data.ENV_DISPATCHER_APP_ID && data.ENV_DISPATCHER_PRIVATE_KEY
      ? { appId: data.ENV_DISPATCHER_APP_ID, privateKey: data.ENV_DISPATCHER_PRIVATE_KEY }
      : null;

  const azureDevOps =
    data.AZURE_DEVOPS_ORG_URL && data.AZURE_DEVOPS_PROJECT
      ? { orgUrl: data.AZURE_DEVOPS_ORG_URL.replace(/\/+$/, ""), project: data.AZURE_DEVOPS_PROJECT }
      : null;
  if (data.NEW_APP_PIPELINES === "azure-devops" && !azureDevOps) {
    throw new Error(
      "Invalid/missing environment configuration:\n  - NEW_APP_PIPELINES=azure-devops needs AZURE_DEVOPS_ORG_URL and AZURE_DEVOPS_PROJECT",
    );
  }

  cached = { ...data, argocd, envDispatcher, azureDevOps };
  return cached;
}


/**
 * Same as loadConfig, but first fills in whatever secrets are missing
 * from Key Vault (see hydrateSecretsFromKeyVault). This is the entry
 * point actual app startup should use; loadConfig() stays synchronous and
 * vault-free for tests and any caller that doesn't want the network call.
 */
export async function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Config> {
  await hydrateSecretsFromKeyVault(env);
  return loadConfig(env);
}
