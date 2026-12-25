/**
 * Unified local mind (`omega-unified-mind/v0`).
 *
 * ONE durable, file-backed layer on THIS machine that every agent, team, and evolving branch shares —
 * the "unified memory + shared consciousness" the mission calls for. It composes three already-real but
 * separately-wired stores into a single root directory and a single handle:
 *
 *   - MEMORY        (FileMemoryStore)      — lessons / context the society remembers, recalled on demand.
 *   - LEARNING      (FileLearningStore)    — LearningItems captured across runs (was orphaned: the runtime
 *                                            fell back to InMemoryLearningStore, so lessons died at exit).
 *   - CONSCIOUSNESS (file capability plane) — forged tools/capabilities one team builds + another adopts.
 *
 * `memory` and `learning` are drop-in for `OmegaRuntime` (MemoryStore / LearningStore), so wiring the mind
 * into a runtime makes cross-run learning + shared memory REAL (durable on disk, shared across processes).
 * `capabilities` feeds the multi-goal / branch-evolution society (cross-goal trait transfer). Everything
 * lives under one local rootDir — no network, no cloud; git carries the code, the mind carries the state.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FileMemoryStore, type MemoryStore, type MemoryStoreEmbeddingOptions } from "@omega/memory/stores";
import { createProvenanceStampingMemoryStore } from "@omega/memory/machinery";
import { withFileLock } from "./file-lock.js";
import { FileLearningStore, type LearningStore } from "./learning.js";
import type { MultiGoalCapability, MultiGoalCapabilityPlane } from "./multi-goal-rsi.js";

export const OMEGA_UNIFIED_MIND_PROTOCOL = "omega-unified-mind/v0" as const;

/** A capability file this version cannot read. Never reset: the next publish would overwrite what is in it. */
export class CapabilityPlaneFileError extends Error {
  constructor(filePath: string, reason: string) {
    super(`capability plane file ${filePath} is unreadable (${reason}); fix or remove it, it was left untouched`);
    this.name = "CapabilityPlaneFileError";
  }
}

function assertPublishable(capability: MultiGoalCapability): void {
  if (typeof capability.id !== "string" || capability.id.trim().length === 0) {
    throw new TypeError("capability id must be a non-empty string");
  }
  if (typeof capability.fitness !== "number" || !Number.isFinite(capability.fitness)) {
    throw new RangeError(`capability ${capability.id} fitness must be a finite number`);
  }
}

/**
 * A durable, file-backed shared capability plane (the consciousness store). Mirrors the in-memory one. Safe
 * for several writers (threads or processes): each publish is a locked read-modify-write published with an
 * atomic rename, so no update is lost and a crash never leaves half a file. A corrupt or foreign file is
 * an error, not an empty plane.
 */
export function createFileCapabilityPlane(
  filePath: string
): MultiGoalCapabilityPlane & { all(): MultiGoalCapability[] } {
  const load = (): MultiGoalCapability[] => {
    let text: string;
    try {
      text = readFileSync(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CapabilityPlaneFileError(filePath, `not JSON${jsonFaultPlace(text)}`);
    }
    if (!Array.isArray(parsed)) throw new CapabilityPlaneFileError(filePath, "not an array");
    return parsed as MultiGoalCapability[];
  };
  const flush = (caps: MultiGoalCapability[]): void => {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify(caps, null, 1));
    renameSync(tmp, filePath);
  };
  return {
    async publish(capability: MultiGoalCapability): Promise<void> {
      assertPublishable(capability);
      mkdirSync(dirname(filePath), { recursive: true });
      await withFileLock(`${filePath}.lock`, async () => {
        const caps = load();
        const i = caps.findIndex((c) => c.id === capability.id);
        // de-dupe by id; keep the highest-fitness version (same semantics as the in-memory plane).
        if (i >= 0) {
          if (capability.fitness > caps[i]!.fitness) caps[i] = capability;
        } else {
          caps.push(capability);
        }
        flush(caps);
      });
    },
    async recall(limit: number): Promise<MultiGoalCapability[]> {
      return load()
        .sort((a, b) => b.fitness - a.fitness || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, Math.max(0, limit) || 0);
    },
    all(): MultiGoalCapability[] {
      return load();
    }
  };
}

export interface OmegaUnifiedMind {
  readonly protocol: typeof OMEGA_UNIFIED_MIND_PROTOCOL;
  /** Root directory holding all of the mind's state on this machine. */
  readonly rootDir: string;
  /** Durable memory — drop-in for OmegaRuntime's `memory`. */
  readonly memory: MemoryStore;
  /** Durable cross-run learning — drop-in for OmegaRuntime's `learning`. */
  readonly learning: LearningStore;
  /** Shared forged-capability plane — feeds the multi-goal / branch-evolution society. */
  readonly capabilities: MultiGoalCapabilityPlane & { all(): MultiGoalCapability[] };
}

export interface CreateLocalUnifiedMindOptions {
  /** Embedding options forwarded to the file memory store (off by default → identical serialization). */
  readonly memoryEmbedding?: MemoryStoreEmbeddingOptions;
  /**
   * Stamp write provenance into every memory record's `metadata.provenance` (source `"unified-mind"`).
   * DEFAULT-ON: a shared mind that several agents/branches write to is exactly where an unattributed
   * write should not be allowed to hide. Additive — never blocks a write or changes retrieval. Pass
   * `false` for byte-identical serialization (e.g. golden-file tests).
   */
  readonly stampProvenance?: boolean;
  /** Agent id recorded as the writer in the provenance stamp, when known. */
  readonly writerAgentId?: string;
}

/**
 * Create (or open) the unified local mind rooted at `rootDir`. Re-opening the same dir restores all state
 * (durable across processes) — that is what makes learning + shared consciousness REAL rather than dying
 * with each process. The same mind handed to N agents/teams/branches is the one shared brain.
 */
export function createLocalUnifiedMind(
  rootDir: string,
  options: CreateLocalUnifiedMindOptions = {}
): OmegaUnifiedMind {
  mkdirSync(rootDir, { recursive: true });
  // Associative recall on by default — the shared brain is exactly where connecting facts learned by
  // different agents pays off. A caller may still pass `graph: false` explicitly.
  const embedding = options.memoryEmbedding;
  const storeOptions: MemoryStoreEmbeddingOptions = { graph: true };
  for (const key of Reflect.ownKeys(embedding ?? {})) {
    const descriptor = Object.getOwnPropertyDescriptor(embedding!, key);
    if (descriptor?.enumerable !== true) continue;
    const strict = key === "sourceTimeEnvelope" || key === "ingestSeq";
    if (strict && !Object.hasOwn(descriptor, "value")) continue;
    const data = Object.create(null) as PropertyDescriptor;
    data.value = strict ? descriptor.value : Reflect.get(embedding!, key);
    data.enumerable = true;
    data.writable = true;
    data.configurable = true;
    Object.defineProperty(storeOptions, key, data);
  }
  const fileMemory = new FileMemoryStore(join(rootDir, "memory.json"), storeOptions);
  const memory: MemoryStore =
    options.stampProvenance === false
      ? fileMemory
      : createProvenanceStampingMemoryStore(fileMemory, {
          source: "unified-mind",
          ...(options.writerAgentId !== undefined ? { writerAgentId: options.writerAgentId } : {})
        });
  return {
    protocol: OMEGA_UNIFIED_MIND_PROTOCOL,
    rootDir,
    memory,
    learning: new FileLearningStore(join(rootDir, "learning.json")),
    capabilities: createFileCapabilityPlane(join(rootDir, "capabilities.json"))
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { jsonFaultPlace } from "@omega/memory/json-fault";
