import { useCallback, useEffect, useMemo, useState } from "react";
import { callTool, listTools, SessionExpiredError, type Tool } from "./mcp";
import { SchemaForm } from "./SchemaForm";
import { ChatPage } from "./ChatPage";
import { Activity } from "./Activity";
import { EnvironmentPanel } from "./EnvironmentPanel";
import { chatStatus } from "./chat";

// Three pages: Apps (what's deployed, live), Run (a form per tool), Jobs
// (progress of long operations). Buttons on Apps open Run with a prefilled form.

type Page = "apps" | "run" | "jobs" | "chat";
type Values = Record<string, unknown>;

interface EnvStatus {
  env: string;
  url: string;
  argocdUrl?: string;
  image?: string;
  resources?: string[];
  pendingRemoval?: string[];
  live?: { syncStatus: string; healthStatus: string } | null;
}
interface AppStatus {
  appName: string;
  found: boolean;
  /** Where the app's pipelines run (backlog 19). */
  pipelines?: "github" | "azure-devops";
  /** One repo or two (evolution Phase 2). */
  repoLayout?: "split" | "single";
  /** Resource types in the app's descriptor.yaml (what Change resources starts from). */
  declaredResources?: string[];
  environments?: EnvStatus[];
}
interface JobSummary {
  jobId: string;
  kind: string;
  app: string;
  env?: string;
  status: string;
  startedAt: string;
}

// Shown on Run; the rest (get_job, list_apps, get_service_status) feed the pages.
const RUN_ORDER = ["deploy", "promote", "create_environment", "update_service", "scaffold_service", "destroy_environment", "decommission_service"];

const shortImage = (image?: string) => image?.split(":").pop()?.slice(0, 7) ?? "—";

function Health({ live, job, openJob }: { live?: EnvStatus["live"]; job?: JobSummary; openJob: (id: string) => void }) {
  // No live status yet: the environment's deployment record exists but ArgoCD
  // hasn't created its Application (it polls Git every ~3 minutes), or a job
  // is still working on it.
  if (!live && job)
    return (
      <button className="link pill unknown" onClick={() => openJob(job.jobId)} title="A job is still working on this environment">
        {job.kind === "scaffold_service" ? "creating…" : "updating…"} view job
      </button>
    );
  if (!live) return <span className="pill unknown" title="ArgoCD picks up a new environment within about 3 minutes">waiting for ArgoCD</span>;
  const ok = live.syncStatus === "Synced" && live.healthStatus === "Healthy";
  return <span className={`pill ${ok ? "ok" : "warn"}`}>{`${live.syncStatus} / ${live.healthStatus}`}</span>;
}

interface CostReport {
  currency: string;
  latestDay?: string;
  platform: { monthToDate: number; latestDay: number };
  environments: Array<{ app: string; env: string; monthToDate: number; latestDay: number }>;
}

const money = (n: number, cur: string) => {
  const f = (x: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: cur, maximumFractionDigits: 2 }).format(x);
  return n > 0 && n < 0.005 ? `< ${f(0.01)}` : f(n);
};

function AppsPage(props: {
  apps: AppStatus[] | undefined;
  loading: boolean;
  reload: () => void;
  open: (tool: string, values: Values, note?: string) => void;
  openJob: (jobId: string) => void;
}) {
  const [costs, setCosts] = useState<CostReport>();
  const [costError, setCostError] = useState<string>();
  const [panel, setPanel] = useState<{ app: string; env: EnvStatus }>();
  useEffect(() => {
    callTool("get_costs", {}).then(setCosts, (e) => setCostError((e as Error).message));
  }, []);
  const costOf = (app: string, env: string) => costs?.environments.find((c) => c.app === app && c.env === env);
  // Running jobs, so an app or environment that's still being built says so
  // instead of looking broken (no card, "unknown" health, a dead link).
  const [running, setRunning] = useState<JobSummary[]>([]);
  useEffect(() => {
    let stop = false;
    const tick = () =>
      callTool("get_job", {}).then(
        (list: JobSummary[]) => !stop && setRunning(list.filter((j) => j.status === "running")),
        () => undefined,
      );
    void tick();
    const timer = setInterval(tick, 15_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, []);
  const jobFor = (app: string, env?: string) => running.find((j) => j.app === app && (!env || !j.env || j.env === env));
  const known = new Set(props.apps?.map((a) => a.appName));
  const creating = running.filter((j) => j.kind === "scaffold_service" && !known.has(j.app));

  if (!props.apps) return <p>{props.loading ? "Loading…" : "No data."}</p>;
  return (
    <div>
      <div className="toolbar">
        <button onClick={props.reload} disabled={props.loading}>
          {props.loading ? "Refreshing…" : "Refresh"}
        </button>
        <button onClick={() => props.open("scaffold_service", {})}>New app</button>
        <span className="cost-summary">
          {costs ? (
            <>
              Platform: <strong>{money(costs.platform.latestDay, costs.currency)}</strong> on {costs.latestDay ?? "the latest day"},{" "}
              <strong>{money(costs.platform.monthToDate, costs.currency)}</strong> this month{" "}
              <small className="desc">(Azure cost data, ~1 day behind)</small>
            </>
          ) : costError ? (
            <small className="desc">Costs unavailable: {costError}</small>
          ) : (
            <small className="desc">Loading costs…</small>
          )}
        </span>
      </div>
      {panel && (
        <EnvironmentPanel
          key={`${panel.app}-${panel.env.env}`}
          app={panel.app}
          env={panel.env.env}
          url={panel.env.url}
          argocdUrl={panel.env.argocdUrl}
          onClose={() => setPanel(undefined)}
          onJob={props.openJob}
        />
      )}
      {creating.map((j) => (
        <section key={j.jobId} className="card">
          <header>
            <div>
              <h2>{j.app}</h2>
              <small className="desc">Being created (about 10 minutes). It appears here with its environment once deployed.</small>
            </div>
            <span className="actions">
              <button onClick={() => props.openJob(j.jobId)}>View job</button>
            </span>
          </header>
        </section>
      ))}
      {props.apps.length === 0 && creating.length === 0 && <p>No apps yet.</p>}
      {props.apps.map((a) => (
        <section key={a.appName} className="card">
          <header>
            <div>
              <h2>{a.appName}</h2>
              <small className="desc">
                Resources: {a.declaredResources?.length ? a.declaredResources.join(", ") : a.declaredResources ? "none" : "unknown"}
                {a.pipelines && <> · Pipelines: {a.pipelines === "azure-devops" ? "Azure DevOps" : "GitHub Actions"}</>}
                {a.repoLayout && <> · Repos: {a.repoLayout === "single" ? "one" : "two (src + infra)"}</>}
              </small>
            </div>
            <span className="actions">
              <button onClick={() => props.open("deploy", { appName: a.appName })}>Deploy to ci</button>
              <button
                onClick={() =>
                  props.open(
                    "update_service",
                    { appName: a.appName, ...(a.declaredResources ? { resources: a.declaredResources } : {}) },
                    a.declaredResources
                      ? `${a.appName} currently has: ${a.declaredResources.join(", ") || "no resources"}. Tick to add, untick to remove. ci gets the change on its next build; other environments when it's promoted to them. Removals are only marked "pending removal" until you confirm them per environment.`
                      : undefined,
                  )
                }
              >
                Change resources
              </button>
              <button onClick={() => props.open("decommission_service", { appName: a.appName, dryRun: true })}>Decommission…</button>
            </span>
          </header>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Env</th>
                  <th>Health</th>
                  <th>Image</th>
                  <th>Resources</th>
                  <th>Cost</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {(a.environments ?? []).map((e) => (
                  <tr key={e.env}>
                    <td>
                      <a href={e.url} target="_blank" rel="noreferrer">
                        {e.env}
                      </a>
                      {e.argocdUrl && e.live && (
                        <>
                          {" "}
                          <a href={e.argocdUrl} target="_blank" rel="noreferrer" className="argo" title={`Open ${a.appName}-${e.env} in ArgoCD`}>
                            ArgoCD ↗
                          </a>
                        </>
                      )}
                    </td>
                    <td>
                      <Health live={e.live} job={jobFor(a.appName, e.env)} openJob={props.openJob} />
                    </td>
                    <td>
                      <code>{shortImage(e.image)}</code>
                    </td>
                    <td>
                      {(e.resources ?? []).filter((r) => !e.pendingRemoval?.includes(r)).join(", ") || "—"}
                      {e.pendingRemoval?.length ? <span className="pill warn">pending removal: {e.pendingRemoval.join(", ")}</span> : null}
                    </td>
                    <td className="num">
                      {(() => {
                        const c = costOf(a.appName, e.env);
                        return c && costs ? (
                          <span title="latest day / month to date">
                            {money(c.latestDay, costs.currency)} / {money(c.monthToDate, costs.currency)}
                          </span>
                        ) : costs ? (
                          <small className="desc" title="Azure reports costs about a day late; new environments show up the day after they're created">
                            no data yet
                          </small>
                        ) : (
                          <small className="desc">{costError ? "—" : "…"}</small>
                        );
                      })()}
                    </td>
                    <td className="actions">
                      <button onClick={() => setPanel({ app: a.appName, env: e })}>Details</button>
                      <button onClick={() => props.open("promote", { appName: a.appName, from: e.env })}>Promote from here</button>
                      {e.pendingRemoval?.length ? (
                        <button onClick={() => props.open("update_service", { appName: a.appName, env: e.env, confirmRemove: e.pendingRemoval })}>
                          Confirm removal…
                        </button>
                      ) : null}
                      <button onClick={() => props.open("destroy_environment", { appName: a.appName, env: e.env, confirm: `${a.appName}-${e.env}` })}>
                        Destroy…
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}

function JobsPage(props: { selected?: string; select: (id: string) => void }) {
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [detail, setDetail] = useState<any>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const list = (await callTool("get_job", {})) as JobSummary[];
        if (stop) return;
        setJobs(list);
        if (props.selected) setDetail(await callTool("get_job", { jobId: props.selected }));
        setError(undefined);
      } catch (e) {
        if (!stop) setError(String((e as Error).message));
      }
    };
    void tick();
    const timer = setInterval(tick, 10_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [props.selected]);

  return (
    <div className="jobs">
      {error && <p className="error">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Started</th>
              <th>Kind</th>
              <th>App</th>
              <th>Env</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.jobId} className={j.jobId === props.selected ? "selected" : undefined} onClick={() => props.select(j.jobId)}>
                <td>{new Date(j.startedAt).toLocaleString()}</td>
                <td>{j.kind}</td>
                <td>{j.app}</td>
                <td>{j.env ?? ""}</td>
                <td>
                  <span className={`pill ${j.status === "succeeded" ? "ok" : j.status === "failed" ? "bad" : "warn"}`}>{j.status}</span>
                </td>
              </tr>
            ))}
            {jobs.length === 0 && (
              <tr>
                <td colSpan={5}>No jobs since the API last started.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {detail && detail.id === props.selected && (
        <section className="card">
          <h2>
            {detail.kind} {detail.app}
            {detail.env ? `-${detail.env}` : ""}: {detail.status}
          </h2>
          <ol className="steps">
            {(detail.steps ?? []).map((s: any, i: number) => (
              <li key={i}>
                <code>{new Date(s.at).toLocaleTimeString()}</code> {s.message}
              </li>
            ))}
          </ol>
          {(detail.runs ?? []).length > 0 && (
            <p>
              Runs:{" "}
              {detail.runs.map((r: any) => (
                <a key={r.runId} href={r.url} target="_blank" rel="noreferrer" className="run-link">
                  {r.repo} / {r.workflow}
                </a>
              ))}
            </p>
          )}
          {detail.error && <p className="error">{detail.error}</p>}
          <h3>Activity</h3>
          <Activity jobId={detail.id} running={detail.status === "running"} />
          {detail.result && (
            <details>
              <summary>Result</summary>
              <pre>{JSON.stringify(detail.result, null, 2)}</pre>
            </details>
          )}
        </section>
      )}
    </div>
  );
}

export function App() {
  const [page, setPage] = useState<Page>("apps");
  const [tools, setTools] = useState<Tool[]>([]);
  const [apps, setApps] = useState<AppStatus[]>();
  const [loadingApps, setLoadingApps] = useState(false);
  const [toolName, setToolName] = useState("deploy");
  const [initial, setInitial] = useState<Values>({});
  const [note, setNote] = useState<string>();
  const [formKey, setFormKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<any>();
  const [error, setError] = useState<string>();
  const [expired, setExpired] = useState(false);
  const [selectedJob, setSelectedJob] = useState<string>();
  const [chat, setChat] = useState<{ enabled: boolean; model?: string }>({ enabled: false });
  const [me, setMe] = useState<string>();

  const fail = useCallback((e: unknown) => {
    if (e instanceof SessionExpiredError) setExpired(true);
    setError((e as Error).message);
  }, []);

  const reloadApps = useCallback(async () => {
    setLoadingApps(true);
    try {
      setApps((await callTool("list_apps", {})) as AppStatus[]);
      setError(undefined);
    } catch (e) {
      fail(e);
    } finally {
      setLoadingApps(false);
    }
  }, [fail]);

  useEffect(() => {
    listTools().then(setTools, fail);
    chatStatus().then(setChat, () => setChat({ enabled: false }));
    // Who's signed in (oauth2-proxy's own endpoint; same origin).
    fetch("/oauth2/userinfo", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : undefined))
      .then((u) => u && setMe(u.preferredUsername || u.email || u.user))
      .catch(() => undefined);
    void reloadApps();
  }, [reloadApps, fail]);

  const runnable = useMemo(
    () => RUN_ORDER.map((n) => tools.find((t) => t.name === n)).filter((t): t is Tool => Boolean(t)),
    [tools],
  );
  const tool = runnable.find((t) => t.name === toolName);
  const suggestions = useMemo(() => {
    const names = (apps ?? []).map((a) => a.appName);
    const envs = [...new Set((apps ?? []).flatMap((a) => (a.environments ?? []).map((e) => e.env)))];
    return { appName: names, env: envs, from: envs, to: envs, imageFrom: envs };
  }, [apps]);

  function open(name: string, values: Values, formNote?: string) {
    setToolName(name);
    setInitial(values);
    setNote(formNote);
    setFormKey((k) => k + 1);
    setResult(undefined);
    setError(undefined);
    setPage("run");
  }

  async function run(args: Values) {
    setBusy(true);
    setResult(undefined);
    setError(undefined);
    try {
      const r = await callTool(toolName, args);
      setResult(r);
      if (r && typeof r === "object" && "jobId" in r) {
        setSelectedJob(String(r.jobId));
        setPage("jobs");
      }
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="app">
      <nav>
        <strong className="brand">Launchpad</strong>
        {(["apps", "run", "jobs", ...(chat.enabled ? ["chat"] : [])] as Page[]).map((p) => (
          <button key={p} className={page === p ? "active" : undefined} onClick={() => setPage(p)}>
            {p === "apps" ? "Apps" : p === "run" ? "Run" : p === "jobs" ? "Jobs" : "Chat"}
          </button>
        ))}
        <span className="session">
          {me && <small className="desc">{me}</small>}
          {/* Ends the portal session, then the Entra one, then comes back here
              (so a different account can sign in). */}
          <a
            className="signout"
            href={`/oauth2/sign_out?rd=${encodeURIComponent(
              `https://login.microsoftonline.com/common/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(`${window.location.origin}/`)}`,
            )}`}
          >
            Sign out
          </a>
        </span>
      </nav>
      {expired && (
        <p className="error">
          Your sign-in expired. <a href="/portal/">Reload</a> to sign in again.
        </p>
      )}
      <main>
        {page === "apps" && (
          <AppsPage
            apps={apps}
            loading={loadingApps}
            reload={reloadApps}
            open={open}
            openJob={(id) => {
              setSelectedJob(id);
              setPage("jobs");
            }}
          />
        )}
        {page === "run" && (
          <div>
            <label className="field">
              <span className="label">Operation</span>
              <select
                value={toolName}
                onChange={(e) => {
                  setToolName(e.target.value);
                  setInitial({});
                  setNote(undefined);
                  setFormKey((k) => k + 1);
                }}
              >
                {runnable.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.title ?? t.name}
                  </option>
                ))}
              </select>
            </label>
            {note && <p className="note">{note}</p>}
            {tool ? (
              <SchemaForm key={`${toolName}-${formKey}`} tool={tool} initial={initial} suggestions={suggestions} busy={busy} onRun={run} />
            ) : (
              <p>Loading operations…</p>
            )}
            {error && <p className="error">{error}</p>}
            {result !== undefined && <pre>{typeof result === "string" ? result : JSON.stringify(result, null, 2)}</pre>}
          </div>
        )}
        {page === "jobs" && <JobsPage selected={selectedJob} select={setSelectedJob} />}
        {page === "chat" && (
          <ChatPage
            tools={tools}
            model={chat.model}
            openJobs={(id) => {
              setSelectedJob(id);
              setPage("jobs");
            }}
          />
        )}
        {page !== "run" && error && !expired && <p className="error">{error}</p>}
      </main>
    </div>
  );
}
