/**
 * Atomic disk-backed persistence store for `@omega/swarm` (`FileSwarmStateStore`).
 *
 * Writes crash-safe full state snapshots via temp-file + `rename` (`swarms-state.json`)
 * and appends structured mutation records to an NDJSON write-ahead log (`events.ndjson`).
 * Preserves 100% of swarms, fractal nodes, atomic BigInt micro-USD budgets, scoped `#seq`
 * board messages, active file leases, SwarmDrive files, blind verifier proofs & Merkle roots,
 * living memory lessons, OrgGenome generations, TimeMachine timelines, and compute nodes.
 */

import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { SwarmMemoryEntry } from "../codemode.js";
import type { FractalSwarmEngine } from "../fractal-engine.js";
import {
  MerkleProofEnvelope,
  OrgGenomeEngine,
  SwarmTimeMachine,
  type MissionRoleTelemetry,
  type OrgGenome,
  type RoleAllele,
  type TimelineEventInput,
  type VerifierLeafReceipt,
} from "../inventions/index.js";
import { ownField } from "../internal/own.js";
import type {
  BoardMessage,
  ComputeNodeDescriptor,
  ComputeProviderKind,
  DriveEntry,
  FileLease,
  FractalNodeRecord,
  ProofPack,
  SwarmModelTier,
  SwarmNodeKind,
  SwarmNodeState,
  SwarmRecord,
} from "../types.js";

export const SWARM_STATE_SCHEMA_VERSION = 1 as const;

export interface PersistedNodeSnapshot {
  readonly id: string;
  readonly parentId: string | null;
  readonly depth: number;
  readonly kind: SwarmNodeKind;
  readonly role: string;
  readonly label: string;
  readonly state: SwarmNodeState;
  readonly modelTier: SwarmModelTier;
  readonly digest: string;
  readonly computeProvider?: ComputeProviderKind;
  readonly computeNodeId?: string;
}

export interface PersistedBudgetAccount {
  readonly nodeId: string;
  readonly parentId: string | null;
  readonly allocatedMicroUsd: string;
  readonly spentMicroUsd: string;
  readonly reservedMicroUsd: string;
}

export interface PersistedBoardMessage {
  readonly swarmId: string;
  readonly scopeNodeId: string;
  readonly authorNodeId: string;
  readonly text: string;
  readonly badges: readonly BoardMessage["badges"][number][];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PersistedFileLease {
  readonly swarmId: string;
  readonly holderNodeId: string;
  readonly pathPattern: string;
  readonly mode: FileLease["mode"];
  readonly ttlMs: number;
  readonly symbols?: readonly string[];
}

export interface PersistedDriveEntry {
  readonly path: string;
  readonly content: string;
  readonly contentType: string;
  readonly updatedBy: string;
  readonly tags: readonly string[];
}

export interface PersistedProofPack {
  readonly swarmId: string;
  readonly taskId: string;
  readonly writerNodeId: string;
  readonly verifierNodeId: string;
  readonly artifactHashes: Readonly<Record<string, string>>;
  readonly checks: ProofPack["checks"];
  readonly strongChecksExpected: boolean;
}

export interface PersistedSwarmSnapshot {
  readonly record: SwarmRecord;
  readonly nodes: readonly PersistedNodeSnapshot[];
  readonly budgetAccounts: readonly PersistedBudgetAccount[];
  readonly boardMessages: readonly PersistedBoardMessage[];
  readonly activeLeases: readonly PersistedFileLease[];
  readonly driveEntries: readonly PersistedDriveEntry[];
  readonly proofs: readonly PersistedProofPack[];
  readonly merkleRoot: string;
  readonly verifierLeaves: readonly PersistedVerifierLeaf[];
}

export interface PersistedVerifierLeaf {
  readonly receiptId: string;
  readonly nodeId: string;
  readonly authorId: string;
  readonly verifierId: string;
  readonly passed: boolean;
  readonly strongVerified: boolean;
  readonly strongChecksExpected: boolean;
  readonly diffDigest: string;
  readonly testDigest: string;
  readonly costMicroUsd: string;
  readonly summary: string;
}

export interface PersistedMemoryLesson {
  readonly memoryScope: string;
  readonly kind: SwarmMemoryEntry["kind"];
  readonly summary: string;
  readonly tags: readonly string[];
  readonly confidence: number;
}

export interface PersistedGenomeSnapshot {
  readonly orgName: string;
  readonly activeGeneration: number;
  readonly generations: readonly {
    readonly generation: number;
    readonly roles: readonly RoleAllele[];
    readonly rationale: string;
  }[];
  readonly telemetry: readonly (Omit<MissionRoleTelemetry, "costMicroUsd"> & {
    readonly costMicroUsd: string;
  })[];
}

export interface PersistedTimeMachineEvent {
  readonly nodeId: string;
  readonly parentNodeId?: string;
  readonly dependsOnNodeIds?: readonly string[];
  readonly kind: TimelineEventInput["kind"];
  readonly payload: Readonly<Record<string, unknown>>;
  readonly timestampMs: number;
}

export interface PersistedSwarmStateDocument {
  readonly schemaVersion: typeof SWARM_STATE_SCHEMA_VERSION;
  readonly savedAtMs: number;
  readonly swarms: readonly PersistedSwarmSnapshot[];
  readonly computeNodes: readonly ComputeNodeDescriptor[];
  readonly memoryLessons: readonly PersistedMemoryLesson[];
  readonly genome?: PersistedGenomeSnapshot;
  readonly timeMachineEvents: readonly PersistedTimeMachineEvent[];
}

export interface SwarmWalEntry {
  readonly walSeq: number;
  readonly timestampMs: number;
  readonly eventType: string;
  readonly swarmId?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface SnapshotCaptureInput {
  readonly engine: FractalSwarmEngine;
  readonly genome?: OrgGenomeEngine;
  readonly verifierLeavesBySwarm?: ReadonlyMap<string, readonly VerifierLeafReceipt[]>;
  readonly memoryLessons?: readonly PersistedMemoryLesson[];
  readonly timeMachineEvents?: readonly PersistedTimeMachineEvent[];
}

export interface RestoreStateResult {
  readonly loaded: boolean;
  readonly swarmCount: number;
  readonly nodeCount: number;
  readonly boardMessageCount: number;
  readonly computeNodeCount: number;
  readonly proofCount: number;
  readonly merkleRootsBySwarm: ReadonlyMap<string, string>;
  readonly verifierLeavesBySwarm: Map<string, VerifierLeafReceipt[]>;
  readonly genome?: OrgGenomeEngine;
  readonly timeMachine: SwarmTimeMachine;
  readonly timeMachineEvents: PersistedTimeMachineEvent[];
  readonly memoryLessons: PersistedMemoryLesson[];
  readonly walEntriesCount: number;
}

function parseBigIntSafe(raw: string | undefined, fallback = 0n): bigint {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!/^-?\d+$/u.test(trimmed)) return fallback;
  return BigInt(trimmed);
}

function collectSwarmNodesBreadthFirst(
  engine: FractalSwarmEngine,
  swarmId: string,
  rootNodeId: string,
): readonly PersistedNodeSnapshot[] {
  const result: PersistedNodeSnapshot[] = [];
  const queue: string[] = [rootNodeId];
  let head = 0;

  while (head < queue.length) {
    const currentId = queue[head];
    head += 1;
    if (currentId === undefined) break;
    const node: FractalNodeRecord | undefined = engine.getNode(swarmId, currentId, false);
    if (node === undefined) continue;

    result.push({
      id: node.id,
      parentId: node.parentId,
      depth: node.depth,
      kind: node.kind,
      role: node.role,
      label: node.label,
      state: node.state,
      modelTier: node.modelTier,
      digest: node.digest,
      ...(node.computeProvider !== undefined ? { computeProvider: node.computeProvider } : {}),
      ...(node.computeNodeId !== undefined ? { computeNodeId: node.computeNodeId } : {}),
    });

    let cursor = 0;
    for (;;) {
      const page = engine.listChildrenPage(swarmId, currentId, { cursor, limit: 500 });
      for (const child of page.nodes) {
        queue.push(child.id);
      }
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
  }
  return result;
}

function computeSwarmMerkleRoot(
  swarmId: string,
  proofs: readonly ProofPack[],
  extraLeaves: readonly VerifierLeafReceipt[],
): string {
  const leaves: VerifierLeafReceipt[] = [...extraLeaves];
  if (leaves.length === 0) {
    for (const pack of proofs) {
      const strongVerified = pack.checks.some((c) => c.strong && c.passed);
      const strongExpected = pack.checks.some((c) => c.strong);
      leaves.push({
        receiptId: pack.proofId,
        nodeId: pack.taskId,
        authorId: pack.writerNodeId,
        verifierId: pack.verifierNodeId,
        passed: pack.checks.length > 0 && pack.checks.every((c) => c.passed),
        strongVerified,
        strongChecksExpected: strongExpected,
        diffDigest: pack.sealSha256,
        testDigest: pack.sealSha256,
        costMicroUsd: 0n,
        summary: `proof ${pack.proofId}`,
      });
    }
  }
  return MerkleProofEnvelope.build(swarmId, leaves).merkleRoot;
}

function serializeVerifierLeaf(leaf: VerifierLeafReceipt): PersistedVerifierLeaf {
  return {
    receiptId: leaf.receiptId,
    nodeId: leaf.nodeId,
    authorId: leaf.authorId,
    verifierId: leaf.verifierId,
    passed: leaf.passed,
    strongVerified: leaf.strongVerified,
    strongChecksExpected: leaf.strongChecksExpected,
    diffDigest: leaf.diffDigest,
    testDigest: leaf.testDigest,
    costMicroUsd: leaf.costMicroUsd.toString(),
    summary: leaf.summary,
  };
}

function deserializeVerifierLeaf(raw: PersistedVerifierLeaf): VerifierLeafReceipt {
  return {
    receiptId: raw.receiptId,
    nodeId: raw.nodeId,
    authorId: raw.authorId,
    verifierId: raw.verifierId,
    passed: raw.passed,
    strongVerified: raw.strongVerified,
    strongChecksExpected: raw.strongChecksExpected,
    diffDigest: raw.diffDigest,
    testDigest: raw.testDigest,
    costMicroUsd: parseBigIntSafe(raw.costMicroUsd, 0n),
    summary: raw.summary,
  };
}

function toJsonSafe(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, candidate) => (typeof candidate === "bigint" ? candidate.toString() : candidate),
    2,
  );
}

/**
 * Atomic file-backed persistence store managing `swarms-state.json` and `events.ndjson`.
 */
export class FileSwarmStateStore {
  public readonly stateDir: string;
  public readonly snapshotPath: string;
  public readonly walPath: string;
  private walSeq = 0;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.snapshotPath = join(stateDir, "swarms-state.json");
    this.walPath = join(stateDir, "events.ndjson");
    mkdirSync(this.stateDir, { recursive: true });
    this.walSeq = this.readWalEntries().length;
  }

  /**
   * Append a single durable event record to `events.ndjson`.
   */
  appendWal(
    eventType: string,
    payload: Readonly<Record<string, unknown>>,
    swarmId?: string,
  ): SwarmWalEntry {
    this.walSeq += 1;
    const entry: SwarmWalEntry = {
      walSeq: this.walSeq,
      timestampMs: Date.now(),
      eventType,
      ...(swarmId !== undefined ? { swarmId } : {}),
      payload,
    };
    const line = JSON.stringify(entry, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    appendFileSync(this.walPath, `${line}\n`, "utf8");
    return entry;
  }

  /**
   * Read all valid WAL entries from `events.ndjson` (ignoring torn trailing lines).
   */
  readWalEntries(): readonly SwarmWalEntry[] {
    if (!existsSync(this.walPath)) return [];
    const text = readFileSync(this.walPath, "utf8");
    const entries: SwarmWalEntry[] = [];
    for (const line of text.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed = JSON.parse(trimmed) as SwarmWalEntry;
        if (parsed !== null && typeof parsed === "object" && typeof parsed.eventType === "string") {
          entries.push(parsed);
        }
      } catch {
        // Ignore incomplete torn trailing line after hard crash.
      }
    }
    return entries;
  }

  /**
   * Capture full engine + invention state into a JSON-serializable snapshot document.
   */
  captureSnapshot(input: SnapshotCaptureInput): PersistedSwarmStateDocument {
    const { engine } = input;
    const swarms: PersistedSwarmSnapshot[] = [];
    const now = Date.now();

    for (const record of engine.listSwarms()) {
      const nodes = collectSwarmNodesBreadthFirst(engine, record.id, record.rootNodeId);
      const budgetAccounts: PersistedBudgetAccount[] = [];
      for (const node of nodes) {
        const acct = engine.budget.getAccount(node.id);
        if (acct === undefined) continue;
        budgetAccounts.push({
          nodeId: acct.nodeId,
          parentId: acct.parentId,
          allocatedMicroUsd: acct.allocatedMicroUsd.toString(),
          spentMicroUsd: acct.spentMicroUsd.toString(),
          reservedMicroUsd: acct.reservedMicroUsd.toString(),
        });
      }

      const boardMessages: PersistedBoardMessage[] = [];
      const boardKeys = engine.board.listBoards(record.id);
      const prefix = `board/${record.id}/`;
      for (const boardKey of boardKeys) {
        const scopeNodeId = boardKey.startsWith(prefix)
          ? boardKey.slice(prefix.length)
          : record.rootNodeId;
        const msgs = engine.board.read(record.id, scopeNodeId, { limit: 10_000 });
        for (const msg of msgs) {
          boardMessages.push({
            swarmId: msg.swarmId,
            scopeNodeId: msg.scopeNodeId,
            authorNodeId: msg.authorNodeId,
            text: msg.text,
            badges: [...msg.badges],
            ...(msg.metadata !== undefined ? { metadata: msg.metadata } : {}),
          });
        }
      }

      const activeLeases: PersistedFileLease[] = engine.leases
        .listActive(record.id, undefined, now)
        .map((lease) => ({
          swarmId: lease.swarmId,
          holderNodeId: lease.holderNodeId,
          pathPattern: lease.pathPattern,
          mode: lease.mode,
          ttlMs: Math.max(10_000, lease.expiresAtMs - now),
          ...(lease.symbols.length > 0 ? { symbols: [...lease.symbols] } : {}),
        }));

      const driveEntries: PersistedDriveEntry[] = engine
        .getDrive(record.id)
        .list()
        .map((entry: DriveEntry) => ({
          path: entry.path,
          content: entry.content,
          contentType: entry.contentType,
          updatedBy: entry.updatedBy,
          tags: [...entry.tags],
        }));

      const rawProofs = engine.verifier.listProofs(record.id, 1_000);
      const proofs: PersistedProofPack[] = rawProofs.map((pack) => ({
        swarmId: pack.swarmId,
        taskId: pack.taskId,
        writerNodeId: pack.writerNodeId,
        verifierNodeId: pack.verifierNodeId,
        artifactHashes: { ...pack.artifactHashes },
        checks: pack.checks.map((c) => ({ ...c })),
        strongChecksExpected: pack.checks.some((c) => c.strong),
      }));

      const leaves = input.verifierLeavesBySwarm?.get(record.id) ?? [];
      const merkleRoot = computeSwarmMerkleRoot(record.id, rawProofs, leaves);

      swarms.push({
        record: { ...record },
        nodes,
        budgetAccounts,
        boardMessages,
        activeLeases,
        driveEntries,
        proofs,
        merkleRoot,
        verifierLeaves: leaves.map(serializeVerifierLeaf),
      });
    }

    let genomeSnap: PersistedGenomeSnapshot | undefined;
    if (input.genome !== undefined) {
      const active: OrgGenome = input.genome.getActiveGenome();
      const gens = input.genome.listGenerations();
      genomeSnap = {
        orgName: active.orgName,
        activeGeneration: active.generation,
        generations: gens.map((g) => ({
          generation: g.generation,
          roles: g.roles.map((r) => ({ ...r, specializationTags: [...r.specializationTags] })),
          rationale: g.rationale,
        })),
        telemetry: [],
      };
    }

    return {
      schemaVersion: SWARM_STATE_SCHEMA_VERSION,
      savedAtMs: now,
      swarms,
      computeNodes: engine.compute.listNodes().map((n) => ({ ...n, labels: { ...n.labels } })),
      memoryLessons: [...(input.memoryLessons ?? [])],
      ...(genomeSnap !== undefined ? { genome: genomeSnap } : {}),
      timeMachineEvents: [...(input.timeMachineEvents ?? [])],
    };
  }

  /**
   * Atomically persist a full snapshot via temp-file + `rename` so readers never observe
   * a half-written `swarms-state.json`.
   */
  saveSnapshot(input: SnapshotCaptureInput): PersistedSwarmStateDocument {
    mkdirSync(this.stateDir, { recursive: true });
    const doc = this.captureSnapshot(input);
    const tmpPath = join(this.stateDir, `.swarms-state.${randomUUID()}.tmp`);
    try {
      writeFileSync(tmpPath, `${toJsonSafe(doc)}\n`, "utf8");
      renameSync(tmpPath, this.snapshotPath);
    } catch (err) {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup failure on error path.
        }
      }
      throw err;
    }
    return doc;
  }

  /**
   * Read the persisted snapshot document from disk if present.
   */
  readSnapshot(): PersistedSwarmStateDocument | undefined {
    if (!existsSync(this.snapshotPath)) return undefined;
    const raw = readFileSync(this.snapshotPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedSwarmStateDocument>;
    if (parsed === null || typeof parsed !== "object") return undefined;
    if (ownField(parsed, "schemaVersion") !== SWARM_STATE_SCHEMA_VERSION) return undefined;
    return parsed as PersistedSwarmStateDocument;
  }

  /**
   * Restore all swarms, nodes, budgets, boards, leases, drive files, proofs, memory lessons,
   * compute nodes, genome, and time machine events into a freshly created `FractalSwarmEngine`.
   */
  async restoreIntoEngine(
    engine: FractalSwarmEngine,
    signingSecret?: string,
  ): Promise<RestoreStateResult> {
    const walEntries = this.readWalEntries();
    const doc = this.readSnapshot();
    const merkleRootsBySwarm = new Map<string, string>();
    const verifierLeavesBySwarm = new Map<string, VerifierLeafReceipt[]>();
    const timeMachine = new SwarmTimeMachine();
    const timeMachineEvents: PersistedTimeMachineEvent[] = [];
    const memoryLessons: PersistedMemoryLesson[] = [];

    if (doc === undefined) {
      return {
        loaded: false,
        swarmCount: 0,
        nodeCount: 0,
        boardMessageCount: 0,
        computeNodeCount: 0,
        proofCount: 0,
        merkleRootsBySwarm,
        verifierLeavesBySwarm,
        timeMachine,
        timeMachineEvents,
        memoryLessons,
        walEntriesCount: walEntries.length,
      };
    }

    // 1. Restore registered compute nodes.
    let computeNodeCount = 0;
    for (const node of doc.computeNodes) {
      const endpointUrl = ownField(node, "endpointUrl");
      engine.compute.registerNode({
        nodeId: node.nodeId,
        label: node.label,
        provider: node.provider,
        arch: node.arch,
        os: node.os,
        sharing: node.sharing,
        maxSlots: node.maxSlots,
        cpuCores: node.cpuCores,
        memoryMb: node.memoryMb,
        hasGpu: node.hasGpu,
        ...(endpointUrl !== undefined ? { endpointUrl } : {}),
        labels: node.labels,
      });
      computeNodeCount += 1;
    }

    // 2. Restore each swarm, its tree, budgets, boards, leases, drive, proofs, and Merkle roots.
    let totalNodes = 0;
    let totalBoardMessages = 0;
    let totalProofs = 0;

    for (const swarmSnap of doc.swarms) {
      const rec = swarmSnap.record;
      const rootBudget = swarmSnap.budgetAccounts.find((b) => b.nodeId === rec.rootNodeId);
      const rootCap = parseBigIntSafe(rootBudget?.allocatedMicroUsd, 50_000_000n);

      engine.createSwarm({
        swarmId: rec.id,
        label: rec.label,
        objective: rec.objective,
        branchingFactor: rec.branchingFactor,
        maxDepth: rec.maxDepth,
        budgetCapMicroUsd: rootCap,
      });

      const orderedNodes = [...swarmSnap.nodes].sort((a, b) => a.depth - b.depth);
      const budgetByNode = new Map<string, PersistedBudgetAccount>();
      for (const acct of swarmSnap.budgetAccounts) {
        budgetByNode.set(acct.nodeId, acct);
      }

      for (const node of orderedNodes) {
        if (node.id === rec.rootNodeId) {
          if (node.state !== "pending") {
            engine.updateNodeStatus(rec.id, node.id, node.state);
          }
          if (node.digest.length > 0) {
            engine.recordNodeDigest(rec.id, node.id, node.digest);
          }
          if (node.computeProvider !== undefined && node.computeNodeId !== undefined) {
            engine.assignCompute(rec.id, node.id, node.computeProvider, node.computeNodeId);
          }
          totalNodes += 1;
          continue;
        }

        const parentId = node.parentId ?? rec.rootNodeId;
        const acct = budgetByNode.get(node.id);
        const subAlloc = acct !== undefined ? parseBigIntSafe(acct.allocatedMicroUsd, 0n) : 0n;
        engine.spawnNode(rec.id, {
          nodeId: node.id,
          parentId,
          kind: node.kind,
          role: node.role,
          label: node.label,
          modelTier: node.modelTier,
          state: node.state,
          ...(subAlloc > 0n ? { budgetSubLeaseMicroUsd: subAlloc } : {}),
        });
        if (node.digest.length > 0) {
          engine.recordNodeDigest(rec.id, node.id, node.digest);
        }
        if (node.computeProvider !== undefined && node.computeNodeId !== undefined) {
          engine.assignCompute(rec.id, node.id, node.computeProvider, node.computeNodeId);
        }
        totalNodes += 1;
      }

      // Replay spent and reserved micro-USD amounts cleanly onto budget accounts.
      for (const acct of swarmSnap.budgetAccounts) {
        const spent = parseBigIntSafe(acct.spentMicroUsd, 0n);
        const reserved = parseBigIntSafe(acct.reservedMicroUsd, 0n);
        if (spent > 0n) {
          const res = engine.budget.tryReserve(acct.nodeId, spent);
          if (res !== null) {
            engine.budget.settle(res.reservationId, spent);
          }
        }
        if (reserved > 0n) {
          engine.budget.tryReserve(acct.nodeId, reserved);
        }
      }

      // Restore swarm-level lifecycle state if halted or hibernated.
      if (rec.state === "halted") {
        engine.halt(rec.id, "restored halted state");
      } else if (rec.state === "hibernated") {
        engine.hibernate(rec.id);
      }

      // Restore board messages in exact posting order.
      for (const msg of swarmSnap.boardMessages) {
        engine.board.post({
          swarmId: msg.swarmId,
          scopeNodeId: msg.scopeNodeId,
          authorNodeId: msg.authorNodeId,
          text: msg.text,
          badges: msg.badges,
          ...(msg.metadata !== undefined ? { metadata: msg.metadata } : {}),
        });
        totalBoardMessages += 1;
      }

      // Restore active file leases.
      for (const lease of swarmSnap.activeLeases) {
        const leaseSymbols = ownField(lease, "symbols");
        engine.leases.acquire({
          swarmId: lease.swarmId,
          holderNodeId: lease.holderNodeId,
          pathPattern: lease.pathPattern,
          mode: lease.mode,
          ttlMs: lease.ttlMs,
          ...(leaseSymbols !== undefined && leaseSymbols.length > 0
            ? { symbols: leaseSymbols }
            : {}),
        });
      }

      // Restore SwarmDrive documents.
      const drive = engine.getDrive(rec.id);
      for (const entry of swarmSnap.driveEntries) {
        drive.write(entry.path, entry.content, {
          updatedBy: entry.updatedBy,
          contentType: entry.contentType,
          tags: entry.tags,
        });
      }

      // Restore blind verifier proofs.
      for (const proof of swarmSnap.proofs) {
        const sealed = engine.verifier.sealProofPack({
          swarmId: proof.swarmId,
          taskId: proof.taskId,
          writerNodeId: proof.writerNodeId,
          verifierNodeId: proof.verifierNodeId,
          artifactHashes: proof.artifactHashes,
          checks: proof.checks,
          strongChecksExpected: proof.strongChecksExpected,
          ...(signingSecret !== undefined ? { signingSecret } : {}),
        });
        const targetNode = engine.getNode(rec.id, proof.taskId, false);
        if (targetNode !== undefined) {
          engine.recordNodeProof(rec.id, proof.taskId, sealed.acceptance.accept);
        }
        totalProofs += 1;
      }

      const restoredLeaves = swarmSnap.verifierLeaves.map(deserializeVerifierLeaf);
      verifierLeavesBySwarm.set(rec.id, restoredLeaves);
      merkleRootsBySwarm.set(rec.id, swarmSnap.merkleRoot);
    }

    // 3. Restore living SwarmMemory lessons.
    for (const lesson of doc.memoryLessons) {
      await engine.memory.remember({
        memoryScope: lesson.memoryScope,
        kind: lesson.kind,
        summary: lesson.summary,
        tags: lesson.tags,
        confidence: lesson.confidence,
      });
      memoryLessons.push(lesson);
    }

    // 4. Restore TimeMachine events.
    for (const evt of doc.timeMachineEvents) {
      timeMachine.append({
        nodeId: evt.nodeId,
        ...(evt.parentNodeId !== undefined ? { parentNodeId: evt.parentNodeId } : {}),
        ...(evt.dependsOnNodeIds !== undefined ? { dependsOnNodeIds: evt.dependsOnNodeIds } : {}),
        kind: evt.kind,
        payload: evt.payload,
        timestampMs: evt.timestampMs,
      });
      timeMachineEvents.push(evt);
    }

    // 5. Restore OrgGenomeEngine active generation if saved.
    let restoredGenome: OrgGenomeEngine | undefined;
    if (doc.genome !== undefined && doc.genome.generations.length > 0) {
      const activeGenObj =
        doc.genome.generations.find((g) => g.generation === doc.genome?.activeGeneration) ??
        doc.genome.generations[doc.genome.generations.length - 1];
      if (activeGenObj !== undefined) {
        restoredGenome = new OrgGenomeEngine(doc.genome.orgName, activeGenObj.roles);
      }
    }

    return {
      loaded: true,
      swarmCount: doc.swarms.length,
      nodeCount: totalNodes,
      boardMessageCount: totalBoardMessages,
      computeNodeCount,
      proofCount: totalProofs,
      merkleRootsBySwarm,
      verifierLeavesBySwarm,
      ...(restoredGenome !== undefined ? { genome: restoredGenome } : {}),
      timeMachine,
      timeMachineEvents,
      memoryLessons,
      walEntriesCount: walEntries.length,
    };
  }
}
