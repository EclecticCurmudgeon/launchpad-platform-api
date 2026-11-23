import type { Config } from "./config.js";
import { liveApplicationStatus } from "./argocd.js";
import { inCluster, kubeGet } from "./cluster.js";
import { createGithubClient } from "./github/client.js";
import { argocdAppUrl } from "./environments.js";
import { getJob } from "./jobs.js";
import { adoRunActivity } from "./azureDevOps/activity.js";
import { instanceName } from "./naming.js";
import { log } from "./util/log.js";

// What a job is doing right now (Phase 7, launchpad-platform-infra
// docs/archive/v2-build/15-phase7-plan.md, decisions L1/L2): for each GitHub
// run (or Azure DevOps run, src/azureDevOps/activity.ts) it dispatched, the jobs and steps with their status and the tail of
// each job's log; for operations on an environment, that environment's
// ArgoCD sync/health and its pods and recent events. Nothing is stored:
// GitHub and the cluster are read live (finished jobs' logs are cached in
// memory because they no longer change).

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z /;

/**
 * The last `lines` lines of a GitHub job log: no ANSI colours, no
 * timestamps, no blank runs, and nothing from GitHub's own clean-up at the
 * end (post-step "Post job cleanup." onwards), so the tail is the job's real
 * output (e.g. Terraform's result) rather than runner housekeeping.
 */
export function logTail(raw: string, lines: number): string[] {
  let out = raw
    .split(/\r?\n/)
    .map((l) => l.replace(TIMESTAMP, "").replace(ANSI, "").replace(/\s+$/, ""))
    .filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== ""));
  const cleanup = out.indexOf("Post job cleanup.");
  if (cleanup > 0) {
    // Drop the "##[group]Post ..." header that opens the clean-up, too.
    const start = /^##\[group\]Post /.test(out[cleanup - 1] ?? "") ? cleanup - 1 : cleanup;
    out = out.slice(0, start);
  }
  return out.slice(-lines);
}

export interface StepActivity {
  number: number;
  name: string;
  status: string;
  conclusion?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface GithubJobActivity {
  id: number | string;
  name: string;
  status: string;
  conclusion?: string | null;
  url: string;
  steps: StepActivity[];
  log?: string[];
  logNote?: string;
}

const finishedLogs = new Map<number, string[]>();

async function jobLog(config: Config, repo: string, jobId: number, finished: boolean, lines: number): Promise<{ log?: string[]; note?: string }> {
  const cached = finishedLogs.get(jobId);
  if (cached) return { log: cached.slice(-lines) };
  try {
    const octokit = createGithubClient(config);
    const { data } = await octokit.actions.downloadJobLogsForWorkflowRun({ owner: config.GITHUB_OWNER, repo, job_id: jobId });
    const tail = logTail(String(data), 400);
    if (finished) {
      finishedLogs.set(jobId, tail);
      if (finishedLogs.size > 300) finishedLogs.delete(finishedLogs.keys().next().value!);
    }
    return { log: tail.slice(-lines) };
  } catch (err: any) {
    if (err?.status === 404 || err?.status === 410) {
      return { note: finished ? "Log no longer available." : "GitHub shows this job's log once the job finishes; live progress is in the steps." };
    }
    throw err;
  }
}

interface Pod {
  metadata: { name: string; creationTimestamp: string };
  spec: { containers: Array<{ image: string }> };
  status: {
    phase: string;
    containerStatuses?: Array<{
      ready: boolean;
      restartCount: number;
      state?: { waiting?: { reason?: string; message?: string }; running?: object; terminated?: { reason?: string } };
    }>;
  };
}
interface KEvent {
  type: string;
  reason: string;
  message: string;
  involvedObject: { kind: string; name: string };
  lastTimestamp?: string | null;
  eventTime?: string | null;
  metadata: { creationTimestamp: string };
  count?: number;
}

async function clusterActivity(config: Config, app: string, env: string) {
  const ns = instanceName(app, env);
  const [live, pods, events] = await Promise.all([
    liveApplicationStatus(config, ns).catch(() => null),
    kubeGet<{ items: Pod[] }>(`/api/v1/namespaces/${ns}/pods`),
    kubeGet<{ items: KEvent[] }>(`/api/v1/namespaces/${ns}/events`),
  ]);
  const when = (e: KEvent) => e.lastTimestamp ?? e.eventTime ?? e.metadata.creationTimestamp;
  return {
    namespace: ns,
    argocdUrl: argocdAppUrl(config, app, env),
    application: live && { syncStatus: live.syncStatus, healthStatus: live.healthStatus },
    pods: (pods?.items ?? []).map((p) => {
      const c = p.status.containerStatuses?.[0];
      return {
        name: p.metadata.name,
        phase: p.status.phase,
        ready: c?.ready ?? false,
        restarts: c?.restartCount ?? 0,
        image: p.spec.containers[0]?.image.split(":").pop()?.slice(0, 12),
        waiting: c?.state?.waiting?.reason,
        startedAt: p.metadata.creationTimestamp,
      };
    }),
    events: (events?.items ?? [])
      .sort((a, b) => when(b).localeCompare(when(a)))
      .slice(0, 15)
      .map((e) => ({ at: when(e), type: e.type, reason: e.reason, object: `${e.involvedObject.kind}/${e.involvedObject.name}`, message: e.message, count: e.count })),
  };
}

/** Live activity of a job, or undefined if the API doesn't know the job (restarted). */
export async function getJobActivity(config: Config, jobId: string, logLines = 60) {
  const job = getJob(jobId);
  if (!job) return undefined;
  const octokit = createGithubClient(config);
  const runs = await Promise.all(
    job.runs.map(async (r) => {
      if (r.system === "azure-devops") return adoRunActivity(config, r, logLines, logTail);
      const [{ data: run }, { data: jobs }] = await Promise.all([
        octokit.actions.getWorkflowRun({ owner: config.GITHUB_OWNER, repo: r.repo, run_id: r.runId }),
        octokit.actions.listJobsForWorkflowRun({ owner: config.GITHUB_OWNER, repo: r.repo, run_id: r.runId, per_page: 50 }),
      ]);
      const ghJobs: GithubJobActivity[] = await Promise.all(
        jobs.jobs.map(async (j) => {
          const finished = j.status === "completed";
          const started = j.status !== "queued" && j.status !== "waiting";
          const { log: tail, note } = started ? await jobLog(config, r.repo, j.id, finished, logLines) : { log: undefined, note: "Waiting for a runner." };
          return {
            id: j.id,
            name: j.name,
            status: j.status,
            conclusion: j.conclusion,
            url: j.html_url ?? r.url,
            steps: (j.steps ?? []).map((s) => ({
              number: s.number,
              name: s.name,
              status: s.status,
              conclusion: s.conclusion,
              startedAt: s.started_at,
              completedAt: s.completed_at,
            })),
            log: tail,
            logNote: note,
          };
        }),
      );
      return { repo: r.repo, workflow: r.workflow, url: r.url, status: run.status, conclusion: run.conclusion, jobs: ghJobs };
    }),
  );
  let cluster: Awaited<ReturnType<typeof clusterActivity>> | undefined;
  if (job.env && inCluster()) {
    cluster = await clusterActivity(config, job.app, job.env).catch((err) => {
      log.warn("cluster activity unavailable", { app: job.app, env: job.env, error: String(err) });
      return undefined;
    });
  }
  return { jobId: job.id, kind: job.kind, app: job.app, env: job.env, status: job.status, steps: job.steps, runs, cluster };
}
