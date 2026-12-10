/**
 * @module harness-os/machine/node-registry
 *
 * THE DURABLE REGISTRY OF SERVING NODES - the servers that host tenants. Placement
 * (`./placement.js`) cannot decide where a tenant should live without knowing what exists, where it
 * is, how full it is, and which templates it already has cached. This module is that knowledge, as
 * a contract with two real backends behind it (`./node-registry-sqlite.js` for one host,
 * `./node-registry-postgres.js` for many - the same split, and the same Postgres seam, as
 * `../tenant-lease`, so ONE shared database serves leases AND the registry).
 *
 * ## Liveness is a heartbeat, not a row
 *
 * A node proves it exists by heartbeating; a row alone proves only that a node existed ONCE. So
 * {@link NodeRegistryStore.listAlive} takes a staleness window and a clock instant, and a node whose
 * last heartbeat is older than the window is NOT alive - it is still listed by
 * {@link NodeRegistryStore.listAll} so an operator can see it and a refusal can name it, but
 * placement must never send a tenant to it.
 *
 * ## Draining is not death
 *
 * A draining node is ALIVE - it keeps heartbeating and keeps serving the tenants it already has -
 * but it takes nothing new. That is the difference between a rolling deploy (drain, wait, retire)
 * and a crash. The flag survives heartbeats: {@link NodeRegistryStore.heartbeat} updates liveness
 * and load but never clears `draining`; only an explicit {@link NodeRegistryStore.registerNode}
 * (a redeploy announcing itself) or `markDraining(nodeId, false)` does.
 *
 * ## Honesty note
 *
 * Everything in a heartbeat is SELF-REPORTED. The registry records what a node claims about its
 * capacity, load and template cache; it does not audit it. A lying node misplaces tenants - it does
 * not corrupt them, because admission and leases (`../tenant-lease`) still gate every write.
 */
import { MachineError, machineIdentifier } from "./types.js";

/** Protocol tag on every durable serving-node record. */
export const OMEGA_NODE_REGISTRY_PROTOCOL = "omega-machine-node/v1" as const;

/** Everything placement knows about one serving node. */
export interface ServingNodeRecord {
  readonly protocol: typeof OMEGA_NODE_REGISTRY_PROTOCOL;
  readonly nodeId: string;
  readonly region: string;
  /** Self-reported ceiling on tenants this node will host. */
  readonly capacity: number;
  /** Self-reported current tenant count. */
  readonly activeTenants: number;
  /** Template ids this node already has cached - the term that keeps a warm system warm. */
  readonly cachedTemplates: readonly string[];
  /** Where to reach the node (URL or host:port; the registry does not interpret it). */
  readonly endpoint: string;
  /** Alive but taking nothing new. Survives heartbeats; cleared only explicitly. */
  readonly draining: boolean;
  readonly registeredAtMs: number;
  readonly heartbeatAtMs: number;
}

/** One heartbeat (and one registration - the shapes are identical by design). */
export interface NodeHeartbeatInput {
  readonly nodeId: string;
  readonly region: string;
  readonly capacity: number;
  readonly activeTenants: number;
  readonly cachedTemplates: readonly string[];
  readonly endpoint: string;
  /** Injected clock instant, so tests and callers control time explicitly. */
  readonly nowMs: number;
}

/**
 * The registry port. Two backends implement it: SQLite (one host) and Postgres (many hosts, shared
 * with the tenant-lease plane). All verbs are synchronous, matching the house store pattern.
 */
export interface NodeRegistryStore {
  readonly kind: string;
  /**
   * Announce a node. Upserts the full row, RESETS `draining` to false and stamps a fresh
   * `registeredAtMs` - an explicit re-register is a redeploy announcing itself.
   */
  registerNode(input: NodeHeartbeatInput): ServingNodeRecord;
  /**
   * Refresh liveness and load. Upserts (an unknown node is auto-registered, so a registry that
   * lost its database relearns the fleet from traffic) but PRESERVES `draining` and
   * `registeredAtMs` on an existing row.
   */
  heartbeat(input: NodeHeartbeatInput): ServingNodeRecord;
  /** Nodes whose heartbeat is no older than `staleAfterMs` at `nowMs`. Includes draining nodes. */
  listAlive(staleAfterMs: number, nowMs: number): readonly ServingNodeRecord[];
  /** Every recorded node, stale ones included, so refusals and operators can name them. */
  listAll(): readonly ServingNodeRecord[];
  /** Flip the draining flag. Throws `unknown_node` for a node that was never registered. */
  markDraining(nodeId: string, draining?: boolean): ServingNodeRecord;
  close?(): void;
}

/** Hard ceiling that keeps one row bounded. */
export const MAX_NODE_CACHED_TEMPLATES = 1024;
const MAX_ENDPOINT_BYTES = 2048;

/** Alive means the last heartbeat is AT MOST `staleAfterMs` old at `nowMs`. */
export function isNodeAlive(record: ServingNodeRecord, nowMs: number, staleAfterMs: number): boolean {
  nodeRegistryInstant(nowMs, "nowMs");
  nodeRegistryDuration(staleAfterMs, "staleAfterMs");
  return nowMs - record.heartbeatAtMs <= staleAfterMs;
}

/** Validate and normalize one heartbeat/registration. Returns a defensively-copied input. */
export function validateNodeHeartbeat(input: NodeHeartbeatInput): NodeHeartbeatInput {
  if (input === null || typeof input !== "object") {
    throw new MachineError("invalid_options", "node heartbeat must be an object.");
  }
  const nodeId = machineIdentifier(input.nodeId, "nodeId");
  const region = machineIdentifier(input.region, "region");
  for (const [field, value] of [
    ["capacity", input.capacity],
    ["activeTenants", input.activeTenants]
  ] as const) {
    if (!Number.isInteger(value) || value < 0) {
      throw new MachineError("invalid_options", `${field} must be a non-negative integer.`);
    }
  }
  if (!Array.isArray(input.cachedTemplates)) {
    throw new MachineError("invalid_options", "cachedTemplates must be an array of template ids.");
  }
  if (input.cachedTemplates.length > MAX_NODE_CACHED_TEMPLATES) {
    throw new MachineError(
      "invalid_options",
      `cachedTemplates must list at most ${MAX_NODE_CACHED_TEMPLATES} templates.`
    );
  }
  // Deduplicate but keep order: the list is a set in meaning, and a backend row must stay bounded.
  const cachedTemplates = [
    ...new Set(input.cachedTemplates.map((id, index) => machineIdentifier(id, `cachedTemplates[${index}]`)))
  ];
  const endpoint = typeof input.endpoint === "string" ? input.endpoint.trim() : "";
  if (endpoint.length === 0 || Buffer.byteLength(endpoint, "utf8") > MAX_ENDPOINT_BYTES) {
    throw new MachineError(
      "invalid_options",
      `endpoint must be a non-empty string of at most ${MAX_ENDPOINT_BYTES} UTF-8 bytes.`
    );
  }
  if (/[\s\p{Cc}]/u.test(endpoint)) {
    throw new MachineError("invalid_options", "endpoint must not contain whitespace or control characters.");
  }
  const nowMs = nodeRegistryInstant(input.nowMs, "nowMs");
  return {
    nodeId,
    region,
    capacity: input.capacity,
    activeTenants: input.activeTenants,
    cachedTemplates,
    endpoint,
    nowMs
  };
}

/** Guard a record read back from a durable backend. */
export function isServingNodeRecord(value: unknown): value is ServingNodeRecord {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<ServingNodeRecord>;
  return (
    record.protocol === OMEGA_NODE_REGISTRY_PROTOCOL &&
    typeof record.nodeId === "string" &&
    record.nodeId.length > 0 &&
    typeof record.region === "string" &&
    Number.isSafeInteger(record.capacity) &&
    Number.isSafeInteger(record.activeTenants) &&
    Array.isArray(record.cachedTemplates) &&
    record.cachedTemplates.every((id) => typeof id === "string") &&
    typeof record.endpoint === "string" &&
    typeof record.draining === "boolean" &&
    Number.isSafeInteger(record.registeredAtMs) &&
    Number.isSafeInteger(record.heartbeatAtMs)
  );
}

/** A non-negative safe-integer clock instant. */
export function nodeRegistryInstant(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MachineError("invalid_options", `${field} must be a non-negative safe integer (ms).`);
  }
  return value;
}

/** A positive finite duration. */
export function nodeRegistryDuration(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new MachineError("invalid_options", `${field} must be a positive number of milliseconds.`);
  }
  return value;
}

/** Serialize the template cache for a TEXT column. Shared by both backends. */
export function serializeCachedTemplates(templates: readonly string[]): string {
  return JSON.stringify(templates);
}

/** Parse a template cache read back from a backend, refusing corrupt rows loudly. */
export function parseCachedTemplates(raw: unknown, context: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw ?? ""));
  } catch {
    throw new MachineError("corrupt_state", `${context}: cached_templates is not valid JSON.`);
  }
  if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string" && id.length > 0)) {
    throw new MachineError("corrupt_state", `${context}: cached_templates is not an array of template ids.`);
  }
  return parsed as readonly string[];
}
