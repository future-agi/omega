// Immutable dataset version snapshots (`v1`, `v2`, ...): one concern. Each dataset mutation (add, import,
// update, delete) records an immutable version under `<scopeFolder>/versions/<name>/v<N>.json` on disk (atomic
// temp-file rename), or in memory alongside an in-memory store, plus a lightweight `index.json` metadata index
// so `list()` never parses full row snapshots. Incremental mutations after `v1` store compact deltas (O(N)
// total storage instead of O(N^2) full-history copies), while `read()` reconstructs the exact immutable rows.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  formatStudioDatasetVersion, STUDIO_DATASETS_PROTOCOL,
  type StudioDatasetRow, type StudioDatasetVersion, type StudioDatasetVersionList, type StudioDatasetVersionOperation, type StudioDatasetVersionSummary
} from "@omega/studio-protocol";
import type { StudioLocalFiles } from "./files.js";

export interface StudioDatasetVersionDelta {
  readonly added?: readonly StudioDatasetRow[];
  readonly updated?: readonly StudioDatasetRow[];
  readonly removed?: readonly string[];
}

interface StoredDatasetVersion {
  readonly version: number;
  readonly createdAt: string;
  readonly operation: StudioDatasetVersionOperation;
  readonly rows: readonly StudioDatasetRow[];
}

type StoredVersionRecord =
  | {
      readonly version: number;
      readonly createdAt: string;
      readonly operation: StudioDatasetVersionOperation;
      readonly format?: "full";
      readonly rows: readonly StudioDatasetRow[];
    }
  | {
      readonly version: number;
      readonly createdAt: string;
      readonly operation: StudioDatasetVersionOperation;
      readonly format: "delta";
      readonly baseVersion: number;
      readonly rowCount: number;
      readonly added?: readonly StudioDatasetRow[];
      readonly updated?: readonly StudioDatasetRow[];
      readonly removed?: readonly string[];
    };

const VERSION_FILE = /^v([1-9][0-9]{0,14})\.json$/;
const INDEX_FILE = "index.json";

/** Per-scope-folder version snapshot store, backed by disk beside `<name>.jsonl` or in memory. */
export class StudioDatasetVersions {
  private readonly memory = new Map<string, Map<number, StoredVersionRecord>>();
  private readonly memoryIndex = new Map<string, StudioDatasetVersionSummary[]>();

  constructor(private readonly files: StudioLocalFiles) {}

  private dirOf(name: string): string | null {
    return this.files.location === null ? null : path.join(this.files.location, "versions", name);
  }

  /** Every recorded version number for `name`, sorted ascending. */
  versionNumbers(name: string): number[] {
    const summaries = this.readIndex(name);
    if (summaries.length > 0) return summaries.map((entry) => entry.version);
    return this.scanVersionNumbers(name);
  }

  private scanVersionNumbers(name: string): number[] {
    const dir = this.dirOf(name);
    if (dir === null) {
      const bucket = this.memory.get(name);
      return bucket === undefined ? [] : [...bucket.keys()].sort((a, b) => a - b);
    }
    if (!existsSync(dir)) return [];
    const numbers: number[] = [];
    for (const entry of readdirSync(dir)) {
      const match = VERSION_FILE.exec(entry);
      if (match === null) continue;
      const version = Number(match[1]);
      if (Number.isSafeInteger(version) && version >= 1) numbers.push(version);
    }
    return numbers.sort((a, b) => a - b);
  }

  /** Whether any immutable version snapshots exist for `name`. */
  hasVersions(name: string): boolean {
    return this.latestNumber(name) > 0;
  }

  /** Highest recorded version number for `name`, or 0 when no snapshots have been written yet. */
  latestNumber(name: string): number {
    const summaries = this.readIndex(name);
    if (summaries.length > 0) return summaries[summaries.length - 1]!.version;
    const numbers = this.scanVersionNumbers(name);
    return numbers.length === 0 ? 0 : numbers[numbers.length - 1]!;
  }

  /** Records the next monotonically incrementing immutable snapshot (or compact delta) for `name`. */
  record(
    name: string,
    rows: readonly StudioDatasetRow[],
    operation: StudioDatasetVersionOperation,
    createdAt: string,
    delta?: StudioDatasetVersionDelta
  ): StoredDatasetVersion {
    const prev = this.latestNumber(name);
    const version = prev + 1;
    const useDelta = delta !== undefined && prev > 0 && this.readRaw(name, prev) !== undefined;
    const storedRecord: StoredVersionRecord = useDelta
      ? {
          version,
          createdAt,
          operation,
          format: "delta",
          baseVersion: prev,
          rowCount: rows.length,
          ...(delta.added !== undefined && delta.added.length > 0 ? { added: cloneRows(delta.added) } : {}),
          ...(delta.updated !== undefined && delta.updated.length > 0 ? { updated: cloneRows(delta.updated) } : {}),
          ...(delta.removed !== undefined && delta.removed.length > 0 ? { removed: [...delta.removed] } : {})
        }
      : {
          version,
          createdAt,
          operation,
          format: "full",
          rows: cloneRows(rows)
        };
    this.writeRaw(name, version, storedRecord);
    const existingSummaries = this.readIndex(name);
    const summary: StudioDatasetVersionSummary = {
      version,
      label: formatStudioDatasetVersion(version),
      createdAt,
      rows: rows.length,
      operation
    };
    this.writeIndex(name, [...existingSummaries.filter((item) => item.version !== version), summary].sort((a, b) => a.version - b.version));
    return { version, createdAt, operation, rows: cloneRows(rows) };
  }

  /** Reads one recorded snapshot by version number (replaying compact deltas if needed), or undefined if absent. */
  read(name: string, version: number): StoredDatasetVersion | undefined {
    const head = this.readRaw(name, version);
    if (head === undefined) return undefined;
    if (head.format !== "delta") {
      return { version: head.version, createdAt: head.createdAt, operation: head.operation, rows: cloneRows(head.rows) };
    }
    const chain: Array<Extract<StoredVersionRecord, { readonly format: "delta" }>> = [head];
    const visited = new Set<number>([head.version]);
    let cursor = head.baseVersion;
    let base: Extract<StoredVersionRecord, { readonly format?: "full" }> | undefined;
    while (true) {
      if (visited.has(cursor) || cursor < 1) return undefined;
      visited.add(cursor);
      const record = this.readRaw(name, cursor);
      if (record === undefined) return undefined;
      if (record.format !== "delta") {
        base = record;
        break;
      }
      chain.push(record);
      cursor = record.baseVersion;
    }
    let rows = cloneRows(base.rows);
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const step = chain[i]!;
      if (step.removed !== undefined && step.removed.length > 0) {
        const removed = new Set(step.removed);
        rows = rows.filter((row) => !removed.has(row.id));
      }
      if (step.updated !== undefined && step.updated.length > 0) {
        const updates = new Map(cloneRows(step.updated).map((row) => [row.id, row]));
        rows = rows.map((row) => updates.get(row.id) ?? row);
      }
      if (step.added !== undefined && step.added.length > 0) {
        rows.push(...cloneRows(step.added));
      }
    }
    return { version: head.version, createdAt: head.createdAt, operation: head.operation, rows };
  }

  /** Lists all recorded version summaries for `name`, oldest to newest, using the lightweight metadata index. */
  list(name: string): StudioDatasetVersionList {
    const versions = this.readIndex(name);
    return {
      protocol: STUDIO_DATASETS_PROTOCOL,
      dataset: name,
      currentVersion: versions.length === 0 ? 0 : versions[versions.length - 1]!.version,
      versions
    };
  }

  /** Formats a stored snapshot as the public wire shape. */
  asPublic(name: string, snapshot: StoredDatasetVersion): StudioDatasetVersion {
    return {
      protocol: STUDIO_DATASETS_PROTOCOL,
      dataset: name,
      version: snapshot.version,
      label: formatStudioDatasetVersion(snapshot.version),
      createdAt: snapshot.createdAt,
      operation: snapshot.operation,
      rows: snapshot.rows
    };
  }

  /**
   * Preserves only the immutable snapshots named in `keepVersions` (materializing each as a self-contained
   * full snapshot first) and removes all other version files. Removes everything when `keepVersions` matches none.
   */
  removeExcept(name: string, keepVersions: ReadonlySet<number>): void {
    if (keepVersions.size === 0) {
      this.removeAll(name);
      return;
    }
    const existing = this.readIndex(name);
    const materialized: StoredDatasetVersion[] = [];
    const keptSummaries: StudioDatasetVersionSummary[] = [];
    for (const summary of existing) {
      if (!keepVersions.has(summary.version)) continue;
      const snap = this.read(name, summary.version);
      if (snap === undefined) continue;
      materialized.push(snap);
      keptSummaries.push(summary);
    }
    if (materialized.length === 0) {
      this.removeAll(name);
      return;
    }
    const keptSet = new Set(materialized.map((snap) => snap.version));
    for (const snap of materialized) {
      this.writeRaw(name, snap.version, {
        version: snap.version,
        createdAt: snap.createdAt,
        operation: snap.operation,
        format: "full",
        rows: cloneRows(snap.rows)
      });
    }
    const dir = this.dirOf(name);
    if (dir === null) {
      const bucket = this.memory.get(name);
      if (bucket !== undefined) {
        for (const num of [...bucket.keys()]) {
          if (!keptSet.has(num)) bucket.delete(num);
        }
      }
    } else if (existsSync(dir)) {
      for (const entry of readdirSync(dir)) {
        const match = VERSION_FILE.exec(entry);
        if (match === null) continue;
        const num = Number(match[1]);
        if (!keptSet.has(num)) rmSync(path.join(dir, entry), { force: true });
      }
    }
    this.writeIndex(name, keptSummaries);
  }

  /** Removes every recorded snapshot for `name` (when an unreferenced dataset itself is deleted). */
  removeAll(name: string): void {
    const dir = this.dirOf(name);
    if (dir === null) {
      this.memory.delete(name);
      this.memoryIndex.delete(name);
      return;
    }
    rmSync(dir, { recursive: true, force: true });
  }

  private readRaw(name: string, version: number): StoredVersionRecord | undefined {
    const dir = this.dirOf(name);
    if (dir === null) {
      return this.memory.get(name)?.get(version);
    }
    const file = path.join(dir, `v${version}.json`);
    if (!existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as StoredVersionRecord;
      if (parsed === null || typeof parsed !== "object" || parsed.version !== version) return undefined;
      if (parsed.format === "delta") {
        if (typeof parsed.baseVersion !== "number" || typeof parsed.rowCount !== "number") return undefined;
        return parsed;
      }
      if (!Array.isArray(parsed.rows)) return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  private writeRaw(name: string, version: number, record: StoredVersionRecord): void {
    const dir = this.dirOf(name);
    if (dir === null) {
      let bucket = this.memory.get(name);
      if (bucket === undefined) {
        bucket = new Map<number, StoredVersionRecord>();
        this.memory.set(name, bucket);
      }
      bucket.set(version, record);
      return;
    }
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `v${version}.json`);
    const temporary = path.join(dir, `.v${version}.json.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, "utf8");
    renameSync(temporary, file);
  }

  private readIndex(name: string): StudioDatasetVersionSummary[] {
    const dir = this.dirOf(name);
    if (dir === null) {
      return [...(this.memoryIndex.get(name) ?? [])];
    }
    const indexFile = path.join(dir, INDEX_FILE);
    if (existsSync(indexFile)) {
      try {
        const parsed = JSON.parse(readFileSync(indexFile, "utf8")) as unknown;
        if (Array.isArray(parsed)) return parsed as StudioDatasetVersionSummary[];
      } catch {
        /* fall through to legacy scan */
      }
    }
    const numbers = this.scanVersionNumbers(name);
    if (numbers.length === 0) return [];
    const summaries: StudioDatasetVersionSummary[] = [];
    for (const num of numbers) {
      const raw = this.readRaw(name, num);
      if (raw === undefined) continue;
      summaries.push({
        version: raw.version,
        label: formatStudioDatasetVersion(raw.version),
        createdAt: raw.createdAt,
        rows: raw.format === "delta" ? raw.rowCount : raw.rows.length,
        operation: raw.operation
      });
    }
    if (summaries.length > 0) this.writeIndex(name, summaries);
    return summaries;
  }

  private writeIndex(name: string, summaries: readonly StudioDatasetVersionSummary[]): void {
    const dir = this.dirOf(name);
    if (dir === null) {
      this.memoryIndex.set(name, [...summaries]);
      return;
    }
    mkdirSync(dir, { recursive: true });
    const indexFile = path.join(dir, INDEX_FILE);
    const temporary = path.join(dir, `.${INDEX_FILE}.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(temporary, `${JSON.stringify(summaries)}\n`, "utf8");
    renameSync(temporary, indexFile);
  }
}

function cloneRows(rows: readonly StudioDatasetRow[]): StudioDatasetRow[] {
  return JSON.parse(JSON.stringify(rows)) as StudioDatasetRow[];
}
