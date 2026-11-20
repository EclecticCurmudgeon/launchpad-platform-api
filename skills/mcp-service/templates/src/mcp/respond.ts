import type { Job } from "../jobs.js";

/** A tool result holding JSON. */
export function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/** The result of a tool that started a background job. */
export function jobStarted(job: Job, what: string) {
  return json({ jobId: job.id, status: job.status, message: `${what}: started. Follow it with get_job { "jobId": "${job.id}" }.` });
}
