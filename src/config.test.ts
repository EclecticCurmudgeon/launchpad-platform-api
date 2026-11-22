import { test } from "node:test";
import assert from "node:assert/strict";
import { envSchema } from "./config.js";
import { testEnv } from "./testing/config.js";

// envSchema directly: loadConfig caches the first configuration it parses.
test("BASE_DOMAIN is required and must be a DNS name", () => {
  const { BASE_DOMAIN: _omit, ...withoutDomain } = testEnv();
  assert.equal(envSchema.safeParse(withoutDomain).success, false);
  for (const bad of ["https://launchpad.example.com", "localhost", "launchpad.example.com/", "-x.example.com"]) {
    assert.equal(envSchema.safeParse(testEnv({ BASE_DOMAIN: bad })).success, false, bad);
  }
  const ok = envSchema.safeParse(testEnv({ BASE_DOMAIN: "launchpad.example.com" }));
  assert.ok(ok.success);
  assert.equal(ok.data.BASE_DOMAIN, "launchpad.example.com");
});
