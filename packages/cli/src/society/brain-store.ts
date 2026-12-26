/**
 * Phase D / D2 — the store-backed SHARED BRAIN (binds the real core stores to the `SocietyBrain` facade).
 *
 * This is the ONLY file that imports the core memory stores; everything else depends on the `SocietyBrain` seam
 * (brain.ts). It opens, against the resolved brain dir (brain-dir.ts):
 *   - insights   — file-backed `BrainMemoryBackend` (fuzzy ACT-R recall) at `insights-brain.json`  [read + WRITE]
 *   - verified   — `FileVerifiedTreeMemory` at `verified-tree.json`        (ground truth)            [recall + dormant write]
 *   - decomp     — `FileVerifiedTreeMemory` at `decompositions-tree.json`  (working splits)          [recall + dormant write]
 *   - tools      — `FileForgedToolStore`   at `forged-org-tools.json`      (forged capabilities)     [recall only]
 * (filenames mirror the fleet's brain, so a chat pointed at the fleet brain recalls real fleet learnings.)
 *
 * CONCURRENCY: every entry point — recall INCLUDED (recall mutates: `recallVerified` bumps a hits counter, the
 * insight write is read-modify-write) — runs inside `withFileStoreLock` keyed on the store's file path, so N
 * societies across terminals can't corrupt the brain. Recall is fail-soft: a half-written/corrupt file degrades
 * to empty, never a broken turn.
 *
 * CONTRIBUTE GATE (the safety-critical decision): self-assessed chat outcomes may only land as `insight` soft
 * priors; `saveVerified` ground truth is reserved for `executionVerified` results (a tool/test actually passed).
 */
import { constants, lstatSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import {
  BrainMemoryBackend,
  FileForgedToolStore,
  FileVerifiedTreeMemory,
  cosineSimilarity,
  goalKeyOf,
  inputHashOf,
  isEmbeddingSendRefusal,
  lexicalFallbackEmbed,
  withFileStoreLock,
  writeFileAtomicSync,
  type BatchMemoryEmbedder,
  type BrainMemoryState,
  type BrainSimilarityPort,
} from "@omega/core";
import { resolveBrainDir, type ResolveBrainDirOptions } from "./brain-dir.js";
import { assertHeldSecretAdmission, isHeldSecretAdmissionRefused } from "../connect/known-secret-values.js";
import { resolveDefaultEmbedder } from "../model-resolver.js";
import {
  EMPTY_BRAIN_RECALL,
  type BrainContribution,
  type BrainRecall,
  type BrainRecallQuery,
  type BrainWriteResult,
  type SocietyBrain,
  createNullBrain,
} from "./brain.js";
import path from "node:path";

const DEFAULT_RECALL_LIMIT = 5;

/** Reads `file` itself as UTF-8: a symlink in its place, or anything but a regular file, is refused. */
async function readOwnFile(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not a regular file");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * {@link readOwnFile} before an erase. Windows has no O_NOFOLLOW, so a link is looked for by name there: the new file would
 * take the link's place, and what the link leads to would keep the entry that is reported as erased.
 */
async function readToErase(file: string): Promise<string> {
  if (constants.O_NOFOLLOW === undefined && isSymlink(file)) {
    throw Object.assign(new Error("a symbolic link"), { code: "ELOOP" });
  }
  return await readOwnFile(file);
}

function isSymlink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Run an async op, returning `fallback` if it throws (recall must never break a turn). */
async function softAsync<T>(op: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await op();
  } catch {
    return fallback;
  }
}

type RecallRelease = <T>(release: () => T) => T | undefined;

/**
 * The authoritative terminal latch has exactly two epochs: admitted (0), refused (1).
 * Its only transition advances the epoch; it never resets. Read it directly, not a
 * cached refusal observed by one phase, so a trip in ANY awaited dependency fences
 * every recall admitted before it. No await may separate this check from release
 * or effect initiation; callbacks must perform their guarded action synchronously.
 */
function recallReleaseFence(): { guardedRelease: RecallRelease; beforeSend: () => void } {
  const admissionEpoch = isHeldSecretAdmissionRefused() ? 1 : 0;
  // The same admission epoch guards logical effects, public release, AND physical
  // embedding sends. This must throw synchronously, not return a rejected promise.
  function beforeSend(): void {
    assertHeldSecretAdmission(); // Keep the nominal NT03 refusal and fail-soft path.
    const currentEpoch = isHeldSecretAdmissionRefused() ? 1 : 0;
    if (currentEpoch !== admissionEpoch) throw new Error("Brain recall admission changed");
  }
  return {
    beforeSend,
    guardedRelease<T>(release: () => T): T | undefined {
      try {
        beforeSend();
        return release();
      } catch {
        return undefined;
      }
    },
  };
}

/** Tokenize a goal into sparse tags for associative recall (entities the insight co-occurred with). */
function keywords(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/g)
        .filter((w) => w.length > 2)
    )
  ).slice(0, 12);
}

function outputToText(output: unknown): string {
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

/**
 * Open the store-backed shared brain at `dir`. `shared` is informational (the HUD/telemetry distinguishes the
 * machine brain from a solo one). Stores are constructed per-op inside the lock so each op sees the latest
 * on-disk state (correct cross-process semantics).
 */
export function createFileBrain(dir: string, shared: boolean, embedder?: BatchMemoryEmbedder): SocietyBrain {
  const insightsPath = path.join(dir, "insights-brain.json");
  const verifiedPath = path.join(dir, "verified-tree.json");
  const decompPath = path.join(dir, "decompositions-tree.json");
  const forgedPath = path.join(dir, "forged-org-tools.json");

  // `similarity` overrides the default lexical Jaccard partial-match. When provided (the semantic-recall path),
  // insight recall scores by MEANING (cosine) rather than token overlap.
  async function loadInsightsBackend(similarity?: BrainSimilarityPort): Promise<BrainMemoryBackend> {
    const backend = new BrainMemoryBackend(similarity !== undefined ? { similarity } : {});
    const raw = await softAsync(async () => await readOwnFile(insightsPath), "");
    if (raw.length > 0) {
      try {
        backend.importState(JSON.parse(raw) as BrainMemoryState);
      } catch {
        // corrupt/half-written snapshot → start from empty rather than crash the turn.
      }
    }
    return backend;
  }

  /**
   * Build a SYNCHRONOUS similarity port from the (async) embedder over a PRE-WARMED cache: the query + all stored
   * insight texts are embedded in ONE batch before scoring, then the port serves cosine from that cache (lexical
   * fallback at the embedder's dimension on a cache miss). This is how a network embedder satisfies the brain's
   * sync `BrainSimilarityPort` contract without a per-comparison await. Fail-soft end-to-end: a failed embed
   * degrades each vector to the lexical fallback. Admission refusal instead aborts the phase without fallback.
   */
  async function prewarmedSemanticPort(
    queryText: string,
    itemTexts: readonly string[],
    guardedRelease: RecallRelease,
    beforeSend: () => void
  ): Promise<BrainSimilarityPort | undefined> {
    if (embedder === undefined) return undefined;
    const dims = embedder.dimensions;
    const cache = new Map<string, number[]>();
    // The scorer passes `content + " " + tags` as `itemText`, so we MUST pre-embed exactly those strings (a bare-
    // content prewarm would cache-miss and silently fall back to lexical for every item — the wiring-correct,
    // result-wrong trap). `itemTexts` is therefore the scorer's haystack, not the raw content.
    const texts = [queryText, ...itemTexts];
    let vectors: number[][] | undefined;
    try {
      // Call core directly: @omega/memory's batching helper drops the third argument.
      // Each transport invokes this gate after auth/signing awaits, before EVERY send.
      vectors = await guardedRelease(() => embedder.embedBatch(texts, undefined, { beforeSend }));
    } catch (error) {
      // Restore the nominal NT03 refusal for the outer fail-soft recall phase; a
      // refused send must never become lexical vectors or a degraded semantic hit.
      if (isEmbeddingSendRefusal(error)) throw error.cause;
      vectors = [];
    }
    if (vectors === undefined) return undefined; // Logical dispatch was refused.
    beforeSend(); // Cache hits/provider failures also remain provisional after the await.
    texts.forEach((t, i) => {
      cache.set(t, vectors[i] ?? lexicalFallbackEmbed(t, dims));
    });
    const vec = (t: string): number[] => cache.get(t) ?? lexicalFallbackEmbed(t, dims);
    return {
      id: `${embedder.id ?? "vertex-embedder"}.prewarmed`,
      similarity(query: string, itemText: string): number {
        const sim = cosineSimilarity(vec(query), vec(itemText));
        return sim > 0 ? sim : 0;
      },
    };
  }

  return {
    dir,
    shared,

    async recall(query: BrainRecallQuery): Promise<BrainRecall> {
      const { guardedRelease, beforeSend } = recallReleaseFence();
      const text = query.text;
      const k = query.limit ?? DEFAULT_RECALL_LIMIT;
      if (text.trim().length === 0) {
        return EMPTY_BRAIN_RECALL;
      }

      const insights = await softAsync(
        () =>
          withFileStoreLock(insightsPath, "society brain insights", async () => {
            // First load with the lexical default to enumerate stored insight texts, then (if a semantic embedder
            // is configured) pre-warm a cosine port over query + those texts and re-score by MEANING.
            const lexical = await loadInsightsBackend();
            let backend = lexical;
            if (embedder !== undefined) {
              // Match the scorer's haystack EXACTLY: relevance is similarity(query, content + " " + [...entry.tags]),
              // where entry.tags is the LOWER-CASED tag set (brain-memory store() lowercases). Reproducing that
              // string verbatim (lowercased tags, original-case content) is what makes the prewarm cache HIT for
              // every real insight — a casing/order mismatch would silently cache-miss → lexical fallback.
              const itemTexts = lexical
                .exportState()
                .entries.map((e) => `${e.record.content} ${e.record.tags.map((t) => t.toLowerCase()).join(" ")}`);
              const port = await prewarmedSemanticPort(text, itemTexts, guardedRelease, beforeSend);
              if (port !== undefined) backend = await loadInsightsBackend(port);
            }
            const hits = await guardedRelease(() => backend.retrieve(text, k));
            return guardedRelease(() => hits?.map((h) => h.content) ?? []) ?? [];
          }),
        [] as string[]
      );

      const verifiedSolutions = await softAsync(
        () =>
          withFileStoreLock(verifiedPath, "society brain verified", async () => {
            const mem = new FileVerifiedTreeMemory(verifiedPath, undefined, await brainRedaction()); // a recall rewrites the file
            const goalKey = goalKeyOf(text), inputHash = inputHashOf(text);
            return guardedRelease(() => {
              // Retain the r3 pre-write gate: the snapshot may predate refusal.
              assertHeldSecretAdmission();
              const rec = mem.recallVerified(goalKey, inputHash);
              return rec && ownField(rec, "sanitized") !== true ? [{ goal: text, artifact: outputToText(rec.output) }] : [];
            }) ?? [];
          }),
        [] as BrainRecall["verifiedSolutions"]
      );

      const decompositions = await softAsync(
        () =>
          withFileStoreLock(decompPath, "society brain decompositions", async () => {
            const mem = new FileVerifiedTreeMemory(decompPath, undefined, await brainRedaction());
            const goalKey = goalKeyOf(text);
            return guardedRelease(() => {
              const rec = mem.recallDecomposition(goalKey);
              return rec ? [{ goal: text, subtasks: [...rec.subgoals] }] : [];
            }) ?? [];
          }),
        [] as BrainRecall["decompositions"]
      );

      const toolNames = await softAsync(
        () =>
          withFileStoreLock(forgedPath, "society brain forged tools", async () => {
            return guardedRelease(() => {
              const store = new FileForgedToolStore(forgedPath);
              return store.load().map((t) => t.name);
            }) ?? [];
          }),
        [] as string[]
      );

      // Phase fallbacks cannot authorize an earlier result. Fence the whole public
      // release AFTER lock cleanup and all later phases, with no further await.
      return guardedRelease(() => ({ insights, verifiedSolutions, decompositions, toolNames })) ?? EMPTY_BRAIN_RECALL;
    },

    async contribute(c: BrainContribution): Promise<BrainWriteResult> {
      const provenance = ownField(c, "provenance"); if (provenance === undefined || !isBrainProvenanceSource(ownField(provenance, "source"))) return { written: false, reason: "refused: the contribution names no known source" }; await mkdir(dir, { recursive: true }).catch(() => {});
      let wroteInsight = false;
      let wroteVerified = false;

      // A write attempt is recorded as SUCCESSFUL only if the lock-protected op actually completed. Swallowing
      // the throw to `false` (not `undefined`) means lock-timeout / disk-full surfaces as written:false with a
      // reason — never a silent {written:true} lie about a lost learning (honesty bug found in the Phase D audit).
      let attempted = false;
      let failed = false;

      // LIVE chat path: a self-assessed learning → a SOFT PRIOR (never certified truth).
      const insight = c.insight?.trim();
      if (insight !== undefined && insight.length > 0) {
        attempted = true;
        const ok = await softAsync(
          () =>
            withFileStoreLock(insightsPath, "society brain insights", async () => {
              const backend = await loadInsightsBackend();
              await backend.store({
                content: insight,
                tags: keywords(c.goal),
                importance: 0.5,
                metadata: {
                  goal: c.goal,
                  verification: c.executionVerified ? "executed" : "self-assessed",
                  source: provenance.source,
                  ...(ownField(provenance, "sessionId") !== undefined ? { sessionId: ownField(provenance, "sessionId")! } : {}), ...(ownField(provenance, "memoryId") !== undefined ? { memoryId: ownField(provenance, "memoryId")! } : {}),
                },
              });
              // Each string is masked, never the serialized text: a rule that ate a quote's escape would corrupt the file.
              const text = stringifyForSaving(backend.exportState(), await valuesToMaskWhenSaving()); assertHeldSecretAdmission();
              // A private temp file renamed into place: a link planted at the brain file is replaced, never written through.
              writeFileAtomicSync(insightsPath, text);
              return true;
            }),
          false
        );
        if (ok) { wroteInsight = true; } else { failed = true; }
      }

      // DORMANT ground-truth path: ONLY when an execution oracle actually passed (text-only chat never sets this).
      if (c.executionVerified) {
        attempted = true;
        const ok = await softAsync(
          () =>
            withFileStoreLock(verifiedPath, "society brain verified", async () => {
              const mem = new FileVerifiedTreeMemory(verifiedPath, undefined, await brainRedaction());
              const entry = {
                goalKey: goalKeyOf(c.goal),
                inputHash: inputHashOf(c.goal),
                output: snapshotForBrain(c.artifact), // masked by the store (redactValues), which marks the record sanitized when it changes
                certificateKind: "execute",
                evidence: provenance.source,
              } as const; assertHeldSecretAdmission(); mem.saveVerified(entry);
              return true;
            }),
          false
        );
        if (ok) {
          wroteVerified = true;
          if (c.decomposition !== undefined && c.decomposition.length > 0) {
            await softAsync(
              () =>
                withFileStoreLock(decompPath, "society brain decompositions", async () => {
                  const mem = new FileVerifiedTreeMemory(decompPath, undefined, await brainRedaction());
                  const goalKey = goalKeyOf(c.goal), decomposition = snapshotForBrain(c.decomposition!); assertHeldSecretAdmission(); mem.saveDecomposition(goalKey, decomposition);
                  return true;
                }),
              false
            );
          }
        } else {
          failed = true;
        }
      }

      if (!attempted) {
        return { written: false, reason: "nothing to contribute (no insight; not execution-verified)" };
      }
      if (!wroteInsight && !wroteVerified) {
        return { written: false, reason: failed ? "write failed (lock contention or disk error) — nothing persisted" : "nothing to contribute" };
      }
      return { written: true };
    },
  };
}

export interface OpenSocietyBrainOptions extends ResolveBrainDirOptions {
  /** Force the null brain (e.g. a flag/config that disables the shared brain). */
  readonly disabled?: boolean;
}

/**
 * Resolve the brain dir (D1) and open the store-backed brain — or the null brain when disabled. This is the one
 * call the chat controller uses; it never throws (a resolution failure degrades to the null brain).
 */
export function openSocietyBrain(args: readonly string[], opts: OpenSocietyBrainOptions = {}): SocietyBrain {
  if (opts.disabled === true) {
    return createNullBrain("brain disabled");
  }
  try {
    const resolved = resolveBrainDir(args, opts);
    // A `--solo` brain lives inside the workspace, which may be a cloned repository: a `.omega` or brain folder
    // that is a link would carry every brain write out of it.
    if (resolved.source === "solo" && [path.dirname(resolved.dir), resolved.dir].some(isSymlink)) {
      return createNullBrain("brain unavailable");
    }
    // SEMANTIC RECALL (opt-in): a real embedder puts a network call in the per-turn hot recall path, so it is
    // gated behind OMEGA_SEMANTIC_RECALL=1 AND a provider's keys (Vertex, Azure, OpenAI…). Absent either, recall stays lexical
    // (byte-identical to before). The embedder is fail-soft, so even when enabled a network blip degrades to
    // lexical rather than breaking a turn.
    const semanticEnabled = (process.env.OMEGA_SEMANTIC_RECALL ?? "").trim() === "1";
    const embedder = semanticEnabled ? resolveDefaultEmbedder({ env: process.env }) : undefined;
    return createFileBrain(resolved.dir, resolved.shared, embedder);
  } catch {
    return createNullBrain("brain unavailable");
  }
}

/**
 * The verified-tree and decomposition files are opened with the held secret values, so core
 * masks each record's content fields (answer, evidence, subgoals) as it reads, saves, recalls and snapshots them,
 * legacy records included, marks a record whose content changed `sanitized`, and never touches its identities or
 * receipts. The brain therefore passes the answer and split as given; masking them here first would hide that a record
 * was sanitized. A held value inside the masking placeholder cannot grow it: the form is canonical.
 */
async function brainRedaction(): Promise<FileVerifiedTreeMemoryOptions> {
  return { redactValues: await valuesToMaskWhenSaving(), contentFields: ["output", "evidence", "code", "answer", "patch"] }; // the CLI can open the fleet's files
}

/** Materialize JSON input before the final admission gate, but leave masking to the store so it records sanitization. */
function snapshotForBrain<T extends string | readonly string[]>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Whether `source` is one of the closed {@link BRAIN_PROVENANCE_SOURCES} (read as given; anything else is refused). */
function isBrainProvenanceSource(source: unknown): boolean {
  return typeof source === "string" && (BRAIN_PROVENANCE_SOURCES as readonly string[]).includes(source);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import type { FileVerifiedTreeMemoryOptions } from "@omega/core";
import { BRAIN_PROVENANCE_SOURCES } from "./brain.js";
import { ownField } from "../own-fields.js";
import { stringifyForSaving, valuesToMaskWhenSaving } from "../saved-text-masking.js";

// ---- the copies of remembered facts, when the facts are deleted (appended, so that no line above moves) ----

/** The label `remember` writes on its copy (chat/memory-tools.ts). */
const REMEMBER_SOURCE: BrainProvenanceSource = "assistant-remember-tool";

const UNCHANGED = "the file could not be read or changed";

/** What an insights file still holds after {@link eraseRememberedCopies}: read again from disk, not taken from the removal. */
export interface RememberedCopiesLeft {
  readonly file: string;
  /** The memories whose copy is still there, or may be when the file cannot be read. */
  readonly memoryIds: readonly string[];
  readonly reason: string;
}

/** Every folder a brain of this project can be in: the one the arguments name, the machine's, and a `--solo` one that is no link. */
export function brainDirsOf(args: readonly string[], opts: ResolveBrainDirOptions = {}): readonly string[] {
  const solo = resolveBrainDir(["--solo"], opts).dir;
  const linked = [path.dirname(solo), solo].some(isSymlink);
  return [...new Set([resolveBrainDir(args, opts).dir, resolveBrainDir([], opts).dir, solo])].filter((dir) => dir !== solo || !linked);
}

/**
 * Takes the copies `remember` made of `facts` out of the insights file in `dir`. A copy is matched by the id of its memory; one
 * saved before copies named it, by its source, its session and its text. Copies of other facts, of other sessions, and notes from
 * other sources stay. Never throws: a copy that stays is in the answer, which is undefined when none does.
 */
export async function eraseRememberedCopies(dir: string, facts: readonly MemoryRecord[]): Promise<RememberedCopiesLeft | undefined> {
  const file = path.join(dir, "insights-brain.json");
  const left = (memoryIds: readonly string[], reason: string) => (memoryIds.length === 0 ? undefined : { file, memoryIds, reason });
  // Only `remember` makes copies: when the file cannot be read, no other memory is said to have one.
  const mayHaveCopy = facts.filter((fact) => factField(fact, "origin") === REMEMBER_SOURCE).map(({ id }) => id);
  if (facts.length === 0 || !isPresent(file)) return undefined;
  try {
    return await withFileStoreLock(file, "society brain insights", async () => {
      const secrets = await valuesToMaskWhenSaving();
      const memoryOf = rememberedMemoryOf(facts, secrets);
      const read = async (): Promise<BrainMemoryState> => {
        const backend = new BrainMemoryBackend();
        backend.importState(JSON.parse(await readToErase(file)) as BrainMemoryState);
        return backend.exportState();
      };
      const copies = (state: BrainMemoryState) => state.entries.flatMap((entry) => { const memoryId = memoryOf(entry); return memoryId === undefined ? [] : [{ id: entry.record.id, memoryId }]; });
      const before = await read();
      const found = copies(before);
      if (found.length === 0) return undefined;
      try {
        const backend = new BrainMemoryBackend();
        backend.importState(before);
        backend.erase(found.map(({ id }) => id));
        const text = stringifyForSaving(backend.exportState(), secrets); assertHeldSecretAdmission();
        writeFileAtomicSync(file, text);
      } catch {
        // The answer comes from the read below.
      }
      return left([...new Set(copies(await read()).map(({ memoryId }) => memoryId))], UNCHANGED);
    });
  } catch {
    return left(mayHaveCopy, UNCHANGED);
  }
}

/** Which of `facts` an entry is `remember`'s copy of. `secrets` are masked in a saved entry, so both forms of a fact match. */
function rememberedMemoryOf(facts: readonly MemoryRecord[], secrets: readonly string[]): (entry: BrainMemoryState["entries"][number]) => string | undefined {
  const masked = (text: string): string => JSON.parse(stringifyForSaving(text, secrets)) as string;
  const wanted = facts.map((fact) => ({ id: fact.id, sessionId: factField(fact, "sessionId"), texts: typeof fact.content === "string" ? [fact.content, masked(fact.content)] : [] }));
  return (entry) => {
    if (factField(entry.record, "source") !== REMEMBER_SOURCE) return undefined;
    const memoryId = factField(entry.record, "memoryId"), sessionId = factField(entry.record, "sessionId");
    return wanted.find((fact) => (memoryId !== undefined ? fact.id === memoryId : sessionId !== undefined && fact.sessionId === sessionId && fact.texts.includes(entry.record.content)))?.id;
  };
}

/** How many notes the insights file in `dir` holds from the chat sessions `sessionIds`. 0 when it cannot be read. */
export async function countInsightsOfSessions(dir: string, sessionIds: ReadonlySet<string>): Promise<{ readonly file: string; readonly count: number }> {
  const file = path.join(dir, "insights-brain.json");
  const entries = await softAsync(async () => (JSON.parse(await readOwnFile(file)) as BrainMemoryState).entries, []);
  return { file, count: Array.isArray(entries) ? entries.filter((entry) => sessionIds.has(factField(entry.record, "sessionId") ?? "")).length : 0 };
}

/** A text field of a record's metadata. */
function factField(record: Pick<MemoryRecord, "metadata">, field: string): string | undefined {
  const value: unknown = record.metadata === undefined || record.metadata === null ? undefined : ownField(record.metadata, field);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Whether anything is at `file`; a place that cannot be looked at counts, so that the read reports it. */
function isPresent(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

import type { MemoryRecord } from "@omega/core";
import type { BrainProvenanceSource } from "./brain.js";

// ---- what `omega memory erase` finds in a brain, beside the copies of remembered facts (appended, so that no line above moves) ----

/** What an erase removes: its records, the words of its sessions, and the ids of those sessions. */
export interface ErasedFromChats {
  readonly facts: readonly MemoryRecord[];
  readonly said: readonly { readonly sessionId: string; readonly text: string }[];
  readonly sessionIds: readonly string[];
}

export interface BrainFileFailure {
  readonly file: string;
  readonly code: string;
}

/** The entries of the brains that an erase takes, and what stays there. */
export interface BrainTraces {
  /** Entries that go: copies of the facts, and notes of a session whose request holds words of that session. */
  readonly matched: number;
  /** The same count by file, for each file that could be read. */
  readonly matchedIn: ReadonlyMap<string, number>;
  /** The notes among them, by file: {@link eraseRememberedCopies} takes the copies of facts. */
  readonly notes: readonly { readonly file: string; readonly ids: readonly string[] }[];
  /** Entries that name an erased session and match nothing erased. */
  readonly ofSessions: number;
  /** Entries that hold erased words and name no session. */
  readonly unnamed: number;
  /** Checked answers and task splits. They are kept under a hash and name no session. */
  readonly hashed: number;
  /** The files that hold the entries that stay. */
  readonly files: readonly string[];
  readonly failed: readonly BrainFileFailure[];
}

/** A request around a message is taken for that message only from this length on: a short one ("yes") is part of many requests. */
const MESSAGE_IN_REQUEST_CHARS = 16;

/**
 * Finds what the brains in `dirs` hold of `erased`. An entry names its session and no person, and a session id can be used twice,
 * so a note counts as matched only when its session AND its words match. Unlike a chat, this reads a damaged file as a failure and
 * not as an empty brain. It writes nothing.
 */
export async function findBrainTraces(dirs: readonly string[], erased: ErasedFromChats): Promise<BrainTraces> {
  const notes: { file: string; ids: string[] }[] = [], failed: BrainFileFailure[] = [], files = new Set<string>(), matchedIn = new Map<string, number>();
  let ofSessions = 0, unnamed = 0, hashed = 0;
  let verdictOf: ReturnType<typeof brainTraceMatcher> | undefined;
  const look = async (file: string, read: () => Promise<void>): Promise<void> => {
    try {
      await read();
    } catch (error) {
      failed.push({ file, code: brainErrorCode(error) });
    }
  };
  for (const dir of dirs) {
    const insights = path.join(dir, "insights-brain.json");
    await look(insights, async () => {
      const state = await readBrainState(insights);
      if (state === undefined || state.entries.length === 0) return void matchedIn.set(insights, 0);
      verdictOf ??= brainTraceMatcher(erased, await valuesToMaskWhenSaving());
      const verdicts = verdictOf(state), count = (wanted: BrainTraceVerdict): number => verdicts.filter((verdict) => verdict === wanted).length;
      const ids = state.entries.filter((_, at) => verdicts[at] === "note").map((entry) => entry.record.id);
      if (ids.length > 0) notes.push({ file: insights, ids });
      matchedIn.set(insights, ids.length + count("fact")); ofSessions += count("session"); unnamed += count("words");
      if (count("session") + count("words") > 0) files.add(insights);
    });
    for (const name of ["verified-tree.json", "decompositions-tree.json"]) {
      const file = path.join(dir, name);
      await look(file, async () => {
        const count = await countHashedRecords(file);
        hashed += count;
        if (count > 0) files.add(file);
      });
    }
  }
  return { matched: [...matchedIn.values()].reduce((sum, count) => sum + count, 0), matchedIn, notes, ofSessions, unnamed, hashed, files: [...files], failed };
}

/** Removes the notes {@link findBrainTraces} found. The answer names each file that could not be changed. */
export async function eraseBrainNotes({ notes }: Pick<BrainTraces, "notes">): Promise<readonly BrainFileFailure[]> {
  const failed: BrainFileFailure[] = [];
  for (const { file, ids } of notes) {
    try {
      await withFileStoreLock(file, "society brain insights", async () => {
        const state = await readBrainState(file); // read again under the lock: a chat may have written since
        if (state === undefined) return;
        const backend = new BrainMemoryBackend();
        backend.importState(state);
        if (backend.erase(ids).live === 0) return;
        const text = stringifyForSaving(backend.exportState(), await valuesToMaskWhenSaving()); assertHeldSecretAdmission();
        writeFileAtomicSync(file, text);
      });
    } catch (error) {
      failed.push({ file, code: brainErrorCode(error, "busy") }); // it could be read before: a lock that was not given back in time
    }
  }
  return failed;
}

type BrainTraceVerdict = "fact" | "note" | "session" | "words" | "other";

/** Both sides are compared as a brain saves them, with `secrets` and key shapes masked, and with any run of spaces as one. */
function brainTraceMatcher({ facts, said, sessionIds }: ErasedFromChats, secrets: readonly string[]): (state: BrainMemoryState) => BrainTraceVerdict[] {
  const saved = <T>(value: T): T => JSON.parse(stringifyForSaving(value, secrets)) as T;
  const plain = (text: string): string => text.replace(/\s+/gu, " ").trim();
  const bySession = new Map<string, Set<string>>(), all = new Set<string>();
  for (const { sessionId, text } of saved(said)) {
    const words = plain(text);
    if (words.length === 0) continue;
    all.add(words);
    bySession.set(sessionId, (bySession.get(sessionId) ?? new Set<string>()).add(words));
  }
  const names = new Set([...saved(sessionIds.map((sessionId) => ({ sessionId }))).map(({ sessionId }) => sessionId), ...bySession.keys()]);
  // A session whose id looks like a key goes by a hash or by its record id; an earlier release saved the entry with the id masked.
  const hasRenamed = [...names].some((name) => /^(?:session-[0-9a-f]{32}$|durable_run_)/u.test(name));
  const holds = (texts: ReadonlySet<string>, words: string): boolean =>
    texts.has(words) || [...texts].some((text) => text.length >= MESSAGE_IN_REQUEST_CHARS && words.includes(text));
  const memoryOf = rememberedMemoryOf(facts, secrets);
  return (state) => {
    const entries = saved(state.entries.map(({ record }) => ({ sessionId: factField(record, "sessionId"), goal: factField(record, "goal"), content: record.content })));
    return state.entries.map((entry, at) => {
      if (memoryOf(entry) !== undefined) return "fact";
      const { sessionId, goal, content } = entries[at]!;
      // A remembered fact is the entry's text; a note of a society holds the request whole as its goal, and cut in its text.
      const remembered = factField(entry.record, "source") === REMEMBER_SOURCE;
      const words = plain(remembered || goal === undefined ? content : goal);
      if (sessionId === undefined) return holds(all, words) ? "words" : "other";
      if (!names.has(sessionId)) return hasRenamed && sessionId.includes("[redacted") ? "session" : "other";
      const ofAnotherMemory = remembered && factField(entry.record, "memoryId") !== undefined;
      return !ofAnotherMemory && holds(bySession.get(sessionId) ?? new Set(), words) ? "note" : "session";
    });
  };
}

/** The saved entries, or undefined without the file. Throws when it is there and is not a brain. */
async function readBrainState(file: string): Promise<BrainMemoryState | undefined> {
  const parsed = await readBrainJson(file);
  if (parsed === undefined) return undefined;
  if (!Array.isArray(ownField(parsed, "entries"))) throw new Error("not a brain");
  new BrainMemoryBackend().importState(parsed as BrainMemoryState); // throws on an entry it cannot hold
  return parsed as BrainMemoryState;
}

async function countHashedRecords(file: string): Promise<number> {
  const parsed = await readBrainJson(file);
  if (parsed === undefined) return 0;
  return ["verified", "decompositions"].reduce((total, key) => {
    const records = ownField(parsed, key);
    if (records !== undefined && !Array.isArray(records)) throw new Error("not a brain");
    return total + (records?.length ?? 0);
  }, 0);
}

async function readBrainJson(file: string): Promise<object | undefined> {
  if (!isPresent(file)) return undefined;
  const parsed: unknown = JSON.parse(await readToErase(file));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a brain");
  return parsed;
}

/** The system's code, or `other`: a file that is there and does not hold what it should is "damaged". */
function brainErrorCode(error: unknown, other = "damaged"): string {
  const code = error instanceof Error ? ownField(error as NodeJS.ErrnoException, "code") : undefined;
  return typeof code === "string" ? code : other;
}
