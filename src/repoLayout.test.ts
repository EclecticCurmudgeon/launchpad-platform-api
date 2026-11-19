import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseRepoLayout, reposFor } from "./repoLayout.js";

test("split and single name the app's repos and Terraform folder", () => {
  assert.deepEqual(reposFor("shop", "split"), { layout: "split", src: "shop-src", infra: "shop-infra", infraDir: "" });
  assert.deepEqual(reposFor("shop", "single"), { layout: "single", src: "shop", infra: "shop", infraDir: "infrastructure/" });
});

test("a new app's layout: the caller's choice, else the platform default", () => {
  assert.equal(chooseRepoLayout({ platformDefault: "split" }), "split");
  assert.equal(chooseRepoLayout({ platformDefault: "split", requested: "single" }), "single");
  assert.equal(chooseRepoLayout({ platformDefault: "single" }), "single");
});

test("a resumed scaffold keeps its layout", () => {
  assert.equal(chooseRepoLayout({ platformDefault: "split", resumedOn: "single" }), "single");
  assert.equal(chooseRepoLayout({ platformDefault: "single", resumedOn: "split", requested: "split" }), "split");
  assert.throws(() => chooseRepoLayout({ platformDefault: "split", resumedOn: "single", requested: "split" }), /earlier scaffold/);
});
