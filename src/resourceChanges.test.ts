import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmRemoval, resourceDiff, sameResources, wantedResources } from "./resourceChanges.js";

test("wanted = applied minus pending removal", () => {
  assert.deepEqual(wantedResources({ resources: ["storage", "redis", "keyvault"], pendingRemoval: ["redis"] }), ["keyvault", "storage"]);
  assert.deepEqual(wantedResources(undefined), []);
});

test("sameResources ignores order and duplicates", () => {
  assert.ok(sameResources(["storage", "keyvault"], ["keyvault", "storage", "storage"]));
  assert.ok(!sameResources(["storage"], ["storage", "redis"]));
});

test("resourceDiff", () => {
  assert.deepEqual(resourceDiff(["storage", "keyvault"], ["storage", "redis"]), { added: ["redis"], removed: ["keyvault"] });
});

test("confirmRemoval applies wanted plus unconfirmed pending", () => {
  const inst = { resources: ["storage", "redis", "sql"], pendingRemoval: ["redis", "sql"] };
  assert.deepEqual(confirmRemoval(inst, ["redis"]), ["sql", "storage"]);
  assert.deepEqual(confirmRemoval(inst, ["redis", "sql"]), ["storage"]);
});

test("confirmRemoval refuses non-pending or empty confirmations", () => {
  const inst = { resources: ["storage", "redis"], pendingRemoval: ["redis"] };
  assert.throws(() => confirmRemoval(inst, ["storage"]), /Nothing to confirm for storage/);
  assert.throws(() => confirmRemoval(inst, []), /at least one/);
  assert.throws(() => confirmRemoval({ resources: ["storage"] }, ["storage"]), /pending removal is empty/);
});
