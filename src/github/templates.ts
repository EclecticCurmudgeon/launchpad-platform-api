import type { Octokit } from "@octokit/rest";
import { createRequire } from "node:module";
import { log } from "../util/log.js";

// libsodium-wrappers' published "import"-condition entry point (the ESM
// build) references a companion file that Node's native ESM loader can't
// actually resolve — a real packaging issue in that library, not anything
// specific to this project. Its CommonJS entry point doesn't have this
// problem and exposes the identical API, so load it that way instead.
const require = createRequire(import.meta.url);
const sodium = require("libsodium-wrappers");

/**
 * Generates a new repo from a GitHub template repo (component map point 1:
 * "bootstrap of core + infrastructure repos via GitHub templating").
 */
export interface CreatedRepo {
  htmlUrl: string;
  defaultBranch: string;
  /** Numeric repo/owner IDs, straight off the creation response — needed
   *  by ensureFederatedCredentialForRepo (see ../azure/federatedCredentials.ts)
   *  to build this account's ID-based OIDC subject without a second API call. */
  repoId: number;
  ownerId: number;
  ownerLogin: string;
}

export async function createRepoFromTemplate(
  octokit: Octokit,
  owner: string,
  templateRepo: string,
  newRepoName: string,
): Promise<CreatedRepo> {
  const { data } = await octokit.repos.createUsingTemplate({
    template_owner: owner,
    template_repo: templateRepo,
    owner,
    name: newRepoName,
    include_all_branches: false,
    // Every app this platform bootstraps is private by default — this
    // was flagged early as a fix-me (it briefly defaulted to false, which
    // would have made every future generated app repo public) and is now
    // fixed here rather than left as a manual gh repo edit per repo.
    private: true,
  });

  log.info("created repo from template", { templateRepo, newRepoName, url: data.html_url });
  return {
    htmlUrl: data.html_url,
    defaultBranch: data.default_branch ?? "main",
    repoId: data.id,
    ownerId: data.owner.id,
    ownerLogin: data.owner.login,
  };
}

/**
 * An existing repo in the same shape as createRepoFromTemplate's result, or
 * undefined if it doesn't exist (scaffold resume, Phase 8 item 8.6).
 */
export async function getExistingRepo(octokit: Octokit, owner: string, name: string): Promise<CreatedRepo | undefined> {
  try {
    const { data } = await octokit.repos.get({ owner, repo: name });
    return {
      htmlUrl: data.html_url,
      defaultBranch: data.default_branch ?? "main",
      repoId: data.id,
      ownerId: data.owner.id,
      ownerLogin: data.owner.login,
    };
  } catch (err: any) {
    if (err?.status === 404) return undefined;
    throw err;
  }
}

/**
 * Waits for a just-created from-template repo to actually be populated.
 * `createUsingTemplate` returns as soon as the repo object exists, but
 * GitHub copies the template's files and creates the initial commit/branch
 * asynchronously in the background. Writing to the repo immediately after
 * creation can land in that window and collide with GitHub's own
 * generation job — this surfaces as a confusing "Reference already
 * exists" 422 from the Contents API, which has nothing to do with the
 * caller's request being wrong. Polling for the branch to exist before
 * the first write closes that race.
 */
export async function waitForRepoReady(
  octokit: Octokit,
  owner: string,
  repo: string,
  branch: string,
): Promise<void> {
  await pollUntil(
    async () => {
      try {
        await octokit.repos.getBranch({ owner, repo, branch });
        return true;
      } catch (err: any) {
        if (err?.status === 404) return undefined;
        throw err;
      }
    },
    {
      intervalMs: 1000,
      timeoutMs: 30_000,
      label: `${owner}/${repo} to finish generating from its template`,
    },
  );
}

/**
 * Creates or updates a single file via the Contents API — a real git
 * commit and push under the hood, which is what lets this double as the
 * trigger for the source repo's push-based build workflow.
 */
export async function putFileContents(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string,
  content: string,
  message: string,
  branch = "main",
): Promise<{ commitSha: string }> {
  let sha: string | undefined;
  try {
    const existing = await octokit.repos.getContent({ owner, repo, path, ref: branch });
    if (!Array.isArray(existing.data) && existing.data.type === "file") {
      sha = existing.data.sha;
    }
  } catch (err: any) {
    if (err?.status !== 404) throw err;
    // 404 is expected the first time a file is created — everything else
    // is a real error worth surfacing.
  }

  const { data } = await octokit.repos.createOrUpdateFileContents({
    owner,
    repo,
    path,
    message,
    content: Buffer.from(content, "utf-8").toString("base64"),
    branch,
    sha,
  });

  const commitSha = data.commit.sha;
  if (!commitSha) {
    throw new Error(`GitHub did not return a commit SHA for ${owner}/${repo}:${path}`);
  }

  log.info("committed file", { repo, path, commitSha });
  return { commitSha };
}

/**
 * Reads a text file from a repo, or returns undefined if the repo or the
 * file doesn't exist.
 */
export async function getFileText(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string,
  ref?: string,
): Promise<string | undefined> {
  try {
    const { data } = await octokit.repos.getContent({ owner, repo, path, ...(ref ? { ref } : {}) });
    if (Array.isArray(data) || data.type !== "file") return undefined;
    return Buffer.from(data.content, "base64").toString("utf-8");
  } catch (err: any) {
    if (err?.status === 404) return undefined;
    throw err;
  }
}

/** Lists the files directly under a directory; empty if it doesn't exist. */
export async function listDirectoryFiles(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string,
): Promise<Array<{ path: string; sha: string }>> {
  try {
    const { data } = await octokit.repos.getContent({ owner, repo, path });
    if (!Array.isArray(data)) return [];
    return data.filter((e) => e.type === "file").map((e) => ({ path: e.path, sha: e.sha }));
  } catch (err: any) {
    if (err?.status === 404) return [];
    throw err;
  }
}

/** Deletes one file by path and blob sha (as returned by listDirectoryFiles). */
export async function deleteFile(
  octokit: Octokit,
  owner: string,
  repo: string,
  file: { path: string; sha: string },
  message: string,
): Promise<void> {
  await octokit.repos.deleteFile({ owner, repo, path: file.path, sha: file.sha, message });
  log.info("deleted file", { repo, path: file.path });
}

export async function repoExists(octokit: Octokit, owner: string, repo: string): Promise<boolean> {
  try {
    await octokit.repos.get({ owner, repo });
    return true;
  } catch (err: any) {
    if (err?.status === 404) return false;
    throw err;
  }
}

/** Deletes a repo; returns false if it was already gone. Needs delete_repo scope. */
export async function deleteRepoIfExists(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<boolean> {
  try {
    await octokit.repos.delete({ owner, repo });
    log.info("deleted repo", { repo });
    return true;
  } catch (err: any) {
    if (err?.status === 404) return false;
    throw err;
  }
}

/**
 * Sets a repository (Actions) variable, creating it if it doesn't exist —
 * used to hand each generated repo the platform-specific values its
 * workflow needs (ACR name, tenant ID, Terraform state backend, ...)
 * without baking them into the template.
 */
export async function setRepoVariable(
  octokit: Octokit,
  owner: string,
  repo: string,
  name: string,
  value: string,
): Promise<void> {
  try {
    await octokit.actions.createRepoVariable({ owner, repo, name, value });
  } catch (err: any) {
    if (err?.status === 409) {
      // Already exists (e.g. a re-run against a previously bootstrapped
      // repo) — update it in place instead of failing.
      await octokit.actions.updateRepoVariable({ owner, repo, name, value });
      return;
    }
    throw err;
  }
}

/**
 * Sets a repository (Actions) *secret* — same idempotent create-or-update
 * shape as setRepoVariable above, but secrets must be encrypted client-side
 * against the target repo's own public key before they can be uploaded
 * (GitHub never sees the plaintext in transit). Used to give a generated
 * <app>-infra repo read access to launchpad-platform-infra for its
 * Terraform module fetches — see docs/auth.md for why this is needed at
 * all (the ambient GITHUB_TOKEN a workflow run gets is scoped only to the
 * repo it's running in, never a different one).
 */
export async function setRepoSecret(
  octokit: Octokit,
  owner: string,
  repo: string,
  secretName: string,
  value: string,
): Promise<void> {
  const { data: publicKey } = await octokit.actions.getRepoPublicKey({ owner, repo });

  await sodium.ready;
  const keyBytes = sodium.from_base64(publicKey.key, sodium.base64_variants.ORIGINAL);
  const valueBytes = sodium.from_string(value);
  const encryptedBytes = sodium.crypto_box_seal(valueBytes, keyBytes);
  const encryptedValue = sodium.to_base64(encryptedBytes, sodium.base64_variants.ORIGINAL);

  await octokit.actions.createOrUpdateRepoSecret({
    owner,
    repo,
    secret_name: secretName,
    encrypted_value: encryptedValue,
    key_id: publicKey.key_id,
  });

  log.info("set repo secret", { repo, secretName });
}

/**
 * Triggers a `workflow_dispatch` run and returns its run ID by polling the
 * workflow's recent runs — the dispatch API itself doesn't return a run
 * ID, which is a known GitHub Actions API limitation, not an oversight
 * here. Matches the run created after `dispatchedAt`.
 */
export async function dispatchWorkflowAndGetRunId(
  octokit: Octokit,
  owner: string,
  repo: string,
  workflowFile: string,
  ref: string,
  inputs: Record<string, string>,
): Promise<number> {
  const dispatchedAt = Date.now();

  // Right after a repo is created from a template, GitHub Actions can lag
  // a few seconds before it will recognize a workflow file well enough to
  // resolve workflow_id-by-filename — the file is already on the branch,
  // but querying/dispatching it by name 404s until Actions catches up.
  // Retry through that window instead of failing on the first attempt.
  await pollUntil(
    async () => {
      try {
        await octokit.actions.createWorkflowDispatch({
          owner,
          repo,
          workflow_id: workflowFile,
          ref,
          inputs,
        });
        return true;
      } catch (err: any) {
        if (err?.status === 404) return undefined;
        throw err;
      }
    },
    {
      intervalMs: 2000,
      timeoutMs: 30_000,
      label: `${workflowFile} to be recognized by Actions in ${owner}/${repo}`,
    },
  );

  const runId = await pollUntil(
    async () => {
      const { data } = await octokit.actions.listWorkflowRuns({
        owner,
        repo,
        workflow_id: workflowFile,
        event: "workflow_dispatch",
        per_page: 5,
      });
      const match = data.workflow_runs.find(
        (r) => new Date(r.created_at).getTime() >= dispatchedAt - 5000,
      );
      return match?.id;
    },
    { intervalMs: 3000, timeoutMs: 60_000, label: `locate dispatched run for ${workflowFile}` },
  );

  log.info("dispatched workflow", { repo, workflowFile, runId });
  return runId;
}

/**
 * Polls a workflow run until it finishes, returning its conclusion.
 * Throws if the run doesn't reach a terminal state within timeoutMs.
 */
export async function waitForWorkflowRun(
  octokit: Octokit,
  owner: string,
  repo: string,
  runId: number,
  opts: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<"success" | "failure" | "cancelled" | "timed_out" | string> {
  const intervalMs = opts.intervalMs ?? 5000;
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;

  const conclusion = await pollUntil(
    async () => {
      const { data } = await octokit.actions.getWorkflowRun({ owner, repo, run_id: runId });
      if (data.status !== "completed") return undefined;
      return data.conclusion ?? "unknown";
    },
    { intervalMs, timeoutMs, label: `run ${runId} in ${repo} to complete` },
  );

  log.info("workflow run completed", { repo, runId, conclusion });
  return conclusion;
}

/**
 * Downloads a workflow run's artifact and parses it as JSON — how this
 * platform gets launchpad-app-infra-template's `terraform output -json`
 * back out of a GitHub Actions run, without needing to scrape the (public
 * API-unstable) step summary HTML.
 */
export async function downloadJsonArtifact<T>(
  octokit: Octokit,
  owner: string,
  repo: string,
  runId: number,
  artifactName: string,
): Promise<T> {
  const { data: list } = await octokit.actions.listWorkflowRunArtifacts({
    owner,
    repo,
    run_id: runId,
  });
  const artifact = list.artifacts.find((a) => a.name === artifactName);
  if (!artifact) {
    throw new Error(
      `Artifact "${artifactName}" not found on run ${runId} in ${owner}/${repo} — did the workflow upload it?`,
    );
  }

  const download = await octokit.actions.downloadArtifact({
    owner,
    repo,
    artifact_id: artifact.id,
    archive_format: "zip",
  });

  // downloadArtifact returns a redirect that Octokit follows, giving back
  // the zip bytes directly as an ArrayBuffer.
  const zipBuffer = Buffer.from(download.data as ArrayBuffer);
  const json = await extractSingleJsonFileFromZip(zipBuffer);
  return json as T;
}

// --- internal helpers -------------------------------------------------

async function pollUntil<T>(
  check: () => Promise<T | undefined>,
  opts: { intervalMs: number; timeoutMs: number; label: string },
): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== undefined) return result;
    await sleep(opts.intervalMs);
  }
  throw new Error(`Timed out waiting for: ${opts.label}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function extractSingleJsonFileFromZip(zipBuffer: Buffer): Promise<unknown> {
  // Lazy import keeps this dependency out of the hot path for callers that
  // never touch artifact downloads (e.g. pure unit tests of the renderer).
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(zipBuffer);
  const files = Object.values(zip.files).filter((f) => !f.dir);
  if (files.length === 0) {
    throw new Error("Downloaded artifact zip contained no files");
  }
  const text = await files[0]!.async("text");
  return JSON.parse(text);
}

/**
 * One commit that writes and/or deletes several files (null = delete), via
 * the Git Data API: a single push, so push-triggered pipelines run once.
 * Paths that are already as wanted are skipped; returns undefined when
 * nothing changed.
 */
export async function commitFiles(
  octokit: Octokit,
  owner: string,
  repo: string,
  changes: Record<string, string | null>,
  message: string,
  branch = "main",
): Promise<{ commitSha: string } | undefined> {
  const wanted: Record<string, string | null> = {};
  for (const [path, content] of Object.entries(changes)) {
    const current = await getFileText(octokit, owner, repo, path, branch);
    if (content === null ? current !== undefined : current !== content) wanted[path] = content;
  }
  if (Object.keys(wanted).length === 0) return undefined;
  const { data: ref } = await octokit.git.getRef({ owner, repo, ref: `heads/${branch}` });
  const { data: parent } = await octokit.git.getCommit({ owner, repo, commit_sha: ref.object.sha });
  const { data: tree } = await octokit.git.createTree({
    owner,
    repo,
    base_tree: parent.tree.sha,
    tree: Object.entries(wanted).map(([path, content]) =>
      content === null
        ? { path, mode: "100644" as const, type: "blob" as const, sha: null }
        : { path, mode: "100644" as const, type: "blob" as const, content },
    ),
  });
  const { data: commit } = await octokit.git.createCommit({ owner, repo, message, tree: tree.sha, parents: [parent.sha] });
  await octokit.git.updateRef({ owner, repo, ref: `heads/${branch}`, sha: commit.sha });
  log.info("committed files", { repo, paths: Object.keys(wanted), commitSha: commit.sha });
  return { commitSha: commit.sha };
}
