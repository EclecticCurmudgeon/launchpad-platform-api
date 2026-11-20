import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Config } from "../config.js";
import { log } from "../util/log.js";
import { authorizeClaims, type Caller } from "./authorize.js";

// Service-to-service auth via Entra ID's client-credentials flow: a caller
// (an MCP-capable agent, in the normal flow) presents a bearer token it
// obtained directly from Entra ID using its own app registration's client
// ID + secret (or certificate) — this API never sees or handles a
// credential itself, only validates a token someone else already got.
//
// Since Phase 5 a person signed in to the portal is also accepted: oauth2-proxy
// forwards their delegated access token (X-Forwarded-Access-Token), which is
// verified the same way and then checked by authorizeClaims (scope
// Platform.Operate, issued to the portal app, allowed user).

export interface AuthedRequest extends Request {
  // Named launchpadAuth, not auth — the MCP SDK's own Request typing
  // reserves `auth` for its own OAuth-style AuthInfo shape
  // ({token, clientId, scopes, ...}), and colliding with it on a
  // differently-shaped object is a real type error, not a style choice.
  launchpadAuth?: Caller;
}

export function createEntraAuthMiddleware(config: Config, opts: { keys?: JWTVerifyGetKey } = {}) {
  // Entra's signing keys; tests pass their own (jose createLocalJWKSet).
  const jwks =
    opts.keys ??
    createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${config.AZURE_TENANT_ID}/discovery/v2.0/keys`));

  const expectedIssuerV1 = `https://sts.windows.net/${config.AZURE_TENANT_ID}/`;
  const expectedIssuerV2 = `https://login.microsoftonline.com/${config.AZURE_TENANT_ID}/v2.0`;

  return async function entraAuth(req: AuthedRequest, res: Response, next: NextFunction) {
    const header = req.headers.authorization;
    const forwarded = req.headers["x-forwarded-access-token"];
    const token = header?.startsWith("Bearer ")
      ? header.slice("Bearer ".length)
      : typeof forwarded === "string" && forwarded
        ? forwarded
        : undefined;
    if (!token) {
      res.status(401).json({ error: "missing_bearer_token" });
      return;
    }

    try {
      const { payload } = await jwtVerify(token, jwks, {
        audience: config.PLATFORM_API_AUDIENCE,
        issuer: [expectedIssuerV1, expectedIssuerV2],
      });

      // Never trust any token this tenant happens to issue: the caller must
      // be an allowed agent app, or an allowed user via the portal.
      const caller = authorizeClaims(payload as Record<string, unknown>, {
        allowedClients: config.PLATFORM_API_ALLOWED_CLIENTS,
        portalClientId: config.PORTAL_CLIENT_ID || undefined,
        allowedUsers: config.PLATFORM_API_ALLOWED_USERS,
        allowedGroups: config.PLATFORM_API_ALLOWED_GROUPS,
      });
      if ("denied" in caller) {
        log.warn("rejected token", { reason: caller.denied });
        res.status(403).json({ error: "caller_not_authorized" });
        return;
      }

      req.launchpadAuth = caller;
      if (caller.kind === "user" && req.body?.method === "tools/call") {
        log.info("portal action", { user: caller.name, tool: req.body?.params?.name });
      }
      next();
    } catch (err) {
      log.warn("rejected token: verification failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(401).json({ error: "invalid_token" });
    }
  };
}
