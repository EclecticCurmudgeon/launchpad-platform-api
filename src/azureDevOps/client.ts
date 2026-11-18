import type { Config } from "../config.js";
import { getGraphCredential } from "../azure/federatedCredentials.js";
import { log } from "../util/log.js";

// Azure DevOps REST client (evolution Phase 3, step A5). App pipelines run in
// Azure DevOps (organization/project from AZURE_DEVOPS_ORG_URL and
// AZURE_DEVOPS_PROJECT) while the repos stay on GitHub. platform-api calls it
// as its own identity, launchpad-orchestrator (workload identity in AKS, its
// client secret locally): a member of the organization with View/Queue/Edit queue
// build configuration on the project's pipelines (launchpad-platform-infra
// azure-devops/platform, prerequisite P12). No PAT is involved.

/** Azure DevOps' fixed resource (application) id, for Entra tokens. */
const ADO_SCOPE = "499b84ac-1321-427f-aa17-267ca6975798/.default";
const API = "api-version=7.1";

export interface AdoBuild {
  id: number;
  /** notStarted | inProgress | completed | cancelling | postponed */
  status: string;
  /** succeeded | partiallySucceeded | failed | canceled (when completed) */
  result?: string;
  definition: { id: number; name: string };
  sourceVersion?: string;
  queueTime?: string;
  url: string;
}

export interface AdoTimelineRecord {
  id: string;
  parentId?: string | null;
  type: string;
  name: string;
  order?: number;
  /** pending | inProgress | completed */
  state?: string;
  result?: string | null;
  startTime?: string | null;
  finishTime?: string | null;
  log?: { id: number } | null;
  issues?: Array<{ type: string; message: string }> | null;
}

export function adoEnabled(config: Config): boolean {
  return config.azureDevOps !== null;
}

function settings(config: Config) {
  if (!config.azureDevOps) throw new Error("Azure DevOps isn't configured (AZURE_DEVOPS_ORG_URL / AZURE_DEVOPS_PROJECT).");
  return config.azureDevOps;
}

/** The run's page in Azure DevOps. */
export function buildWebUrl(config: Config, buildId: number): string {
  const { orgUrl, project } = settings(config);
  return `${orgUrl}/${encodeURIComponent(project)}/_build/results?buildId=${buildId}`;
}

/**
 * One REST call. `path` is relative to <org>/<project>/_apis/ unless it is
 * an absolute URL (log links in timelines are). Azure DevOps answers an
 * identity it doesn't know with HTTP 203 and a sign-in page, not 401.
 */
async function ado<T>(config: Config, path: string, init: { method?: string; body?: unknown; text?: boolean } = {}): Promise<T> {
  const { orgUrl, project } = settings(config);
  const token = await getGraphCredential(config).getToken(ADO_SCOPE);
  if (!token) throw new Error("Couldn't get an Azure DevOps token for launchpad-orchestrator.");
  const url = /^https:/.test(path)
    ? path
    : `${orgUrl}/${encodeURIComponent(project)}/_apis/${path}${path.includes("?") ? "&" : "?"}${API}`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      method: init.method ?? "GET",
      headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json", Accept: init.text ? "text/plain" : "application/json" },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (res.status === 203 || res.status === 401) {
      throw new Error(
        `Azure DevOps refused launchpad-orchestrator (HTTP ${res.status}); is it in the organization with access to ${project}? ` +
          "(launchpad-platform-infra docs/prerequisites.md P12)",
      );
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, attempt * 2000));
      continue;
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 400);
      throw new Error(`Azure DevOps ${init.method ?? "GET"} ${path.split("?")[0]}: HTTP ${res.status} ${detail}`);
    }
    return (init.text ? await res.text() : await res.json()) as T;
  }
}

/** Pipelines (definitions) of the project; `folder` narrows to one app's (\\<app>). */
export async function listPipelines(config: Config, folder?: string): Promise<Array<{ id: number; name: string; folder: string }>> {
  const { value } = await ado<{ value: Array<{ id: number; name: string; folder: string }> }>(config, "pipelines?$top=1000");
  return folder ? value.filter((p) => p.folder === folder) : value;
}

export async function findPipeline(config: Config, name: string): Promise<{ id: number; name: string } | undefined> {
  const { value } = await ado<{ value: Array<{ id: number; name: string }> }>(
    config,
    `build/definitions?name=${encodeURIComponent(name)}&$top=2`,
  );
  return value.find((d) => d.name === name);
}

/** Whether environment <name> (e.g. orders-service-qa) exists. */
export async function environmentExists(config: Config, name: string): Promise<boolean> {
  const { value } = await ado<{ value: Array<{ name: string }> }>(
    config,
    `distributedtask/environments?name=${encodeURIComponent(name)}&$top=2`,
  );
  return value.some((e) => e.name === name);
}

/**
 * Queues a run of a YAML pipeline with runtime parameters. Empty values
 * are left out, so the caller's defaults apply (Azure DevOps rejects empty
 * strings for string parameters; the callers default them to " " and trim).
 */
export async function runPipeline(config: Config, pipelineId: number, parameters: Record<string, string>): Promise<{ id: number; url: string }> {
  const templateParameters = Object.fromEntries(Object.entries(parameters).filter(([, v]) => v !== ""));
  const run = await ado<{ id: number }>(config, `pipelines/${pipelineId}/runs`, { method: "POST", body: { templateParameters } });
  log.info("queued Azure DevOps run", { pipelineId, runId: run.id, parameters: Object.keys(templateParameters) });
  return { id: run.id, url: buildWebUrl(config, run.id) };
}

export async function getBuild(config: Config, buildId: number): Promise<AdoBuild> {
  const b = await ado<Omit<AdoBuild, "url">>(config, `build/builds/${buildId}`);
  return { ...b, url: buildWebUrl(config, buildId) };
}

/** Recent runs of one pipeline, newest first; `minTime` = queued at or after (ISO). */
export async function listBuilds(config: Config, definitionId: number, opts: { minTime?: string; top?: number } = {}): Promise<AdoBuild[]> {
  const q = `build/builds?definitions=${definitionId}&queryOrder=queueTimeDescending&$top=${opts.top ?? 10}` +
    (opts.minTime ? `&minTime=${encodeURIComponent(opts.minTime)}` : "");
  const { value } = await ado<{ value: Array<Omit<AdoBuild, "url">> }>(config, q);
  return value.map((b) => ({ ...b, url: buildWebUrl(config, b.id) }));
}

export async function getTimeline(config: Config, buildId: number): Promise<AdoTimelineRecord[]> {
  const t = await ado<{ records?: AdoTimelineRecord[] } | null>(config, `build/builds/${buildId}/timeline`);
  return (t?.records ?? []).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

export async function getLogText(config: Config, buildId: number, logId: number): Promise<string> {
  return ado<string>(config, `build/builds/${buildId}/logs/${logId}`, { text: true });
}

/** Polls a run until it completes; returns its result (succeeded, failed, canceled, ...). */
export async function waitForBuild(config: Config, buildId: number, timeoutMs = 30 * 60_000, intervalMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const b = await getBuild(config, buildId);
    if (b.status === "completed") return b.result ?? "unknown";
    if (Date.now() > deadline) throw new Error(`Azure DevOps run ${buildId} still ${b.status} after ${Math.round(timeoutMs / 60_000)} min. See ${b.url}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Why a run failed, in one line: the failed tasks and their error issues
 * (the first few), or pending checks (e.g. an authorization prompt).
 */
export async function failureSummary(config: Config, buildId: number): Promise<string> {
  try {
    const records = await getTimeline(config, buildId);
    const errors = records.flatMap((r) =>
      (r.issues ?? []).filter((i) => i.type === "error").map((i) => `[${r.name}] ${i.message}`),
    );
    const failed = records.filter((r) => r.type === "Task" && r.result === "failed").map((r) => r.name);
    const parts = [
      failed.length ? `failed: ${failed.join(", ")}` : "",
      errors.length ? errors.slice(0, 4).join(" | ") : "",
    ].filter(Boolean);
    return parts.join("; ").slice(0, 1200);
  } catch (err) {
    return `(couldn't read the run's timeline: ${(err as Error).message})`;
  }
}
