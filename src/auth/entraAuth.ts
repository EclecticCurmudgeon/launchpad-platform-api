import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Config } from "../config.js";
import { log } from "../util/log.js";

// Service-to-service auth via Entra ID's client-credentials flow: a caller
// (an MCP-capable agent, in the normal flow) presents a bearer token it
// obtained directly from Entra ID using its own app registration's client
// ID + secret (or certificate) — this API never sees or handles a
// credential itself, only validates a token someone else already got.
//
// Interactive user sign-in (a human's own identity, not a shared app
// credential) is a named fast-follow — see docs/auth.md — not implemented
// here. This is deliberately the ONLY auth mechanism in the MVP.

export interface AuthedRequest extends Request {
  // Named launchpadAuth, not auth — the MCP SDK's own Request typing
  // reserves `auth` for its own OAuth-style AuthInfo shape
  // ({token, clientId, scopes, ...}), and colliding with it on a
  // differently-shaped object is a real type error, not a style choice.
  launchpadAuth?: { sub: string; appId: string };
}

export function createEntraAuthMiddleware(config: Config) {
  const jwks = createRemoteJWKSet(
    new URL(
      `https://login.microsoftonline.com/${config.AZURE_TENANT_ID}/discovery/v2.0/keys`,
    ),
  );

  const expectedIssuerV1 = `https://sts.windows.net/${config.AZURE_TENANT_ID}/`;
  const expectedIssuerV2 = `https://login.microsoftonline.com/${config.AZURE_TENANT_ID}/v2.0`;

  return async function entraAuth(req: AuthedRequest, res: Response, next: NextFunction) {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      res.status(401).json({ error: "missing_bearer_token" });
      return;
    }
    const token = header.slice("Bearer ".length);

    try {
      const { payload } = await jwtVerify(token, jwks, {
        audience: config.PLATFORM_API_AUDIENCE,
        issuer: [expectedIssuerV1, expectedIssuerV2],
      });

      // Client-credentials tokens carry the calling application's client ID
      // as `azp` (v2 tokens) or `appid` (v1 tokens) — check whichever is
      // present against the allow-list, rather than trusting any token
      // this tenant happens to issue.
      const appId = (payload.azp as string | undefined) ?? (payload.appid as string | undefined);
      if (!appId || !config.PLATFORM_API_ALLOWED_CLIENTS.includes(appId)) {
        log.warn("rejected token: caller not in allow-list", { appId });
        res.status(403).json({ error: "caller_not_authorized" });
        return;
      }

      req.launchpadAuth = { sub: String(payload.sub ?? ""), appId };
      next();
    } catch (err) {
      log.warn("rejected token: verification failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(401).json({ error: "invalid_token" });
    }
  };
}
