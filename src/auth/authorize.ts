// Who may call the API, decided from a token's (already verified) claims.
// Two kinds of caller:
//   * app: an agent using the client-credentials flow; its app id (azp or
//     appid) must be in PLATFORM_API_ALLOWED_CLIENTS, and it carries no
//     user scope.
//   * user: a person signed in to the portal (Phase 5); the token was issued
//     to the launchpad-portal app (PORTAL_CLIENT_ID) with scope
//     Platform.Operate, and the user's object id is in
//     PLATFORM_API_ALLOWED_USERS or one of the token's groups is in
//     PLATFORM_API_ALLOWED_GROUPS (the platform admins group, Phase 8).

export type Caller =
  | { kind: "app"; appId: string; sub: string }
  | { kind: "user"; appId: string; oid: string; name: string };

export interface AuthPolicy {
  allowedClients: string[];
  portalClientId?: string;
  allowedUsers: string[];
  allowedGroups?: string[];
}

export const USER_SCOPE = "Platform.Operate";

export function authorizeClaims(claims: Record<string, unknown>, policy: AuthPolicy): Caller | { denied: string } {
  const appId = (claims.azp as string | undefined) ?? (claims.appid as string | undefined);
  if (!appId) return { denied: "token has no client id" };
  const scopes = typeof claims.scp === "string" ? claims.scp.split(" ") : [];

  if (scopes.length === 0) {
    if (policy.allowedClients.includes(appId)) return { kind: "app", appId, sub: String(claims.sub ?? "") };
    return { denied: `client ${appId} not allowed` };
  }

  if (!policy.portalClientId || appId !== policy.portalClientId) return { denied: `user token from client ${appId} not allowed` };
  if (!scopes.includes(USER_SCOPE)) return { denied: `user token lacks scope ${USER_SCOPE}` };
  const oid = String(claims.oid ?? "");
  const groups = Array.isArray(claims.groups) ? claims.groups.map(String) : [];
  const inGroup = (policy.allowedGroups ?? []).some((g) => groups.includes(g));
  if (!oid || (!policy.allowedUsers.includes(oid) && !inGroup)) {
    return { denied: `user ${oid || "(no oid)"} not allowed (not an allowed user or in the platform admins group)` };
  }
  const name = String(claims.upn ?? claims.preferred_username ?? claims.name ?? oid);
  return { kind: "user", appId, oid, name };
}
