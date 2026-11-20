import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../config.js";
import { startJob } from "../../jobs.js";
import { jobStarted, json } from "../respond.js";

// REPLACE: an example tool group. Keep handlers thin: validate (zod), call
// one operation, respond. Put real logic in operation modules with no MCP
// imports.

const name = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,39}$/, "lowercase letters, digits and hyphens; starts with a letter")
  .describe("The item's name.");

const items = new Map<string, { name: string; createdAt: string }>();

export function registerExampleTools(server: McpServer, _config: Config) {
  server.registerTool(
    "get_item",
    {
      title: "Get an item",
      description: "Returns one item by name, or { found: false } when there is none. Read-only.",
      inputSchema: { name },
    },
    async ({ name }) => json(items.get(name) ?? { name, found: false }),
  );

  server.registerTool(
    "create_item",
    {
      title: "Create an item (long operation)",
      description:
        "Creates an item in the background and returns a job id at once; follow it with get_job. " +
        "Re-running for an existing name is safe: it returns the existing item.",
      inputSchema: { name },
    },
    async ({ name }) => {
      const job = startJob({ kind: "create_item", subject: name }, async (ctx) => {
        const existing = items.get(name);
        if (existing) return existing;
        ctx.step(`creating ${name}`);
        const item = { name, createdAt: new Date().toISOString() };
        items.set(name, item);
        return item;
      });
      return jobStarted(job, `Creating ${name}`);
    },
  );

  server.registerTool(
    "delete_item",
    {
      title: "Delete an item",
      description: "Deletes one item. Destructive: requires confirm set to exactly the item's name.",
      inputSchema: { name, confirm: z.string().describe("Must equal name exactly.") },
    },
    async ({ name, confirm }) => {
      if (confirm !== name) throw new Error(`To delete ${name}, pass confirm="${name}".`);
      return json({ name, deleted: items.delete(name) });
    },
  );
}
