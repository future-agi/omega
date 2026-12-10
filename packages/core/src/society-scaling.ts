/**
 * Elastic society scaling (`omega-society-scaling/v0`).
 *
 * "Expand the society fast, on demand, to cover the work — the way real teams scale." `society-tree`
 * already expands REACTIVELY (when a manager's span exceeds `spanOfControl` mid-run); this plans the org
 * PROACTIVELY from a backlog of components/goals in a single pass, so the whole structure is sized to the
 * work up front and every item can be worked in parallel immediately.
 *
 * Modeled on organizational growth (the framework's design language):
 *   - SPAN OF CONTROL (Graicunas/Urwick): one manager oversees at most `spanOfControl` direct reports;
 *     the moment the work needs more teams than that, you ADD A MANAGEMENT LAYER — not a wider manager.
 *   - DEMAND-DRIVEN / ELASTIC: depth and team count are derived from the backlog size, not fixed — more
 *     goals ⇒ more teams ⇒ (only if needed) more layers. Contracts to a single flat team for small work.
 *   - HONEST CAPACITY: `maxAgents` bounds the org; anything that doesn't fit is returned in `deferred`
 *     (never silently dropped).
 *
 * Pure / deterministic / fail-soft. The plan can seed `runSocietyTree` (one sub-society per team node).
 */

export const OMEGA_SOCIETY_SCALING_PROTOCOL = "omega-society-scaling/v0" as const;

export interface WorkItem {
  readonly id: string;
  /** The component/goal this unit of work advances. */
  readonly goal: string;
}

export interface ScalingOptions {
  /**
   * Max direct reports per manager before a layer is added. Default 5.
   * Floored; non-finite values and values below 1 use the default. A span of 1
   * uses the default for grouping when more than one work item is admitted.
   */
  readonly spanOfControl?: number;
  /** Hard cap on total agents (managers + workers). Excess work is deferred, not dropped. */
  readonly maxAgents?: number;
}

/** A node in the planned org: a leaf TEAM owns work items; a MANAGER node oversees child nodes. */
export interface OrgNode {
  readonly id: string;
  readonly kind: "manager" | "team";
  /** Work items owned by a leaf team (empty for managers). */
  readonly items: readonly WorkItem[];
  /** Child nodes overseen by a manager (empty for leaf teams). */
  readonly children: readonly OrgNode[];
  /** Total agents under this node inclusive (1 worker per item + 1 lead per node). */
  readonly headcount: number;
}

export interface ElasticScalingPlan {
  readonly protocol: typeof OMEGA_SOCIETY_SCALING_PROTOCOL;
  readonly root: OrgNode | null;
  /** Management layers (1 = a single flat team; 2 = teams under a root; 3 = a mid-manager layer; …). */
  readonly depth: number;
  readonly totalTeams: number;
  readonly totalAgents: number;
  /** Items that didn't fit under `maxAgents` — surfaced, never silently dropped. */
  readonly deferred: readonly WorkItem[];
}

function clampSpan(span: number | undefined): number {
  const n = Math.floor(Number(span));
  return Number.isFinite(n) && n >= 1 ? n : 5;
}

function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Plan an elastic org sized to `items`. Leaf teams hold ≤span items; teams are grouped under managers,
 * recursively adding a layer whenever the number of nodes at a level exceeds `spanOfControl`, until one
 * root remains. Bounded by `maxAgents` (overflow → `deferred`). Deterministic; never throws.
 */
export function planElasticScaling(
  items: readonly WorkItem[],
  options: ScalingOptions = {}
): ElasticScalingPlan {
  let span = clampSpan(options.spanOfControl);
  const list = Array.isArray(items) ? items.filter((i) => i && typeof i.id === "string") : [];

  // Capacity gate: count workers and every rounded management layer, including the root.
  let working = list;
  let deferred: WorkItem[] = [];
  const maxAgents = options.maxAgents;
  if (typeof maxAgents === "number" && Number.isFinite(maxAgents) && maxAgents >= 1) {
    // Preserve legacy unary admission before the multi-item grouping fallback below.
    let upper = Math.min(list.length, Math.floor(span === 1 ? maxAgents / 2 : maxAgents - 1));
    const groupingSpan = span === 1 ? 5 : span;
    let maxWorkers = 0;
    // Headcount is monotone: find the largest admitted prefix that fits the cap.
    while (maxWorkers < upper) {
      const workers = Math.ceil((maxWorkers + upper) / 2);
      let nodes = Math.ceil(workers / groupingSpan);
      let headcount = workers + nodes; // workers + leaf-team leads
      while (nodes > 1) {
        nodes = Math.ceil(nodes / groupingSpan);
        headcount += nodes;
      }
      if (headcount <= maxAgents) maxWorkers = workers;
      else upper = workers - 1;
    }
    if (list.length > maxWorkers) {
      working = list.slice(0, maxWorkers);
      deferred = list.slice(maxWorkers);
    }
  }

  if (working.length === 0) {
    return { protocol: OMEGA_SOCIETY_SCALING_PROTOCOL, root: null, depth: 0, totalTeams: 0, totalAgents: 0, deferred };
  }

  // Unary groups cannot converge. Keep capacity admission and zero/one-item plans unchanged.
  if (span === 1 && working.length > 1) span = 5;

  let teamSeq = 0;
  let mgrSeq = 0;

  // Layer 1: leaf teams of ≤span items each.
  let level: OrgNode[] = chunk(working, span).map((group) => {
    teamSeq += 1;
    return {
      id: `team-${teamSeq}`,
      kind: "team" as const,
      items: group,
      children: [],
      headcount: group.length + 1 // workers + team lead
    };
  });
  const totalTeams = level.length;
  let depth = 1;

  // Add manager layers until a single root oversees ≤span nodes.
  while (level.length > span) {
    depth += 1;
    level = chunk(level, span).map((group) => {
      mgrSeq += 1;
      return {
        id: `mgr-L${depth}-${mgrSeq}`,
        kind: "manager" as const,
        items: [],
        children: group,
        headcount: group.reduce((acc, c) => acc + c.headcount, 0) + 1 // reports + this manager
      };
    });
  }

  let root: OrgNode;
  if (level.length === 1) {
    root = level[0]!;
  } else {
    // >1 node but ≤span → cap with a single root manager (adds the final layer).
    depth += 1;
    mgrSeq += 1;
    root = {
      id: `mgr-root`,
      kind: "manager",
      items: [],
      children: level,
      headcount: level.reduce((acc, c) => acc + c.headcount, 0) + 1
    };
  }

  return {
    protocol: OMEGA_SOCIETY_SCALING_PROTOCOL,
    root,
    depth,
    totalTeams,
    totalAgents: root.headcount,
    deferred
  };
}

/**
 * Min management layers an org of `n` work items needs at a given span (1 = flat). For planning/UX.
 * A normalized span of 1 uses the default span of 5 when n > 1, matching multi-item planning.
 */
export function layersNeeded(n: number, spanOfControl = 5): number {
  let span = clampSpan(spanOfControl);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (span === 1 && n > 1) span = 5;
  let teams = Math.ceil(n / span);
  let layers = 1;
  while (teams > span) {
    teams = Math.ceil(teams / span);
    layers += 1;
  }
  return teams === 1 ? layers : layers + 1;
}
