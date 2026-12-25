/**
 * Automatic multi-agent file-region lease wiring for `runSocietyTree`, `runSociety`, and shared work directories.
 *
 * Connects `FileRegionLeaseCoordinator` + `RegionLeaseProtocol` over `SocietyMeshBus` so 2+ concurrent society
 * members editing a shared workspace automatically declare non-overlapping file-line leases, receive structured
 * peer-conflict guidance on overlap instead of clobbering each other, validate unified diffs before merge, and
 * release all leases on lane completion or abort.
 */

import { createSocietyMeshBus, type SocietyMeshBus } from "./society-mesh-bus.js";
import {
  buildRegionLeasePrompt,
  createMeshBusRegionLeaseTransport,
  FileRegionLeaseCoordinator,
  parseUnifiedDiffHunks,
  RegionLeaseProtocol,
  type DiffBoundaryCheckResult,
  type FileLineRange,
  type RegionConflict,
} from "./society-region-lease.js";
import type { JsonObject, ToolDefinition } from "./types.js";

/** Telemetry event emitted by the automatic society region-lease runtime. */
export interface SocietyRegionLeaseTelemetryEvent {
  readonly kind: "acquired" | "conflict" | "violation" | "released";
  readonly agentId: string;
  readonly path?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly conflict?: RegionConflict;
  readonly violationCount?: number;
  readonly releasedCount?: number;
}

/** Snapshot of file-region lease activity for a society run. */
export interface SocietyRegionLeaseStats {
  readonly active: number;
  readonly grants: number;
  readonly conflicts: number;
  readonly violations: number;
  readonly releases: number;
}

/** Configuration for automatic society file-region lease coordination. */
export interface SocietyRegionLeaseOptions {
  /** Enable automatic file-region leases when 2+ agents share a workspace. Defaults to `true`. */
  readonly enabled?: boolean;
  /** Optional pre-created coordinator (defaults to a fresh `FileRegionLeaseCoordinator`). */
  readonly coordinator?: FileRegionLeaseCoordinator;
  /** Optional pre-created protocol (defaults to `RegionLeaseProtocol` over `SocietyMeshBus`). */
  readonly protocol?: RegionLeaseProtocol;
  /** Optional telemetry callback invoked on lease acquire, conflict, violation, or release. */
  readonly onEvent?: (event: SocietyRegionLeaseTelemetryEvent) => void;
}

/** Live file-region lease runtime threaded through `runSocietyTree` and `runSociety`. */
export interface SocietyRegionLeaseRuntime {
  readonly coordinator: FileRegionLeaseCoordinator;
  readonly protocol: RegionLeaseProtocol;
  readonly meshBus: SocietyMeshBus;
  /** Render the member charter lease prompt including currently active peer leases. */
  buildPromptForMember(agentId: string, peerIds: readonly string[]): string;
  /** Wrap workspace mutation tools (`file_edit`, `file_write`, `apply_patch`) with automatic lease checks. */
  wrapWorkspaceTools(agentId: string, tools: readonly ToolDefinition[]): readonly ToolDefinition[];
  /** Check a member unified diff against its active leases before merging into the shared workspace. */
  verifyUnifiedDiffBeforeMerge(agentId: string, unifiedDiff: string): DiffBoundaryCheckResult;
  /** Release all leases held by `agentId` (always called in a `finally` block on lane completion/abort). */
  releaseAgent(agentId: string): number;
  /** Current lease counters and active lease count. */
  stats(): SocietyRegionLeaseStats;
}

/** Input to `createSocietyRegionLeaseRuntime`. */
export interface CreateSocietyRegionLeaseRuntimeInput {
  readonly meshBus?: SocietyMeshBus;
  readonly roster: readonly string[];
  readonly options?: SocietyRegionLeaseOptions;
  readonly onViolation?: (info: {
    readonly agentId: string;
    readonly result: DiffBoundaryCheckResult;
  }) => void;
}

/** Extracted file-line claim inferred from a workspace edit tool invocation. */
export interface ExtractedToolRegionClaim {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
}

const LEASE_GUARDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "file_edit",
  "file_write",
  "apply_patch",
  "edit_file",
  "write_file",
]);

function readOwnString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    if (Object.hasOwn(obj, key)) {
      const value = obj[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  return undefined;
}

function readOwnPositiveInt(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    if (Object.hasOwn(obj, key)) {
      const value = obj[key];
      if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
        return value;
      }
    }
  }
  return undefined;
}

function extractPatchClaims(patchText: string): readonly ExtractedToolRegionClaim[] {
  const hunks = parseUnifiedDiffHunks(patchText);
  if (hunks.length > 0) {
    return hunks.map((hunk) => ({
      path: hunk.path,
      startLine: Math.max(1, hunk.startLine),
      endLine: Math.max(1, hunk.endLine),
    }));
  }
  const claims: ExtractedToolRegionClaim[] = [];
  const prefixes = ["*** Update File: ", "*** Add File: ", "*** Delete File: "];
  for (const rawLine of patchText.split("\n")) {
    const line = rawLine.trim();
    for (const prefix of prefixes) {
      if (line.startsWith(prefix)) {
        const path = line.slice(prefix.length).trim();
        if (path.length > 0) {
          claims.push({ path, startLine: 1, endLine: Number.MAX_SAFE_INTEGER });
        }
      }
    }
  }
  return claims;
}

function formatLineRange(lines?: FileLineRange): string {
  return lines !== undefined ? `lines ${lines.startLine}-${lines.endLine}` : "whole file";
}

/**
 * Infer one or more file-region claims from a workspace edit tool call (`file_edit`, `file_write`, `apply_patch`).
 * Returns an empty array for non-mutating tools or calls without a target path.
 */
export function extractToolRegionClaims(
  toolName: string,
  args: unknown,
): readonly ExtractedToolRegionClaim[] {
  if (!LEASE_GUARDED_TOOL_NAMES.has(toolName)) return [];
  if (args === null || typeof args !== "object" || Array.isArray(args)) return [];
  const record = args as Record<string, unknown>;

  if (toolName === "apply_patch") {
    const patch = readOwnString(record, ["patch", "diff", "input", "content"]);
    if (patch !== undefined) {
      return extractPatchClaims(patch);
    }
  }

  const path = readOwnString(record, [
    "path",
    "file_path",
    "filePath",
    "target_file",
    "targetFile",
  ]);
  if (path === undefined) return [];

  const startLine = readOwnPositiveInt(record, [
    "start_line",
    "startLine",
    "line",
    "from_line",
    "fromLine",
  ]);
  const endLine = readOwnPositiveInt(record, ["end_line", "endLine", "to_line", "toLine"]);
  if (startLine !== undefined) {
    return [
      {
        path,
        startLine,
        endLine: endLine !== undefined && endLine >= startLine ? endLine : startLine,
      },
    ];
  }
  return [{ path, startLine: 1, endLine: Number.MAX_SAFE_INTEGER }];
}

/**
 * Format a structured, actionable tool error when a member attempts to edit a file region leased by a peer.
 */
export function formatRegionLeaseConflictError(conflict: RegionConflict): string {
  const existing = conflict.conflictingLease;
  const suggestion =
    conflict.suggestedPlacement === "helper_module"
      ? "create a separate helper module or negotiate a non-overlapping range over the society mesh bus"
      : `place your edit at "${conflict.suggestedPlacement}" (outside ${formatLineRange(existing.claim.range)}) or negotiate via the society mesh bus`;
  return [
    `Region lease conflict on "${conflict.requested.path}" (requested ${formatLineRange(conflict.requested.range)}).`,
    `Held by peer "${existing.agentId}" for ${formatLineRange(existing.claim.range)} (reason: ${conflict.reason}).`,
    `Action: do NOT overwrite this range; instead ${suggestion}.`,
  ].join(" ");
}

/**
 * Format a compact lease telemetry string for CLI receipts and the TUI `SocietyActivityPanel`.
 */
export function formatRegionLeaseSummary(
  stats: Pick<SocietyRegionLeaseStats, "active" | "conflicts" | "violations">,
): string {
  const base = `leases: ${stats.active} active, ${stats.conflicts} conflicts`;
  return stats.violations > 0 ? `${base}, ${stats.violations} violations` : base;
}

/**
 * Create a live `SocietyRegionLeaseRuntime` backed by `FileRegionLeaseCoordinator` + `RegionLeaseProtocol`
 * over a shared `SocietyMeshBus`.
 */
export function createSocietyRegionLeaseRuntime(
  input: CreateSocietyRegionLeaseRuntimeInput,
): SocietyRegionLeaseRuntime {
  const meshBus = input.meshBus ?? createSocietyMeshBus({ roster: [...input.roster] });
  const coordinator = input.options?.coordinator ?? new FileRegionLeaseCoordinator();
  const protocol =
    input.options?.protocol ??
    new RegionLeaseProtocol(coordinator, createMeshBusRegionLeaseTransport(meshBus));
  const onEvent = input.options?.onEvent;

  let grants = 0;
  let conflicts = 0;
  let violations = 0;
  let releases = 0;

  return {
    coordinator,
    protocol,
    meshBus,
    buildPromptForMember(agentId: string, peerIds: readonly string[]): string {
      const basePrompt = buildRegionLeasePrompt({
        agentId,
        peers: peerIds.filter((id) => id !== agentId),
      });
      const active = coordinator.activeLeases().filter((lease) => lease.agentId !== agentId);
      if (active.length === 0) return basePrompt;
      const peerLines = active.map(
        (lease) =>
          `- ${lease.agentId}: ${lease.claim.path} (${formatLineRange(lease.claim.range)})`,
      );
      return `${basePrompt}\n\nActive peer leases:\n${peerLines.join("\n")}`;
    },
    wrapWorkspaceTools(
      agentId: string,
      tools: readonly ToolDefinition[],
    ): readonly ToolDefinition[] {
      let wrappedAny = false;
      const out = tools.map((tool) => {
        if (!LEASE_GUARDED_TOOL_NAMES.has(tool.name)) return tool;
        wrappedAny = true;
        return {
          ...tool,
          async execute(args: JsonObject, ctx: Parameters<ToolDefinition["execute"]>[1]) {
            const claims = extractToolRegionClaims(tool.name, args);
            for (const claim of claims) {
              const result = coordinator.acquire(agentId, [
                {
                  path: claim.path,
                  ...(claim.endLine < Number.MAX_SAFE_INTEGER
                    ? { range: { startLine: claim.startLine, endLine: claim.endLine } }
                    : {}),
                },
              ]);
              if (!result.ok) {
                conflicts += 1;
                const firstConflict = result.conflicts[0];
                if (firstConflict !== undefined) {
                  onEvent?.({
                    kind: "conflict",
                    agentId,
                    path: claim.path,
                    startLine: claim.startLine,
                    endLine: claim.endLine,
                    conflict: firstConflict,
                  });
                  throw new Error(formatRegionLeaseConflictError(firstConflict));
                }
                throw new Error(`Region lease conflict on "${claim.path}" for agent "${agentId}".`);
              }
              grants += 1;
              onEvent?.({
                kind: "acquired",
                agentId,
                path: claim.path,
                startLine: claim.startLine,
                endLine: claim.endLine,
              });
            }
            return tool.execute(args, ctx);
          },
        };
      });
      return wrappedAny ? out : tools;
    },
    verifyUnifiedDiffBeforeMerge(agentId: string, unifiedDiff: string): DiffBoundaryCheckResult {
      const check = coordinator.verifyDiffBoundaries(agentId, unifiedDiff);
      if (!check.ok) {
        violations += check.violations.length;
        onEvent?.({
          kind: "violation",
          agentId,
          violationCount: check.violations.length,
        });
        input.onViolation?.({ agentId, result: check });
      }
      return check;
    },
    releaseAgent(agentId: string): number {
      const released = coordinator.release(agentId);
      if (released > 0) {
        releases += released;
        onEvent?.({
          kind: "released",
          agentId,
          releasedCount: released,
        });
      }
      return released;
    },
    stats(): SocietyRegionLeaseStats {
      return {
        active: coordinator.activeLeases().length,
        grants,
        conflicts,
        violations,
        releases,
      };
    },
  };
}

const attachedLeaseOptions = new WeakMap<object, SocietyRegionLeaseOptions>();
const attachedLeaseRuntimes = new WeakMap<object, SocietyRegionLeaseRuntime>();
const attachedLeaseStats = new WeakMap<object, SocietyRegionLeaseStats>();

/**
 * Attach optional file-region lease overrides (e.g., `{ enabled: false }` or telemetry `onEvent`) to a
 * `RunSocietyTreeOptions` or `SocietyRuntimeOptions` object without altering existing option shapes.
 */
export function withSocietyRegionLeases<T extends object>(
  options: T,
  regionLeases: SocietyRegionLeaseOptions,
): T {
  const copy = { ...options };
  attachedLeaseOptions.set(copy, regionLeases);
  return copy;
}

/** Read any file-region lease options attached to an options object via `withSocietyRegionLeases`. */
export function getAttachedSocietyRegionLeaseOptions(
  options: object | undefined,
): SocietyRegionLeaseOptions | undefined {
  return options !== undefined ? attachedLeaseOptions.get(options) : undefined;
}

/** Attach a live `SocietyRegionLeaseRuntime` to an internal runtime options carrier. */
export function attachSocietyRegionLeaseRuntime<T extends object>(
  target: T,
  runtime: SocietyRegionLeaseRuntime,
): T {
  attachedLeaseRuntimes.set(target, runtime);
  return target;
}

/** Retrieve a live `SocietyRegionLeaseRuntime` attached to a runtime options object. */
export function getAttachedSocietyRegionLeaseRuntime(
  target: object | undefined,
): SocietyRegionLeaseRuntime | undefined {
  return target !== undefined ? attachedLeaseRuntimes.get(target) : undefined;
}

/** Record final `SocietyRegionLeaseStats` on a `SocietyTreeResult` or `SocietyRunResult`. */
export function recordSocietyRegionLeaseStats<T extends object>(
  result: T,
  stats: SocietyRegionLeaseStats,
): T {
  attachedLeaseStats.set(result, stats);
  return result;
}

/**
 * Read the file-region lease telemetry (`active`, `grants`, `conflicts`, `violations`, `releases`) from a
 * completed `SocietyTreeResult` or `SocietyRunResult` when automatic multi-agent workspace leasing ran.
 */
export function getSocietyRegionLeaseStats(
  result: object | undefined,
): SocietyRegionLeaseStats | undefined {
  return result !== undefined ? attachedLeaseStats.get(result) : undefined;
}
