import { test } from "node:test";
import assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import express from "express";
import type { AddressInfo } from "node:net";
import { createEntraAuthMiddleware, type AuthedRequest } from "./entraAuth.js";
import { createApp } from "../http/app.js";
import { TEST_AGENT_APP, TEST_AUDIENCE, TEST_PORTAL_APP, TEST_TENANT, TEST_USER, testConfig } from "../testing/config.js";

// Authentication end to end through the real middleware: tokens are signed
// here with a local key (standing in for Entra's), so every path is
// exercised without a network call.

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk: JWK = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256" };
const keys = createLocalJWKSet({ keys: [jwk] });

function token(claims: Record<string, unknown>, opts: { audience?: string; issuer?: string; expires?: string } = {}) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(opts.issuer ?? `https://login.microsoftonline.com/${TEST_TENANT}/v2.0`)
    .setAudience(opts.audience ?? TEST_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(opts.expires ?? "5m")
    .sign(privateKey);
}

/** A tiny app: the middleware in front of an echo of who it let through. */
async function serve() {
  const app = express();
  app.use(express.json());
  app.post("/protected", createEntraAuthMiddleware(testConfig(), { keys }), (req: AuthedRequest, res) => {
    res.json({ caller: req.launchpadAuth });
  });
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/protected`;
  return { url, close: () => server.close() };
}

async function call(url: string, headers: Record<string, string>) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("an allowed agent app (client credentials) gets through", async () => {
  const s = await serve();
  const r = await call(s.url, { authorization: `Bearer ${await token({ azp: TEST_AGENT_APP, sub: "agent" })}` });
  s.close();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.caller, { kind: "app", appId: TEST_AGENT_APP, sub: "agent" });
});

test("a signed-in portal user via oauth2-proxy's forwarded token gets through", async () => {
  const s = await serve();
  const t = await token({ azp: TEST_PORTAL_APP, scp: "Platform.Operate", oid: TEST_USER, upn: "dev@example.test" });
  const r = await call(s.url, { "x-forwarded-access-token": t });
  s.close();
  assert.equal(r.status, 200);
  assert.equal((r.body.caller as { kind: string }).kind, "user");
});

const rejected: Array<[string, () => Promise<Record<string, string>>, number, string]> = [
  ["no token", async () => ({}), 401, "missing_bearer_token"],
  ["not a JWT", async () => ({ authorization: "Bearer not-a-jwt" }), 401, "invalid_token"],
  ["wrong audience", async () => ({ authorization: `Bearer ${await token({ azp: TEST_AGENT_APP }, { audience: "api://other" })}` }), 401, "invalid_token"],
  ["another tenant", async () => ({ authorization: `Bearer ${await token({ azp: TEST_AGENT_APP }, { issuer: "https://login.microsoftonline.com/other/v2.0" })}` }), 401, "invalid_token"],
  ["expired", async () => ({ authorization: `Bearer ${await token({ azp: TEST_AGENT_APP }, { expires: "-1m" })}` }), 401, "invalid_token"],
  ["an app that isn't allowed", async () => ({ authorization: `Bearer ${await token({ azp: "someone-else" })}` }), 403, "caller_not_authorized"],
  ["a user who isn't allowed", async () => ({ authorization: `Bearer ${await token({ azp: TEST_PORTAL_APP, scp: "Platform.Operate", oid: "intruder" })}` }), 403, "caller_not_authorized"],
  ["a user token without the scope", async () => ({ authorization: `Bearer ${await token({ azp: TEST_PORTAL_APP, scp: "User.Read", oid: TEST_USER })}` }), 403, "caller_not_authorized"],
];

for (const [what, headers, status, error] of rejected) {
  test(`rejects ${what} (${status})`, async () => {
    const s = await serve();
    const r = await call(s.url, await headers());
    s.close();
    assert.equal(r.status, status);
    assert.equal(r.body.error, error);
  });
}

test("the real app: /healthz is open, /mcp needs a token", async () => {
  const server = createApp(testConfig()).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const mcp = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(mcp.status, 401);
  } finally {
    server.close();
  }
});
