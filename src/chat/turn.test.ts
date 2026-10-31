import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { buildUserMessage, NOT_RUN, pendingToolUses } from "./turn.js";

const withDrafts: Anthropic.MessageParam[] = [
  { role: "user", content: "promote ci to qa and show me qa" },
  {
    role: "assistant",
    content: [
      { type: "text", text: "Here are two drafts." },
      { type: "tool_use", id: "t1", name: "promote", input: { appName: "a", from: "ci", to: "qa" } },
      { type: "tool_use", id: "t2", name: "get_service_status", input: { appName: "a" } },
    ],
  },
];

test("open drafts are the last assistant message's tool_use ids", () => {
  assert.deepEqual(pendingToolUses(withDrafts), ["t1", "t2"]);
  assert.deepEqual(pendingToolUses([{ role: "user", content: "hi" }]), []);
});

test("every open draft gets a result; skipped ones are marked not run", () => {
  const m = buildUserMessage(withDrafts, { toolResults: [{ toolUseId: "t1", content: "{\"jobId\":\"j\"}" }] });
  assert.deepEqual(m.content, [
    { type: "tool_result", tool_use_id: "t1", content: "{\"jobId\":\"j\"}" },
    { type: "tool_result", tool_use_id: "t2", content: NOT_RUN },
  ]);
});

test("typing instead of running drafts answers them as not run, then the text", () => {
  const m = buildUserMessage(withDrafts, { text: "actually, never mind" });
  const blocks = m.content as Anthropic.ContentBlockParam[];
  assert.equal(blocks.length, 3);
  assert.equal(blocks[2]!.type, "text");
});

test("a failed run is passed on as an error result", () => {
  const m = buildUserMessage(withDrafts, { toolResults: [{ toolUseId: "t2", content: "boom", isError: true }] });
  assert.deepEqual((m.content as any[])[1], { type: "tool_result", tool_use_id: "t2", content: "boom", is_error: true });
});

test("rejects results for drafts that aren't open, and empty turns", () => {
  assert.throws(() => buildUserMessage(withDrafts, { toolResults: [{ toolUseId: "x", content: "" }] }), /No open draft x/);
  assert.throws(() => buildUserMessage([{ role: "user", content: "hi" }], { text: "  " }), /Send a message/);
});
