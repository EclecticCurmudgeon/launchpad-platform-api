import { test } from "node:test";
import assert from "node:assert/strict";
import { authorizeClaims } from "./authorize.js";

const policy = { allowedClients: ["agent"], portalClientId: "portal", allowedUsers: ["me"] };

test("agent app token is allowed", () => {
  assert.deepEqual(authorizeClaims({ appid: "agent", sub: "s" }, policy), { kind: "app", appId: "agent", sub: "s" });
});

test("unknown app is denied", () => {
  assert.ok("denied" in authorizeClaims({ appid: "other" }, policy));
});

test("operator signed in through the portal is allowed", () => {
  const c = authorizeClaims({ appid: "portal", scp: "Platform.Operate", oid: "me", upn: "op@x" }, policy);
  assert.deepEqual(c, { kind: "user", appId: "portal", oid: "me", name: "op@x" });
});

test("user token: wrong client, missing scope, or other user is denied", () => {
  assert.match((authorizeClaims({ appid: "agent", scp: "Platform.Operate", oid: "me" }, policy) as any).denied, /client agent/);
  assert.match((authorizeClaims({ appid: "portal", scp: "User.Read", oid: "me" }, policy) as any).denied, /lacks scope/);
  assert.match((authorizeClaims({ appid: "portal", scp: "Platform.Operate", oid: "you" }, policy) as any).denied, /user you/);
});

test("user sign-in is off when no portal client is configured", () => {
  const off = { allowedClients: ["agent"], allowedUsers: ["me"] };
  assert.ok("denied" in authorizeClaims({ appid: "portal", scp: "Platform.Operate", oid: "me" }, off));
});

test("a member of the platform admins group is allowed", () => {
  const groupPolicy = { ...policy, allowedGroups: ["admins"] };
  const ok = authorizeClaims({ appid: "portal", scp: "Platform.Operate", oid: "her", groups: ["other", "admins"], upn: "h@x" }, groupPolicy);
  assert.deepEqual(ok, { kind: "user", appId: "portal", oid: "her", name: "h@x" });
  assert.ok("denied" in authorizeClaims({ appid: "portal", scp: "Platform.Operate", oid: "her", groups: ["other"] }, groupPolicy));
  assert.ok("denied" in authorizeClaims({ appid: "portal", scp: "Platform.Operate", oid: "her" }, groupPolicy));
});
