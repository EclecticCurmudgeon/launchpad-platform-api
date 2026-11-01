import { test } from "node:test";
import assert from "node:assert/strict";
import { logTail } from "./activity.js";

test("logTail strips timestamps and colours, collapses blank runs, keeps the end", () => {
  const raw = [
    "2026-11-01T10:00:00.1234567Z ##[group]Run terraform apply",
    "2026-11-01T10:00:01.0000000Z \x1b[32mApply complete!\x1b[0m Resources: 1 added",
    "2026-11-01T10:00:02.0000000Z ",
    "2026-11-01T10:00:02.1000000Z ",
    "2026-11-01T10:00:03.0000000Z done",
  ].join("\n");
  assert.deepEqual(logTail(raw, 10), ["##[group]Run terraform apply", "Apply complete! Resources: 1 added", "", "done"]);
  assert.deepEqual(logTail(raw, 1), ["done"]);
});
