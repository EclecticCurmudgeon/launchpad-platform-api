// Pure set logic for "update an app" (launchpad-platform-infra
// docs/processes/update-an-app.md). wf-create-environment applies the same
// rules on its side; these decide what the API asks it to do.

export interface InstanceResources {
  /** What the environment has (applied), including pending removals. */
  resources?: string[];
  /** Applied but no longer wanted; kept until a confirmed removal. */
  pendingRemoval?: string[];
}

const norm = (xs: readonly string[] | undefined) => [...new Set(xs ?? [])].sort();

/** The resource types an environment is meant to have: applied minus pending removal. */
export function wantedResources(instance: InstanceResources | undefined): string[] {
  const pending = new Set(instance?.pendingRemoval ?? []);
  return norm(instance?.resources).filter((r) => !pending.has(r));
}

export function sameResources(a: readonly string[], b: readonly string[]): boolean {
  return norm(a).join(",") === norm(b).join(",");
}

/** What moving from `have` to `want` adds and (once confirmed) removes. */
export function resourceDiff(have: readonly string[], want: readonly string[]) {
  const h = new Set(have);
  const w = new Set(want);
  return { added: norm(want).filter((r) => !h.has(r)), removed: norm(have).filter((r) => !w.has(r)) };
}

/**
 * Checks a removal confirmation against the environment's pending removals:
 * it must name at least one type, and only pending ones. Returns the
 * resource list to apply (wanted, plus pending types not confirmed now).
 */
export function confirmRemoval(instance: InstanceResources | undefined, confirm: readonly string[]): string[] {
  const pending = norm(instance?.pendingRemoval);
  if (confirm.length === 0) throw new Error("confirmRemove must list at least one resource type.");
  const unknown = norm(confirm).filter((r) => !pending.includes(r));
  if (unknown.length) {
    throw new Error(
      `Nothing to confirm for ${unknown.join(", ")}: pending removal is ${pending.length ? pending.join(", ") : "empty"}.`,
    );
  }
  const keep = pending.filter((r) => !confirm.includes(r));
  return norm([...wantedResources(instance), ...keep]);
}
