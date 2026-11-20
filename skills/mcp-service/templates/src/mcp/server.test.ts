import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./server.js";
import { renderToolDocs } from "./toolDocs.js";
import { testConfig } from "../testing/config.js";

// The MCP contract, in-process (no network).
async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(testConfig()).connect(b);
  const client = new Client({ name: "contract-test", version: "1.0.0" });
  await client.connect(a);
  return client;
}

// UPDATE when you add or remove a tool.
const EXPECTED_TOOLS = ["create_item", "delete_item", "get_item", "get_job"];

test("registers exactly the expected tools", async () => {
  const c = await connect();
  assert.deepEqual((await c.listTools()).tools.map((t) => t.name).sort(), EXPECTED_TOOLS);
  await c.close();
});

test("every tool is described for an agent", async () => {
  const c = await connect();
  for (const t of (await c.listTools()).tools) {
    assert.ok(t.title, `${t.name}: no title`);
    assert.ok((t.description ?? "").length >= 40, `${t.name}: description too short`);
    for (const [n, s] of Object.entries(t.inputSchema.properties ?? {})) {
      assert.ok((s as { description?: string }).description, `${t.name}.${n}: input not described`);
    }
  }
  await c.close();
});

test("docs/tools.md is current (npm run docs:tools)", async () => {
  const doc = readFileSync(new URL("../../docs/tools.md", import.meta.url), "utf8");
  assert.equal(doc, await renderToolDocs(testConfig()));
});

// ADD a row per tool: invalid arguments and the field the error must name.
const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
  ["get_item", { name: "Not Valid" }, /name/],
  ["create_item", {}, /name/],
  ["delete_item", { name: "a" }, /confirm/],
];
for (const [tool, args, field] of invalid) {
  test(`${tool} rejects ${JSON.stringify(args)}`, async () => {
    const c = await connect();
    const res = await c.callTool({ name: tool, arguments: args });
    assert.equal(res.isError, true);
    const text = (res.content as Array<{ text?: string }>).map((x) => x.text ?? "").join(" ");
    assert.match(text, /validation/i);
    assert.match(text, field);
    await c.close();
  });
}

test("a rule the schema can't express is an error that says what to do", async () => {
  const c = await connect();
  const res = await c.callTool({ name: "delete_item", arguments: { name: "a", confirm: "b" } });
  assert.equal(res.isError, true);
  assert.match((res.content as Array<{ text: string }>)[0].text, /confirm="a"/);
  await c.close();
});

test("a long operation returns a job id, and get_job reports the result", async () => {
  const c = await connect();
  const started = JSON.parse((await c.callTool({ name: "create_item", arguments: { name: "alpha" } })).content[0].text as string);
  assert.equal(started.status, "running");
  let job: { status: string; result?: { name: string } } = { status: "running" };
  for (let i = 0; i < 50 && job.status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 10));
    job = JSON.parse((await c.callTool({ name: "get_job", arguments: { jobId: started.jobId } })).content[0].text as string);
  }
  assert.equal(job.status, "succeeded");
  assert.equal(job.result?.name, "alpha");
  await c.close();
});
