import { randomUUID } from "node:crypto";
import { log } from "./util/log.js";

// In-memory job registry (Phase 3 decision J1,
// launchpad-platform-infra/docs/archive/v2-build/10-phase3-plan.md). Long
// operations (scaffold, create/promote/destroy environment, decommission)
// return a job id at once and run in the background. A job records the
// API's own steps plus the GitHub workflow runs it dispatched. An API
// restart loses only this tracking, not the work: the runs continue in
// GitHub and get_service_status still shows the outcome.

export type JobStatus = "running" | "succeeded" | "failed";

export interface JobRun {
  /** Where the run lives; absent = a GitHub Actions run. */
  system?: "github" | "azure-devops";
  /** The repo (GitHub run), or the app repo an Azure DevOps pipeline reads. */
  repo: string;
  workflow: string;
  runId: number;
  url: string;
  conclusion?: string;
}

export interface Job {
  id: string;
  kind: string;
  app: string;
  env?: string;
  status: JobStatus;
  startedAt: string;
  finishedAt?: string;
  steps: Array<{ at: string; message: string }>;
  runs: JobRun[];
  result?: unknown;
  error?: string;
}

/** What a job body gets: record progress and dispatched runs. */
export interface JobContext {
  step(message: string): void;
  run(run: JobRun): void;
}

const MAX_JOBS = 200;
const jobs = new Map<string, Job>();

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function listJobs(app?: string): Job[] {
  return [...jobs.values()].filter((j) => !app || j.app === app).reverse();
}

/**
 * Starts `body` in the background and returns the job immediately. The
 * body's return value becomes job.result; a thrown error marks it failed.
 */
// Jobs that act on the whole app. One of these can't start while any other
// job for the app is running, and nothing starts while one runs: two
// overlapping decommissions once queued two destroy pipelines for the same
// environment, and the second failed after the first deleted the pipelines
// (launchpad-platform-infra handoff ledger 85).
const APP_WIDE = new Set(["scaffold_service", "decommission_service"]);

export function startJob(
  meta: { kind: string; app: string; env?: string },
  body: (ctx: JobContext) => Promise<unknown>,
): Job {
  const busy = [...jobs.values()].find(
    (j) => j.app === meta.app && j.status === "running" && (APP_WIDE.has(meta.kind) || APP_WIDE.has(j.kind)),
  );
  if (busy) {
    throw new Error(
      `${meta.app} already has a running ${busy.kind} job (${busy.id}); follow it with get_job and try again when it has finished.`,
    );
  }
  const job: Job = {
    id: randomUUID(),
    ...meta,
    status: "running",
    startedAt: new Date().toISOString(),
    steps: [],
    runs: [],
  };
  jobs.set(job.id, job);
  while (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value as string);

  const ctx: JobContext = {
    step(message) {
      job.steps.push({ at: new Date().toISOString(), message });
      log.info(`job ${job.kind}: ${message}`, { jobId: job.id, app: job.app, env: job.env });
    },
    run(run) {
      job.runs.push(run);
    },
  };

  void body(ctx).then(
    (result) => {
      job.status = "succeeded";
      job.result = result;
      job.finishedAt = new Date().toISOString();
      log.info(`job ${job.kind}: succeeded`, { jobId: job.id, app: job.app });
    },
    (err: unknown) => {
      job.status = "failed";
      job.error = err instanceof Error ? err.message : String(err);
      job.finishedAt = new Date().toISOString();
      log.error(`job ${job.kind}: failed`, { jobId: job.id, app: job.app, error: job.error });
    },
  );
  return job;
}

/** Test hook. */
export function _resetJobs(): void {
  jobs.clear();
}
