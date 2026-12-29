/**
 * Agent memory in TrajectDB files on one machine: the records and their vectors in one encrypted folder,
 * `<name>.tedge/`, with nothing to install and no server.
 *
 * `trajectdb/file.ts` keeps the rows: it holds them in memory, seals them, and lets several processes share the folder.
 * Ranking stays here, as in every store: `search` hands the records to the function that ranks for all of them.
 *
 * ROWS. A record has one row, `["record", id]`, with `[position, record]`. The position is the order in which the records
 * came; it is given while no other process saves, so no two records get the same one, and a record that is replaced
 * keeps its own. A vector has the row `["vector", id, embedder]`, with a hash of the text that was embedded and the
 * vector's numbers as they were, in 8 bytes each. A vector whose hash is not that of the record's text now is not used:
 * so a record that was replaced, here or by another process, is never found by its earlier text. When the text of a record
 * is replaced, its vectors are too, by an empty row.
 */
import { createHash } from "node:crypto";
import { embedTextsBatched, type MemoryEmbedder, memoryRecordEmbeddingText } from "../embedding.js";
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";
import { ownField } from "../internal/own-fields.js";
import { resolveStoreEmbedder } from "../memory-embedding-default.js";
import {
  createMemoryGraphRecall,
  type MemoryGraphRecall,
  resolveMemoryGraphSearchOptions,
} from "../memory-graph-recall.js";
import { resolveStoreLexicalRecall } from "../memory-lexical-default.js";
import {
  type MemoryLexicalRecall,
  resolveMemoryLexicalSearchOptions,
} from "../memory-lexical-recall.js";
import type { MemorySelector } from "../memory-selection.js";
import { resolveStoreSelector } from "../memory-selection-default.js";
import {
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource,
  resolveMemoryVectorSearchOptions,
} from "../memory-vector-capability.js";
import {
  admittedMemoryRecords,
  createMemoryRecord,
  type MemoryConnectorDescriptor,
  type MemoryDeleteOptions,
  MemoryGistCache,
  type MemoryListOptions,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryStoreMutationOptions,
  type MemoryTenancy,
  memoryAdministratorRecord,
  memoryCallerList,
  memoryCallerMayDeleteId,
  memoryCallerQuery,
  memoryCallerRecord,
  memoryCallId,
  memoryOperationActor,
  memoryVectorSearchRequest,
  resolveMemoryRetrievalPlan,
  resolveMemoryTenancy,
  searchAdmittedMemory,
} from "../stores/memory.js";
import type { FileMemoryEncryptionKeySource } from "../stores/memory-file-encryption.js";
import {
  MemoryRecallPoolIndex,
  type MemoryRecallPoolStats,
  resolveMemoryRecallCandidateLimit,
} from "../stores/recall-pool.js";
import { type SavedRows, TrajectDbFile } from "../trajectdb/file.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/** Shared recall options plus the key that the folder is encrypted with. */
export interface TrajectDbStoreOptions extends MemoryStoreEmbeddingOptions {
  /**
   * Where the encryption key comes from: `{ key }` or `{ keyFile }`. When omitted, it is the `OMEGA_MEMORY_FILE_KEY`
   * environment variable, or else a key file beside the folder (`<name>.tedge.key`, mode 0600), made at the first save.
   * The folder is always encrypted, with AES-256-GCM. Without the key nobody can read the memory: keep a copy of it.
   */
  readonly encryption?: FileMemoryEncryptionKeySource;
}

interface SearchSelection {
  readonly selector?: MemorySelector;
  readonly pickLimit?: number;
}

/** Record and vector store in one encrypted folder of TrajectDB files, for one machine, with all four recall legs. */
export class TrajectDbMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "trajectdb";
  readonly perSearchSelector = true as const;

  private readonly embedder: MemoryEmbedder | undefined;
  private readonly graphRecall: MemoryGraphRecall | undefined;
  private readonly lexicalRecall: MemoryLexicalRecall | undefined;
  private readonly selector: MemorySelector | undefined;
  private readonly selectionOff: boolean;
  private readonly gistCache = new MemoryGistCache();
  private readonly recallPool = new MemoryRecallPoolIndex();
  private readonly recallCandidateLimit: number;
  private lastPool: MemoryRecallPoolStats | undefined;
  /** The records as the last look found them, by row: one whose row did not change is not read again. */
  private held = new Map<string, HeldRecord>();
  /** Whether that look found files that a delete could not remove, or that somebody left. */
  private hasRemains = false;

  private constructor(
    private readonly file: TrajectDbFile,
    private readonly options: TrajectDbStoreOptions,
    readonly tenancy: MemoryTenancy = resolveMemoryTenancy(ownField(options, "tenancy")),
  ) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.recallCandidateLimit = resolveMemoryRecallCandidateLimit(options);
    this.embedder = resolveStoreEmbedder(options.embedder);
    if (options.graph !== undefined && options.graph !== false)
      this.graphRecall = createMemoryGraphRecall(options.graph === true ? {} : options.graph);
    this.lexicalRecall = resolveStoreLexicalRecall(options.lexical);
    this.selector = resolveStoreSelector(options.selector);
    this.selectionOff = options.selector === null;
  }

  /** Open the memory in the folder `folderPath`, for example `./support.tedge`. The first save makes the folder. */
  static async open(
    folderPath: string,
    options: TrajectDbStoreOptions = {},
  ): Promise<TrajectDbMemoryStore> {
    const tenancy = resolveMemoryTenancy(ownField(options, "tenancy")); // checked before the folder is read
    const encryption = ownField(options, "encryption");
    if ((encryption as unknown) === false)
      throw new TypeError(
        "A TrajectDB memory is always encrypted. Leave `encryption` out, or give it a `key` or a `keyFile`.",
      );
    if (typeof folderPath !== "string" || folderPath === "")
      throw new TypeError(`A TrajectDB memory needs a path. ${PATH}`);
    if (folderPath === ":memory:") throw new TypeError(NOT_KEPT);
    const file = await TrajectDbFile.open(folderPath, encryption).catch((cause) => {
      if ((cause as NodeJS.ErrnoException).code !== "ENOTDIR") throw cause;
      throw new Error(
        `A TrajectDB memory is a folder, and there is a file at this path. It was not changed. ${PATH}`,
        { cause },
      );
    });
    return new TrajectDbMemoryStore(file, options, tenancy);
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & {
    readonly retrievalMode: "exact";
  } {
    return {
      retrievalMode: "exact",
      capabilities: {
        backend: "vector",
        keywordSearch: true,
        vectorSearch: true,
        entityLinking: this.graphRecall !== undefined,
        relationGraph: this.graphRecall !== undefined,
        sharedBlocks: false,
        operationLog: false,
        versionedSnapshots: false,
        restorableSnapshots: false,
        transactions: false,
      },
    };
  }

  /** How many records the last search admitted and how many it scored (equal unless the candidate bound applied). */
  lastRecallPool(): MemoryRecallPoolStats | undefined {
    return this.lastPool;
  }

  async put(
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    opts?: MemoryStoreMutationOptions,
  ): Promise<MemoryRecord> {
    memoryOperationActor(opts == null ? undefined : ownField(opts, "actor"), "put");
    return this.putExact(
      createMemoryRecord(memoryCallerRecord(record, this.tenancy), this.options),
    );
  }

  /** Save a record exactly as given. It replaces the one with the same id, and takes its position; a vector of an earlier text goes. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> {
    const record = memoryAdministratorRecord(given, "putExact", this.options);
    const row = recordRow(record.id);
    await this.file.put((saved) => {
      const before = saved.get(row);
      const position = before === undefined ? lastPosition(saved) + 1 : positionIn(before);
      const after = JSON.stringify([position, record]);
      if (after === before) return [];
      const earlier = before === undefined ? [] : vectorsOfEarlierText(saved, record);
      return [[row, after], ...earlier.map((vector): [string, string] => [vector, NO_VECTOR])];
    });
    return record;
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    const load = async () =>
      (await this.loadAll()).filter((record) => scope === undefined || record.scope === scope);
    return memoryCallerList(options, load, this.tenancy, scope);
  }

  /** Remove a record and its vectors. When this returns, no file of the folder has them any more. */
  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    return (await this.deleteMany([id], opts)).length > 0;
  }

  /**
   * Remove several records and their vectors in one step, and say which of them were there. A deletion writes the whole
   * memory anew, and this does it once: it takes as long as the deletion of one record. All of them are gone, or none.
   */
  async deleteMany(ids: readonly string[], opts?: MemoryDeleteOptions): Promise<string[]> {
    const may = new Set<string>();
    let all: Promise<MemoryRecord[]> | undefined;
    for (const id of ids)
      if (await memoryCallerMayDeleteId(id, opts, () => (all ??= this.loadAll()), this.tenancy))
        may.add(id);
    if (may.size > 0) await this.file.refresh(); // the gate reads nothing for an administrator
    const of = (saved: SavedRows) => [...may].filter((id) => saved.has(recordRow(id)));
    let there = of(this.file.rows);
    // An earlier delete can have failed to remove a file, and that file still has the text.
    if (there.length === 0 && !(may.size > 0 ? this.file.hasRemains() : this.hasRemains)) return [];
    await this.file.erase((saved) => {
      there = of(saved); // another program can have deleted some of them meanwhile
      return may.size > 0 ? rowsOf(saved, may) : [];
    });
    for (const id of may) {
      this.held.delete(recordRow(id));
      this.recallPool.remove(id);
    }
    return there;
  }

  /** This store keeps no log of its operations, so no text is left in one: 0. {@link delete} has removed it from the files. */
  async redactMemoryOperations(memoryId: string): Promise<number> {
    memoryCallId(memoryId, "redactMemoryOperations", "memoryId");
    return 0;
  }

  async search(given: MemoryQuery, selection?: SearchSelection): Promise<MemorySearchResult[]> {
    const query = memoryCallerQuery(given, this.tenancy); // multi-tenant: checked before anything is read
    const every = await this.loadAll();
    const everyAdmitted = admittedMemoryRecords(every, query);
    const byId = new Map(every.map((record) => [record.id, record]));
    const limit = this.recallCandidateLimit;
    const pooled = this.recallPool.pool(everyAdmitted, query.text, limit, byId);
    const [records, admitted] = [pooled ?? every, pooled ?? everyAdmitted];
    this.lastPool = { admitted: everyAdmitted.length, scored: admitted.length };
    const plan = resolveMemoryRetrievalPlan(query);
    const weight = this.options.embeddingWeight;
    return searchAdmittedMemory(records, admitted, query, {
      embedding: await resolveMemoryVectorSearchOptions(this, query, admitted, weight),
      graph: await resolveMemoryGraphSearchOptions(this.graphRecall, query, records, admitted, {
        ...(plan?.graphDepth !== undefined ? { depth: plan.graphDepth } : {}),
        ...(plan?.graphWeight !== undefined ? { weight: plan.graphWeight } : {}),
      }),
      lexical: resolveMemoryLexicalSearchOptions(this.lexicalRecall, query, records, admitted),
      embedder: this.embedder,
      gistCache: this.gistCache,
      selector: this.selectionOff ? undefined : this.selector,
      selection: this.selectionOff ? undefined : selection,
      reload: () => this.loadAll(),
    });
  }

  /**
   * Embed and save the vector of every record that has none for its text in this embedder's space. Says how many. They are
   * saved in parts, so when the memory gets full, or the embedder fails, those that were saved before stay.
   */
  async indexVectors(): Promise<number> {
    const { embedder } = this;
    if (embedder === undefined) return 0;
    const missing = (await this.loadAll()).filter(({ id }) => this.savedVector(id) === undefined);
    let saved = 0;
    for (let from = 0; from < missing.length; from += INDEX_PART)
      saved += await this.indexPart(embedder, missing.slice(from, from + INDEX_PART));
    return saved;
  }

  private async indexPart(embedder: MemoryEmbedder, records: MemoryRecord[]): Promise<number> {
    const texts = records.map(memoryRecordEmbeddingText);
    const embedded = await embedTextsBatched(embedder, texts, "document");
    const vectors = records.flatMap((record, i) => {
      const result = embedded[i];
      // An embedder that failed can answer with a stand-in, marked as degraded. It is not saved.
      if (result === undefined || result.degraded === true) return [];
      const hash = hashOf(texts[i] as string);
      const content = JSON.stringify([hash, numbersToText(result.vector)]);
      return [{ of: recordRow(record.id), hash, row: this.vectorRow(record.id), content }];
    });
    // Not for a record that was deleted or got a new text meanwhile: its vector would tell what it was about.
    let count = 0;
    await this.file.put((saved) => {
      const current = vectors.filter(({ of, hash }) => {
        const now = saved.get(of);
        return now !== undefined && textHashOf(heldRecord(now).record) === hash;
      });
      count = current.length;
      return current.map(({ row, content }) => [row, content]);
    });
    return count;
  }

  /** The saved vectors of the records asked for. Undefined without an embedder: the caller then goes on without them. */
  async vectorSearch(
    given: MemoryVectorSearchRequest,
  ): Promise<MemoryVectorSearchResponse | undefined> {
    const request = memoryVectorSearchRequest(given);
    const { embedder } = this;
    if (embedder === undefined || request.recordIds.length === 0) return undefined;
    const queryEmbedding =
      (await embedTextsBatched(embedder, [request.text], "query"))[0]?.vector ?? [];
    if (queryEmbedding.length === 0) return undefined;
    await this.loadAll();
    const matches = request.recordIds.flatMap((id) => {
      const vector = this.savedVector(id);
      return vector === undefined ? [] : [{ id, vector: textToNumbers(vector) }];
    });
    return {
      queryEmbedding,
      matches,
      ...(embedder.id !== undefined ? { embedderId: embedder.id } : {}),
    };
  }

  /** Let the memory go. Everything is on disk already. */
  close(): Promise<void> {
    return this.file.close();
  }

  /** Every record, in the order in which they came. */
  private async loadAll(): Promise<MemoryRecord[]> {
    await this.file.refresh();
    const held = new Map<string, HeldRecord>();
    for (const [row, content] of this.file.rows) {
      if (!isRecordRow(row)) continue;
      const known = this.held.get(row);
      held.set(row, known?.content === content ? known : heldRecord(content));
    }
    this.held = held;
    this.hasRemains = this.file.hasRemains();
    return [...held.values()].sort((a, b) => a.position - b.position).map(({ record }) => record);
  }

  private vectorRow(id: string): string {
    return JSON.stringify(["vector", id, this.embedder?.id ?? "unknown"]);
  }

  /** The numbers of a held record's vector as text, when one is saved that was made of the text it has now. */
  private savedVector(id: string): string | undefined {
    const held = this.held.get(recordRow(id));
    const row = this.file.rows.get(this.vectorRow(id));
    if (held === undefined || row === undefined) return undefined;
    held.hash ??= textHashOf(held.record);
    const [of, vector] = JSON.parse(row) as [string, string];
    return of === held.hash ? vector : undefined;
  }
}

/** So many texts fit in one request of the usual embedders, and their vectors in one change file, also with 3,072 numbers. */
const INDEX_PART = 60;

const PATH = "Give the memory a folder of its own, for example ./support.tedge.";
const NOT_KEPT =
  "A TrajectDB memory is always kept in a folder. Use InMemoryMemoryStore for one that is not kept.";

interface HeldRecord {
  readonly content: string;
  readonly position: number;
  readonly record: MemoryRecord;
  /** Of the text that is embedded; made when it is asked for. */
  hash?: string;
}

function heldRecord(content: string): HeldRecord {
  const [position, record] = JSON.parse(content) as [number, MemoryRecord];
  return { content, position, record };
}

const recordRow = (id: string): string => JSON.stringify(["record", id]);
const isRecordRow = (row: string): boolean => row.startsWith('["record",');
/** The position is the first thing in the row, so the record behind it is not read. */
const positionIn = (content: string): number => Number.parseInt(content.slice(1), 10);

function lastPosition(saved: SavedRows): number {
  let last = 0;
  for (const [row, content] of saved)
    if (isRecordRow(row)) last = Math.max(last, positionIn(content));
  return last;
}

/** The rows to remove with these records: their own, their vectors, and any vector whose record is not there, as after damage. */
function rowsOf(saved: SavedRows, ids: ReadonlySet<string>): string[] {
  const own = new Set([...ids].map(recordRow));
  return [...saved.keys()].filter((row) => {
    if (!row.startsWith('["vector",')) return own.has(row);
    const [, of] = JSON.parse(row) as [string, string];
    return ids.has(of) || !saved.has(recordRow(of));
  });
}

/** In place of a vector whose text is gone: a row can be replaced, but only a deletion removes one. */
const NO_VECTOR = "[]";

/** The rows of the record's vectors, of any embedder, that were made of another text than it has now. */
function vectorsOfEarlierText(saved: SavedRows, record: MemoryRecord): string[] {
  const start = `${JSON.stringify(["vector", record.id]).slice(0, -1)},`;
  const rows = [...saved.keys()].filter((row) => row.startsWith(start));
  const hash = textHashOf(record);
  return rows.filter((row) => (JSON.parse(saved.get(row) as string) as [string?])[0] !== hash);
}

const hashOf = (text: string): string => createHash("sha256").update(text).digest("base64");
const textHashOf = (record: MemoryRecord): string => hashOf(memoryRecordEmbeddingText(record));

function numbersToText(numbers: readonly number[]): string {
  const bytes = Buffer.alloc(numbers.length * 8);
  numbers.forEach((number, i) => bytes.writeDoubleLE(number, i * 8));
  return bytes.toString("base64");
}

function textToNumbers(text: string): number[] {
  const bytes = Buffer.from(text, "base64");
  return Array.from({ length: bytes.length / 8 }, (_, i) => bytes.readDoubleLE(i * 8));
}
