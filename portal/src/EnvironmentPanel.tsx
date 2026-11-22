import { useCallback, useEffect, useState, type FormEvent, type JSX } from "react";
import { callTool } from "./mcp";

// One environment's details (Phase 8): its app output (Logs), its named
// secrets (status + write-only Set), and its Kubernetes settings (form ->
// update_environment_settings, applied as a job).

interface PodLog {
  pod: string;
  phase: string;
  ready: boolean;
  restarts: number;
  waiting?: string;
  lastExit?: { reason?: string; exitCode?: number; at?: string };
  log: string[];
  note?: string;
}
interface SecretStatus {
  name: string;
  file: string;
  status: string;
  updatedAt?: string;
}
interface Probe {
  enabled?: boolean;
  path?: string;
  initialDelaySeconds?: number;
  periodSeconds?: number;
}
interface Settings {
  replicas?: number;
  resources?: { requests?: { cpu?: string; memory?: string }; limits?: { cpu?: string; memory?: string } };
  probes?: { readiness?: Probe; liveness?: Probe; startup?: Probe };
  autoscaling?: { enabled: boolean; minReplicas?: number; maxReplicas?: number; cpuPercent?: number };
  env?: Array<{ name: string; value: string }>;
}

function Logs({ app, env }: { app: string; env: string }) {
  const [previous, setPrevious] = useState(false);
  const [data, setData] = useState<PodLog[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const r = (await callTool("get_app_logs", { appName: app, env, lines: 200, previous })) as { pods: PodLog[] };
      setData(r.pods);
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [app, env, previous]);
  useEffect(() => void load(), [load]);

  return (
    <div className="panel-section">
      <div className="toolbar">
        <button onClick={load} disabled={busy}>
          {busy ? "Loading…" : "Refresh"}
        </button>
        <label className="checkbox">
          <input type="checkbox" checked={previous} onChange={(e) => setPrevious(e.target.checked)} /> Output of the crashed (previous) container
        </label>
      </div>
      {error && <p className="error">{error}</p>}
      {data?.length === 0 && <p className="desc">No pods are running in this environment.</p>}
      {data?.map((p) => (
        <div key={p.pod} className="pod">
          <div>
            <code>{p.pod}</code>{" "}
            <span className={`pill ${p.ready ? "ok" : p.waiting ? "bad" : "warn"}`}>{p.ready ? "ready" : (p.waiting ?? p.phase)}</span>{" "}
            <small className="desc">
              restarts {p.restarts}
              {p.lastExit?.reason ? `; last exit ${p.lastExit.reason} (${p.lastExit.exitCode})` : ""}
            </small>
          </div>
          {p.note && <p className="desc">{p.note}</p>}
          {p.log.length > 0 && <pre className="log">{p.log.join("\n")}</pre>}
        </div>
      ))}
    </div>
  );
}

function Secrets({ app, env }: { app: string; env: string }) {
  const [list, setList] = useState<SecretStatus[]>();
  const [error, setError] = useState<string>();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string>();

  const load = useCallback(async () => {
    try {
      const r = (await callTool("list_secrets", { appName: app, env })) as { secrets: SecretStatus[] };
      setList(r.secrets);
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [app, env]);
  useEffect(() => void load(), [load]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!name || !value) return;
    setBusy(true);
    setDone(undefined);
    try {
      const r = (await callTool("set_secret", { appName: app, env, name, value })) as { note?: string };
      setDone(`${name} set. ${r.note ?? ""}`);
      setValue("");
      void load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel-section">
      {error && <p className="error">{error}</p>}
      {list && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Secret</th>
                <th>File in the pods</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.name}>
                  <td>
                    <code>{s.name}</code>
                  </td>
                  <td>
                    <code>{s.file}</code>
                  </td>
                  <td>
                    <span className={`pill ${s.status === "set" ? "ok" : "warn"}`}>{s.status}</span>
                    {s.updatedAt && <small className="desc"> {new Date(s.updatedAt).toLocaleString()}</small>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form onSubmit={save} className="form" autoComplete="off">
        <p className="desc">
          Set a value. It goes straight into this environment's Key Vault and is never shown again. To add a new secret name, use
          Change resources (the app's secrets list).
        </p>
        <label className="field">
          <span className="label">Secret</span>
          <select id={`secret-name-${env}`} value={name} onChange={(e) => setName(e.target.value)} required>
            <option value="">choose…</option>
            {list?.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="label">Value</span>
          <input
            id={`secret-value-${env}`}
            type="password"
            autoComplete="new-password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            required
          />
        </label>
        <button type="submit" disabled={busy || !name || !value}>
          {busy ? "Saving…" : "Set secret"}
        </button>
        {done && <p className="desc">{done}</p>}
      </form>
    </div>
  );
}

const num = (v: string) => (v === "" ? undefined : Number(v));

function SettingsForm({ app, env, onJob }: { app: string; env: string; onJob: (jobId: string) => void }) {
  const [loaded, setLoaded] = useState<{ settings: Settings; defaults: string; file: string; exists: boolean }>();
  const [s, setS] = useState<Settings>({});
  const [envText, setEnvText] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    callTool("get_environment_settings", { appName: app, env }).then(
      (r) => {
        setLoaded(r);
        setS(r.settings ?? {});
        setEnvText((r.settings?.env ?? []).map((e: { name: string; value: string }) => `${e.name}=${e.value}`).join("\n"));
      },
      (e) => setError((e as Error).message),
    );
  }, [app, env]);

  const set = (patch: (x: Settings) => Settings) => setS((x) => patch(structuredClone(x)));
  const probe = (kind: "readiness" | "liveness") => s.probes?.[kind] ?? {};

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const envVars = envText
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const i = l.indexOf("=");
          if (i < 1) throw new Error(`"${l}" isn't NAME=value`);
          return { name: l.slice(0, i).trim(), value: l.slice(i + 1) };
        });
      const r = await callTool("update_environment_settings", {
        appName: app,
        env,
        ...(s.replicas ? { replicas: s.replicas } : {}),
        ...(s.resources ? { resources: s.resources } : {}),
        ...(s.probes ? { probes: s.probes } : {}),
        ...(s.autoscaling ? { autoscaling: s.autoscaling } : {}),
        ...(envVars.length ? { envVars } : {}),
      });
      onJob(String(r.jobId));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return <div className="panel-section">{error ? <p className="error">{error}</p> : <p className="desc">Loading settings…</p>}</div>;
  const field = (label: string, input: JSX.Element, help?: string) => (
    <label className="field">
      <span className="label">{label}</span>
      {input}
      {help && <small>{help}</small>}
    </label>
  );
  const res = (part: "requests" | "limits", k: "cpu" | "memory") => s.resources?.[part]?.[k] ?? "";
  const setRes = (part: "requests" | "limits", k: "cpu" | "memory", v: string) =>
    set((x) => {
      x.resources ??= {};
      x.resources[part] ??= {};
      if (v) x.resources[part]![k] = v;
      else delete x.resources[part]![k];
      return x;
    });
  const setProbe = (kind: "readiness" | "liveness", patch: Probe) =>
    set((x) => {
      x.probes ??= {};
      x.probes[kind] = { ...(x.probes[kind] ?? {}), ...patch };
      return x;
    });

  return (
    <form onSubmit={save} className="form settings">
      <p className="desc">
        Saved as <code>{loaded.file}</code> ({loaded.exists ? "exists" : "not created yet"}). Empty fields use the defaults: {loaded.defaults}. Limits on
        this cluster: up to 3 pods, 1 CPU and 1Gi each.
      </p>
      <fieldset className="field">
        <legend>Size</legend>
        <div className="grid4">
          {field("Pods", <input id={`st-replicas-${env}`} type="number" min={1} max={3} value={s.replicas ?? ""} onChange={(e) => set((x) => ({ ...x, replicas: num(e.target.value) }))} />)}
          {field("CPU request", <input id={`st-cpu-req-${env}`} placeholder="50m" value={res("requests", "cpu")} onChange={(e) => setRes("requests", "cpu", e.target.value)} />)}
          {field("CPU limit", <input id={`st-cpu-lim-${env}`} placeholder="250m" value={res("limits", "cpu")} onChange={(e) => setRes("limits", "cpu", e.target.value)} />)}
          {field("Memory request", <input id={`st-mem-req-${env}`} placeholder="64Mi" value={res("requests", "memory")} onChange={(e) => setRes("requests", "memory", e.target.value)} />)}
          {field("Memory limit", <input id={`st-mem-lim-${env}`} placeholder="256Mi" value={res("limits", "memory")} onChange={(e) => setRes("limits", "memory", e.target.value)} />)}
        </div>
      </fieldset>
      <fieldset className="field">
        <legend>Health probes</legend>
        {(["readiness", "liveness"] as const).map((kind) => (
          <div key={kind} className="grid4">
            <label className="field checkbox">
              <input
                id={`st-${kind}-on-${env}`}
                type="checkbox"
                checked={probe(kind).enabled !== false}
                onChange={(e) => setProbe(kind, { enabled: e.target.checked ? undefined : false })}
              />
              <span className="label">{kind === "readiness" ? "Readiness (gets traffic)" : "Liveness (restarted if failing)"}</span>
            </label>
            {field("Path", <input id={`st-${kind}-path-${env}`} placeholder="/healthz" value={probe(kind).path ?? ""} onChange={(e) => setProbe(kind, { path: e.target.value || undefined })} disabled={probe(kind).enabled === false} />)}
            {field(
              "First check after (s)",
              <input id={`st-${kind}-delay-${env}`} type="number" min={0} max={600} placeholder={kind === "readiness" ? "5" : "20"} value={probe(kind).initialDelaySeconds ?? ""} onChange={(e) => setProbe(kind, { initialDelaySeconds: num(e.target.value) })} disabled={probe(kind).enabled === false} />,
            )}
            {field(
              "Every (s)",
              <input id={`st-${kind}-period-${env}`} type="number" min={1} max={300} placeholder={kind === "readiness" ? "10" : "20"} value={probe(kind).periodSeconds ?? ""} onChange={(e) => setProbe(kind, { periodSeconds: num(e.target.value) })} disabled={probe(kind).enabled === false} />,
            )}
          </div>
        ))}
      </fieldset>
      <fieldset className="field">
        <legend>Autoscaling</legend>
        <div className="grid4">
          <label className="field checkbox">
            <input
              id={`st-hpa-on-${env}`}
              type="checkbox"
              checked={s.autoscaling?.enabled ?? false}
              onChange={(e) => set((x) => ({ ...x, autoscaling: e.target.checked ? { ...(x.autoscaling ?? {}), enabled: true } : undefined }))}
            />
            <span className="label">Scale on CPU</span>
          </label>
          {s.autoscaling?.enabled && (
            <>
              {field("Min pods", <input id={`st-hpa-min-${env}`} type="number" min={1} max={3} placeholder="1" value={s.autoscaling.minReplicas ?? ""} onChange={(e) => set((x) => ({ ...x, autoscaling: { ...x.autoscaling!, minReplicas: num(e.target.value) } }))} />)}
              {field("Max pods", <input id={`st-hpa-max-${env}`} type="number" min={1} max={3} placeholder="2" value={s.autoscaling.maxReplicas ?? ""} onChange={(e) => set((x) => ({ ...x, autoscaling: { ...x.autoscaling!, maxReplicas: num(e.target.value) } }))} />)}
              {field("Target CPU %", <input id={`st-hpa-cpu-${env}`} type="number" min={10} max={95} placeholder="70" value={s.autoscaling.cpuPercent ?? ""} onChange={(e) => set((x) => ({ ...x, autoscaling: { ...x.autoscaling!, cpuPercent: num(e.target.value) } }))} />)}
            </>
          )}
        </div>
      </fieldset>
      {field(
        "Environment variables",
        <textarea id={`st-env-${env}`} rows={3} placeholder={"FEATURE_X=on\nLOG_LEVEL=debug"} value={envText} onChange={(e) => setEnvText(e.target.value)} />,
        "One NAME=value per line. Plain settings only; use Secrets for anything sensitive.",
      )}
      {error && <p className="error">{error}</p>}
      <button type="submit" disabled={busy}>
        {busy ? "Saving…" : "Save and apply"}
      </button>
    </form>
  );
}

export function EnvironmentPanel(props: { app: string; env: string; url?: string; argocdUrl?: string; onClose: () => void; onJob: (jobId: string) => void }) {
  const [tab, setTab] = useState<"logs" | "settings" | "secrets">("logs");
  return (
    <section className="card env-panel">
      <header>
        <h2>
          {props.app}-{props.env}
        </h2>
        <span className="actions">
          {props.url && (
            <a href={props.url} target="_blank" rel="noreferrer">
              Open app ↗
            </a>
          )}
          {props.argocdUrl && (
            <a href={props.argocdUrl} target="_blank" rel="noreferrer">
              ArgoCD ↗
            </a>
          )}
          <button onClick={props.onClose}>Close</button>
        </span>
      </header>
      <nav className="tabs">
        {(["logs", "settings", "secrets"] as const).map((t) => (
          <button key={t} className={tab === t ? "active" : undefined} onClick={() => setTab(t)}>
            {t === "logs" ? "Logs" : t === "settings" ? "Settings" : "Secrets"}
          </button>
        ))}
      </nav>
      {tab === "logs" && <Logs app={props.app} env={props.env} />}
      {tab === "settings" && <SettingsForm app={props.app} env={props.env} onJob={props.onJob} />}
      {tab === "secrets" && <Secrets app={props.app} env={props.env} />}
    </section>
  );
}
