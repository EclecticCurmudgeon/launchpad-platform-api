import { test } from "node:test";
import assert from "node:assert/strict";
import { _resetJobs, getJob, listJobs, startJob } from "./jobs.js";

const settle = () => new Promise((r) => setTimeout(r, 10));

test("a job returns at once, then records steps, runs and its result", async () => {
  _resetJobs();
  const job = startJob({ kind: "t", app: "a", env: "ci" }, async (ctx) => {
    ctx.step("one");
    ctx.run({ repo: "a-infra", workflow: "w.yml", runId: 1, url: "u" });
    return { ok: true };
  });
  assert.equal(job.status, "running");
  await settle();
  const done = getJob(job.id)!;
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.result, { ok: true });
  assert.equal(done.steps[0].message, "one");
  assert.equal(done.runs[0].runId, 1);
  assert.ok(done.finishedAt);
});

test("a thrown error marks the job failed with its message", async () => {
  _resetJobs();
  const job = startJob({ kind: "t", app: "b" }, async () => {
    throw new Error("boom");
  });
  await settle();
  assert.equal(getJob(job.id)!.status, "failed");
  assert.equal(getJob(job.id)!.error, "boom");
});

test("listJobs filters by app, newest first", async () => {
  _resetJobs();
  startJob({ kind: "t", app: "x" }, async () => 1);
  startJob({ kind: "t", app: "y" }, async () => 2);
  const second = startJob({ kind: "t", app: "x" }, async () => 3);
  await settle();
  const xs = listJobs("x");
  assert.equal(xs.length, 2);
  assert.equal(xs[0].id, second.id);
});
