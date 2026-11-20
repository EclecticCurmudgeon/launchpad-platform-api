import { randomUUID } from "node:crypto";
import { log } from "./log.js";

// In-memory registry for long operations: the tool returns a job id at
// once; get_job reports progress. A restart loses the tracking, so write
// operations to be re-runnable.
export interface Job {
  id: string;
  kind: string;
  subject: string;
  status: "running" | "succeeded" | "failed";
  startedAt: string;
  finishedAt?: string;
  steps: Array<{ at: string; message: string }>;
  result?: unknown;
  error?: string;
}
export interface JobContext {
  step(message: string): void;
}

const MAX = 200;
const jobs = new Map<string, Job>();
export const getJob = (id: string) => jobs.get(id);
export const listJobs = () => [...jobs.values()].reverse();

export function startJob(meta: { kind: string; subject: string }, body: (ctx: JobContext) => Promise<unknown>): Job {
  const job: Job = { id: randomUUID(), ...meta, status: "running", startedAt: new Date().toISOString(), steps: [] };
  jobs.set(job.id, job);
  while (jobs.size > MAX) jobs.delete(jobs.keys().next().value as string);
  const ctx: JobContext = {
    step(message) {
      job.steps.push({ at: new Date().toISOString(), message });
      log.info(`job ${job.kind}: ${message}`, { jobId: job.id, subject: job.subject });
    },
  };
  void body(ctx).then(
    (result) => Object.assign(job, { status: "succeeded", result, finishedAt: new Date().toISOString() }),
    (err: unknown) => {
      Object.assign(job, { status: "failed", error: err instanceof Error ? err.message : String(err), finishedAt: new Date().toISOString() });
      log.error(`job ${job.kind}: failed`, { jobId: job.id, error: job.error });
    },
  );
  return job;
}
