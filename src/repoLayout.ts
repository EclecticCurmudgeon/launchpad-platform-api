import * as yaml from "js-yaml";
import type { Config } from "./config.js";
import { createGithubClient } from "./github/client.js";
import { getExistingRepo, getFileText } from "./github/templates.js";
import { infraRepoName, singleRepoName, sourceRepoName } from "./naming.js";

// An app's GitHub repos (evolution Phase 2). Two layouts, chosen per app at
// scaffold:
//   split  (the original): <app>-src (code, descriptor.yaml, build caller)
//          and <app>-infra (Terraform at its root, environment callers);
//   single: one repo <app>, code at the root, Terraform in infrastructure/,
//          all callers in pipelines/ and .github/workflows/.
// The image is <app>-src in both. Everything that reads or writes an app's
// repos goes through appRepos(), so each operation is written once.

export type RepoLayout = "split" | "single";
export const REPO_LAYOUTS = ["split", "single"] as const;

export interface AppRepos {
  layout: RepoLayout;
  /** Repo with the code, descriptor.yaml and the build caller. */
  src: string;
  /** Repo with the Terraform and the environment callers (same as src in single). */
  infra: string;
  /** Path prefix of the Terraform folder inside `infra`: "" or "infrastructure/". */
  infraDir: "" | "infrastructure/";
}

export function reposFor(app: string, layout: RepoLayout): AppRepos {
  return layout === "single"
    ? { layout, src: singleRepoName(app), infra: singleRepoName(app), infraDir: "infrastructure/" }
    : { layout, src: sourceRepoName(app), infra: infraRepoName(app), infraDir: "" };
}

/**
 * Whether repo <app> is a single-layout app: it has infrastructure/main.tf
 * (scaffold commits that before anything else reads the layout).
 */
export async function isSingleRepoApp(config: Config, app: string): Promise<boolean> {
  return (await getFileText(createGithubClient(config), config.GITHUB_OWNER, singleRepoName(app), "infrastructure/main.tf")) !== undefined;
}

/** Whether repo <app> came from the source template (descriptor names the app or still has the placeholder). */
export async function isTemplateBornRepo(config: Config, app: string, placeholder: string): Promise<boolean> {
  const text = await getFileText(createGithubClient(config), config.GITHUB_OWNER, singleRepoName(app), "descriptor.yaml");
  if (!text) return false;
  try {
    const named = (yaml.load(text) as { app?: unknown } | null)?.app;
    return named === app || named === placeholder;
  } catch {
    return false;
  }
}

/**
 * The app's layout, from what exists on GitHub: <app>-infra → split; a repo
 * <app> with infrastructure/main.tf → single; otherwise split (so "not
 * found" messages keep naming <app>-src / <app>-infra).
 */
export async function appRepos(config: Config, app: string): Promise<AppRepos> {
  const octokit = createGithubClient(config);
  if (await getExistingRepo(octokit, config.GITHUB_OWNER, infraRepoName(app))) return reposFor(app, "split");
  if (await isSingleRepoApp(config, app)) return reposFor(app, "single");
  return reposFor(app, "split");
}

/**
 * appRepos() for an operation that needs the app to exist: throws a clear
 * "not scaffolded" error instead of letting the caller fail later with a
 * message about a missing file or workflow in a repo that isn't there.
 */
export async function scaffoldedAppRepos(config: Config, app: string): Promise<AppRepos> {
  const repos = await appRepos(config, app);
  if (repos.layout === "split" && !(await getExistingRepo(createGithubClient(config), config.GITHUB_OWNER, repos.infra))) {
    throw new Error(`"${app}" isn't scaffolded: found neither ${repos.infra} nor ${singleRepoName(app)} with infrastructure/main.tf.`);
  }
  return repos;
}

/**
 * Layout for a new app: the caller's choice, else the platform default
 * (NEW_APP_REPO_LAYOUT). A resumed scaffold keeps the layout its repos show.
 */
export function chooseRepoLayout(opts: {
  requested?: RepoLayout;
  platformDefault: RepoLayout;
  /** Set when a resumed scaffold's repos already exist in one layout. */
  resumedOn?: RepoLayout;
}): RepoLayout {
  const { requested, platformDefault, resumedOn } = opts;
  if (resumedOn && requested && requested !== resumedOn) {
    throw new Error(
      `This app's earlier scaffold used the ${resumedOn} repo layout; resume it with repoLayout ${resumedOn}, or decommission it first.`,
    );
  }
  return resumedOn ?? requested ?? platformDefault;
}

/**
 * The infra template's files as they go into a single-layout repo (at
 * TEMPLATE_REF): pipeline callers (app name filled in) and, unless the app
 * runs on Azure DevOps, the GitHub workflows at the repo root; everything
 * else (Terraform, environments/, docs) under infrastructure/. The source
 * template already provides the repo's own CLAUDE.md.
 */
export async function singleRepoInfraFiles(
  config: Config,
  app: string,
  opts: { includeGithubWorkflows: boolean; placeholder: string },
): Promise<Record<string, string>> {
  const octokit = createGithubClient(config);
  const owner = config.GITHUB_OWNER;
  const repo = config.INFRA_TEMPLATE_REPO;
  const { data } = await octokit.git.getTree({ owner, repo, tree_sha: config.TEMPLATE_REF, recursive: "true" });
  const out: Record<string, string> = {};
  for (const e of data.tree) {
    if (e.type !== "blob" || !e.path || e.path === "CLAUDE.md") continue;
    const atRoot = e.path.startsWith("pipelines/") || e.path.startsWith(".github/workflows/");
    if (e.path.startsWith(".github/") && !atRoot) continue;
    if (e.path.startsWith(".github/workflows/") && !opts.includeGithubWorkflows) continue;
    const text = await getFileText(octokit, owner, repo, e.path, config.TEMPLATE_REF);
    if (text === undefined) continue;
    const body = e.path.startsWith("pipelines/") ? text.split(opts.placeholder).join(app) : text;
    out[atRoot ? e.path : `infrastructure/${e.path}`] = body;
  }
  if (!out["infrastructure/main.tf"]) throw new Error(`${repo} has no main.tf at "${config.TEMPLATE_REF}".`);
  return out;
}
