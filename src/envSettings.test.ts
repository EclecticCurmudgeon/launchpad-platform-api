import { test } from "node:test";
import assert from "node:assert/strict";
import { pruneSettings } from "./envSettings.js";

test("pruneSettings keeps only what was set", () => {
  assert.deepEqual(
    pruneSettings({
      replicas: 2,
      resources: { requests: { cpu: "", memory: "128Mi" }, limits: {} },
      probes: { readiness: { path: "/healthz" } },
      env: [],
    }),
    { replicas: 2, resources: { requests: { memory: "128Mi" } }, probes: { readiness: { path: "/healthz" } } },
  );
  assert.deepEqual(pruneSettings({ env: [], resources: {} }), {});
});
