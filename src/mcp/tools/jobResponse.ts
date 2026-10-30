import type { Job } from "../../jobs.js";

/** The MCP response for a tool that started a background job. */
export function jobStarted(job: Job, what: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          { jobId: job.id, status: job.status, message: `${what}: started. Follow it with get_job { "jobId": "${job.id}" }.` },
          null,
          2,
        ),
      },
    ],
  };
}

export function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}
