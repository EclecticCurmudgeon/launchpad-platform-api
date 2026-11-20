// Pure: may this (already verified) caller use the service?
export type Caller = { kind: "app"; clientId: string } | { kind: "user"; clientId: string; userId: string };

export interface Policy {
  allowedClients: string[];
  frontendClientId: string;
  userScope: string;
  allowedUsers: string[];
  allowedGroups: string[];
}

export function authorize(claims: Record<string, unknown>, p: Policy): Caller | { denied: string } {
  const clientId = String(claims.azp ?? claims.appid ?? claims.client_id ?? "");
  if (!clientId) return { denied: "token has no client id" };
  const scopes = typeof claims.scp === "string" ? claims.scp.split(" ") : [];
  if (scopes.length === 0) {
    return p.allowedClients.includes(clientId) ? { kind: "app", clientId } : { denied: `client ${clientId} not allowed` };
  }
  if (!p.frontendClientId || clientId !== p.frontendClientId) return { denied: `user token from client ${clientId} not allowed` };
  if (!scopes.includes(p.userScope)) return { denied: `user token lacks scope ${p.userScope}` };
  const userId = String(claims.oid ?? claims.sub ?? "");
  const groups = Array.isArray(claims.groups) ? claims.groups.map(String) : [];
  const inGroup = p.allowedGroups.some((g) => groups.includes(g));
  if (!userId || (!p.allowedUsers.includes(userId) && !inGroup)) return { denied: `user ${userId || "(none)"} not allowed` };
  return { kind: "user", clientId, userId };
}
