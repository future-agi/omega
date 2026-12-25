/**
 * Stores for proof receipts: each saved receipt becomes a record with an id, its verdict, a fingerprint
 * and tags, kept in memory or in one JSON file. A record id is written once: saving a different receipt
 * under an existing id throws.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import type { JsonObject } from "./types.js";
import {
  omegaProofReceiptToJson,
  parseOmegaProofReceipt,
  summarizeOmegaProofReceiptStatus,
  type OmegaProofReceipt,
  type OmegaProofReceiptStatus,
  type OmegaProofReceiptStatusSummary,
} from "./proof-receipts.js";

/** Input for saving a proof receipt. */
export interface OmegaProofReceiptRecordCreateInput {
  /** The receipt. It is validated before saving. */
  readonly receipt: OmegaProofReceipt | unknown;
  /**
   * Record id. Defaults to `opr-` plus the start of the receipt's fingerprint, so the same receipt
   * always gets the same id.
   */
  readonly id?: string;
  /** Where the receipt came from, such as a CI job. */
  readonly source?: string;
  /**
   * Extra tags. The record always also carries `proof-receipt`, the protocol, the surface and the
   * status.
   */
  readonly tags?: readonly string[];
  /** ISO-8601 time. Defaults to now. */
  readonly createdAt?: string;
  /** Free-form JSON stored on the record. */
  readonly metadata?: JsonObject;
}

/** A stored proof receipt with its verdict. */
export interface OmegaProofReceiptRecord {
  /** Record id. */
  readonly id: string;
  /** The receipt's protocol. */
  readonly protocol: string;
  /** The receipt's declared status. */
  readonly status: OmegaProofReceiptStatus;
  /** True only when the status is `passed` or `warning` and no check failed. */
  readonly passed: boolean;
  /** The receipt's surface. */
  readonly surface: string;
  /** Where the receipt came from. */
  readonly source?: string;
  /** When the receipt was generated. */
  readonly generatedAt: string;
  /** When the record was saved. */
  readonly createdAt: string;
  /** SHA-256 of the receipt's canonical JSON. */
  readonly fingerprint: string;
  /** The status summary. */
  readonly summary: OmegaProofReceiptStatusSummary;
  /** The receipt. */
  readonly receipt: OmegaProofReceipt;
  /** Tags, including the automatic ones. */
  readonly tags: readonly string[];
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** Filter for listing proof receipt records. Every field that is set must match. */
export interface OmegaProofReceiptRecordFilter {
  /** Keep records with this protocol. */
  readonly protocol?: string;
  /** Keep records with this status. */
  readonly status?: OmegaProofReceiptStatus;
  /** Keep only passing or only failing records. */
  readonly passed?: boolean;
  /** Keep records for this surface. */
  readonly surface?: string;
  /** Keep records from this source. */
  readonly source?: string;
  /** Keep records carrying this tag. */
  readonly tag?: string;
  /** Keep records carrying every one of these tags. */
  readonly tags?: readonly string[];
  /** Keep only the most recent this-many records. */
  readonly limit?: number;
}

/** Stores proof receipt records. */
export interface OmegaProofReceiptStore {
  /**
   * Saves a receipt (or a ready-made record) and returns the stored record. Saving the same receipt
   * again returns the existing record; a different receipt under an existing id throws.
   */
  save(input: OmegaProofReceiptRecordCreateInput | OmegaProofReceiptRecord): Promise<OmegaProofReceiptRecord>;
  /** Returns a record by id. */
  get(id: string): Promise<OmegaProofReceiptRecord | undefined>;
  /** Lists records that match the filter, oldest first. */
  list(filter?: OmegaProofReceiptRecordFilter): Promise<OmegaProofReceiptRecord[]>;
}

interface OmegaProofReceiptStorePayload {
  readonly version: 1;
  readonly records: readonly OmegaProofReceiptRecord[];
}

/** A proof receipt store kept in memory for the life of the process. */
export class InMemoryOmegaProofReceiptStore implements OmegaProofReceiptStore {
  private readonly records = new Map<string, OmegaProofReceiptRecord>();

  async save(input: OmegaProofReceiptRecordCreateInput | OmegaProofReceiptRecord): Promise<OmegaProofReceiptRecord> {
    const record = normalizeOmegaProofReceiptRecord(refuseEditedProofReceipt(input));
    const current = this.records.get(record.id);
    if (current !== undefined) {
      assertProofReceiptRecordIdentity(current, record);
      return current;
    }
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<OmegaProofReceiptRecord | undefined> {
    return this.records.get(id);
  }

  async list(filter?: OmegaProofReceiptRecordFilter): Promise<OmegaProofReceiptRecord[]> {
    return filterOmegaProofReceiptRecords(Array.from(this.records.values()), filter);
  }
}

/**
 * A proof receipt store kept in one JSON file. Every call reads the file; a save takes a cross-process
 * file lock, re-reads the file and, for a new record, rewrites it atomically.
 */
export class FileOmegaProofReceiptStore implements OmegaProofReceiptStore {
  private records = new Map<string, OmegaProofReceiptRecord>();

  /**
   * @param filePath - The JSON file. It and its parent directories are created on the first save.
   */
  constructor(private readonly filePath: string) {}

  async save(input: OmegaProofReceiptRecordCreateInput | OmegaProofReceiptRecord): Promise<OmegaProofReceiptRecord> {
    const record = normalizeOmegaProofReceiptRecord(refuseEditedProofReceipt(input));
    // Several processes (parallel `omega proof save` or `omega runtime-adapter admit` runs) can share one
    // file: take the cross-process lock and add to a fresh read, or a writer drops records it never saw.
    return withFileStoreLock(this.filePath, "proof receipt store", async () => {
      this.records = await this.readRecords();
      const current = this.records.get(record.id);
      if (current !== undefined) {
        assertProofReceiptRecordIdentity(current, record);
        return current;
      }
      this.records.set(record.id, record);
      await this.flush();
      return record;
    });
  }

  async get(id: string): Promise<OmegaProofReceiptRecord | undefined> {
    // Reads take no lock, so they never replace `this.records`: a locked save's flush would drop its change.
    return (await this.readRecords()).get(id);
  }

  async list(filter?: OmegaProofReceiptRecordFilter): Promise<OmegaProofReceiptRecord[]> {
    return filterOmegaProofReceiptRecords(Array.from((await this.readRecords()).values()), filter);
  }

  /** Reads the file on every call, so records other processes saved are seen. A missing file reads as empty. */
  private async readRecords(): Promise<Map<string, OmegaProofReceiptRecord>> {
    const next = new Map<string, OmegaProofReceiptRecord>();
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const records = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.records)
          ? raw.records
          : [];
      for (const record of records.filter(isOmegaProofReceiptRecord).map(normalizeOmegaProofReceiptRecord)) {
        const current = next.get(record.id);
        if (current !== undefined) {
          assertProofReceiptRecordIdentity(current, record);
          continue;
        }
        next.set(record.id, record);
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return next;
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const payload: OmegaProofReceiptStorePayload = {
      version: 1,
      records: sortedOmegaProofReceiptRecords(Array.from(this.records.values())).map(omegaProofReceiptRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

/**
 * Builds a record from a receipt. It stores nothing.
 *
 * @param input - The receipt and its filing details.
 * @returns The record.
 * @throws Error - When the receipt is invalid.
 */
export function createOmegaProofReceiptRecord(input: OmegaProofReceiptRecordCreateInput): OmegaProofReceiptRecord {
  const receipt = parseOmegaProofReceipt(input.receipt);
  const summary = summarizeOmegaProofReceiptStatus(receipt);
  if (summary === undefined) {
    throw new Error(`Unsupported Omega proof receipt protocol: ${receipt.protocol}.`);
  }
  const fingerprint = stableFingerprint(omegaProofReceiptToJson(receipt));
  const id = optionalText(input.id) ?? `opr-${fingerprint.slice(0, 16)}`;
  return cleanObject({
    id,
    protocol: summary.protocol,
    status: summary.status,
    passed: summary.passed,
    surface: requiredText(summary.surface, "surface"),
    source: optionalText(input.source),
    generatedAt: requiredText(summary.generatedAt, "generatedAt"),
    createdAt: optionalText(input.createdAt) ?? new Date().toISOString(),
    fingerprint,
    summary,
    receipt,
    tags: uniqueStrings([
      "proof-receipt",
      receipt.protocol,
      receipt.surface,
      receipt.status,
      ...(input.tags ?? [])
    ]),
    metadata: input.metadata
  }) as unknown as OmegaProofReceiptRecord;
}

/**
 * @param record - A record.
 * @returns The record as plain JSON.
 */
export function omegaProofReceiptRecordToJson(record: OmegaProofReceiptRecord): OmegaProofReceiptRecord {
  return cleanObject({
    id: record.id,
    protocol: record.protocol,
    status: record.status,
    passed: record.passed,
    surface: record.surface,
    source: record.source,
    generatedAt: record.generatedAt,
    createdAt: record.createdAt,
    fingerprint: record.fingerprint,
    summary: record.summary,
    receipt: storedProofReceiptJson(record.receipt),
    tags: [...record.tags],
    metadata: record.metadata
  }) as unknown as OmegaProofReceiptRecord;
}

/**
 * @param records - Records.
 * @param filter - Constraints; all that are set must match.
 * @returns The matching records, oldest first.
 */
export function filterOmegaProofReceiptRecords(
  records: readonly OmegaProofReceiptRecord[],
  filter: OmegaProofReceiptRecordFilter = {}
): OmegaProofReceiptRecord[] {
  const tags = uniqueStrings([...(filter.tags ?? []), ...(filter.tag !== undefined ? [filter.tag] : [])]);
  const filtered = sortedOmegaProofReceiptRecords(records).filter((record) => {
    if (filter.protocol !== undefined && record.protocol !== filter.protocol) return false;
    if (filter.status !== undefined && record.status !== filter.status) return false;
    if (filter.passed !== undefined && record.passed !== filter.passed) return false;
    if (filter.surface !== undefined && record.surface !== filter.surface) return false;
    if (filter.source !== undefined && record.source !== filter.source) return false;
    return tags.every((tag) => record.tags.includes(tag));
  });
  if (filter.limit === undefined) {
    return filtered;
  }
  const limit = Math.max(0, Math.floor(filter.limit));
  return limit === 0 ? [] : filtered.slice(-limit);
}

/**
 * @param value - Any value.
 * @returns Whether it has the shape of a proof receipt record.
 */
export function isOmegaProofReceiptRecord(value: unknown): value is OmegaProofReceiptRecord {
  return isJsonObject(value)
    && typeof value.id === "string"
    && typeof value.protocol === "string"
    && isProofReceiptStatus(value.status)
    && typeof value.passed === "boolean"
    && typeof value.surface === "string"
    && (value.source === undefined || typeof value.source === "string")
    && typeof value.generatedAt === "string"
    && typeof value.createdAt === "string"
    && typeof value.fingerprint === "string"
    && isJsonObject(value.summary)
    && isJsonObject(value.receipt)
    && Array.isArray(value.tags)
    && value.tags.every((tag) => typeof tag === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function normalizeOmegaProofReceiptRecord(
  input: OmegaProofReceiptRecordCreateInput | OmegaProofReceiptRecord
): OmegaProofReceiptRecord {
  if (isOmegaProofReceiptRecord(input)) {
    const record = createOmegaProofReceiptRecord(cleanObject({
      id: input.id,
      receipt: input.receipt,
      source: input.source,
      tags: input.tags,
      createdAt: input.createdAt,
      metadata: input.metadata
    }) as unknown as OmegaProofReceiptRecordCreateInput);
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Omega proof receipt record fingerprint mismatch for ${input.id}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
    return omegaProofReceiptRecordToJson(record);
  }
  return omegaProofReceiptRecordToJson(createOmegaProofReceiptRecord(input));
}

function assertProofReceiptRecordIdentity(current: OmegaProofReceiptRecord, next: OmegaProofReceiptRecord): void {
  if (current.fingerprint !== next.fingerprint) {
    throw new Error(
      `Omega proof receipt record identity conflict for ${next.id}: existing fingerprint ${current.fingerprint} differs from ${next.fingerprint}.`
    );
  }
}

function sortedOmegaProofReceiptRecords<T extends OmegaProofReceiptRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt);
    // Stable sort preserves the store's insertion order for equal timestamps.
    return 0;
  });
}

function requiredText(value: string | undefined, field: string): string {
  const text = value?.trim();
  if (!text) {
    throw new Error(`Omega proof receipt record requires ${field}.`);
  }
  return text;
}

function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function isProofReceiptStatus(value: unknown): value is OmegaProofReceiptStatus {
  return value === "passed" || value === "failed" || value === "warning" || value === "skipped";
}

function stableFingerprint(value: unknown): string {
  const input = stableStringify(value);
  const seeds = [0x811c9dc5, 0x01000193, 0x9e3779b1, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0xd3a2646c];
  return seeds.map((seed) => fnv1a(input, seed).toString(16).padStart(8, "0")).join("");
}

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (isJsonObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

// Known issue #80: a store keeps only the receipt fields the contract names (omegaProofReceiptToJson), so a
// receipt that verified is digested again over exactly what is stored, and still verifies when it is read back.
// A receipt with no digest is not given one. A stored receipt that no longer matches keeps its digest, so it reads
// back as a mismatch instead of being made valid. The digest stays out of the record's id and fingerprint.
function storedProofReceiptJson(receipt: OmegaProofReceiptRecord["receipt"]): JsonObject {
  const json = omegaProofReceiptToJson(receipt);
  const check = verifyOmegaEvidenceIntegrity(receipt);
  if (check.state === "verified") {
    return withOmegaEvidenceIntegrity(json);
  }
  const integrity = (receipt as { readonly integrity?: unknown }).integrity;
  return check.state === "mismatch" && integrity !== undefined && integrity !== null ? { ...json, integrity: integrity as JsonObject } : json;
}

// Known issue #80: saving refuses a receipt edited after its digest was recorded. Reading a store does not, so one
// bad record cannot make the rest unreadable; it reads back as a mismatch.
function refuseEditedProofReceipt<T extends OmegaProofReceiptRecordCreateInput | OmegaProofReceiptRecord>(input: T): T {
  const check = verifyOmegaEvidenceIntegrity((input as { readonly receipt?: unknown }).receipt);
  if (check.state === "mismatch") {
    throw new Error(`Omega proof receipt not saved: ${check.summary}.`);
  }
  return input;
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { verifyOmegaEvidenceIntegrity, withOmegaEvidenceIntegrity } from "./evidence-integrity.js";
import { parseJsonOfFile } from "@omega/memory/json-fault";
