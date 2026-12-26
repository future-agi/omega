/**
 * Atomic disk-backed persistence store for `@omega/swarm` (`FileSwarmStateStore`).
 *
 * Writes crash-safe full state snapshots via exclusive lockfile (`.swarm.lock`), monotonic
 * `generation` CAS, `.bak` backup, fsynced temp-file + `rename` (`swarms-state.json`), and
 * appends structured records to `events.ndjson`.
 *
 * Preserves across restarts:
 * - Persisted signing key (`signingKey`, written with `0600` file mode)
 * - Exact `ProofPack` IDs, timestamps, seals, signatures, and acceptance decisions
 * - Exact `SwarmDrive` versions, SHA-256 digests, and timestamps
 * - Exact `ScopedMessageBoard` `#seq`, messageIds, mentions, badges, and timestamps
 * - Exact `FileLeaseBroker` lease IDs and absolute expiry timestamps (skipping expired leases)
 * - Exact `HierarchicalBudgetLedger` allocations and settled spend (cleaning orphaned reservations)
 * - `OrgGenomeEngine` generations, `SwarmTimeMachine` events, `SwarmMemory` lessons,
 *   `VerifierLeafReceipt` leaves, Merkle roots, and registered `ComputeNode`s.
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { SwarmMemoryEntry } from "../codemode.js";
import type { FractalSwarmEngine } from "../fractal-engine.js";
import { ownField } from "../internal/own.js";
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
const DEFAULT_LOCK_STALE_MS = 30_000;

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
  readonly seq?: number;
  readonly messageId?: string;
  readonly boardKey?: string;
  readonly swarmId: string;
  readonly scopeNodeId: string;
  readonly authorNodeId: string;
  readonly text: string;
  readonly mentions?: readonly string[];
  readonly badges: readonly BoardMessage["badges"][number][];
  readonly timestampMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PersistedFileLease {
  readonly leaseId?: string;
  readonly swarmId: string;
  readonly holderNodeId: string;
  readonly pathPattern: string;
  readonly mode: FileLease["mode"];
  readonly acquiredAtMs?: number;
  readonly expiresAtMs?: number;
  readonly ttlMs?: number;
  readonly symbols?: readonly string[];
}

export interface PersistedDriveEntry {
  readonly path: string;
  readonly version?: number;
  readonly content: string;
  readonly contentType: string;
  readonly sha256?: string;
  readonly updatedBy: string;
  readonly updatedAtMs?: number;
  readonly tags: readonly string[];
}

export interface PersistedProofPack {
  readonly proofId?: string;
  readonly swarmId: string;
  readonly taskId: string;
  readonly writerNodeId: string;
  readonly verifierNodeId: string;
  readonly artifactHashes: Readonly<Record<string, string>>;
  readonly checks: ProofPack["checks"];
  readonly strongChecksExpected: boolean;
  readonly fullPack?: ProofPack;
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
  readonly generation: number;
  readonly savedAtMs: number;
  readonly signingKey?: string;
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
  readonly signingKey?: string;
  /** Optional explicit expected generation for optimistic CAS concurrency protection. */
  readonly expectedGeneration?: number;
}

export interface RestoreStateResult {
  readonly loaded: boolean;
  readonly generation: number;
  readonly signingKey?: string;
  readonly swarmCount: number;
  readonly nodeCount: number;
  readonly boardMessageCount: number;
  readonly computeNodeCount: number;
  readonly proofCount: number;
  readonly clearedOrphanReservationsCount: number;
  readonly merkleRootsBySwarm: ReadonlyMap<string, string>;
  readonly verifierLeavesBySwarm: Map<string, VerifierLeafReceipt[]>;
  readonly genome?: OrgGenomeEngine;
  readonly timeMachine: SwarmTimeMachine;
  readonly timeMachineEvents: PersistedTimeMachineEvent[];
  readonly memoryLessons: PersistedMemoryLesson[];
  readonly walEntriesCount: number;
}

export interface FileSwarmStateStoreOptions {
  /** Milliseconds after which a lockfile from a dead/stalled writer is reclaimed (default 30s). */
  readonly lockStaleMs?: number;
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
      const strongExpected =
        pack.acceptance.kind === "keep-trying" || pack.checks.some((c) => c.strong);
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

function writeFsyncedFile(filePath: string, content: string, mode = 0o600): void {
  const fd = openSync(filePath, "wx", mode);
  try {
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function restoreBoardMessageVerbatim(
  engine: FractalSwarmEngine,
  msg: PersistedBoardMessage,
): void {
  const board = engine.board as unknown as {
    readonly boards?: Map<string, BoardMessage[]>;
  };
  const boardKey = ownField(msg, "boardKey") ?? `board/${msg.swarmId}/${msg.scopeNodeId}`;
  if (board.boards instanceof Map && typeof ownField(msg, "seq") === "number") {
    let list = board.boards.get(boardKey);
    if (list === undefined) {
      list = [];
      board.boards.set(boardKey, list);
    }
    const exact: BoardMessage = {
      seq: msg.seq as number,
      messageId: ownField(msg, "messageId") ?? `msg_${randomUUID()}`,
      boardKey,
      swarmId: msg.swarmId,
      scopeNodeId: msg.scopeNodeId,
      authorNodeId: msg.authorNodeId,
      text: msg.text,
      mentions: [...(ownField(msg, "mentions") ?? [])],
      badges: [...msg.badges],
      timestampMs: ownField(msg, "timestampMs") ?? Date.now(),
      ...(ownField(msg, "metadata") !== undefined ? { metadata: msg.metadata } : {}),
    };
    list.push(exact);
    return;
  }
  engine.board.post({
    swarmId: msg.swarmId,
    scopeNodeId: msg.scopeNodeId,
    authorNodeId: msg.authorNodeId,
    text: msg.text,
    badges: msg.badges,
    ...(ownField(msg, "metadata") !== undefined ? { metadata: msg.metadata } : {}),
  });
}

function restoreLeaseVerbatim(
  engine: FractalSwarmEngine,
  lease: PersistedFileLease,
  nowMs: number,
): boolean {
  const storedExpires = ownField(lease, "expiresAtMs");
  const expiresAtMs =
    typeof storedExpires === "number"
      ? storedExpires
      : nowMs + Math.max(1_000, ownField(lease, "ttlMs") ?? 60_000);
  if (expiresAtMs <= nowMs) {
    return false;
  }

  const broker = engine.leases as unknown as {
    readonly leases?: Map<string, FileLease>;
  };
  const leaseId = ownField(lease, "leaseId");
  if (broker.leases instanceof Map && typeof leaseId === "string" && leaseId.length > 0) {
    const exact: FileLease = {
      leaseId,
      swarmId: lease.swarmId,
      holderNodeId: lease.holderNodeId,
      pathPattern: lease.pathPattern,
      symbols: [...(ownField(lease, "symbols") ?? [])],
      mode: lease.mode,
      acquiredAtMs: ownField(lease, "acquiredAtMs") ?? nowMs,
      expiresAtMs,
    };
    broker.leases.set(leaseId, exact);
    return true;
  }

  const leaseSymbols = ownField(lease, "symbols");
  engine.leases.acquire({
    swarmId: lease.swarmId,
    holderNodeId: lease.holderNodeId,
    pathPattern: lease.pathPattern,
    mode: lease.mode,
    ttlMs: Math.max(1_000, expiresAtMs - nowMs),
    nowMs,
    ...(leaseSymbols !== undefined && leaseSymbols.length > 0 ? { symbols: leaseSymbols } : {}),
  });
  return true;
}

function restoreProofVerbatim(
  engine: FractalSwarmEngine,
  proof: PersistedProofPack,
  signingSecret?: string,
): ProofPack {
  const fullPack = ownField(proof, "fullPack");
  const verifier = engine.verifier as unknown as {
    readonly proofsBySwarm?: Map<string, ProofPack[]>;
  };
  if (fullPack !== undefined && verifier.proofsBySwarm instanceof Map) {
    let list = verifier.proofsBySwarm.get(fullPack.swarmId);
    if (list === undefined) {
      list = [];
      verifier.proofsBySwarm.set(fullPack.swarmId, list);
    }
    list.push({
      ...fullPack,
      artifactHashes: { ...fullPack.artifactHashes },
      checks: fullPack.checks.map((c) => ({ ...c })),
      acceptance: { ...fullPack.acceptance },
    });
    return fullPack;
  }

  return engine.verifier.sealProofPack({
    swarmId: proof.swarmId,
    taskId: proof.taskId,
    writerNodeId: proof.writerNodeId,
    verifierNodeId: proof.verifierNodeId,
    artifactHashes: proof.artifactHashes,
    checks: proof.checks,
    strongChecksExpected: proof.strongChecksExpected,
    ...(signingSecret !== undefined ? { signingSecret } : {}),
  });
}

function parseSnapshotFile(path: string): PersistedSwarmStateDocument | undefined {
  if (!existsSync(path)) return undefined;
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(raw) as Partial<PersistedSwarmStateDocument>;
  if (parsed === null || typeof parsed !== "object") {
    throw new Error(`Invalid swarm state snapshot at ${path}`);
  }
  const version = ownField(parsed, "schemaVersion");
  if (version !== SWARM_STATE_SCHEMA_VERSION) {
    const exp = SWARM_STATE_SCHEMA_VERSION;
    throw new Error(`Unsupported swarm state schemaVersion ${String(version)} (expected ${exp})`);
  }
  const rawGen = ownField(parsed, "generation");
  const generation = typeof rawGen === "number" && Number.isInteger(rawGen) && rawGen >= 0
    ? rawGen
    : 0;
  return {
    ...(parsed as PersistedSwarmStateDocument),
    generation,
  };
}

/**
 * Atomic file-backed persistence store managing `swarms-state.json`, `swarms-state.json.bak`,
 * `.swarm.lock`, and `events.ndjson`.
 */
export class FileSwarmStateStore {
  public readonly stateDir: string;
  public readonly snapshotPath: string;
  public readonly backupPath: string;
  public readonly lockPath: string;
  public readonly walPath: string;
  private readonly lockStaleMs: number;
  private walSeq = 0;
  private knownGeneration = 0;
  private persistedSigningKey: string | undefined;

  constructor(stateDir: string, options?: FileSwarmStateStoreOptions) {
    this.stateDir = stateDir;
    this.snapshotPath = join(stateDir, "swarms-state.json");
    this.backupPath = join(stateDir, "swarms-state.json.bak");
    this.lockPath = join(stateDir, ".swarm.lock");
    this.walPath = join(stateDir, "events.ndjson");
    this.lockStaleMs = Math.max(500, ownField(options, "lockStaleMs") ?? DEFAULT_LOCK_STALE_MS);
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this.walSeq = this.readWalEntries().length;
    try {
      const existing = this.readSnapshot();
      if (existing !== undefined) {
        this.knownGeneration = existing.generation;
        this.persistedSigningKey = ownField(existing, "signingKey");
      }
    } catch {
      // Leave knownGeneration at 0; restoreIntoEngine surfaces or recovers from .bak.
    }
  }

  /** Return the current persisted monotonic CAS generation observed by this store instance. */
  getGeneration(): number {
    return this.knownGeneration;
  }

  /** Return (or lazily generate) the durable HMAC signing key stored with `swarms-state.json`. */
  getOrCreateSigningKey(preferredKey?: string): string {
    if (preferredKey !== undefined && preferredKey.trim().length > 0) {
      this.persistedSigningKey = preferredKey;
      return preferredKey;
    }
    if (this.persistedSigningKey === undefined) {
      this.persistedSigningKey = `omega-state-key-${randomBytes(24).toString("hex")}`;
    }
    return this.persistedSigningKey;
  }

  /**
   * Acquire an exclusive lockfile (`O_CREAT | O_EXCL`) with stale-lock reclamation,
   * execute `fn`, and release the lock in `finally`.
   */
  withLock<T>(fn: () => T): T {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    let fd: number | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fd = openSync(this.lockPath, "wx", 0o600);
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now(), id: randomUUID() }),
          "utf8",
        );
        closeSync(fd);
        fd = undefined;
        break;
      } catch (err) {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // Ignore close failure.
          }
          fd = undefined;
        }
        const code = (err as { code?: unknown }).code;
        if (code !== "EEXIST") {
          throw err;
        }
        // Reclaim stale lockfile whose mtime exceeded `lockStaleMs`.
        if (attempt === 0 && existsSync(this.lockPath)) {
          try {
            const st = statSync(this.lockPath);
            if (Date.now() - st.mtimeMs > this.lockStaleMs) {
              unlinkSync(this.lockPath);
              continue;
            }
          } catch {
            // Lock vanished concurrently; retry acquire once.
            continue;
          }
        }
        throw new Error(
          `State directory "${this.stateDir}" is locked by another writer (${this.lockPath})`,
        );
      }
    }

    try {
      return fn();
    } finally {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // Ignore already-removed lockfile.
      }
    }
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
    appendFileSync(this.walPath, `${line}\n`, { encoding: "utf8", mode: 0o600 });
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
  captureSnapshot(
    input: SnapshotCaptureInput,
    nextGeneration = this.knownGeneration + 1,
  ): PersistedSwarmStateDocument {
    const { engine } = input;
    const swarms: PersistedSwarmSnapshot[] = [];
    const now = Date.now();
    const signingKey = this.getOrCreateSigningKey(ownField(input, "signingKey"));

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
        const msgs = engine.board.read(record.id, scopeNodeId, {
          since: 0,
          limit: Number.MAX_SAFE_INTEGER,
        });
        for (const msg of msgs) {
          boardMessages.push({
            seq: msg.seq,
            messageId: msg.messageId,
            boardKey: msg.boardKey,
            swarmId: msg.swarmId,
            scopeNodeId: msg.scopeNodeId,
            authorNodeId: msg.authorNodeId,
            text: msg.text,
            mentions: [...msg.mentions],
            badges: [...msg.badges],
            timestampMs: msg.timestampMs,
            ...(msg.metadata !== undefined ? { metadata: msg.metadata } : {}),
          });
        }
      }

      const activeLeases: PersistedFileLease[] = engine.leases
        .listActive(record.id, undefined, now)
        .filter((lease) => lease.expiresAtMs > now)
        .map((lease) => ({
          leaseId: lease.leaseId,
          swarmId: lease.swarmId,
          holderNodeId: lease.holderNodeId,
          pathPattern: lease.pathPattern,
          mode: lease.mode,
          acquiredAtMs: lease.acquiredAtMs,
          expiresAtMs: lease.expiresAtMs,
          ...(lease.symbols.length > 0 ? { symbols: [...lease.symbols] } : {}),
        }));

      const driveEntries: PersistedDriveEntry[] = engine
        .getDrive(record.id)
        .list()
        .map((entry: DriveEntry) => ({
          path: entry.path,
          version: entry.version,
          content: entry.content,
          contentType: entry.contentType,
          sha256: entry.sha256,
          updatedBy: entry.updatedBy,
          updatedAtMs: entry.updatedAtMs,
          tags: [...entry.tags],
        }));

      const rawProofs = engine.verifier.listProofs(record.id, Number.MAX_SAFE_INTEGER);
      const proofs: PersistedProofPack[] = rawProofs.map((pack) => ({
        proofId: pack.proofId,
        swarmId: pack.swarmId,
        taskId: pack.taskId,
        writerNodeId: pack.writerNodeId,
        verifierNodeId: pack.verifierNodeId,
        artifactHashes: { ...pack.artifactHashes },
        checks: pack.checks.map((c) => ({ ...c })),
        strongChecksExpected:
          pack.acceptance.kind === "keep-trying" || pack.checks.some((c) => c.strong),
        fullPack: {
          ...pack,
          artifactHashes: { ...pack.artifactHashes },
          checks: pack.checks.map((c) => ({ ...c })),
          acceptance: { ...pack.acceptance },
        },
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
      generation: nextGeneration,
      savedAtMs: now,
      signingKey,
      swarms,
      computeNodes: engine.compute.listNodes().map((n) => ({ ...n, labels: { ...n.labels } })),
      memoryLessons: [...(input.memoryLessons ?? [])],
      ...(genomeSnap !== undefined ? { genome: genomeSnap } : {}),
      timeMachineEvents: [...(input.timeMachineEvents ?? [])],
    };
  }

  /**
   * Atomically persist a full snapshot under `.swarm.lock` with monotonic `generation` CAS,
   * `.bak` backup, fsynced temp file, and atomic `rename`.
   */
  saveSnapshot(input: SnapshotCaptureInput): PersistedSwarmStateDocument {
    return this.withLock(() => {
      const diskDoc = this.readSnapshot();
      const diskGeneration = diskDoc?.generation ?? 0;
      const expectedGen = ownField(input, "expectedGeneration") ?? this.knownGeneration;
      if (diskDoc !== undefined && diskGeneration !== expectedGen) {
        throw new Error(
          `Concurrent state modification detected in "${this.stateDir}": ` +
            `expected generation ${expectedGen}, found ${diskGeneration}`,
        );
      }

      const nextGeneration = diskGeneration + 1;
      const doc = this.captureSnapshot(input, nextGeneration);
      const tmpPath = join(this.stateDir, `.swarms-state.${randomUUID()}.tmp`);
      try {
        writeFsyncedFile(tmpPath, `${toJsonSafe(doc)}\n`, 0o600);
        if (existsSync(this.snapshotPath)) {
          copyFileSync(this.snapshotPath, this.backupPath);
          try {
            chmodSync(this.backupPath, 0o600);
          } catch {
            // Best-effort permission hardening on platforms with limited chmod support.
          }
        }
        renameSync(tmpPath, this.snapshotPath);
        this.knownGeneration = nextGeneration;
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
    });
  }

  /**
   * Read the persisted snapshot document from disk (falling back to `.bak` only if the
   * primary snapshot is corrupted JSON). Throws on unsupported schema versions.
   */
  readSnapshot(): PersistedSwarmStateDocument | undefined {
    if (!existsSync(this.snapshotPath)) {
      if (existsSync(this.backupPath)) {
        return parseSnapshotFile(this.backupPath);
      }
      return undefined;
    }
    try {
      return parseSnapshotFile(this.snapshotPath);
    } catch (primaryErr) {
      if (
        primaryErr instanceof Error &&
        primaryErr.message.startsWith("Unsupported swarm state schemaVersion")
      ) {
        throw primaryErr;
      }
      if (existsSync(this.backupPath)) {
        return parseSnapshotFile(this.backupPath);
      }
      throw primaryErr;
    }
  }

  /**
   * Restore all swarms, nodes, budgets (clearing orphaned in-flight reservations), verbatim
   * board `#seq` history, unexpired leases with original IDs, version-preserving Drive entries,
   * original sealed `ProofPack`s & signing key, memory lessons, compute nodes, genome, and
   * time machine events into a freshly created `FractalSwarmEngine`.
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
        generation: 0,
        ...(signingSecret !== undefined ? { signingKey: signingSecret } : {}),
        swarmCount: 0,
        nodeCount: 0,
        boardMessageCount: 0,
        computeNodeCount: 0,
        proofCount: 0,
        clearedOrphanReservationsCount: 0,
        merkleRootsBySwarm,
        verifierLeavesBySwarm,
        timeMachine,
        timeMachineEvents,
        memoryLessons,
        walEntriesCount: walEntries.length,
      };
    }

    this.knownGeneration = doc.generation;
    const effectiveSigningKey = ownField(doc, "signingKey") ?? signingSecret;
    if (effectiveSigningKey !== undefined) {
      this.persistedSigningKey = effectiveSigningKey;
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
    let clearedOrphanReservationsCount = 0;
    const nowMs = Date.now();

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
        ...(rec.blueprintId !== undefined ? { blueprintId: rec.blueprintId } : {}),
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

      // Replay settled spend; release orphaned in-flight reservations cleanly on crash recovery.
      for (const acct of swarmSnap.budgetAccounts) {
        const spent = parseBigIntSafe(acct.spentMicroUsd, 0n);
        const orphanReserved = parseBigIntSafe(acct.reservedMicroUsd, 0n);
        if (spent > 0n) {
          const res = engine.budget.tryReserve(acct.nodeId, spent);
          if (res !== null) {
            engine.budget.settle(res.reservationId, spent);
          }
        }
        if (orphanReserved > 0n) {
          clearedOrphanReservationsCount += 1;
        }
      }

      // Restore swarm-level lifecycle state if halted or hibernated.
      if (rec.state === "halted") {
        engine.halt(rec.id, "restored halted state");
      } else if (rec.state === "hibernated") {
        engine.hibernate(rec.id);
      }

      // Restore board messages preserving exact `#seq`, messageId, and timestamp.
      for (const msg of swarmSnap.boardMessages) {
        restoreBoardMessageVerbatim(engine, msg);
        totalBoardMessages += 1;
      }

      // Restore only unexpired file leases preserving exact lease IDs & absolute expiry.
      for (const lease of swarmSnap.activeLeases) {
        restoreLeaseVerbatim(engine, lease, nowMs);
      }

      // Restore SwarmDrive documents preserving exact version numbers & SHA-256 digests.
      const drive = engine.getDrive(rec.id);
      const snapshotEntries: DriveEntry[] = [];
      for (const entry of swarmSnap.driveEntries) {
        const version = ownField(entry, "version");
        const sha = ownField(entry, "sha256");
        if (typeof version === "number" && typeof sha === "string" && sha.length === 64) {
          snapshotEntries.push({
            path: entry.path,
            version,
            content: entry.content,
            contentType: entry.contentType,
            sha256: sha,
            updatedBy: entry.updatedBy,
            updatedAtMs: ownField(entry, "updatedAtMs") ?? nowMs,
            tags: [...entry.tags],
          });
        } else {
          drive.write(entry.path, entry.content, {
            updatedBy: entry.updatedBy,
            contentType: entry.contentType,
            tags: entry.tags,
          });
        }
      }
      if (snapshotEntries.length > 0) {
        drive.importSnapshot({
          swarmId: rec.id,
          entryCount: snapshotEntries.length,
          snapshotSha256: "",
          entries: snapshotEntries,
        });
      }

      // Restore original sealed blind verifier proofs verbatim without re-minting IDs or keys.
      for (const proof of swarmSnap.proofs) {
        const restoredPack = restoreProofVerbatim(engine, proof, effectiveSigningKey);
        const targetNode = engine.getNode(rec.id, proof.taskId, false);
        if (targetNode !== undefined) {
          engine.recordNodeProof(rec.id, proof.taskId, restoredPack.acceptance.accept);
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
      generation: doc.generation,
      ...(effectiveSigningKey !== undefined ? { signingKey: effectiveSigningKey } : {}),
      swarmCount: doc.swarms.length,
      nodeCount: totalNodes,
      boardMessageCount: totalBoardMessages,
      computeNodeCount,
      proofCount: totalProofs,
      clearedOrphanReservationsCount,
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
