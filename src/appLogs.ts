import { inCluster, kubeGet, kubeGetText } from "./cluster.js";
import { instanceName, validateAppName, validateEnvName } from "./naming.js";

// An environment's app output (Phase 8 item 8.1, decision G1): the recent
// lines of each pod's container, read live from Kubernetes (what the node
// keeps; gone when a pod is replaced); after a crash, `previous` gives the
// output of the container that crashed. Read-only (ClusterRole
// platform-api-rollout-read: pods/log get). Nothing is stored.

interface Pod {
  metadata: { name: string; creationTimestamp: string };
  status: {
    phase: string;
    containerStatuses?: Array<{
      name: string;
      ready: boolean;
      restartCount: number;
      lastState?: { terminated?: { reason?: string; exitCode?: number; finishedAt?: string } };
      state?: { waiting?: { reason?: string } };
    }>;
  };
}

export async function getAppLogs(input: { app: string; env: string; lines?: number; previous?: boolean }) {
  validateAppName(input.app);
  validateEnvName(input.env);
  if (!inCluster()) throw new Error("App logs are only available when the API runs in the cluster.");
  const ns = instanceName(input.app, input.env);
  const lines = Math.min(Math.max(input.lines ?? 100, 1), 1000);
  const pods = await kubeGet<{ items: Pod[] }>(`/api/v1/namespaces/${ns}/pods`);
  if (!pods) throw new Error(`${ns} has no namespace (does the environment exist?).`);
  return {
    app: input.app,
    env: input.env,
    previous: Boolean(input.previous),
    pods: await Promise.all(
      pods.items.map(async (p) => {
        const c = p.status.containerStatuses?.[0];
        const last = c?.lastState?.terminated;
        let log: string[] = [];
        let note: string | undefined;
        try {
          const text = await kubeGetText(
            `/api/v1/namespaces/${ns}/pods/${p.metadata.name}/log?tailLines=${lines}&timestamps=true${input.previous ? "&previous=true" : ""}`,
          );
          log = (text ?? "").split("\n").filter((l) => l !== "");
          if (!log.length) note = input.previous ? "No earlier container output." : "No output yet.";
        } catch (err) {
          note = input.previous ? "No previous container (it hasn't restarted)." : `Output not available: ${(err as Error).message}`;
        }
        return {
          pod: p.metadata.name,
          phase: p.status.phase,
          ready: c?.ready ?? false,
          restarts: c?.restartCount ?? 0,
          waiting: c?.state?.waiting?.reason,
          lastExit: last ? { reason: last.reason, exitCode: last.exitCode, at: last.finishedAt } : undefined,
          startedAt: p.metadata.creationTimestamp,
          log,
          ...(note ? { note } : {}),
        };
      }),
    ),
  };
}
