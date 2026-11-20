import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Config } from "../config.js";
import { log } from "../log.js";
import { authorize, type Caller } from "./authorize.js";

export interface AuthedRequest extends Request {
  caller?: Caller;
}

/** Verifies the bearer token, then authorizes the caller. Tests pass `keys`. */
export function createAuth(config: Config, opts: { keys?: JWTVerifyGetKey } = {}) {
  const keys = opts.keys ?? createRemoteJWKSet(new URL(config.AUTH_JWKS_URL));
  return async function auth(req: AuthedRequest, res: Response, next: NextFunction) {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token) return void res.status(401).json({ error: "missing_bearer_token" });
    try {
      const { payload } = await jwtVerify(token, keys, { issuer: config.AUTH_ISSUER, audience: config.AUTH_AUDIENCE });
      const caller = authorize(payload as Record<string, unknown>, {
        allowedClients: config.ALLOWED_CLIENTS,
        frontendClientId: config.FRONTEND_CLIENT_ID,
        userScope: config.USER_SCOPE,
        allowedUsers: config.ALLOWED_USERS,
        allowedGroups: config.ALLOWED_GROUPS,
      });
      if ("denied" in caller) {
        log.warn("rejected token", { reason: caller.denied });
        return void res.status(403).json({ error: "caller_not_authorized" });
      }
      req.caller = caller;
      next();
    } catch (err) {
      log.warn("rejected token: verification failed", { error: err instanceof Error ? err.message : String(err) });
      res.status(401).json({ error: "invalid_token" });
    }
  };
}
