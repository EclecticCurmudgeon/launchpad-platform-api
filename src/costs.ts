import { DefaultAzureCredential } from "@azure/identity";
import type { Config } from "./config.js";

// Cost view (Phase 8 item 8.2, decision K1): what each app environment and
// the shared platform cost, from Azure Cost Management, grouped by resource
// group: <app>-<env>-rg is an app environment; launchpad-rg and AKS's node
// resource group (MC_launchpad-rg_...) are the platform. Free to query
// (role: Cost Management Reader, cluster/platform-api.tf). Azure refreshes
// the data a few times a day, roughly 8-24 h behind, so results are cached
// for an hour (the API is also rate-limited).

export interface CostLine {
  resourceGroup: string;
  monthToDate: number;
  latestDay: number;
}

export interface CostReport {
  currency: string;
  /** The most recent day Azure has data for (YYYY-MM-DD). */
  latestDay?: string;
  fetchedAt: string;
  platform: { monthToDate: number; latestDay: number; resourceGroups: CostLine[] };
  environments: Array<CostLine & { app: string; env: string }>;
  other: CostLine[];
  note: string;
}

const ENV_RG = /^(.+)-([a-z][a-z0-9]{1,7})-rg$/;
// Four decimals: an idle environment costs fractions of a cent a day.
const round = (n: number) => Math.round(n * 10000) / 10000;

/** Pure: Cost Management query rows -> the report (unit-tested). */
export function summarizeCosts(
  columns: Array<{ name: string }>,
  rows: unknown[][],
  platformRgs: string[],
  fetchedAt: string,
): CostReport {
  const col = (n: string) => columns.findIndex((c) => c.name.toLowerCase() === n.toLowerCase());
  const [iCost, iDate, iRg, iCur] = [col("Cost"), col("UsageDate"), col("ResourceGroupName"), col("Currency")];
  const byRg = new Map<string, Map<number, number>>();
  let currency = "USD";
  let latest = 0;
  for (const r of rows) {
    const rg = String(r[iRg] ?? "").toLowerCase() || "(no resource group)";
    const day = Number(r[iDate]);
    const cost = Number(r[iCost]) || 0;
    if (iCur >= 0 && r[iCur]) currency = String(r[iCur]);
    latest = Math.max(latest, day);
    const days = byRg.get(rg) ?? new Map<number, number>();
    days.set(day, (days.get(day) ?? 0) + cost);
    byRg.set(rg, days);
  }
  const line = (rg: string): CostLine => {
    const days = byRg.get(rg)!;
    return { resourceGroup: rg, monthToDate: round([...days.values()].reduce((a, b) => a + b, 0)), latestDay: round(days.get(latest) ?? 0) };
  };
  const platformSet = new Set(platformRgs.map((r) => r.toLowerCase()));
  // App names can't start with launchpad- (scaffold refuses them), so every
  // launchpad-* group (cluster, Terraform state, ...) is the platform's.
  const isPlatform = (rg: string) => platformSet.has(rg) || rg.startsWith("launchpad-") || rg.startsWith("mc_launchpad-rg_");
  const platform = [...byRg.keys()].filter(isPlatform).map(line);
  const environments: CostReport["environments"] = [];
  const other: CostLine[] = [];
  for (const rg of byRg.keys()) {
    if (isPlatform(rg)) continue;
    const m = ENV_RG.exec(rg);
    if (m) environments.push({ ...line(rg), app: m[1]!, env: m[2]! });
    else other.push(line(rg));
  }
  const ds = String(latest);
  return {
    currency,
    latestDay: latest ? `${ds.slice(0, 4)}-${ds.slice(4, 6)}-${ds.slice(6, 8)}` : undefined,
    fetchedAt,
    platform: {
      monthToDate: round(platform.reduce((a, l) => a + l.monthToDate, 0)),
      latestDay: round(platform.reduce((a, l) => a + l.latestDay, 0)),
      resourceGroups: platform,
    },
    environments: environments.sort((a, b) => b.monthToDate - a.monthToDate),
    other,
    note: "From Azure Cost Management: actual cost, month to date, by resource group; about 8-24 hours behind.",
  };
}

let cache: { at: number; report: CostReport } | undefined;
const TTL_MS = 60 * 60_000;

export async function getCosts(config: Config, app?: string): Promise<CostReport> {
  if (!cache || Date.now() - cache.at > TTL_MS) {
    const token = await new DefaultAzureCredential().getToken("https://management.azure.com/.default");
    const res = await fetch(
      `https://management.azure.com/subscriptions/${config.AZURE_SUBSCRIPTION_ID}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "ActualCost",
          timeframe: "MonthToDate",
          dataset: {
            granularity: "Daily",
            aggregation: { totalCost: { name: "Cost", function: "Sum" } },
            grouping: [{ type: "Dimension", name: "ResourceGroupName" }],
          },
        }),
      },
    );
    if (res.status === 429 && cache) return filter(cache.report, app);
    if (!res.ok) {
      throw new Error(
        res.status === 403
          ? "No access to cost data (platform-api needs Cost Management Reader on the subscription: Apply Cluster)."
          : `Cost Management returned HTTP ${res.status}${res.status === 429 ? " (rate-limited; try again in a minute)" : ""}.`,
      );
    }
    const body = (await res.json()) as { properties: { columns: Array<{ name: string }>; rows: unknown[][] } };
    cache = { at: Date.now(), report: summarizeCosts(body.properties.columns, body.properties.rows, ["launchpad-rg"], new Date().toISOString()) };
  }
  return filter(cache.report, app);
}

function filter(r: CostReport, app?: string): CostReport {
  return app ? { ...r, environments: r.environments.filter((e) => e.app === app), other: [] } : r;
}
