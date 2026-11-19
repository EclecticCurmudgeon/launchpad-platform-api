// Shared shapes passed between the orchestration steps. Kept separate from
// any one module so the orchestrator, the GitHub client, and the MCP tools can
// all agree on the same contract without importing each other.

/** The resource types this platform can provision for an app environment.
 *  Adding one means: a module under launchpad-platform-infra//modules, a
 *  conditional block + outputs in launchpad-app-infra-template, its env vars
 *  in tools/render-values, and the literal here. */
export const KNOWN_RESOURCES = ["storage", "keyvault", "sql", "servicebus", "redis"] as const;
export type KnownResource = (typeof KNOWN_RESOURCES)[number];

/** Regions an app can be scaffolded in (Phase 8 item 8.4). SQL servers
 *  still go to sql_location (this subscription can't create them in eastus). */
export const LOCATIONS = ["eastus", "eastus2", "centralus", "westus2", "westus3", "canadacentral"] as const;
export type Location = (typeof LOCATIONS)[number];

/** Names an app may give its Key Vault secrets (same rule as tools/render-values). */
export const SECRET_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface Descriptor {
  app: string;
  resources: KnownResource[];
  port: number;
  /** Named Key Vault secrets the app reads as /mnt/secrets/<name> (Phase 8). */
  secrets?: string[];
}

export interface ScaffoldServiceInput {
  appName: string;
  resources: KnownResource[];
  port?: number;
  secrets?: string[];
  location?: Location;
  /** Where the app's pipelines run; default NEW_APP_PIPELINES (backlog 19). */
  pipelines?: "github" | "azure-devops";
  /** split (<app>-src + <app>-infra) or single (one repo <app>); default NEW_APP_REPO_LAYOUT (evolution Phase 2). */
  repoLayout?: "split" | "single";
}
