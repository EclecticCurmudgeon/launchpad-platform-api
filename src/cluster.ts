import { readFile } from "node:fs/promises";

// Read-only Kubernetes API calls from inside the cluster, as this pod's
// service account (RBAC: launchpad-platform-infra cluster/platform-api.tf;
// Applications in argocd, and pods/events/deployments/replicasets anywhere).
// The pod trusts the cluster CA through NODE_EXTRA_CA_CERTS.

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

export const inCluster = (): boolean => Boolean(process.env.KUBERNETES_SERVICE_HOST);

/** GET a Kubernetes API path; undefined on 404. */
export async function kubeGet<T>(path: string): Promise<T | undefined> {
  const token = (await readFile(`${SA_DIR}/token`, "utf8")).trim();
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
  const res = await fetch(`https://${host}:${port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`Kubernetes API ${path} returned HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** GET a Kubernetes API path that returns text (pod logs); undefined on 404. */
export async function kubeGetText(path: string): Promise<string | undefined> {
  const token = (await readFile(`${SA_DIR}/token`, "utf8")).trim();
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
  const res = await fetch(`https://${host}:${port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}
