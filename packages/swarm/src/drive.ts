/**
 * Universal Shared Swarm Drive (`SwarmDrive`).
 *
 * Provides versioned atomic CAS writes, content-addressed SHA-256 artifacts,
 * `SWARM.md` / `AGENTS.md` shared operational documents, Proof Pack storage,
 * and portable snapshots syncable across local machines and remote sandboxes.
 */

import { createHash } from "node:crypto";
import { canonicalJson, ownField } from "./internal/own.js";
import type { DriveEntry, ProofPack } from "./types.js";

/** Options for writing a document into `SwarmDrive`. */
export interface DriveWriteOptions {
  readonly updatedBy: string;
  readonly contentType?: string | undefined;
  readonly expectedVersion?: number | undefined;
  readonly tags?: readonly string[] | undefined;
}

/** Portable synchronization snapshot of a `SwarmDrive` instance. */
export interface DriveSyncSnapshot {
  readonly swarmId: string;
  readonly entryCount: number;
  readonly snapshotSha256: string;
  readonly entries: readonly DriveEntry[];
}

function normalizeDrivePath(raw: string): string {
  const cleaned = raw.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (cleaned.length === 0 || cleaned.split("/").some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid SwarmDrive path: ${raw}`);
  }
  return cleaned;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Shared versioned document and content-addressed artifact store for a swarm. */
export class SwarmDrive {
  private readonly swarmId: string;
  private readonly entries = new Map<string, DriveEntry>();
  private readonly blobsBySha = new Map<string, string>();
  private readonly history = new Map<string, DriveEntry[]>();

  constructor(swarmId: string) {
    this.swarmId = swarmId;
  }

  /** Write a versioned document atomically with optional optimistic CAS version check. */
  write(path: string, content: string, options: DriveWriteOptions): DriveEntry {
    const normalized = normalizeDrivePath(path);
    const existing = this.entries.get(normalized);
    const expectedVersion = ownField(options, "expectedVersion");
    if (expectedVersion !== undefined) {
      const actualVersion = existing?.version ?? 0;
      if (actualVersion !== expectedVersion) {
        throw new Error(
          `SwarmDrive version conflict on ${normalized}: expected v${expectedVersion}, actual v${actualVersion}`,
        );
      }
    }

    const sha256 = sha256Text(content);
    const entry: DriveEntry = {
      path: normalized,
      version: (existing?.version ?? 0) + 1,
      content,
      contentType: ownField(options, "contentType") ?? "text/markdown",
      sha256,
      updatedBy: options.updatedBy,
      updatedAtMs: Date.now(),
      tags: [...(ownField(options, "tags") ?? [])],
    };

    this.entries.set(normalized, entry);
    this.blobsBySha.set(sha256, content);
    let versions = this.history.get(normalized);
    if (versions === undefined) {
      versions = [];
      this.history.set(normalized, versions);
    }
    versions.push(entry);
    return entry;
  }

  /** Read the latest version of a document by path. */
  read(path: string): DriveEntry | undefined {
    return this.entries.get(normalizeDrivePath(path));
  }

  /** Read a content-addressed artifact directly by its SHA-256 digest. */
  readBySha256(sha256: string): string | undefined {
    return this.blobsBySha.get(sha256);
  }

  /** Store a content-addressed immutable artifact under `artifacts/<sha256>` and return its entry. */
  putArtifact(content: string, updatedBy: string, contentType = "application/json"): DriveEntry {
    const sha256 = sha256Text(content);
    const artifactPath = `artifacts/${sha256}`;
    const existing = this.entries.get(artifactPath);
    if (existing !== undefined) {
      return existing;
    }
    return this.write(artifactPath, content, {
      updatedBy,
      contentType,
      tags: ["artifact", "immutable"],
    });
  }

  /** Store a sealed `ProofPack` under `proofs/<proofId>.json`. */
  writeProofPack(proof: ProofPack): DriveEntry {
    return this.write(`proofs/${proof.proofId}.json`, canonicalJson(proof), {
      updatedBy: proof.verifierNodeId,
      contentType: "application/json",
      tags: ["proof-pack", proof.acceptance.kind],
    });
  }

  /** Write or update the canonical `SWARM.md` mission brief. */
  writeSwarmBrief(content: string, updatedBy: string, expectedVersion?: number): DriveEntry {
    return this.write("SWARM.md", content, {
      updatedBy,
      contentType: "text/markdown",
      tags: ["brief"],
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
  }

  /** Write or update the canonical `AGENTS.md` operating charter. */
  writeAgentsCharter(content: string, updatedBy: string, expectedVersion?: number): DriveEntry {
    return this.write("AGENTS.md", content, {
      updatedBy,
      contentType: "text/markdown",
      tags: ["charter"],
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
  }

  /** List entries optionally filtered by path prefix. */
  list(prefix?: string): readonly DriveEntry[] {
    const normalizedPrefix = prefix !== undefined && prefix.length > 0
      ? normalizeDrivePath(prefix)
      : undefined;
    const out: DriveEntry[] = [];
    for (const entry of this.entries.values()) {
      if (
        normalizedPrefix !== undefined &&
        entry.path !== normalizedPrefix &&
        !entry.path.startsWith(`${normalizedPrefix}/`)
      ) {
        continue;
      }
      out.push(entry);
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Retrieve version history for a specific path. */
  getHistory(path: string): readonly DriveEntry[] {
    return this.history.get(normalizeDrivePath(path)) ?? [];
  }

  /** Delete an entry by path. */
  delete(path: string): boolean {
    return this.entries.delete(normalizeDrivePath(path));
  }

  /** Export a deterministic snapshot for cross-machine or cross-sandbox synchronization. */
  exportSnapshot(): DriveSyncSnapshot {
    const entries = this.list();
    const snapshotSha256 = sha256Text(canonicalJson(entries));
    return {
      swarmId: this.swarmId,
      entryCount: entries.length,
      snapshotSha256,
      entries,
    };
  }

  /** Merge a remote sync snapshot using highest-version-wins semantics. */
  importSnapshot(snapshot: DriveSyncSnapshot): number {
    let applied = 0;
    for (const remote of snapshot.entries) {
      const normalized = normalizeDrivePath(remote.path);
      const local = this.entries.get(normalized);
      if (local === undefined || remote.version > local.version) {
        this.entries.set(normalized, remote);
        this.blobsBySha.set(remote.sha256, remote.content);
        applied += 1;
      }
    }
    return applied;
  }
}
