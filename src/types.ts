// Shared shapes passed between the orchestration steps. Kept separate from
// any one module so the orchestrator, the GitHub client, and the MCP tools can
// all agree on the same contract without importing each other.

/** The resource types this platform can provision for an app environment.
 *  Adding one means: a module under launchpad-platform-infra//modules, a
 *  conditional block + outputs in launchpad-app-infra-template, its env vars
 *  in tools/render-values, and the literal here. */
export const KNOWN_RESOURCES = ["storage", "keyvault", "sql", "servicebus", "redis"] as const;
export type KnownResource = (typeof KNOWN_RESOURCES)[number];

export interface Descriptor {
  app: string;
  resources: KnownResource[];
  port: number;
}

export interface ScaffoldServiceInput {
  appName: string;
  resources: KnownResource[];
  port?: number;
}
