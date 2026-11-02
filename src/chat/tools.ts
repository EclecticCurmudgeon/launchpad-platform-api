import type Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Config } from "../config.js";
import { createLaunchpadMcpServer } from "../mcp/server.js";

// Claude's tool definitions are the API's own MCP tools, listed in-process,
// so the chat drafts exactly what the portal's forms (and agents) can run.
// Claude never runs them: every tool_use comes back to the browser as a
// draft that the user reviews and runs (owner decision C2).

let cached: Anthropic.Tool[] | undefined;

export async function chatTools(config: Config): Promise<Anthropic.Tool[]> {
  if (cached) return cached;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createLaunchpadMcpServer(config);
  await server.connect(serverSide);
  const client = new Client({ name: "launchpad-chat", version: "1.0.0" });
  await client.connect(clientSide);
  try {
    const { tools: all } = await client.listTools();
    // Never through Claude: secret values (set_secret) and anything not an
    // operation the chat drafts for the user.
    const tools = all.filter((t) => t.name !== "set_secret");
    // Sorted, so the request prefix (and the prompt cache) stays stable.
    cached = tools
      .map((t) => ({
        name: t.name,
        description: t.description ?? t.title ?? t.name,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
        // Tool input arrives as it's generated; the draft form and the MCP
        // tool both validate it before anything runs.
        eager_input_streaming: true,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return cached;
  } finally {
    await client.close();
  }
}
