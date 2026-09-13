import yaml from "js-yaml";
import type { Octokit } from "@octokit/rest";
import type { Config } from "../config.js";
import { putFileContents } from "../github/templates.js";
import type { ChartValues } from "./renderer.js";
import type { InstanceMetadata } from "../types.js";

/**
 * Commits both files for a new instance into launchpad-gitops under
 * manifests/<app>/ — the entire "deploy" step, per the ApplicationSet's
 * git generator picking up new directories on its own.
 */
export async function commitInstanceToGitops(
  octokit: Octokit,
  config: Config,
  appName: string,
  values: ChartValues,
  instance: InstanceMetadata,
): Promise<{ commitUrl: string }> {
  const valuesYaml = yaml.dump(values, { noRefs: true, lineWidth: 100 });
  const instanceYaml = yaml.dump(instance, { noRefs: true });

  await putFileContents(
    octokit,
    config.GITHUB_OWNER,
    config.GITOPS_REPO,
    `manifests/${appName}/values.yaml`,
    valuesYaml,
    `Bootstrap ${appName}: add rendered values.yaml`,
  );

  const { commitSha } = await putFileContents(
    octokit,
    config.GITHUB_OWNER,
    config.GITOPS_REPO,
    `manifests/${appName}/instance.yaml`,
    instanceYaml,
    `Bootstrap ${appName}: add instance metadata`,
  );

  const commitUrl = `https://github.com/${config.GITHUB_OWNER}/${config.GITOPS_REPO}/commit/${commitSha}`;
  return { commitUrl };
}
