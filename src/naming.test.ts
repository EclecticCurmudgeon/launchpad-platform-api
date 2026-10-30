import { test } from "node:test";
import assert from "node:assert/strict";
import { infraRepoName, instanceName, sourceRepoName, validateAppName, validateEnvName } from "./naming.js";

test("repo, image and instance names", () => {
  assert.equal(sourceRepoName("orders-service"), "orders-service-src");
  assert.equal(infraRepoName("orders-service"), "orders-service-infra");
  assert.equal(instanceName("orders-service", "qa"), "orders-service-qa");
});

test("app and env name rules", () => {
  assert.doesNotThrow(() => validateAppName("orders-service"));
  assert.throws(() => validateAppName("Orders"));
  assert.throws(() => validateAppName("launchpad-gitops"));
  assert.doesNotThrow(() => validateEnvName("ci"));
  assert.doesNotThrow(() => validateEnvName("staging1"));
  assert.throws(() => validateEnvName("q"));
  assert.throws(() => validateEnvName("qa-1"));
  assert.throws(() => validateEnvName("toolongname"));
});
