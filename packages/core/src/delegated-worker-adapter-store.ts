import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL,
  delegatedWorkerAdapterManifestToJson,
  isOmegaDelegatedWorkerAdapterManifest,
  parseOmegaDelegatedWorkerAdapterManifest,
  type DelegatedWorkerAdapterCapability,
  type DelegatedWorkerAdapterMode,
  type DelegatedWorkerAdapterRole,
  type OmegaDelegatedWorkerAdapterManifest
} from "./delegated-worker-adapters.js";
import type { DelegatedWorkRuntimeKind } from "./delegated-work.js";
import { withFileStoreLock } from "./file-store-lock.js";
import type { JsonObject } from "./types.js";

export interface OmegaDelegatedWorkerAdapterRecordCreateInput {
  readonly manifest: OmegaDelegatedWorkerAdapterManifest | unknown;
  readonly id?: string;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkerAdapterRecord {
  readonly id: string;
  readonly adapterId: string;
  readonly protocol: typeof OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL;
  readonly runtimeKind: DelegatedWorkRuntimeKind;
  readonly mode: DelegatedWorkerAdapterMode;
  readonly createdAt: string;
  readonly manifestCreatedAt: string;
  readonly fingerprint: string;
  readonly source?: string;
  readonly tags: readonly string[];
  readonly roles: readonly DelegatedWorkerAdapterRole[];
  readonly capabilityRefs: readonly DelegatedWorkerAdapterCapability[];
  readonly command: string;
  readonly summary: JsonObject;
  readonly manifest: OmegaDelegatedWorkerAdapterManifest;
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkerAdapterRecordFilter {
  readonly runtimeKind?: DelegatedWorkRuntimeKind;
  readonly mode?: DelegatedWorkerAdapterMode;
  readonly source?: string;
  readonly role?: DelegatedWorkerAdapterRole;
  readonly roles?: readonly DelegatedWorkerAdapterRole[];
  readonly capability?: DelegatedWorkerAdapterCapability;
  readonly capabilities?: readonly DelegatedWorkerAdapterCapability[];
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface OmegaDelegatedWorkerAdapterStore {
  save(input: OmegaDelegatedWorkerAdapterRecordCreateInput | OmegaDelegatedWorkerAdapterRecord): Promise<OmegaDelegatedWorkerAdapterRecord>;
  get(id: string): Promise<OmegaDelegatedWorkerAdapterRecord | undefined>;
  list(filter?: OmegaDelegatedWorkerAdapterRecordFilter): Promise<OmegaDelegatedWorkerAdapterRecord[]>;
}

interface OmegaDelegatedWorkerAdapterStorePayload {
  readonly version: 1;
  readonly records: readonly OmegaDelegatedWorkerAdapterRecord[];
}

export class InMemoryOmegaDelegatedWorkerAdapterStore implements OmegaDelegatedWorkerAdapterStore {
  private readonly records = new Map<string, OmegaDelegatedWorkerAdapterRecord>();

  async save(input: OmegaDelegatedWorkerAdapterRecordCreateInput | OmegaDelegatedWorkerAdapterRecord): Promise<OmegaDelegatedWorkerAdapterRecord> {
    const record = normalizeOmegaDelegatedWorkerAdapterRecord(input);
    const current = this.records.get(record.id);
    if (current !== undefined) {
      assertDelegatedWorkerAdapterRecordIdentity(current, record);
      return current;
    }
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<OmegaDelegatedWorkerAdapterRecord | undefined> {
    return this.records.get(id);
  }

  async list(filter?: OmegaDelegatedWorkerAdapterRecordFilter): Promise<OmegaDelegatedWorkerAdapterRecord[]> {
    return filterOmegaDelegatedWorkerAdapterRecords(Array.from(this.records.values()), filter);
  }
}

export class FileOmegaDelegatedWorkerAdapterStore implements OmegaDelegatedWorkerAdapterStore {
  private records = new Map<string, OmegaDelegatedWorkerAdapterRecord>();

  constructor(private readonly filePath: string) {}

  async save(input: OmegaDelegatedWorkerAdapterRecordCreateInput | OmegaDelegatedWorkerAdapterRecord): Promise<OmegaDelegatedWorkerAdapterRecord> {
    return withFileStoreLock(this.filePath, "delegated worker adapter store", async () => {
      this.records = await this.readRecords();
      const record = normalizeOmegaDelegatedWorkerAdapterRecord(input);
      const current = this.records.get(record.id);
      if (current !== undefined) {
        assertDelegatedWorkerAdapterRecordIdentity(current, record);
        return current;
      }
      this.records.set(record.id, record);
      await this.flush();
      return record;
    });
  }

  // Unlocked readers keep their own snapshots so they cannot replace a writer's pending map.
  async get(id: string): Promise<OmegaDelegatedWorkerAdapterRecord | undefined> {
    return (await this.readRecords()).get(id);
  }

  async list(filter?: OmegaDelegatedWorkerAdapterRecordFilter): Promise<OmegaDelegatedWorkerAdapterRecord[]> {
    const records = await this.readRecords();
    return filterOmegaDelegatedWorkerAdapterRecords(Array.from(records.values()), filter);
  }

  // Re-read inside the writer lock to include records saved by other instances or processes.
  private async readRecords(): Promise<Map<string, OmegaDelegatedWorkerAdapterRecord>> {
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const records = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.records)
          ? raw.records
          : [];
      const next = new Map<string, OmegaDelegatedWorkerAdapterRecord>();
      for (const record of records.filter(isOmegaDelegatedWorkerAdapterRecord).map(normalizeOmegaDelegatedWorkerAdapterRecord)) {
        const current = next.get(record.id);
        if (current !== undefined) {
          assertDelegatedWorkerAdapterRecordIdentity(current, record);
          continue;
        }
        next.set(record.id, record);
      }
      return next;
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return new Map();
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const payload: OmegaDelegatedWorkerAdapterStorePayload = {
      version: 1,
      records: sortedOmegaDelegatedWorkerAdapterRecords(Array.from(this.records.values())).map(omegaDelegatedWorkerAdapterRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function createOmegaDelegatedWorkerAdapterRecord(
  input: OmegaDelegatedWorkerAdapterRecordCreateInput
): OmegaDelegatedWorkerAdapterRecord {
  const manifest = parseOmegaDelegatedWorkerAdapterManifest(input.manifest);
  const id = optionalText(input.id) ?? `odwa-${manifest.fingerprint.slice(0, 16)}`;
  return cleanObject({
    id,
    adapterId: manifest.adapterId,
    protocol: manifest.protocol,
    runtimeKind: manifest.runtimeKind,
    mode: manifest.mode,
    createdAt: optionalText(input.createdAt) ?? new Date().toISOString(),
    manifestCreatedAt: manifest.createdAt,
    fingerprint: manifest.fingerprint,
    source: optionalText(input.source),
    tags: uniqueStrings([
      "delegated-worker-adapter",
      manifest.runtimeKind,
      manifest.mode,
      manifest.adapterId,
      ...manifest.roles,
      ...manifest.capabilityRefs,
      ...(input.tags ?? [])
    ]),
    roles: [...manifest.roles],
    capabilityRefs: [...manifest.capabilityRefs],
    command: manifest.command,
    summary: delegatedWorkerAdapterSummary(manifest),
    manifest,
    metadata: input.metadata
  }) as unknown as OmegaDelegatedWorkerAdapterRecord;
}

export function omegaDelegatedWorkerAdapterRecordToJson(
  record: OmegaDelegatedWorkerAdapterRecord
): OmegaDelegatedWorkerAdapterRecord {
  return cleanObject({
    id: record.id,
    adapterId: record.adapterId,
    protocol: record.protocol,
    runtimeKind: record.runtimeKind,
    mode: record.mode,
    createdAt: record.createdAt,
    manifestCreatedAt: record.manifestCreatedAt,
    fingerprint: record.fingerprint,
    source: record.source,
    tags: [...record.tags],
    roles: [...record.roles],
    capabilityRefs: [...record.capabilityRefs],
    command: record.command,
    summary: record.summary,
    manifest: delegatedWorkerAdapterManifestToJson(record.manifest),
    metadata: record.metadata
  }) as unknown as OmegaDelegatedWorkerAdapterRecord;
}

export function filterOmegaDelegatedWorkerAdapterRecords(
  records: readonly OmegaDelegatedWorkerAdapterRecord[],
  filter: OmegaDelegatedWorkerAdapterRecordFilter = {}
): OmegaDelegatedWorkerAdapterRecord[] {
  const roles = uniqueStrings([...(filter.roles ?? []), ...(filter.role !== undefined ? [filter.role] : [])]);
  const capabilities = uniqueStrings([
    ...(filter.capabilities ?? []),
    ...(filter.capability !== undefined ? [filter.capability] : [])
  ]);
  const tags = uniqueStrings([...(filter.tags ?? []), ...(filter.tag !== undefined ? [filter.tag] : [])]);
  const filtered = sortedOmegaDelegatedWorkerAdapterRecords(records).filter((record) => {
    if (filter.runtimeKind !== undefined && record.runtimeKind !== filter.runtimeKind) return false;
    if (filter.mode !== undefined && record.mode !== filter.mode) return false;
    if (filter.source !== undefined && record.source !== filter.source) return false;
    if (!roles.every((role) => record.roles.includes(role as DelegatedWorkerAdapterRole))) return false;
    if (!capabilities.every((capability) => record.capabilityRefs.includes(capability as DelegatedWorkerAdapterCapability))) return false;
    return tags.every((tag) => record.tags.includes(tag));
  });
  if (filter.limit === undefined) {
    return filtered;
  }
  const limit = Math.max(0, Math.floor(filter.limit));
  return limit === 0 ? [] : filtered.slice(-limit);
}

export function isOmegaDelegatedWorkerAdapterRecord(value: unknown): value is OmegaDelegatedWorkerAdapterRecord {
  return isJsonObject(value)
    && typeof value.id === "string"
    && typeof value.adapterId === "string"
    && value.protocol === OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL
    && typeof value.runtimeKind === "string"
    && typeof value.mode === "string"
    && typeof value.createdAt === "string"
    && typeof value.manifestCreatedAt === "string"
    && typeof value.fingerprint === "string"
    && (value.source === undefined || typeof value.source === "string")
    && Array.isArray(value.tags)
    && value.tags.every((tag) => typeof tag === "string")
    && Array.isArray(value.roles)
    && value.roles.every((role) => typeof role === "string")
    && Array.isArray(value.capabilityRefs)
    && value.capabilityRefs.every((capability) => typeof capability === "string")
    && typeof value.command === "string"
    && isJsonObject(value.summary)
    && isOmegaDelegatedWorkerAdapterManifest(value.manifest)
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function normalizeOmegaDelegatedWorkerAdapterRecord(
  input: OmegaDelegatedWorkerAdapterRecordCreateInput | OmegaDelegatedWorkerAdapterRecord
): OmegaDelegatedWorkerAdapterRecord {
  if (isOmegaDelegatedWorkerAdapterRecord(input)) {
    const record = createOmegaDelegatedWorkerAdapterRecord(cleanObject({
      id: input.id,
      manifest: input.manifest,
      source: input.source,
      tags: input.tags,
      createdAt: input.createdAt,
      metadata: input.metadata
    }) as unknown as OmegaDelegatedWorkerAdapterRecordCreateInput);
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Omega delegated-worker adapter record fingerprint mismatch for ${input.id}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
    return omegaDelegatedWorkerAdapterRecordToJson(record);
  }
  return omegaDelegatedWorkerAdapterRecordToJson(createOmegaDelegatedWorkerAdapterRecord(input));
}

function assertDelegatedWorkerAdapterRecordIdentity(
  current: OmegaDelegatedWorkerAdapterRecord,
  next: OmegaDelegatedWorkerAdapterRecord
): void {
  if (current.fingerprint !== next.fingerprint) {
    throw new Error(
      `Omega delegated-worker adapter record identity conflict for ${next.id}: existing fingerprint ${current.fingerprint} differs from ${next.fingerprint}.`
    );
  }
}

function delegatedWorkerAdapterSummary(manifest: OmegaDelegatedWorkerAdapterManifest): JsonObject {
  return cleanObject({
    protocol: manifest.protocol,
    adapterId: manifest.adapterId,
    runtimeKind: manifest.runtimeKind,
    mode: manifest.mode,
    command: manifest.command,
    taskDelivery: manifest.taskDelivery,
    roles: [...manifest.roles],
    capabilities: [...manifest.capabilityRefs],
    envVarRefs: manifest.envVarRefs.length,
    secretRefs: manifest.secretRefs.length,
    supportsStreaming: manifest.supportsStreaming,
    supportsResume: manifest.supportsResume,
    supportsReview: manifest.supportsReview,
    releaseGate: manifest.evidenceContract.releaseGate,
    reviewRequired: manifest.evidenceContract.reviewRequired,
    mergeRequired: manifest.evidenceContract.mergeRequired,
    restCycleRequired: manifest.evidenceContract.restCycleRequired
  });
}

function sortedOmegaDelegatedWorkerAdapterRecords<T extends OmegaDelegatedWorkerAdapterRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.manifestCreatedAt !== right.manifestCreatedAt) return left.manifestCreatedAt.localeCompare(right.manifestCreatedAt);
    return left.id.localeCompare(right.id);
  });
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
