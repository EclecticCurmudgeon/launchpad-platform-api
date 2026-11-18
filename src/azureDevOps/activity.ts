import type { Config } from "../config.js";
import { getBuild, getLogText, getTimeline, type AdoBuild, type AdoTimelineRecord } from "./client.js";

// get_job_activity for Azure DevOps runs (evolution step A5): the run's
// jobs and tasks in the same shape as GitHub's jobs and steps, so the
// portal's Activity view and MCP callers read both alike.

export interface RunJobActivity {
  id: number | string;
  name: string;
  /** queued | in_progress | completed (GitHub's words) */
  status: string;
  /** success | failure | cancelled | skipped (GitHub's words) */
  conclusion?: string | null;
  url: string;
  steps: Array<{ number: number; name: string; status: string; conclusion?: string | null; startedAt?: string | null; completedAt?: string | null }>;
  log?: string[];
  logNote?: string;
}

const STATE: Record<string, string> = { pending: "queued", inProgress: "in_progress", completed: "completed" };
const RESULT: Record<string, string> = {
  succeeded: "success",
  succeededWithIssues: "success",
  partiallySucceeded: "success",
  failed: "failure",
  canceled: "cancelled",
  skipped: "skipped",
  abandoned: "cancelled",
};
const BUILD_STATUS: Record<string, string> = { notStarted: "queued", postponed: "queued", inProgress: "in_progress", cancelling: "in_progress", completed: "completed" };

export const runStatus = (b: Pick<AdoBuild, "status" | "result">) => ({
  status: BUILD_STATUS[b.status] ?? b.status,
  conclusion: b.status === "completed" ? (RESULT[b.result ?? ""] ?? b.result ?? null) : null,
});

/** Pure: timeline records to jobs with their tasks (no logs). */
export function jobsFromTimeline(records: AdoTimelineRecord[], url: string): RunJobActivity[] {
  return records
    .filter((r) => r.type === "Job")
    .map((j) => ({
      id: j.id,
      name: j.name,
      status: STATE[j.state ?? ""] ?? j.state ?? "queued",
      conclusion: j.state === "completed" ? (RESULT[j.result ?? ""] ?? j.result ?? null) : null,
      url,
      steps: records
        .filter((t) => t.parentId === j.id && t.type === "Task")
        .map((t, i) => ({
          number: t.order ?? i + 1,
          name: t.name,
          status: STATE[t.state ?? ""] ?? t.state ?? "queued",
          conclusion: t.state === "completed" ? (RESULT[t.result ?? ""] ?? t.result ?? null) : null,
          startedAt: t.startTime,
          completedAt: t.finishTime,
        })),
    }));
}

const finishedLogs = new Map<string, string[]>();

/** One Azure DevOps run's activity; `tail` cleans a raw log (activity.ts logTail). */
export async function adoRunActivity(
  config: Config,
  run: { workflow: string; runId: number; url: string },
  logLines: number,
  tail: (raw: string, lines: number) => string[],
) {
  const [build, records] = await Promise.all([getBuild(config, run.runId), getTimeline(config, run.runId)]);
  const byId = new Map(records.map((r) => [r.id, r]));
  const jobs = await Promise.all(
    jobsFromTimeline(records, run.url).map(async (j) => {
      // A failed job shows its first failed task's log (the job log's tail is
      // only "Finalize Job"); otherwise the job's own log.
      const failedTask = j.conclusion === "failure"
        ? records.find((r) => r.parentId === String(j.id) && r.type === "Task" && r.result === "failed" && r.log?.id)
        : undefined;
      const logId = failedTask?.log?.id ?? byId.get(String(j.id))?.log?.id;
      if (j.status === "queued") return { ...j, logNote: "Waiting for an agent." };
      if (!logId) return { ...j, logNote: "Azure DevOps shows this job's log once it has output." };
      const key = `${run.runId}/${logId}`;
      const cached = finishedLogs.get(key);
      if (cached) return { ...j, log: cached.slice(-logLines), ...(failedTask ? { logNote: `Log of the failed task: ${failedTask.name}.` } : {}) };
      const lines = tail(await getLogText(config, run.runId, logId), 400);
      if (j.status === "completed") {
        finishedLogs.set(key, lines);
        if (finishedLogs.size > 300) finishedLogs.delete(finishedLogs.keys().next().value!);
      }
      return { ...j, log: lines.slice(-logLines), ...(failedTask ? { logNote: `Log of the failed task: ${failedTask.name}.` } : {}) };
    }),
  );
  return { repo: "Azure DevOps", workflow: run.workflow, url: run.url, ...runStatus(build), jobs };
}
