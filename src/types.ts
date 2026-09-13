// Shared shapes passed between the orchestration steps. Kept separate from
// any one module so the renderer, the GitHub client, and the MCP tools can
// all agree on the same contract without importing each other.

/** The subset of resources this platform knows how to provision today.
 *  Adding a third means: a new module under launchpad-platform-infra//modules,
 *  a new conditional block in launchpad-app-infra-template, and adding the
 *  literal here. */
export const KNOWN_RESOURCES = ["storage", "keyvault"] as const;
export type KnownResource = (typeof KNOWN_RESOURCES)[number];

export interface Descriptor {
  app: string;
  resources: KnownResource[];
  port: number;
}

/** Mirrors launchpad-app-infra-template's outputs.tf exactly. */
export interface TerraformOutputs {
  resource_group_name: string;
  namespace: string;
  identity_client_id: string;
  identity_principal_id: string;
  storage_account_name: string | null;
  storage_primary_blob_endpoint: string | null;
  keyvault_name: string | null;
  keyvault_uri: string | null;
}

export interface ScaffoldServiceInput {
  appName: string;
  resources: KnownResource[];
  port?: number;
}

export interface ScaffoldServiceResult {
  appName: string;
  sourceRepoUrl: string;
  infraRepoUrl: string;
  imageTag: string;
  namespace: string;
  resourcesProvisioned: KnownResource[];
  gitopsCommitUrl: string;
  summary: string;
}

export interface InstanceMetadata {
  app: string;
  resources: KnownResource[];
  namespace: string;
  bootstrappedAt: string;
}
