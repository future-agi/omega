/**
 * First-class per-agent sandboxed computers for Omega societies:
 *  - Each agent claims/provisions its own isolated sandbox computer via any {@link SandboxProvider}
 *    (local isolated sandbox, Docker/OCI container, or hosted remote sandbox).
 *  - Bounded concurrency pool with async backpressure queue, lease TTLs, and auto-reap on finish/crash.
 *  - Shared team artifact blackboard backed by content-addressed {@link ArtifactFS} (SHA-256 verified
 *    exchange across isolated agent computers with zero direct cross-filesystem coupling).
 *  - Per-agent live command log ring buffer & inspection snapshot for human/Console/TUI visibility.
 *
 * @module harness-os/society/agent-computer-pool
 */

import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ArtifactFS } from "../../harness-os-artifact-fs.js";
import type { ArtifactRef } from "../../harness-os-contracts.js";
import { createId, nowIso as defaultNowIso } from "../../id.js";
import type { JsonObject } from "../../types.js";
import type {
  SandboxExecInput,
  SandboxExecResult,
  SandboxProvider,
  SandboxWorkspace,
  SandboxWorkspaceSpec
} from "../sandbox/types.js";
import { SocietySchedulerError } from "./errors.js";

/** Lifecycle state of one agent's sandboxed computer. */
export type AgentComputerStatus = "active" | "paused" | "releasing" | "reaped";

/** One command execution entry captured in an agent computer's bounded ring buffer. */
export interface ComputerCommandLogEntry {
  readonly id: string;
  readonly agentId: string;
  readonly computerId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal?: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly at: string;
}

/** One SHA-256 verified artifact published from an agent's computer to the shared team blackboard. */
export interface SharedTeamArtifact {
  readonly id: string;
  readonly name: string;
  readonly producerAgentId: string;
  readonly squadId?: string;
  readonly sourcePath: string;
  readonly ref: ArtifactRef;
  readonly publishedAt: string;
  readonly metadata?: JsonObject;
}

/** Read-only inspection view of one agent's computer (used by humans, Console, and TUI). */
export interface AgentComputerInspection {
  readonly computerId: string;
  readonly agentId: string;
  readonly squadId?: string;
  readonly status: AgentComputerStatus;
  readonly providerKind: string;
  readonly providerId: string;
  readonly workspaceId: string;
  readonly rootDir: string;
  readonly provisionedAt: string;
  readonly lastActiveAt: string;
  readonly expiresAtMs?: number;
  readonly commandCount: number;
  readonly publishedArtifacts: readonly SharedTeamArtifact[];
  readonly recentLogs: readonly ComputerCommandLogEntry[];
}

/** Pool-level telemetry and teardown verification report. */
export interface AgentComputerPoolStats {
  readonly activeComputers: number;
  readonly peakConcurrentComputers: number;
  readonly totalProvisioned: number;
  readonly totalReaped: number;
  readonly totalExecs: number;
  readonly totalArtifactsPublished: number;
  readonly totalArtifactsFetched: number;
  readonly waitingProvisioners: number;
}

/** Teardown receipt returned by {@link AgentComputerPool.reapAll}. */
export interface AgentComputerTeardownReceipt {
  readonly reapedCount: number;
  readonly leakedSandboxes: number;
  readonly leakedTimers: number;
  readonly errors: readonly string[];
}

/** Live lifecycle/exec event emitted by {@link AgentComputerPool} for SSE/TUI observers. */
export type AgentComputerPoolEvent =
  | { readonly type: "computer_provisioned"; readonly agentId: string; readonly computerId: string; readonly squadId?: string; readonly at: string }
  | { readonly type: "computer_exec"; readonly entry: ComputerCommandLogEntry }
  | { readonly type: "artifact_published"; readonly artifact: SharedTeamArtifact }
  | { readonly type: "artifact_fetched"; readonly agentId: string; readonly artifactId: string; readonly destRelPath: string; readonly at: string }
  | { readonly type: "computer_reaped"; readonly agentId: string; readonly computerId: string; readonly reason: string; readonly at: string };

/** Options for {@link createAgentComputerPool}. */
export interface AgentComputerPoolOptions {
  readonly societyId: string;
  readonly provider: SandboxProvider;
  readonly artifacts: ArtifactFS;
  readonly maxConcurrentComputers?: number;
  readonly defaultLeaseTtlMs?: number;
  readonly maxLogLinesPerAgent?: number;
  readonly maxTailChars?: number;
  readonly now?: () => number;
  readonly nowIso?: () => string;
  readonly onEvent?: (event: AgentComputerPoolEvent) => void;
}

/** Input to {@link AgentComputerPool.provisionComputer}. */
export interface ProvisionComputerInput {
  readonly agentId: string;
  readonly squadId?: string;
  readonly leaseTtlMs?: number;
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
  readonly spec?: SandboxWorkspaceSpec;
  readonly signal?: AbortSignal;
}

/** Input to {@link AgentComputerPool.publishArtifact}. */
export interface PublishComputerArtifactInput {
  readonly agentId: string;
  readonly relPath: string;
  readonly name?: string;
  readonly kind?: ArtifactRef["kind"];
  readonly mediaType?: string;
  readonly metadata?: JsonObject;
}

/** Per-agent sandboxed computer pool bound to a distributed society. */
export interface AgentComputerPool {
  readonly societyId: string;
  provisionComputer(input: ProvisionComputerInput): Promise<AgentComputerInspection>;
  execInComputer(agentId: string, input: SandboxExecInput): Promise<SandboxExecResult>;
  writeFile(agentId: string, relPath: string, content: string | Uint8Array): Promise<void>;
  readFile(agentId: string, relPath: string): Promise<Uint8Array>;
  publishArtifact(input: PublishComputerArtifactInput): Promise<SharedTeamArtifact>;
  fetchArtifact(agentId: string, artifactId: string, destRelPath: string): Promise<SharedTeamArtifact>;
  listArtifacts(filter?: { readonly producerAgentId?: string; readonly squadId?: string }): readonly SharedTeamArtifact[];
  inspectComputer(agentId: string): AgentComputerInspection | undefined;
  listComputers(): readonly AgentComputerInspection[];
  releaseComputer(agentId: string, reason?: string): Promise<boolean>;
  reapExpired(nowMs?: number): Promise<readonly string[]>;
  reapAll(reason?: string): Promise<AgentComputerTeardownReceipt>;
  stats(): AgentComputerPoolStats;
}

interface LiveComputer {
  readonly computerId: string;
  readonly agentId: string;
  readonly squadId?: string;
  readonly workspace: SandboxWorkspace;
  readonly canonicalRoot: string;
  readonly provisionedAt: string;
  lastActiveAt: string;
  expiresAtMs?: number;
  status: AgentComputerStatus;
  commandCount: number;
  readonly logs: ComputerCommandLogEntry[];
  readonly activeControllers: Set<AbortController>;
  readonly publishedIds: string[];
}

function validateRelativePath(relPath: string): string {
  const trimmed = relPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0") || path.isAbsolute(trimmed)) {
    throw new SocietySchedulerError("INVALID_ARGUMENT", `Computer file path must be a non-empty relative path, got "${relPath}".`);
  }
  const normalized = path.posix.normalize(trimmed.replace(/\\/gu, "/"));
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    throw new SocietySchedulerError("INVALID_ARGUMENT", `Computer file path escapes workspace confinement: "${relPath}".`);
  }
  return normalized;
}

async function resolveConfinedWritePath(canonicalRoot: string, relPath: string): Promise<string> {
  const safeRel = validateRelativePath(relPath);
  const segments = safeRel.split("/");
  let current = canonicalRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = path.join(current, segments[i]!);
    await mkdir(current, { recursive: true });
    const resolved = await realpath(current);
    if (resolved !== canonicalRoot && !resolved.startsWith(`${canonicalRoot}${path.sep}`)) {
      throw new SocietySchedulerError("INVALID_ARGUMENT", `Path escapes workspace via symlink: "${relPath}".`);
    }
    current = resolved;
  }
  const target = path.join(current, segments[segments.length - 1]!);
  try {
    const st = await lstat(target);
    if (st.isSymbolicLink()) {
      throw new SocietySchedulerError("INVALID_ARGUMENT", `Refusing to write through symlink inside computer: "${relPath}".`);
    }
  } catch (err) {
    if (err instanceof SocietySchedulerError) throw err;
    // File does not exist yet — safe to create.
  }
  return target;
}

async function resolveConfinedReadPath(canonicalRoot: string, relPath: string): Promise<string> {
  const safeRel = validateRelativePath(relPath);
  const candidate = path.join(canonicalRoot, safeRel);
  const resolved = await realpath(candidate);
  if (resolved !== canonicalRoot && !resolved.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new SocietySchedulerError("INVALID_ARGUMENT", `Read path escapes workspace confinement: "${relPath}".`);
  }
  return resolved;
}

function tailText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return textEnd(text, maxChars);
}

/** Create a per-agent sandboxed computer pool backed by any Omega {@link SandboxProvider} + {@link ArtifactFS}. */
export function createAgentComputerPool(options: AgentComputerPoolOptions): AgentComputerPool {
  const societyId = options.societyId.trim();
  if (societyId.length === 0) {
    throw new SocietySchedulerError("MISSING_FIELD", "createAgentComputerPool: societyId is required.");
  }
  const provider = options.provider;
  const artifacts = options.artifacts;
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrentComputers ?? 64));
  const defaultLeaseTtlMs = options.defaultLeaseTtlMs;
  const maxLogLines = Math.max(1, Math.floor(options.maxLogLinesPerAgent ?? 64));
  const maxTailChars = Math.max(64, Math.floor(options.maxTailChars ?? 512));
  const now = options.now ?? Date.now;
  const nowIso = options.nowIso ?? defaultNowIso;
  const emitEvent = options.onEvent;

  const computers = new Map<string, LiveComputer>();
  const sharedArtifacts = new Map<string, SharedTeamArtifact>();
  const waiters: Array<() => void> = [];

  let activeSlots = 0;
  let peakConcurrentComputers = 0;
  let totalProvisioned = 0;
  let totalReaped = 0;
  let totalExecs = 0;
  let totalArtifactsPublished = 0;
  let totalArtifactsFetched = 0;

  const acquireSlot = (signal?: AbortSignal): Promise<void> => {
    if (activeSlots < maxConcurrent) {
      activeSlots += 1;
      if (activeSlots > peakConcurrentComputers) peakConcurrentComputers = activeSlots;
      return Promise.resolve();
    }
    if (signal?.aborted === true) {
      return Promise.reject(new SocietySchedulerError("INVALID_ARGUMENT", "provisionComputer aborted while waiting for a sandbox slot."));
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onGrant = (): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        activeSlots += 1;
        if (activeSlots > peakConcurrentComputers) peakConcurrentComputers = activeSlots;
        resolve();
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        const idx = waiters.indexOf(onGrant);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new SocietySchedulerError("INVALID_ARGUMENT", "provisionComputer aborted while waiting for a sandbox slot."));
      };
      waiters.push(onGrant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const releaseSlot = (): void => {
    activeSlots = Math.max(0, activeSlots - 1);
    while (activeSlots < maxConcurrent && waiters.length > 0) {
      const next = waiters.shift();
      next?.();
      break;
    }
  };

  const requireComputer = (agentId: string): LiveComputer => {
    const comp = computers.get(agentId);
    if (comp === undefined || comp.status === "reaped" || comp.status === "releasing") {
      throw new SocietySchedulerError("UNKNOWN_MEMBER", `Agent ${agentId} does not hold an active sandbox computer.`, { agentId });
    }
    return comp;
  };

  const snapshotOf = (comp: LiveComputer): AgentComputerInspection => {
    const published: SharedTeamArtifact[] = [];
    for (const aid of comp.publishedIds) {
      const art = sharedArtifacts.get(aid);
      if (art !== undefined) published.push(art);
    }
    return {
      computerId: comp.computerId,
      agentId: comp.agentId,
      ...(comp.squadId !== undefined ? { squadId: comp.squadId } : {}),
      status: comp.status,
      providerKind: provider.kind,
      providerId: comp.workspace.providerId,
      workspaceId: comp.workspace.id,
      rootDir: comp.workspace.rootDir,
      provisionedAt: comp.provisionedAt,
      lastActiveAt: comp.lastActiveAt,
      ...(comp.expiresAtMs !== undefined ? { expiresAtMs: comp.expiresAtMs } : {}),
      commandCount: comp.commandCount,
      publishedArtifacts: published,
      recentLogs: [...comp.logs]
    };
  };

  const destroyComputer = async (comp: LiveComputer, reason: string): Promise<string | undefined> => {
    if (comp.status === "reaped") return undefined;
    comp.status = "releasing";
    for (const controller of comp.activeControllers) {
      controller.abort();
    }
    comp.activeControllers.clear();
    let errMsg: string | undefined;
    try {
      await provider.destroyWorkspace(comp.workspace);
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    } finally {
      comp.status = "reaped";
      computers.delete(comp.agentId);
      totalReaped += 1;
      releaseSlot();
      emitEvent?.({
        type: "computer_reaped",
        agentId: comp.agentId,
        computerId: comp.computerId,
        reason,
        at: nowIso()
      });
    }
    return errMsg;
  };

  return {
    societyId,

    async provisionComputer(input): Promise<AgentComputerInspection> {
      const agentId = input.agentId.trim();
      if (agentId.length === 0) {
        throw new SocietySchedulerError("MISSING_FIELD", "provisionComputer: agentId is required.");
      }
      const existing = computers.get(agentId);
      if (existing !== undefined && existing.status === "active") {
        existing.lastActiveAt = nowIso();
        return snapshotOf(existing);
      }
      await acquireSlot(input.signal);
      let workspace: SandboxWorkspace;
      try {
        const spec: SandboxWorkspaceSpec = {
          ...(input.spec ?? {}),
          label: input.spec?.label ?? `society:${societyId}:${agentId}`,
          prefix: input.spec?.prefix ?? "omega-soc-",
          ...(input.files !== undefined ? { files: { ...(input.spec?.files ?? {}), ...input.files } } : {})
        };
        workspace = await provider.createWorkspace(spec);
      } catch (error) {
        releaseSlot();
        throw error;
      }
      let canonicalRoot = workspace.rootDir;
      try {
        canonicalRoot = await realpath(workspace.rootDir);
      } catch {
        // Remote/container providers may not expose host paths.
      }
      const at = nowIso();
      const ttl = input.leaseTtlMs ?? defaultLeaseTtlMs;
      const comp: LiveComputer = {
        computerId: createId("comp"),
        agentId,
        ...(input.squadId !== undefined ? { squadId: input.squadId } : {}),
        workspace,
        canonicalRoot,
        provisionedAt: at,
        lastActiveAt: at,
        ...(ttl !== undefined && Number.isFinite(ttl) && ttl > 0 ? { expiresAtMs: now() + ttl } : {}),
        status: "active",
        commandCount: 0,
        logs: [],
        activeControllers: new Set(),
        publishedIds: []
      };
      computers.set(agentId, comp);
      totalProvisioned += 1;
      emitEvent?.({
        type: "computer_provisioned",
        agentId,
        computerId: comp.computerId,
        ...(comp.squadId !== undefined ? { squadId: comp.squadId } : {}),
        at
      });
      return snapshotOf(comp);
    },

    async execInComputer(agentId, input): Promise<SandboxExecResult> {
      const comp = requireComputer(agentId);
      const controller = new AbortController();
      const onOuterAbort = (): void => controller.abort();
      if (input.signal !== undefined) {
        if (input.signal.aborted) controller.abort();
        else input.signal.addEventListener("abort", onOuterAbort, { once: true });
      }
      comp.activeControllers.add(controller);
      const started = now();
      try {
        const result = await provider.exec(comp.workspace, {
          ...input,
          signal: controller.signal
        });
        const at = nowIso();
        comp.lastActiveAt = at;
        comp.commandCount += 1;
        totalExecs += 1;
        const entry: ComputerCommandLogEntry = {
          id: createId("clog"),
          agentId,
          computerId: comp.computerId,
          command: input.command,
          args: [...(input.args ?? [])],
          exitCode: result.exitCode,
          ...(result.signal !== undefined ? { signal: result.signal } : {}),
          timedOut: result.timedOut,
          durationMs: Math.max(0, result.durationMs ?? now() - started),
          stdoutTail: tailText(result.stdout, maxTailChars),
          stderrTail: tailText(result.stderr, maxTailChars),
          at
        };
        comp.logs.push(entry);
        if (comp.logs.length > maxLogLines) {
          comp.logs.splice(0, comp.logs.length - maxLogLines);
        }
        emitEvent?.({ type: "computer_exec", entry });
        return result;
      } finally {
        comp.activeControllers.delete(controller);
        input.signal?.removeEventListener("abort", onOuterAbort);
      }
    },

    async writeFile(agentId, relPath, content): Promise<void> {
      const comp = requireComputer(agentId);
      const target = await resolveConfinedWritePath(comp.canonicalRoot, relPath);
      await writeFile(target, content);
      comp.lastActiveAt = nowIso();
    },

    async readFile(agentId, relPath): Promise<Uint8Array> {
      const comp = requireComputer(agentId);
      const target = await resolveConfinedReadPath(comp.canonicalRoot, relPath);
      comp.lastActiveAt = nowIso();
      return readFile(target);
    },

    async publishArtifact(input): Promise<SharedTeamArtifact> {
      const comp = requireComputer(input.agentId);
      const safeRel = validateRelativePath(input.relPath);
      const resolved = await resolveConfinedReadPath(comp.canonicalRoot, safeRel);
      const bytes = await readFile(resolved);
      const artifactName = (input.name?.trim() || path.posix.basename(safeRel));
      const ref = await artifacts.put(bytes, {
        kind: input.kind ?? "file",
        label: artifactName,
        ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {}),
        metadata: {
          ...(input.metadata ?? {}),
          societyId,
          producerAgentId: comp.agentId,
          ...(comp.squadId !== undefined ? { squadId: comp.squadId } : {}),
          sourcePath: safeRel
        }
      });
      const publishedAt = nowIso();
      const record: SharedTeamArtifact = {
        id: createId("sart"),
        name: artifactName,
        producerAgentId: comp.agentId,
        ...(comp.squadId !== undefined ? { squadId: comp.squadId } : {}),
        sourcePath: safeRel,
        ref,
        publishedAt,
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
      };
      sharedArtifacts.set(record.id, record);
      comp.publishedIds.push(record.id);
      comp.lastActiveAt = publishedAt;
      totalArtifactsPublished += 1;
      emitEvent?.({ type: "artifact_published", artifact: record });
      return record;
    },

    async fetchArtifact(agentId, artifactId, destRelPath): Promise<SharedTeamArtifact> {
      const comp = requireComputer(agentId);
      const record = sharedArtifacts.get(artifactId);
      if (record === undefined) {
        throw new SocietySchedulerError("INVALID_ARGUMENT", `Unknown shared team artifact: ${artifactId}.`, { artifactId });
      }
      // ArtifactFS.get() re-verifies SHA-256 integrity before returning bytes.
      const bytes = await artifacts.get(record.ref);
      const target = await resolveConfinedWritePath(comp.canonicalRoot, destRelPath);
      await writeFile(target, bytes);
      const at = nowIso();
      comp.lastActiveAt = at;
      totalArtifactsFetched += 1;
      emitEvent?.({ type: "artifact_fetched", agentId, artifactId, destRelPath: validateRelativePath(destRelPath), at });
      return record;
    },

    listArtifacts(filter): readonly SharedTeamArtifact[] {
      const out: SharedTeamArtifact[] = [];
      for (const art of sharedArtifacts.values()) {
        if (filter?.producerAgentId !== undefined && art.producerAgentId !== filter.producerAgentId) continue;
        if (filter?.squadId !== undefined && art.squadId !== filter.squadId) continue;
        out.push(art);
      }
      return out;
    },

    inspectComputer(agentId): AgentComputerInspection | undefined {
      const comp = computers.get(agentId);
      return comp === undefined ? undefined : snapshotOf(comp);
    },

    listComputers(): readonly AgentComputerInspection[] {
      return [...computers.values()].map(snapshotOf);
    },

    async releaseComputer(agentId, reason = "released"): Promise<boolean> {
      const comp = computers.get(agentId);
      if (comp === undefined) return false;
      await destroyComputer(comp, reason);
      return true;
    },

    async reapExpired(nowMs?: number): Promise<readonly string[]> {
      const t = nowMs ?? now();
      const reaped: string[] = [];
      for (const comp of [...computers.values()]) {
        if (comp.expiresAtMs !== undefined && t >= comp.expiresAtMs) {
          await destroyComputer(comp, "lease_expired");
          reaped.push(comp.agentId);
        }
      }
      return reaped;
    },

    async reapAll(reason = "shutdown"): Promise<AgentComputerTeardownReceipt> {
      const errors: string[] = [];
      let reapedCount = 0;
      // Clear any waiting provisioners cleanly.
      waiters.length = 0;
      const activeList = [...computers.values()];
      await Promise.all(
        activeList.map(async (comp) => {
          const err = await destroyComputer(comp, reason);
          reapedCount += 1;
          if (err !== undefined) errors.push(`${comp.agentId}: ${err}`);
        })
      );
      return {
        reapedCount,
        leakedSandboxes: computers.size,
        leakedTimers: 0,
        errors
      };
    },

    stats(): AgentComputerPoolStats {
      return {
        activeComputers: computers.size,
        peakConcurrentComputers,
        totalProvisioned,
        totalReaped,
        totalExecs,
        totalArtifactsPublished,
        totalArtifactsFetched,
        waitingProvisioners: waiters.length
      };
    }
  };
}
import { textEnd } from "../../society-text-cut.js";
