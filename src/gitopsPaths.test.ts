import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeApps, pickInstances } from "./gitopsPaths.js";
import { validateEnvName } from "./naming.js";

test("instances come from applications/", () => {
  assert.deepEqual(pickInstances({ applications: ["qa", "ci"] }), { tree: "applications", envs: ["ci", "qa"] });
  assert.equal(pickInstances({ applications: undefined }), undefined);
  assert.equal(pickInstances({ applications: [] }), undefined);
});

test("applications/<app>/shared isn't an environment", () => {
  assert.deepEqual(pickInstances({ applications: ["shared", "ci"] }), { tree: "applications", envs: ["ci"] });
  assert.equal(pickInstances({ applications: ["shared"] }), undefined);
  assert.throws(() => validateEnvName("shared"), /shared values/);
});

test("apps are the sorted union of the listings", () => {
  assert.deepEqual(mergeApps(["b", "a"], ["a", "c"], undefined), ["a", "b", "c"]);
});
