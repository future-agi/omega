/**
 * SCOPE BINDING, SYMMETRIC BETWEEN WRITE AND READ.
 *
 * The memory store binds a tenant-scoped record to its tenant ON WRITE: a `workspace`-scoped record
 * must carry a `workspaceId`, an `agent`-scoped one an `agentId`, and so on. `memory put` therefore
 * REFUSES, loudly and by name, when the binding is missing.
 *
 * The read path enforces the same law by failing closed — a query that names no tenant cannot match
 * a record bound to one — but it said nothing about it. So `memory search` and `memory snapshot
 * replay` returned `count: 0` and exit 0 for a record the user had just successfully stored, while
 * `memory list` (which applies no recall law) happily showed it. The store was fine; the CLI was
 * silent about the one rule that decided the answer (WA-CLI2-003 / OMEGA-QA-025).
 *
 * This module makes the read side say what the write side already says: refuse when a tenant-bound
 * scope is asked for without its id, and explain an empty result the binding law caused.
 */

/** The flag that binds each tenant-scoped scope, in the CLI's own vocabulary. */
export const MEMORY_SCOPE_BINDING_FLAG: Readonly<Record<string, string>> = {
  workspace: "--workspace-id",
  agent: "--agent-id",
  user: "--owner-id",
  org: "--org-id",
  session: "--session-id"
};

/** The record field each tenant-scoped scope binds itself with on write. */
const MEMORY_SCOPE_ID_FIELD: Readonly<Record<string, string>> = {
  workspace: "workspaceId",
  agent: "agentId",
  user: "userId",
  org: "orgId",
  session: "sessionId"
};

/** Most tenant ids a refusal will quote before it says "and more" — a refusal is not a listing. */
const MAX_NAMED_TENANT_IDS = 5;

/** Scopes that bind to a tenant. `global` binds to nothing and is always reachable. */
export function isTenantBoundScope(scope: string): boolean {
  return Object.prototype.hasOwnProperty.call(MEMORY_SCOPE_BINDING_FLAG, scope);
}

/**
 * The shape of a stored record this module reads: its scope, plus whichever tenant id that scope
 * binds itself with on write ({@link MEMORY_SCOPE_ID_FIELD}). Kept structural so the reachability
 * report works on any store's records without importing its record type.
 */
export interface MemoryScopeRecord {
  readonly scope?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly userId?: string | undefined;
  readonly orgId?: string | undefined;
  readonly sessionId?: string | undefined;
}

/** The tenant ids a query supplied, keyed by scope. */
export interface MemoryScopeBindings {
  readonly workspace?: string | undefined;
  readonly agent?: string | undefined;
  readonly user?: string | undefined;
  readonly org?: string | undefined;
  readonly session?: string | undefined;
}

function bound(bindings: MemoryScopeBindings, scope: string): boolean {
  const value = (bindings as Record<string, string | undefined>)[scope];
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * The refusal for an EXPLICITLY requested tenant-bound scope with no id — the read-side mirror of
 * what `memory put` already refuses. Returns undefined when the query is well-formed.
 *
 * Only explicit scopes are refused: a query that names no scope at all legitimately means "search
 * everything I can reach", and gets the diagnostic below instead of a refusal.
 */
export function memoryScopeBindingRefusal(input: {
  readonly command: string;
  readonly explicitScopes: readonly string[];
  readonly bindings: MemoryScopeBindings;
}): MemoryScopeRefusal | undefined {
  const missing = input.explicitScopes.filter((scope) => isTenantBoundScope(scope) && !bound(input.bindings, scope));
  if (missing.length === 0) {
    return undefined;
  }
  const named = missing
    .map((scope) => `--scope ${scope} requires ${MEMORY_SCOPE_BINDING_FLAG[scope]}`)
    .join("; ");
  const message = (
    `${input.command} cannot answer this query: ${named}. ` +
    `A ${missing[0]}-scoped record is bound to its tenant on write, so a query that does not name the ` +
    `tenant can never match one — it would return an empty result that looks like "nothing is stored". ` +
    `Add ${missing.map((scope) => MEMORY_SCOPE_BINDING_FLAG[scope]).join(" / ")}, or drop --scope to search every scope you named an id for.`
  );
  return {
    code: "memory-scope-binding-missing",
    message,
    unreachableScopes: missing.map((scope) => ({
      scope,
      count: 0,
      flag: MEMORY_SCOPE_BINDING_FLAG[scope] ?? "",
      ids: []
    })),
    remedies: missing.map((scope) => `${MEMORY_SCOPE_BINDING_FLAG[scope]} <id>`)
  };
}

/**
 * A refusal, in both the shapes a caller needs (GATE-CT-012).
 *
 * The prose is what a person reads; the fields beside it are what a `--json` consumer reads. They
 * are built together, from the same facts, so the two renderings cannot describe different failures
 * — the mistake this whole module exists to prevent, one level up.
 */
export interface MemoryScopeRefusal {
  /** Stable across wording changes, so a script can branch on the cause. */
  readonly code: "memory-scope-binding-missing" | "memory-scope-tenant-unnamed";
  /** The sentence the human path prints, unchanged. */
  readonly message: string;
  /** The scopes this query could not reach, with the flag and any ids the store actually holds. */
  readonly unreachableScopes: readonly MemoryScopeReachability["unreachable"][number][];
  /** Flags to re-run with, ready to paste. */
  readonly remedies: readonly string[];
}

/** `--workspace-id qa-ws` when there is exactly one tenant to name, `--workspace-id <id>` otherwise. */
function namedFlag(entry: { readonly flag: string; readonly ids: readonly string[] }): string {
  return entry.ids.length === 1 ? `${entry.flag} ${entry.ids[0]}` : `${entry.flag} <id>`;
}

export interface MemoryScopeReachability {
  /**
   * Scopes holding records this query could not reach, with how many and — so the operator can
   * re-run without a second command — the distinct tenant ids actually present, newest-first by
   * count, capped at {@link MAX_NAMED_TENANT_IDS}.
   */
  readonly unreachable: ReadonlyArray<{
    readonly scope: string;
    readonly count: number;
    readonly flag: string;
    readonly ids: readonly string[];
  }>;
  /** "2 workspace-scoped records (name it with --workspace-id qa-ws)", one phrase per scope. */
  readonly holdings: readonly string[];
  /** A ready-to-print explanation of the empty result. */
  readonly message: string;
}

/**
 * Explain an EMPTY recall result the binding law caused.
 *
 * Given the records actually present, report every tenant-bound scope the query left unnamed. This
 * turns "count: 0" into "count: 0, and here is the flag that would have reached the 1 workspace
 * record you just stored".
 */
export function memoryScopeReachability(input: {
  readonly records: readonly MemoryScopeRecord[];
  readonly bindings: MemoryScopeBindings;
}): MemoryScopeReachability | undefined {
  const counts = new Map<string, number>();
  const ids = new Map<string, Set<string>>();
  for (const record of input.records) {
    const scope = record.scope;
    if (typeof scope !== "string" || !isTenantBoundScope(scope) || bound(input.bindings, scope)) {
      continue;
    }
    counts.set(scope, (counts.get(scope) ?? 0) + 1);
    const id = (record as Record<string, unknown>)[MEMORY_SCOPE_ID_FIELD[scope] ?? ""];
    if (typeof id === "string" && id.trim().length > 0) {
      const seen = ids.get(scope) ?? new Set<string>();
      seen.add(id);
      ids.set(scope, seen);
    }
  }
  if (counts.size === 0) {
    return undefined;
  }
  const unreachable = [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([scope, count]) => ({
      scope,
      count,
      flag: MEMORY_SCOPE_BINDING_FLAG[scope] ?? "",
      ids: [...(ids.get(scope) ?? new Set<string>())].sort().slice(0, MAX_NAMED_TENANT_IDS)
    }));
  const parts = unreachable.map(
    (entry) => `${entry.count} ${entry.scope}-scoped record${entry.count === 1 ? "" : "s"} (name it with ${namedFlag(entry)})`
  );
  return {
    unreachable,
    holdings: parts,
    message:
      `This query reached no records, but the store holds ${parts.join(", ")}. ` +
      `A tenant-scoped record is bound to its tenant on write — the same binding \`memory put\` required — ` +
      `so only a query naming that tenant can recall it. \`memory list\` shows such records because it ` +
      `applies no recall law.`
  };
}


/**
 * THE OTHER HALF OF THE SAME LAW (GATE-CT-006 / QA-0165).
 *
 * `memoryScopeBindingRefusal` above refuses a query that NAMES a tenant-bound scope without its id.
 * The complementary hole is a query that names no scope and no tenant at all: it can only reach
 * `global`, so against a store whose records are all workspace-bound it returns zero rows, exit 0,
 * and — before OMEGA-QA-025 — said nothing. That fix added the explanation; the result was still
 * reported as a successful empty answer, so a script reading the exit code learned "nothing is
 * stored" about a store that had just accepted the write.
 *
 * Zero rows caused by an unnamed tenant is not an answer about the data. It is a query the binding
 * law could not evaluate, and it is refused the same way `memory put` refuses a write with no
 * tenant: by name, naming the flag and — because the store already told us — the very id to use.
 *
 * The refusal is deliberately narrow. It fires only when the query supplied NO tenant id of any
 * kind AND declared no scope of its own. Any named id, or an explicit non-tenant scope such as
 * `--scope global`, is a well-formed query whose empty result is a real answer: those keep exit 0
 * and the explanatory hint.
 */
export function memoryScopeUnboundQueryRefusal(input: {
  readonly command: string;
  readonly explicitScopes: readonly string[];
  readonly bindings: MemoryScopeBindings;
  readonly reachability: MemoryScopeReachability | undefined;
}): MemoryScopeRefusal | undefined {
  if (input.reachability === undefined || input.explicitScopes.length > 0) {
    return undefined;
  }
  const namedAnyTenant = Object.keys(MEMORY_SCOPE_BINDING_FLAG).some((scope) => bound(input.bindings, scope));
  if (namedAnyTenant) {
    return undefined;
  }
  const remedies = input.reachability.unreachable.map((entry) => namedFlag(entry));
  return {
    code: "memory-scope-tenant-unnamed",
    message:
      `${input.command} cannot answer this query: it named no tenant, so it could only ever reach ` +
      `global records, while the store holds ${input.reachability.holdings.join(", ")}. ` +
      `Re-run naming the tenant — ${remedies.join(" or ")} — or add --scope global to ask only about ` +
      `records that bind to no tenant. Returning an empty result here would report "nothing is stored" ` +
      `about records this store demonstrably holds.`,
    unreachableScopes: input.reachability.unreachable,
    remedies: [...remedies, "--scope global"]
  };
}
