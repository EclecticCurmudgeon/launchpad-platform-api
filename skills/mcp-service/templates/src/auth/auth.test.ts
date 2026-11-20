import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "../http/app.js";
import { authorize } from "./authorize.js";
import { TEST_AUDIENCE, TEST_CLIENT, TEST_FRONTEND, TEST_ISSUER, TEST_USER, testConfig } from "../testing/config.js";

// Tokens signed with a local key stand in for the issuer's; the real app
// and middleware are exercised end to end without a network.
const { publicKey, privateKey } = await generateKeyPair("RS256");
const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] });

const sign = (claims: Record<string, unknown>, o: { aud?: string; iss?: string; exp?: string } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(o.iss ?? TEST_ISSUER).setAudience(o.aud ?? TEST_AUDIENCE).setIssuedAt().setExpirationTime(o.exp ?? "5m").sign(privateKey);

async function post(headers: Record<string, string>) {
  const server = createApp(testConfig(), { keys }).listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    });
    const text = await res.text();
    return { status: res.status, text };
  } finally {
    server.close();
  }
}

test("an allowed machine client can initialize a session", async () => {
  const r = await post({ authorization: `Bearer ${await sign({ azp: TEST_CLIENT })}` });
  assert.equal(r.status, 200);
  assert.match(r.text, /serverInfo/);
});

const refused: Array<[string, () => Promise<Record<string, string>>, number]> = [
  ["no token", async () => ({}), 401],
  ["garbage", async () => ({ authorization: "Bearer nope" }), 401],
  ["expired", async () => ({ authorization: `Bearer ${await sign({ azp: TEST_CLIENT }, { exp: "-1m" })}` }), 401],
  ["wrong audience", async () => ({ authorization: `Bearer ${await sign({ azp: TEST_CLIENT }, { aud: "other" })}` }), 401],
  ["wrong issuer", async () => ({ authorization: `Bearer ${await sign({ azp: TEST_CLIENT }, { iss: "https://evil.test/" })}` }), 401],
  ["unknown client", async () => ({ authorization: `Bearer ${await sign({ azp: "stranger" })}` }), 403],
];
for (const [what, headers, status] of refused) {
  test(`refuses ${what} with ${status}`, async () => assert.equal((await post(await headers())).status, status));
}

test("authorize: users only via the front end, with the scope, when allowed", () => {
  const p = { allowedClients: [TEST_CLIENT], frontendClientId: TEST_FRONTEND, userScope: "Service.Operate", allowedUsers: [TEST_USER], allowedGroups: ["admins"] };
  assert.equal((authorize({ azp: TEST_FRONTEND, scp: "Service.Operate", oid: TEST_USER }, p) as { kind: string }).kind, "user");
  assert.equal((authorize({ azp: TEST_FRONTEND, scp: "Service.Operate", oid: "x", groups: ["admins"] }, p) as { kind: string }).kind, "user");
  assert.ok("denied" in authorize({ azp: TEST_FRONTEND, scp: "Other", oid: TEST_USER }, p));
  assert.ok("denied" in authorize({ azp: "elsewhere", scp: "Service.Operate", oid: TEST_USER }, p));
  assert.ok("denied" in authorize({ azp: TEST_FRONTEND, scp: "Service.Operate", oid: "x" }, p));
});
