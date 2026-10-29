import { test } from "node:test";
import assert from "node:assert/strict";
import { planDecommission, type DecommissionFindings } from "./decommission.js";

const full: DecommissionFindings = {
  gitopsFiles: ["manifests/inventory-service/instance.yaml", "manifests/inventory-service/values.yaml"],
  sourceRepo: "scaffolded",
  infraRepo: "scaffolded",
  infraSupportsDestroy: true,
  sourceCredential: true,
  infraCredential: true,
};

const order = (f: DecommissionFindings) =>
  planDecommission("inventory-service", f).steps.map((s) => `${s.step}:${s.action}`);

test("a fully scaffolded app runs every step, gitops first and repos last", () => {
  const plan = planDecommission("inventory-service", full);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(order(full), [
    "remove-gitops-folder:run",
    "terraform-destroy:run",
    "delete-federated-credentials:run",
    "delete-infra-repo:run",
    "delete-source-repo:run",
  ]);
});

test("nothing found means every step is skipped", () => {
  const none: DecommissionFindings = {
    gitopsFiles: [],
    sourceRepo: "absent",
    infraRepo: "absent",
    infraSupportsDestroy: false,
    sourceCredential: false,
    infraCredential: false,
  };
  assert.ok(order(none).every((s) => s.endsWith(":skip")));
  assert.ok(planDecommission("inventory-service", none).leftovers.some((l) => l.includes("inventory-service-rg")));
});

test("a re-run after a partial teardown only runs what's left", () => {
  const partial = { ...full, gitopsFiles: [], infraRepo: "absent" as const, infraCredential: false };
  assert.deepEqual(order(partial), [
    "remove-gitops-folder:skip",
    "terraform-destroy:skip",
    "delete-federated-credentials:run",
    "delete-infra-repo:skip",
    "delete-source-repo:run",
  ]);
});

test("repos not made by scaffold_service block the whole run", () => {
  assert.equal(planDecommission("x", { ...full, sourceRepo: "foreign" }).blockers.length, 1);
  assert.equal(planDecommission("x", { ...full, infraRepo: "foreign" }).blockers.length, 1);
});

test("an infra repo without the destroy input blocks the run", () => {
  const blockers = planDecommission("orders-service", { ...full, infraSupportsDestroy: false }).blockers;
  assert.equal(blockers.length, 1);
  assert.match(blockers[0], /orders-service-infra.*destroy input/);
});
