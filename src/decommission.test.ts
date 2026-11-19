import { test } from "node:test";
import assert from "node:assert/strict";
import { planDecommission, type DecommissionFindings } from "./decommission.js";

const full: DecommissionFindings = {
  environments: ["ci", "qa"],
  sourceRepo: "scaffolded",
  infraRepo: "scaffolded",
  infraSupportsDestroy: true,
  adoPipelines: true,
  sourceCredential: true,
  infraCredential: true,
};

const order = (f: DecommissionFindings) =>
  planDecommission("orders-service", f).steps.map((s) => `${s.step}:${s.action}`);

test("a scaffolded app destroys every environment first, repos last", () => {
  const plan = planDecommission("orders-service", full);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(order(full), [
    "destroy-environments:run",
    "delete-pipelines:run",
    "delete-federated-credentials:run",
    "delete-infra-repo:run",
    "delete-source-repo:run",
  ]);
  assert.match(plan.steps[0].detail, /ci, qa/);
});

test("nothing found means every step is skipped", () => {
  const none: DecommissionFindings = {
    environments: [],
    sourceRepo: "absent",
    infraRepo: "absent",
    infraSupportsDestroy: false,
    sourceCredential: false,
    infraCredential: false,
  };
  assert.ok(order(none).every((s) => s.endsWith(":skip")));
});

test("a re-run after a partial teardown only runs what's left", () => {
  const partial = { ...full, environments: [], infraRepo: "absent" as const, infraCredential: false };
  assert.deepEqual(order(partial), [
    "destroy-environments:skip",
    "delete-pipelines:run",
    "delete-federated-credentials:run",
    "delete-infra-repo:skip",
    "delete-source-repo:run",
  ]);
});

test("repos not made by scaffold_service block the whole run", () => {
  assert.equal(planDecommission("x", { ...full, sourceRepo: "foreign" }).blockers.length, 1);
  assert.equal(planDecommission("x", { ...full, infraRepo: "foreign" }).blockers.length >= 1, true);
});

test("environments left without an infra repo block the run with instructions", () => {
  const b = planDecommission("orders-service", { ...full, infraRepo: "absent" }).blockers;
  assert.equal(b.length, 1);
  assert.match(b[0], /no orders-service-infra repo/);
});

test("a GitHub-only app (no Azure DevOps pipelines) skips delete-pipelines", () => {
  assert.deepEqual(order({ ...full, adoPipelines: false })[1], "delete-pipelines:skip");
});

test("a single-repo app deletes its one repo once, after its environments", () => {
  const single: DecommissionFindings = { ...full, repoLayout: "single", infraCredential: true, sourceCredential: true };
  const plan = planDecommission("orders-service", single);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(
    plan.steps.map((s) => `${s.step}:${s.action}`),
    ["destroy-environments:run", "delete-pipelines:run", "delete-federated-credentials:run", "delete-infra-repo:skip", "delete-source-repo:run"],
  );
  assert.equal(plan.steps[2].detail, "credentials for orders-service");
  assert.equal(plan.steps[4].detail, "orders-service");
  assert.match(plan.leftovers[0], /orders-service-src:\*/);
});
