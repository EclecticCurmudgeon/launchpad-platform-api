import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeApps, pickInstances } from "./gitopsPaths.js";
import { validateEnvName } from "./naming.js";

test("instances come from applications/ when the app is there, else manifests/", () => {
  assert.deepEqual(pickInstances({ applications: ["qa", "ci"], manifests: ["ci"] }), { tree: "applications", envs: ["ci", "qa"] });
  assert.deepEqual(pickInstances({ applications: undefined, manifests: ["ci"] }), { tree: "manifests", envs: ["ci"] });
  assert.equal(pickInstances({ applications: undefined, manifests: undefined }), undefined);
});

test("applications/<app>/shared isn't an environment", () => {
  assert.deepEqual(pickInstances({ applications: ["shared", "ci"] }), { tree: "applications", envs: ["ci"] });
  assert.deepEqual(pickInstances({ applications: ["shared"], manifests: ["ci"] }), { tree: "manifests", envs: ["ci"] });
  assert.throws(() => validateEnvName("shared"), /shared values/);
});

test("apps are the union of both trees", () => {
  assert.deepEqual(mergeApps(["b", "a"], ["a", "c"], undefined), ["a", "b", "c"]);
});
