import { createSign } from "node:crypto";
import type { Octokit } from "@octokit/rest";

// A GitHub App installed on "selected repositories" only reaches the repos
// on its list. launchpad-env-dispatcher must reach every <app>-infra (and
// nothing else), so each new one is added here. Finding the installation
// needs the app's own JWT; adding a repo needs a user token (our classic
// PAT), since apps can't change their own installation.

/** A 9-minute app JWT (RS256), as GitHub documents for app authentication. */
export function appJwt(appId: string, privateKeyPem: string, now = Math.floor(Date.now() / 1000)): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: appId })}`;
  const signature = createSign("RSA-SHA256").update(body).sign(privateKeyPem).toString("base64url");
  return `${body}.${signature}`;
}

async function installationId(app: { appId: string; privateKey: string }, owner: string): Promise<number> {
  const res = await fetch(`https://api.github.com/users/${owner}/installation`, {
    headers: { Authorization: `Bearer ${appJwt(app.appId, app.privateKey)}`, Accept: "application/vnd.github+json" },
  });
  if (!res.ok) {
    throw new Error(`GitHub App ${app.appId} has no installation on ${owner} (HTTP ${res.status}); install it (prerequisite P10).`);
  }
  return ((await res.json()) as { id: number }).id;
}

/** Adds `repo` to the app's installation (idempotent). */
export async function addRepoToAppInstallation(
  octokit: Octokit,
  app: { appId: string; privateKey: string },
  owner: string,
  repo: string,
): Promise<void> {
  const id = await installationId(app, owner);
  const { data } = await octokit.repos.get({ owner, repo });
  await octokit.request("PUT /user/installations/{installation_id}/repositories/{repository_id}", {
    installation_id: id,
    repository_id: data.id,
  });
}
