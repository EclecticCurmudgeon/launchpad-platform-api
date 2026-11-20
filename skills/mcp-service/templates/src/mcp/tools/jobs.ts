import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getJob, listJobs } from "../../jobs.js";
import { json } from "../respond.js";

export function registerJobTools(server: McpServer) {
  server.registerTool(
    "get_job",
    {
      title: "Get a job's progress",
      description:
        "With jobId: the job's status (running, succeeded, failed), steps so far, and its result or error. " +
        "Without: recent jobs, newest first. Jobs are kept in memory and lost on restart.",
      inputSchema: { jobId: z.string().optional().describe("The id a tool returned.") },
    },
    async ({ jobId }) =>
      json(jobId ? (getJob(jobId) ?? { jobId, found: false, message: "Unknown job (the service may have restarted)." }) : listJobs()),
  );
}
