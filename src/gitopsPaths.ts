import type { Octokit } from "@octokit/rest";
import type { Config } from "./config.js";
import { RESERVED_ENV_NAMES } from "./naming.js";

// Where an app's instances live in launchpad-gitops (evolution Phase 4,
// launchpad-platform-infra docs/evolution/08-phase4-plan.md):
//   applications/<app>/<env>/  the App-of-Apps tree (written since the dual write)
//   manifests/<app>/<env>/     the ApplicationSet tree (until G6)
// During the dual write both hold the same files. Readers prefer
// applications/ and fall back to manifests/, so platform-api works before,
// during and after the cut-over.

export const GITOPS_TREES = ["applications", "manifests"] as const;
export type GitopsTree = (typeof GITOPS_TREES)[number];

async function listDirs(octokit: Octokit, config: Config, path: string): Promise<string[] | undefined> {
  try {
    const { data } = await octokit.repos.getContent({ owner: config.GITHUB_OWNER, repo: config.GITOPS_REPO, path });
    return Array.isArray(data) ? data.filter((e) => e.type === "dir").map((e) => e.name) : [];
  } catch (err: any) {
    if (err?.status === 404) return undefined;
    throw err;
  }
}

/** The environment folders of one app, from the first tree that has the app. */
export function pickInstances(listings: Partial<Record<GitopsTree, string[] | undefined>>): { tree: GitopsTree; envs: string[] } | undefined {
  for (const tree of GITOPS_TREES) {
    const dirs = listings[tree]?.filter((d) => !RESERVED_ENV_NAMES.includes(d));
    if (dirs && dirs.length) return { tree, envs: dirs.sort() };
  }
  return undefined;
}

/** Apps with at least one environment in either tree. */
export function mergeApps(...lists: Array<string[] | undefined>): string[] {
  return [...new Set(lists.flatMap((l) => l ?? []))].sort();
}

export async function appInstances(octokit: Octokit, config: Config, app: string) {
  const [applications, manifests] = await Promise.all(GITOPS_TREES.map((t) => listDirs(octokit, config, `${t}/${app}`)));
  return pickInstances({ applications, manifests });
}

export async function gitopsApps(octokit: Octokit, config: Config): Promise<string[]> {
  return mergeApps(...(await Promise.all(GITOPS_TREES.map((t) => listDirs(octokit, config, t)))));
}

/** Path of one instance's folder in a tree. */
export const instancePath = (tree: GitopsTree, app: string, env: string) => `${tree}/${app}/${env}`;
