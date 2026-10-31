import { readFile } from "node:fs/promises";
import type { Config } from "./config.js";

// Live sync/health of an ArgoCD Application (<app>-<env>). Two sources:
// the ArgoCD REST API when ARGOCD_SERVER_URL/ARGOCD_AUTH_TOKEN are set
// (local dev), otherwise, in the cluster, the Application object itself via
// the Kubernetes API, as this pod's service account (read-only Role on
// argoproj.io applications in the argocd namespace, launchpad-platform-infra
// cluster/platform-api.tf). The pod trusts the cluster CA through
// NODE_EXTRA_CA_CERTS (set in the platform-api-config ConfigMap).

export interface LiveStatus {
  syncStatus: string;
  healthStatus: string;
  /** Images ArgoCD sees running for the Application. */
  images: string[];
}

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

type AppObject = {
  status?: { sync?: { status?: string }; health?: { status?: string }; summary?: { images?: string[] } };
};

function toStatus(data: AppObject): LiveStatus {
  return {
    syncStatus: data.status?.sync?.status ?? "Unknown",
    healthStatus: data.status?.health?.status ?? "Unknown",
    images: data.status?.summary?.images ?? [],
  };
}

/** Whether live status can be read at all (else callers report declared state only). */
export function liveStatusAvailable(config: Config): boolean {
  return Boolean(config.argocd || process.env.KUBERNETES_SERVICE_HOST);
}

/** Live status, or null when the Application doesn't exist (yet). */
export async function liveApplicationStatus(config: Config, application: string): Promise<LiveStatus | null> {
  let res: Response;
  if (config.argocd) {
    res = await fetch(`${config.argocd.serverUrl}/api/v1/applications/${application}`, {
      headers: { Authorization: `Bearer ${config.argocd.authToken}` },
    });
  } else if (process.env.KUBERNETES_SERVICE_HOST) {
    const token = (await readFile(`${SA_DIR}/token`, "utf8")).trim();
    const host = process.env.KUBERNETES_SERVICE_HOST;
    const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
    res = await fetch(`https://${host}:${port}/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/${application}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } else {
    throw new Error("No ArgoCD access: set ARGOCD_SERVER_URL/ARGOCD_AUTH_TOKEN, or run in the cluster.");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Reading application ${application} returned HTTP ${res.status}`);
  return toStatus((await res.json()) as AppObject);
}
