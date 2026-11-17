import { useEffect, useRef, useState } from "react";
import { callTool } from "./mcp";

// Live view of a job (Phase 7): GitHub (or Azure DevOps) jobs and steps with their logs, and
// the environment's rollout in the cluster. Refreshes every 5 s while the
// job runs, then once more when it finishes.

interface Step {
  number: number;
  name: string;
  status: string;
  conclusion?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}
interface GhJob {
  id: number | string;
  name: string;
  status: string;
  conclusion?: string | null;
  url: string;
  steps: Step[];
  log?: string[];
  logNote?: string;
}
interface ActivityData {
  status: string;
  runs: Array<{ repo: string; workflow: string; url: string; status: string; conclusion?: string | null; jobs: GhJob[] }>;
  cluster?: {
    namespace: string;
    argocdUrl?: string;
    application?: { syncStatus: string; healthStatus: string } | null;
    pods: Array<{ name: string; phase: string; ready: boolean; restarts: number; image?: string; waiting?: string }>;
    events: Array<{ at: string; type: string; reason: string; object: string; message: string; count?: number }>;
  };
  found?: boolean;
}

function icon(status: string, conclusion?: string | null): { mark: string; cls: string } {
  if (status !== "completed") return status === "in_progress" ? { mark: "●", cls: "warn" } : { mark: "○", cls: "unknown" };
  if (conclusion === "success") return { mark: "✓", cls: "ok" };
  if (conclusion === "skipped") return { mark: "–", cls: "unknown" };
  return { mark: "✗", cls: "bad" };
}

function duration(a?: string | null, b?: string | null): string {
  if (!a) return "";
  const s = Math.max(0, Math.round(((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

function Log({ lines, note, running }: { lines?: string[]; note?: string; running: boolean }) {
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [lines]);
  if (!lines?.length) return note ? <p className="desc">{note}</p> : null;
  return (
    <details open={running}>
      <summary>Log ({lines.length} lines)</summary>
      <pre ref={pre} className="log">
        {lines.join("\n")}
      </pre>
    </details>
  );
}

export function Activity({ jobId, running }: { jobId: string; running: boolean }) {
  const [data, setData] = useState<ActivityData>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const d = (await callTool("get_job_activity", { jobId, logLines: 80 })) as ActivityData;
        if (!stop) {
          setData(d);
          setError(undefined);
        }
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
    };
    void tick();
    if (!running) return () => void (stop = true);
    const timer = setInterval(tick, 5000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [jobId, running]);

  if (error) return <p className="error">Activity: {error}</p>;
  if (!data) return <p className="desc">Loading activity…</p>;
  if (data.found === false) return <p className="desc">No live detail (the API restarted since this job started).</p>;

  return (
    <div className="activity">
      {data.runs.map((r) => (
        <div key={r.url} className="run">
          <h3>
            <a href={r.url} target="_blank" rel="noreferrer">
              {r.repo} / {r.workflow}
            </a>{" "}
            <span className={`pill ${icon(r.status, r.conclusion).cls}`}>{r.conclusion ?? r.status}</span>
          </h3>
          {r.jobs.map((j) => {
            const jobRunning = j.status !== "completed";
            return (
              <div key={j.id} className="gh-job">
                <div>
                  <span className={`mark ${icon(j.status, j.conclusion).cls}`}>{icon(j.status, j.conclusion).mark}</span>{" "}
                  <a href={j.url} target="_blank" rel="noreferrer">
                    {j.name}
                  </a>
                </div>
                <ol className="checklist">
                  {j.steps.map((s) => {
                    const i = icon(s.status, s.conclusion);
                    return (
                      <li key={s.number} className={s.status === "in_progress" ? "current" : undefined}>
                        <span className={`mark ${i.cls}`}>{i.mark}</span> {s.name}
                        <small className="desc"> {duration(s.startedAt, s.completedAt)}</small>
                      </li>
                    );
                  })}
                </ol>
                <Log lines={j.log} note={j.logNote} running={jobRunning} />
              </div>
            );
          })}
        </div>
      ))}
      {data.cluster && (
        <div className="run">
          <h3>
            Cluster: {data.cluster.namespace}{" "}
            {data.cluster.application ? (
              <span
                className={`pill ${data.cluster.application.syncStatus === "Synced" && data.cluster.application.healthStatus === "Healthy" ? "ok" : "warn"}`}
              >
                {data.cluster.application.syncStatus} / {data.cluster.application.healthStatus}
              </span>
            ) : (
              <span className="pill unknown">no Application yet</span>
            )}
            {data.cluster.argocdUrl && (
              <>
                {" "}
                <a href={data.cluster.argocdUrl} target="_blank" rel="noreferrer" className="argo">
                  ArgoCD ↗
                </a>
              </>
            )}
          </h3>
          {data.cluster.pods.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Pod</th>
                    <th>State</th>
                    <th>Image</th>
                    <th>Restarts</th>
                  </tr>
                </thead>
                <tbody>
                  {data.cluster.pods.map((p) => (
                    <tr key={p.name}>
                      <td>
                        <code>{p.name}</code>
                      </td>
                      <td>
                        <span className={`pill ${p.ready ? "ok" : p.waiting ? "bad" : "warn"}`}>{p.ready ? "ready" : (p.waiting ?? p.phase)}</span>
                      </td>
                      <td>
                        <code>{p.image}</code>
                      </td>
                      <td>{p.restarts}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data.cluster.events.length > 0 && (
            <details open={running}>
              <summary>Recent events</summary>
              <ul className="events">
                {data.cluster.events.map((e, i) => (
                  <li key={i} className={e.type === "Warning" ? "error" : undefined}>
                    <code>{new Date(e.at).toLocaleTimeString()}</code> {e.reason} <small className="desc">{e.object}</small>: {e.message}
                    {e.count && e.count > 1 ? ` (x${e.count})` : ""}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
