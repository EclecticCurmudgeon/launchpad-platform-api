import { DefaultAzureCredential } from "@azure/identity";
import { SecretClient } from "@azure/keyvault-secrets";
import * as yaml from "js-yaml";
import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import { getFileText } from "./github/templates.js";
import { validateAppName, validateEnvName } from "./naming.js";
import { SECRET_NAME } from "./types.js";
import { appInstances, instancePath } from "./gitopsPaths.js";

// Named secrets (Phase 8 item 8.3, decision S1). An environment's Key Vault
// holds a placeholder per declared name (modules/keyvault, tagged
// launchpad-placeholder); set_secret writes the real value as a new version
// without that tag. platform-api has write access only (Key Vault Secrets
// Officer per app vault) and never reads or returns a value: listing shows
// names and whether each is set. Pods see a new value within ~2 minutes
// (CSI driver rotation, 2 m poll) as the file /mnt/secrets/<name>.

const PLACEHOLDER_TAG = "launchpad-placeholder";
const MAX_VALUE_BYTES = 25 * 1024;

async function environmentVault(config: Config, app: string, env: string) {
  validateAppName(app);
  validateEnvName(env);
  const octokit = createGithubClient(config);
  const found = await appInstances(octokit, config, app);
  const base = instancePath(found?.tree ?? "applications", app, env);
  const [valuesText, instanceText] = await Promise.all([
    getFileText(octokit, config.GITHUB_OWNER, config.GITOPS_REPO, `${base}/values.yaml`),
    getFileText(octokit, config.GITHUB_OWNER, config.GITOPS_REPO, `${base}/instance.yaml`),
  ]);
  if (!valuesText) throw new Error(`${app} has no "${env}" environment.`);
  const values = yaml.load(valuesText) as any;
  const instance = (instanceText ? yaml.load(instanceText) : {}) as { secrets?: string[] };
  const uri = (values?.components?.[0]?.env as Array<{ name: string; value: string }> | undefined)?.find((e) => e.name === "KEYVAULT_URI")?.value;
  if (!uri) throw new Error(`${app}-${env} has no Key Vault (add the keyvault resource).`);
  const declared = ["db-connection-string", ...(instance.secrets ?? [])];
  return { client: new SecretClient(uri, new DefaultAzureCredential()), declared, uri };
}

/** Each declared secret of an environment: set, not set (placeholder), or missing (not created yet). */
export async function listSecrets(config: Config, input: { app: string; env: string }) {
  const { client, declared } = await environmentVault(config, input.app, input.env);
  const found = new Map<string, { placeholder: boolean; updatedOn?: Date }>();
  for await (const p of client.listPropertiesOfSecrets()) {
    if (declared.includes(p.name)) found.set(p.name, { placeholder: p.tags?.[PLACEHOLDER_TAG] === "true", updatedOn: p.updatedOn });
  }
  return {
    app: input.app,
    env: input.env,
    secrets: declared.map((name) => {
      const f = found.get(name);
      return {
        name,
        file: `/mnt/secrets/${name}`,
        status: !f ? "missing (re-run create-environment)" : f.placeholder ? "not set" : "set",
        ...(f && !f.placeholder && f.updatedOn ? { updatedAt: f.updatedOn.toISOString() } : {}),
      };
    }),
  };
}

/** Writes a secret's value (never logged or returned). */
export async function setSecret(config: Config, input: { app: string; env: string; name: string; value: string }) {
  if (!SECRET_NAME.test(input.name)) throw new Error(`"${input.name}" isn't a valid secret name.`);
  if (!input.value) throw new Error("The value is empty.");
  if (Buffer.byteLength(input.value, "utf8") > MAX_VALUE_BYTES) throw new Error("The value is larger than 25 KB.");
  const { client, declared } = await environmentVault(config, input.app, input.env);
  if (!declared.includes(input.name)) {
    throw new Error(`${input.app}-${input.env} doesn't declare "${input.name}" (declared: ${declared.join(", ")}). Add it to the app's secrets first (update_service).`);
  }
  try {
    // A new version without the placeholder tag.
    const s = await client.setSecret(input.name, input.value, { tags: {} });
    return {
      app: input.app,
      env: input.env,
      name: input.name,
      status: "set",
      updatedAt: s.properties.updatedOn?.toISOString(),
      note: `The app sees it as /mnt/secrets/${input.name} within about 2 minutes (no restart; the app reads the file).`,
    };
  } catch (err: any) {
    if (err?.statusCode === 403) {
      throw new Error(`No write access to ${input.app}-${input.env}'s Key Vault yet: re-run create-environment for it once (it grants platform-api access).`);
    }
    throw new Error(`Couldn't set the secret (${err?.statusCode ?? "error"}).`);
  }
}
