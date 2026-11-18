import { test } from "node:test";
import assert from "node:assert/strict";
import { choosePipelines, toPipelineParameters } from "./appPipelines.js";
import { jobsFromTimeline, runStatus } from "./azureDevOps/activity.js";

test("GitHub input names become the pipelines' parameter names", () => {
  assert.deepEqual(
    toPipelineParameters({ env: "qa", image_tag: "abc", image_from: "", secret_names: "a,b", confirm_remove: "sql", port: "8080" }),
    { env: "qa", imageTag: "abc", imageFrom: "", secretNames: "a,b", confirmRemove: "sql", port: "8080" },
  );
});

test("an Azure DevOps timeline maps to GitHub-style jobs and steps", () => {
  const jobs = jobsFromTimeline(
    [
      { id: "s", type: "Stage", name: "Apply", state: "inProgress" },
      { id: "j", parentId: "s", type: "Job", name: "apply", state: "inProgress", log: { id: 7 } },
      { id: "t2", parentId: "j", type: "Task", name: "Terraform apply", order: 2, state: "inProgress" },
      { id: "t1", parentId: "j", type: "Task", name: "Checkout", order: 1, state: "completed", result: "succeeded" },
      { id: "t3", parentId: "j", type: "Task", name: "Render", order: 3, state: "pending" },
    ].sort((a: any, b: any) => (a.order ?? 0) - (b.order ?? 0)),
    "https://dev.azure.com/o/p/_build/results?buildId=1",
  );
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, "in_progress");
  assert.equal(jobs[0].conclusion, null);
  assert.deepEqual(
    jobs[0].steps.map((s) => [s.number, s.name, s.status, s.conclusion]),
    [
      [1, "Checkout", "completed", "success"],
      [2, "Terraform apply", "in_progress", null],
      [3, "Render", "queued", null],
    ],
  );
});

test("run status: failed and canceled runs read like GitHub conclusions", () => {
  assert.deepEqual(runStatus({ status: "completed", result: "failed" }), { status: "completed", conclusion: "failure" });
  assert.deepEqual(runStatus({ status: "completed", result: "canceled" }), { status: "completed", conclusion: "cancelled" });
  assert.deepEqual(runStatus({ status: "inProgress" }), { status: "in_progress", conclusion: null });
});

test("a new app's pipelines: the caller's choice, else the platform default", () => {
  const base = { platformDefault: "azure-devops" as const, adoEnabled: true };
  assert.equal(choosePipelines(base), "azure-devops");
  assert.equal(choosePipelines({ ...base, requested: "github" }), "github");
  assert.equal(choosePipelines({ ...base, platformDefault: "github" }), "github");
  assert.equal(choosePipelines({ ...base, platformDefault: "github", requested: "azure-devops" }), "azure-devops");
});

test("Azure DevOps can't be chosen when it isn't configured", () => {
  assert.throws(() => choosePipelines({ platformDefault: "github", adoEnabled: false, requested: "azure-devops" }), /isn't configured/);
  assert.equal(choosePipelines({ platformDefault: "github", adoEnabled: false }), "github");
});

test("a resumed Azure DevOps scaffold stays on Azure DevOps", () => {
  const resumed = { platformDefault: "github" as const, adoEnabled: true, resumedOn: "azure-devops" as const };
  assert.equal(choosePipelines(resumed), "azure-devops");
  assert.equal(choosePipelines({ ...resumed, requested: "azure-devops" }), "azure-devops");
  assert.throws(() => choosePipelines({ ...resumed, requested: "github" }), /earlier scaffold/);
});
