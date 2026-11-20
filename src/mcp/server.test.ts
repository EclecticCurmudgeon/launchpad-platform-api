import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createLaunchpadMcpServer } from "./server.js";
import { renderToolDocs } from "./toolDocs.js";
import { testConfig } from "../testing/config.js";

// The MCP contract: which tools exist, that each is described, and that
// invalid input is rejected by the schema before any handler (and so any
// GitHub or Azure call) runs. Uses an in-process client, no network.

async function connect() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createLaunchpadMcpServer(testConfig()).connect(serverSide);
  const client = new Client({ name: "contract-test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

export const EXPECTED_TOOLS = [
  "create_environment", "decommission_service", "deploy", "destroy_environment",
  "get_app_logs", "get_costs", "get_environment_settings", "get_job", "get_job_activity",
  "get_service_status", "list_apps", "list_secrets", "promote", "scaffold_service",
  "set_secret", "update_environment_settings", "update_service",
];

test("registers exactly the documented tools", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED_TOOLS);
  await client.close();
});

test("every tool has a title, a description and an object input schema", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  for (const t of tools) {
    assert.ok(t.title, `${t.name} has no title`);
    assert.ok((t.description ?? "").length >= 40, `${t.name}'s description is too short to guide an agent`);
    assert.equal(t.inputSchema.type, "object", `${t.name}'s input schema is not an object`);
  }
  await client.close();
});

test("required inputs are the ones the docs promise", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const required = Object.fromEntries(tools.map((t) => [t.name, [...(t.inputSchema.required ?? [])].sort()]));
  assert.deepEqual(required.scaffold_service, ["appName"]);
  assert.deepEqual(required.destroy_environment, ["appName", "confirm", "env"]);
  assert.deepEqual(required.set_secret, ["appName", "env", "name", "value"]);
  assert.deepEqual(required.promote, ["appName", "from", "to"]);
  await client.close();
});

test("docs/mcp-api/tools.md is up to date (npm run docs:tools)", async () => {
  const doc = readFileSync(new URL("../../docs/mcp-api/tools.md", import.meta.url), "utf8");
  assert.equal(doc, await renderToolDocs(testConfig()), "docs/mcp-api/tools.md is stale: run npm run docs:tools");
  for (const name of EXPECTED_TOOLS) assert.match(doc, new RegExp(`^### \`${name}\``, "m"), `tools.md has no section for ${name}`);
});

const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
  ["scaffold_service", { appName: "shop", repoLayout: "triple" }, /repoLayout/],
  ["scaffold_service", {}, /appName/],
  ["get_app_logs", { appName: "shop", env: "qa", lines: 0 }, /lines/],
  ["get_app_logs", { appName: "Shop!", env: "qa" }, /appName/],
  ["update_environment_settings", { appName: "shop", env: "qa", probes: { liveness: { bogus: 1 } } }, /bogus/],
  ["destroy_environment", { appName: "shop", env: "qa" }, /confirm/],
];

for (const [tool, args, field] of invalid) {
  test(`${tool} rejects invalid input ${JSON.stringify(args)}`, async () => {
    const client = await connect();
    const res = await client.callTool({ name: tool, arguments: args }).catch((err: Error) => ({ isError: true, content: [{ type: "text", text: err.message }] }));
    assert.equal(res.isError, true, "expected an error result");
    const text = (res.content as Array<{ text?: string }>).map((c) => c.text ?? "").join(" ");
    assert.match(text, /validation/i);
    assert.match(text, field);
    await client.close();
  });
}
