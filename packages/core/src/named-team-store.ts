// A versioned, tenant-scoped store for named team definitions. Each team keeps every revision it has had;
// `namedTeamLoader` hands one revision to `runNamedTeam` so that `teamRevision` names what ran.

import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "./canonical-json.js";
import { withFileStoreLock } from "./file-store-lock.js";
import { nowIso } from "./id.js";
import { ownField, ownJsonCopy } from "./own-fields.js";
import { encodeStoreText, readStoreText } from "./store-encryption.js";
import type { NamedTeamRunOptions } from "./named-team.js";
import type { SocietyCandidate } from "./society-emergence.js";
import type { JsonObject } from "./types.js";

/** The tenant a team belongs to. Both ids must be nonblank strings. */
export interface NamedTeamScope {
  readonly orgId: string;
  readonly workspaceId: string;
}

/** What a caller supplies to create or update a team. */
export interface NamedTeamDefinition {
  /** Team id, unique within a scope; nonblank, at most 120 characters. */
  readonly id: string;
  /** Display name; nonblank, at most 120 characters. */
  readonly name: string;
  /** Optional description, at most 2000 characters. */
  readonly description?: string;
  /** Roster: 1 to 64 members with unique, nonblank ids. */
  readonly members: readonly SocietyCandidate[];
  /** Optional JSON metadata. */
  readonly metadata?: JsonObject;
}

/**
 * One stored revision of a team. Revisions step by 1 from 1; a team re-created after a delete continues
 * from the deleted team's last revision, so a revision number names one definition.
 */
export interface NamedTeamRecord extends NamedTeamDefinition {
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Create refused: the id is taken in this scope. */
export class NamedTeamConflictError extends Error {
  readonly code = "named_team_exists";
  constructor() {
    super("A named team with this id already exists in this scope.");
    this.name = "NamedTeamConflictError";
  }
}

/** Update or delete refused: the stored revision is not the expected one. Nothing was written. */
export class NamedTeamRevisionConflictError extends Error {
  readonly code = "named_team_revision_conflict";
  constructor(readonly expectedRevision: number, readonly actualRevision: number) {
    super("The named team changed since the expected revision.");
    this.name = "NamedTeamRevisionConflictError";
  }
}

/** Update or delete refused: no such team in this scope. */
export class NamedTeamNotFoundError extends Error {
  readonly code = "named_team_not_found";
  constructor() {
    super("The named team was not found in this scope.");
    this.name = "NamedTeamNotFoundError";
  }
}

/** Versioned team storage. Every method takes the tenant scope; records of another scope are never visible. */
export interface NamedTeamStore {
  /** Store revision 1, or the next number after a deleted team with this id; a taken id throws NamedTeamConflictError. */
  create(scope: NamedTeamScope, definition: NamedTeamDefinition): Promise<NamedTeamRecord>;
  /** The latest revision, or the pinned one; `undefined` when absent. */
  get(scope: NamedTeamScope, id: string, options?: { readonly revision?: number }): Promise<NamedTeamRecord | undefined>;
  /** Store revision n+1 when the latest is `expectedRevision`. */
  update(scope: NamedTeamScope, id: string, definition: NamedTeamDefinition, options: { readonly expectedRevision: number }): Promise<NamedTeamRecord>;
  /** Remove the team and all its revisions, keeping only its last revision number; with `expectedRevision` the latest revision must match. */
  delete(scope: NamedTeamScope, id: string, options?: { readonly expectedRevision?: number }): Promise<void>;
  /** Latest records ordered by id; `after` is exclusive and `limit` is 1..100 (default 50). */
  list(scope: NamedTeamScope, options?: { readonly limit?: number; readonly after?: string }): Promise<NamedTeamRecord[]>;
  /** Every revision of a team, oldest first; empty when absent. */
  revisions(scope: NamedTeamScope, id: string): Promise<NamedTeamRecord[]>;
}

interface Entry {
  readonly key: string;
  readonly partition: string;
  /** Empty for a deleted team, which keeps only `lastRevision`. */
  readonly revisions: NamedTeamRecord[];
  /** Set on a deleted team: the revision it had, so a re-created team does not reuse revision numbers. */
  readonly lastRevision?: number;
}

const SCOPE_ERROR = "A named team scope needs a nonblank orgId and workspaceId.";
const LIMIT_ERROR = "limit must be an integer from 1 to 100.";
const MAX_ID = 120, MAX_DESCRIPTION = 2000, MAX_MEMBERS = 64;

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function checkedScope(scope: NamedTeamScope): { readonly orgId: string; readonly workspaceId: string } {
  const orgId = ownField(scope, "orgId"), workspaceId = ownField(scope, "workspaceId");
  if (!nonblank(orgId) || !nonblank(workspaceId)) throw new TypeError(SCOPE_ERROR);
  return { orgId, workspaceId };
}

function keys(scope: NamedTeamScope, id: string): { readonly partition: string; readonly key: string } {
  const { orgId, workspaceId } = checkedScope(scope);
  return {
    partition: sha256Hex(JSON.stringify(ownJsonCopy([orgId, workspaceId]))),
    key: sha256Hex(JSON.stringify(ownJsonCopy([orgId, workspaceId, id]))),
  };
}

function checkedId(value: unknown): string {
  if (!nonblank(value) || value.length > MAX_ID) throw new TypeError("A team id must be a nonblank string of at most 120 characters.");
  return value;
}

function checkedDefinition(input: NamedTeamDefinition): NamedTeamDefinition {
  const id = checkedId(ownField(input, "id"));
  const name = ownField(input, "name");
  if (!nonblank(name) || name.length > MAX_ID) throw new TypeError("A team name must be a nonblank string of at most 120 characters.");
  const description = ownField(input, "description");
  if (description !== undefined && (typeof description !== "string" || description.length > MAX_DESCRIPTION)) {
    throw new TypeError("A team description must be a string of at most 2000 characters.");
  }
  const roster = ownField(input, "members");
  if (!Array.isArray(roster) || roster.length < 1 || roster.length > MAX_MEMBERS) {
    throw new TypeError("A team needs 1 to 64 members.");
  }
  const seen = new Set<string>();
  const members: SocietyCandidate[] = roster.map((member: unknown) => {
    const memberId = ownField(member, "id"), memberName = ownField(member, "name"), capabilities = ownField(member, "capabilities");
    if (!nonblank(memberId) || typeof memberName !== "string" || typeof capabilities !== "string") {
      throw new TypeError("Every team member needs a nonblank id, a name and capabilities.");
    }
    if (seen.has(memberId)) throw new TypeError("Team member ids must be unique.");
    seen.add(memberId);
    return { id: memberId, name: memberName, capabilities };
  });
  const metadata = ownField(input, "metadata");
  if (metadata !== undefined && (typeof metadata !== "object" || metadata === null || Array.isArray(metadata))) {
    throw new TypeError("Team metadata must be a JSON object.");
  }
  return {
    id, name, members,
    ...(description !== undefined ? { description } : {}),
    ...(metadata !== undefined ? { metadata: plain(ownJsonCopy(metadata as JsonObject)) } : {}),
  };
}

/** A copy with ordinary prototypes, so a record never shares state with the store. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function checkedExpected(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new TypeError("expectedRevision must be a positive integer.");
  return value;
}

function checkedLimit(value: unknown): number {
  if (value === undefined) return 50;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100) throw new RangeError(LIMIT_ERROR);
  return value;
}

function latest(entry: Entry): NamedTeamRecord {
  return entry.revisions[entry.revisions.length - 1]!;
}

type Entries = Map<string, Entry>;

/** The entry for a key when the team exists; a deleted team's entry reads as absent. */
function liveEntry(entries: Entries, key: string): Entry | undefined {
  const entry = entries.get(key);
  return entry === undefined || entry.revisions.length === 0 ? undefined : entry;
}

function createIn(entries: Entries, scope: NamedTeamScope, input: NamedTeamDefinition): NamedTeamRecord {
  const definition = checkedDefinition(input);
  const { partition, key } = keys(scope, definition.id);
  if (liveEntry(entries, key) !== undefined) throw new NamedTeamConflictError();
  const deleted = entries.get(key);
  const last = deleted === undefined ? undefined : ownField(deleted, "lastRevision");
  const now = nowIso();
  const record: NamedTeamRecord = { ...definition, revision: (typeof last === "number" ? last : 0) + 1, createdAt: now, updatedAt: now };
  entries.set(key, { key, partition, revisions: [record] });
  return plain(record);
}

function updateIn(entries: Entries, scope: NamedTeamScope, id: string, input: NamedTeamDefinition, options: { readonly expectedRevision: number }): NamedTeamRecord {
  const expected = checkedExpected(ownField(options, "expectedRevision"));
  const definition = checkedDefinition(input);
  if (definition.id !== id) throw new TypeError("The definition id must equal the team id.");
  const entry = liveEntry(entries, keys(scope, id).key);
  if (entry === undefined) throw new NamedTeamNotFoundError();
  const current = latest(entry);
  if (current.revision !== expected) throw new NamedTeamRevisionConflictError(expected, current.revision);
  const record: NamedTeamRecord = { ...definition, revision: current.revision + 1, createdAt: current.createdAt, updatedAt: nowIso() };
  entry.revisions.push(record);
  return plain(record);
}

function deleteIn(entries: Entries, scope: NamedTeamScope, id: string, options: { readonly expectedRevision?: number } | undefined): void {
  const expectedField = options === undefined ? undefined : ownField(options, "expectedRevision");
  const expected = expectedField === undefined ? undefined : checkedExpected(expectedField);
  const { key } = keys(scope, id);
  const entry = liveEntry(entries, key);
  if (entry === undefined) throw new NamedTeamNotFoundError();
  const current = latest(entry);
  if (expected !== undefined && current.revision !== expected) throw new NamedTeamRevisionConflictError(expected, current.revision);
  entries.set(key, { key, partition: entry.partition, revisions: [], lastRevision: current.revision });
}

function getIn(entries: Entries, scope: NamedTeamScope, id: string, options: { readonly revision?: number } | undefined): NamedTeamRecord | undefined {
  const entry = liveEntry(entries, keys(scope, id).key);
  if (entry === undefined) return undefined;
  const revision = options === undefined ? undefined : ownField(options, "revision");
  if (revision === undefined) return plain(latest(entry));
  const found = entry.revisions.find((record) => record.revision === revision);
  return found === undefined ? undefined : plain(found);
}

function listIn(entries: Entries, scope: NamedTeamScope, options: { readonly limit?: number; readonly after?: string } | undefined): NamedTeamRecord[] {
  const { partition } = keys(scope, "");
  const limit = checkedLimit(options === undefined ? undefined : ownField(options, "limit"));
  const after = options === undefined ? undefined : ownField(options, "after");
  if (after !== undefined && typeof after !== "string") throw new TypeError("after must be a string.");
  return [...entries.values()]
    .filter((entry) => entry.partition === partition && entry.revisions.length > 0)
    .map(latest)
    .filter((record) => after === undefined || after < record.id)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit)
    .map((record) => plain(record));
}

function revisionsIn(entries: Entries, scope: NamedTeamScope, id: string): NamedTeamRecord[] {
  const entry = liveEntry(entries, keys(scope, id).key);
  return entry === undefined ? [] : plain(entry.revisions);
}

/** A store in process memory; records are copied in and out. */
export class InMemoryNamedTeamStore implements NamedTeamStore {
  private readonly entries: Entries = new Map();

  async create(scope: NamedTeamScope, definition: NamedTeamDefinition): Promise<NamedTeamRecord> {
    return createIn(this.entries, scope, definition);
  }
  async get(scope: NamedTeamScope, id: string, options?: { readonly revision?: number }): Promise<NamedTeamRecord | undefined> {
    return getIn(this.entries, scope, id, options);
  }
  async update(scope: NamedTeamScope, id: string, definition: NamedTeamDefinition, options: { readonly expectedRevision: number }): Promise<NamedTeamRecord> {
    return updateIn(this.entries, scope, id, definition, options);
  }
  async delete(scope: NamedTeamScope, id: string, options?: { readonly expectedRevision?: number }): Promise<void> {
    deleteIn(this.entries, scope, id, options);
  }
  async list(scope: NamedTeamScope, options?: { readonly limit?: number; readonly after?: string }): Promise<NamedTeamRecord[]> {
    return listIn(this.entries, scope, options);
  }
  async revisions(scope: NamedTeamScope, id: string): Promise<NamedTeamRecord[]> {
    return revisionsIn(this.entries, scope, id);
  }
}

const SHAPE_ERROR = "The named team store file has an unexpected shape.";

function isEntry(value: unknown): value is Entry {
  if (typeof value !== "object" || value === null) return false;
  const key = ownField(value, "key"), partition = ownField(value, "partition"), revisions = ownField(value, "revisions");
  const lastRevision = ownField(value, "lastRevision");
  if (typeof key !== "string" || typeof partition !== "string" || !Array.isArray(revisions)) return false;
  if (revisions.length === 0) return typeof lastRevision === "number" && Number.isInteger(lastRevision) && lastRevision >= 1;
  return lastRevision === undefined
    && revisions.every((record: unknown) => typeof record === "object" && record !== null && Number.isInteger(ownField(record, "revision")));
}

/**
 * A store kept in one JSON file. Writes take a cross-process file lock and merge into a fresh read, and every
 * read re-loads the file. Stores that share a file must run on one host. A missing file reads as empty.
 */
export class FileNamedTeamStore implements NamedTeamStore {
  /** @param filePath the store file; its directory is created on the first write. */
  constructor(private readonly filePath: string) {}

  async create(scope: NamedTeamScope, definition: NamedTeamDefinition): Promise<NamedTeamRecord> {
    return this.write((entries) => createIn(entries, scope, definition));
  }
  async get(scope: NamedTeamScope, id: string, options?: { readonly revision?: number }): Promise<NamedTeamRecord | undefined> {
    return getIn(await this.read(), scope, id, options);
  }
  async update(scope: NamedTeamScope, id: string, definition: NamedTeamDefinition, options: { readonly expectedRevision: number }): Promise<NamedTeamRecord> {
    return this.write((entries) => updateIn(entries, scope, id, definition, options));
  }
  async delete(scope: NamedTeamScope, id: string, options?: { readonly expectedRevision?: number }): Promise<void> {
    await this.write((entries) => deleteIn(entries, scope, id, options));
  }
  async list(scope: NamedTeamScope, options?: { readonly limit?: number; readonly after?: string }): Promise<NamedTeamRecord[]> {
    return listIn(await this.read(), scope, options);
  }
  async revisions(scope: NamedTeamScope, id: string): Promise<NamedTeamRecord[]> {
    return revisionsIn(await this.read(), scope, id);
  }

  /** Lock, re-read, apply, and flush only when the operation succeeds. */
  private write<T>(operation: (entries: Entries) => T): Promise<T> {
    return withFileStoreLock(this.filePath, "named team store", async () => {
      const entries = await this.read();
      const result = operation(entries);
      await this.flush(entries);
      return result;
    });
  }

  private async read(): Promise<Entries> {
    let text: string;
    try {
      text = await readStoreText(this.filePath, "named-teams");
    } catch (error) {
      if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    const raw = JSON.parse(text) as unknown;
    const teams = typeof raw === "object" && raw !== null ? (raw as { version?: unknown; teams?: unknown }) : undefined;
    if (teams === undefined || teams.version !== 1 || !Array.isArray(teams.teams) || !teams.teams.every(isEntry)) {
      throw new Error(SHAPE_ERROR);
    }
    return new Map((teams.teams as Entry[]).map((entry) => [entry.key, entry]));
  }

  private async flush(entries: Entries): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const teams = [...entries.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const text = encodeStoreText(`${JSON.stringify({ version: 1, teams }, null, 2)}\n`, { label: "named-teams", file: this.filePath });
    await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
  }
}

/**
 * A `loadTeam` for `runNamedTeam` that reads one team from a store: the latest revision, or the pinned
 * `revision`. The snapshot's `revision` is the stored number as a string, so `teamRevision` names what ran.
 * A run keeps the roster it loaded, so a later update does not change a run that is waiting.
 */
export function namedTeamLoader(store: NamedTeamStore, scope: NamedTeamScope, revision?: number): NamedTeamRunOptions["loadTeam"] {
  return async (teamId, input) => {
    input.signal?.throwIfAborted();
    const record = await store.get(scope, teamId, revision === undefined ? {} : { revision });
    if (record === undefined) return undefined;
    return {
      id: record.id, name: record.name, revision: String(record.revision), members: record.members,
      ...(record.description !== undefined ? { description: record.description } : {}),
      ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
    };
  };
}
