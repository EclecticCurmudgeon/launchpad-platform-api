import { DefaultAzureCredential } from "@azure/identity";
import { SecretClient } from "@azure/keyvault-secrets";

// Maps this app's env var names to the Key Vault secret names Terraform
// (or scripts/seed-platform-secrets.sh, for the values that genuinely
// originate outside Azure) writes them under. Secret names use hyphens
// because Key Vault doesn't allow underscores. See
// launchpad-platform-infra/docs/secrets.md for the full picture.
const SECRET_NAME_TO_ENV_VAR: Record<string, string> = {
  "orchestrator-azure-client-id": "ORCHESTRATOR_AZURE_CLIENT_ID",
  "orchestrator-azure-client-secret": "ORCHESTRATOR_AZURE_CLIENT_SECRET",
  "github-token": "GITHUB_TOKEN",
  "module-reader-app-id": "MODULE_READER_APP_ID",
  "module-reader-private-key": "MODULE_READER_PRIVATE_KEY",
  "gitops-writer-app-id": "GITOPS_WRITER_APP_ID",
  "gitops-writer-private-key": "GITOPS_WRITER_PRIVATE_KEY",
  "env-dispatcher-app-id": "ENV_DISPATCHER_APP_ID",
  "env-dispatcher-private-key": "ENV_DISPATCHER_PRIVATE_KEY",
  "argocd-auth-token": "ARGOCD_AUTH_TOKEN",
  "anthropic-api-key": "ANTHROPIC_API_KEY",
};

/**
 * Fills in any of the env vars above that aren't already set, by reading
 * them from the platform Key Vault named by AZURE_KEY_VAULT_URI. This
 * replaces hand-pasting these values into .env: run `az login` locally
 * (or rely on workload identity once this service runs in-cluster) and
 * DefaultAzureCredential picks the right identity up automatically.
 *
 * An env var that IS already set (local override, CI, tests) always wins
 * over the vault — this function never overwrites one. A secret missing
 * from the vault is left unset rather than treated as fatal here:
 * loadConfig()'s zod schema is what gives the actual "X is required"
 * error, in one place, regardless of whether the gap is a missing env var
 * or a missing vault secret.
 *
 * No-ops entirely if AZURE_KEY_VAULT_URI isn't set, so this is fully
 * backward compatible with a plain .env setup.
 */
export async function hydrateSecretsFromKeyVault(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const vaultUri = env.AZURE_KEY_VAULT_URI;
  if (!vaultUri) return;

  const missing = Object.entries(SECRET_NAME_TO_ENV_VAR).filter(
    ([, envVar]) => !env[envVar],
  );
  if (missing.length === 0) return;

  const credential = new DefaultAzureCredential();
  const client = new SecretClient(vaultUri, credential);

  await Promise.all(
    missing.map(async ([secretName, envVar]) => {
      try {
        const secret = await client.getSecret(secretName);
        if (secret.value) env[envVar] = secret.value;
      } catch (err: unknown) {
        const statusCode = (err as { statusCode?: number })?.statusCode;
        if (statusCode !== 404) {
          const message = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Failed to read Key Vault secret "${secretName}" from ${vaultUri}: ${message}. ` +
              `Check that this identity has "Key Vault Secrets User" on the vault ` +
              `(see launchpad-platform-infra/docs/secrets.md).`,
          );
        }
        // Not found in the vault -- leave it unset; envSchema will report it.
      }
    }),
  );
}
