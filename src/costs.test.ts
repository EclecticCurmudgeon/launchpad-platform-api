import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeCosts } from "./costs.js";

test("costs are grouped into platform, app environments and other, with month-to-date and the latest day", () => {
  const cols = [{ name: "Cost" }, { name: "UsageDate" }, { name: "ResourceGroupName" }, { name: "Currency" }];
  const rows = [
    [1.0, 20261101, "launchpad-rg", "USD"],
    [2.0, 20261102, "launchpad-rg", "USD"],
    [3.333, 20261102, "MC_launchpad-rg_launchpad-aks_eastus", "USD"],
    [0.5, 20261101, "orders-service-ci-rg", "USD"],
    [0.25, 20261102, "orders-service-ci-rg", "USD"],
    [0.1, 20261102, "my-multi-part-app-qa-rg", "USD"],
    [0.05, 20261102, "launchpad-tfstate", "USD"],
  ];
  const r = summarizeCosts(cols, rows, ["launchpad-rg"], "now");
  assert.equal(r.latestDay, "2026-11-02");
  assert.equal(r.platform.monthToDate, 6.383);
  assert.equal(r.platform.latestDay, 5.383);
  assert.deepEqual(
    r.environments.map((e) => [e.app, e.env, e.monthToDate, e.latestDay]),
    [["orders-service", "ci", 0.75, 0.25], ["my-multi-part-app", "qa", 0.1, 0.1]],
  );
  // launchpad-* groups (e.g. Terraform state) are the platform's, never an app environment.
  assert.deepEqual(r.other, []);
  assert.ok(r.platform.resourceGroups.some((g) => g.resourceGroup === "launchpad-tfstate"));
});
