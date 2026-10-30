// Shared shapes passed between the orchestration steps. Kept separate from
// any one module so the orchestrator, the GitHub client, and the MCP tools can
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

export interface ScaffoldServiceInput {
  appName: string;
  resources: KnownResource[];
  port?: number;
}
