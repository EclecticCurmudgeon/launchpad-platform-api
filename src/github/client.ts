import { Octokit } from "@octokit/rest";
import type { Config } from "../config.js";

export function createGithubClient(config: Config): Octokit {
  return new Octokit({ auth: config.GITHUB_TOKEN });
}
