/** Bounded DEV measurement only. No provider construction, paid fallback, or corpus-wide ranking padding. */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  InMemoryMemoryStore, buildContextPack, renderContextPack, conversationSource, conversationFactTimeout,
  writeAcceptedConversationFacts, type ConversationFactWriter,
  type MemoryEmbedder, type MemoryRecord, type MemoryRetrievalPolicy, type MemorySearchResult, type MemoryStore
} from "@omega/core";
import {
  buildLocomoDatasets, buildLongMemEvalDatasets, buildLongMemEvalDevLabels, computeCached, contentKey, evalSourceIdsOf,
  ingestCorpus, JsonlContentCache, orderChronologically, locomoJScorePrompt, LOCOMO_JSCORE_SYSTEM_PROMPT,
  LOCOMO_JSCORE_TEMPLATE,
  type ContentCache, type IngestOptions, type LocomoRawSample, type LongMemEvalRawQuestion,
  type LongMemEvalDevLabels, type MemoryEvalCorpusItem, type MemoryEvalDataset
} from "@omega/core/harness-os-memory-eval";

export const DEV_QUESTIONS_SHA256 = "78af91024451f02b830fa82ff19dadbcca0203dc2b55bc34f49b00f09563d8ff";
export const DEV_CORPUS_SHA256 = "8cea73e3ae463bdd5ce7354ad36f026b7dbafbfd1e0042ceb186ecd4551c754a";
export const A9_ID_SHA256 = "b8bffcbb646d4b85a49977372a649914959842f2bb97636b05f5ddb09cd4ba54";
export const A9_IDS: readonly string[] = Object.freeze((
  "conv-41:q1 conv-41:q10 conv-41:q101 conv-41:q102 conv-41:q105 conv-41:q108 conv-41:q113 " +
  "conv-41:q127 conv-41:q128 conv-41:q131 conv-41:q14 conv-41:q17 conv-41:q18 conv-41:q21 " +
  "conv-41:q27 conv-41:q29 conv-41:q39 conv-41:q41 conv-41:q43 conv-41:q45 conv-41:q46 " +
  "conv-41:q50 conv-41:q52 conv-41:q57 conv-41:q64 conv-41:q66 conv-41:q67 conv-41:q69 " +
  "conv-41:q72 conv-41:q75 conv-41:q76 conv-41:q77 conv-41:q78 conv-41:q8 conv-41:q87 " +
  "conv-43:q10 conv-43:q105 conv-43:q106 conv-43:q110 conv-43:q122 conv-43:q130 conv-43:q133 " +
  "conv-43:q134 conv-43:q140 conv-43:q143 conv-43:q145 conv-43:q149 conv-43:q15 conv-43:q153 " +
  "conv-43:q161 conv-43:q162 conv-43:q164 conv-43:q173 conv-43:q19 conv-43:q2 conv-43:q27 " +
  "conv-43:q28 conv-43:q29 conv-43:q3 conv-43:q30 conv-43:q32 conv-43:q34 conv-43:q36 " +
  "conv-43:q44 conv-43:q5 conv-43:q51 conv-43:q53 conv-43:q54 conv-43:q59 conv-43:q64 " +
  "conv-43:q65 conv-43:q66 conv-43:q67 conv-43:q70 conv-43:q8 conv-43:q84 " +
  "conv-44:q104 conv-44:q111 conv-44:q118 conv-44:q16 conv-44:q19 conv-44:q20 conv-44:q28 " +
  "conv-44:q29 conv-44:q30 conv-44:q33 conv-44:q43 conv-44:q44 conv-44:q51 conv-44:q52 " +
  "conv-44:q53 conv-44:q61 conv-44:q70 conv-44:q8 conv-44:q90 conv-44:q94 conv-44:q95 conv-44:q99 " +
  "conv-48:q11 conv-48:q118 conv-48:q12 conv-48:q124 conv-48:q125 conv-48:q155 conv-48:q158 " +
  "conv-48:q169 conv-48:q172 conv-48:q173 conv-48:q174 conv-48:q18 conv-48:q22 conv-48:q23 " +
  "conv-48:q28 conv-48:q36 conv-48:q39 conv-48:q40 conv-48:q43 conv-48:q48 conv-48:q5 " +
  "conv-48:q52 conv-48:q63 conv-48:q66 conv-48:q69 conv-48:q70 conv-48:q71 conv-48:q73 " +
  "conv-48:q75 conv-48:q83 conv-48:q87 conv-48:q97 " +
  "conv-50:q0 conv-50:q108 conv-50:q125 conv-50:q128 conv-50:q13 conv-50:q14 conv-50:q140 " +
  "conv-50:q141 conv-50:q143 conv-50:q148 conv-50:q151 conv-50:q155 conv-50:q20 conv-50:q21 " +
  "conv-50:q37 conv-50:q4 conv-50:q48 conv-50:q5 conv-50:q56 conv-50:q60 conv-50:q61 " +
  "conv-50:q7 conv-50:q70 conv-50:q75 conv-50:q76 conv-50:q78 conv-50:q80 conv-50:q90 conv-50:q93 conv-50:q96"
).split(" "));
export const A9_STRATA = Object.freeze([
  { category: "multi-hop", baselineOutcome: "evidence_present_refusal", populationN: 9, subsetN: 1 },
  { category: "multi-hop", baselineOutcome: "nonrefusal", populationN: 118, subsetN: 18 },
  { category: "multi-hop", baselineOutcome: "retrieval_miss_refusal", populationN: 17, subsetN: 3 },
  { category: "open-domain", baselineOutcome: "evidence_present_refusal", populationN: 12, subsetN: 12 },
  { category: "open-domain", baselineOutcome: "nonrefusal", populationN: 19, subsetN: 19 },
  { category: "open-domain", baselineOutcome: "retrieval_miss_refusal", populationN: 13, subsetN: 13 },
  { category: "single-hop", baselineOutcome: "evidence_present_refusal", populationN: 10, subsetN: 2 },
  { category: "single-hop", baselineOutcome: "nonrefusal", populationN: 385, subsetN: 59 },
  { category: "single-hop", baselineOutcome: "retrieval_miss_refusal", populationN: 65, subsetN: 10 },
  { category: "temporal", baselineOutcome: "evidence_present_refusal", populationN: 11, subsetN: 2 },
  { category: "temporal", baselineOutcome: "nonrefusal", populationN: 118, subsetN: 18 },
  { category: "temporal", baselineOutcome: "retrieval_miss_refusal", populationN: 21, subsetN: 3 }
]);
const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
export const idsSha256 = (ids: readonly string[]): string => sha256(`${[...ids].sort().join("\n")}\n`);

export interface DevArm {
  readonly id: string;
  readonly ingest: "raw" | "source-ordered" | "facts";
  readonly rendering: "historical-selected" | "product-compact";
  readonly renderedTokenBudget: number;
  readonly instruction: string;
  readonly typedResolutionBeforeRefusal: boolean;
  readonly citedRecheck: boolean;
  readonly retrieval?: MemoryRetrievalPolicy;
  readonly graph?: boolean;
  readonly lexical?: boolean;
  readonly embeddingWeight?: number;
}
export interface LocalEmbedderAdapter {
  readonly local: true;
  /** Immutable model/runtime/dimension/pooling/truncation/prefix identity, not a friendly model alias. */
  readonly namespace: string;
  readonly embedder: MemoryEmbedder & { embedQuery?(text: string): number[] | Promise<number[]> };
}
export interface ProductPackedContext {
  readonly recordIds: readonly string[];
  readonly renderedContext: string;
  readonly renderedTokens: number;
}
export interface DevProductHooks {
  /** Built by createDevProductHooks from M01. Receives NO questions, gold, or label mapping. */
  readonly augmentFacts?: (store: MemoryStore, raw: readonly MemoryRecord[]) => Promise<void>;
  /** M02's production compact packing + renderer, with its OWN rendered-token accounting. */
  readonly pack?: (results: readonly MemorySearchResult[], budget: number) => ProductPackedContext;
  readonly factWriterNamespace?: string;
  /** Diagnostic-only observation for synthetic tests; never receives question labels. */
  readonly observeIngest?: (records: readonly MemoryRecord[]) => void;
}
export interface LocalFactWriterAdapter {
  readonly local: true;
  /** Immutable proposal model/cache/decoding identity. No provider is constructed by this runner. */
  readonly namespace: string;
  readonly factWriter: ConversationFactWriter;
  readonly factTimeoutMs?: number;
}

/** Concrete merged-product bindings, not benchmark extraction or a parallel compact renderer. */
export function createDevProductHooks(facts?: LocalFactWriterAdapter): DevProductHooks {
  if (facts !== undefined && (facts.local !== true || typeof facts.namespace !== "string" ||
      !facts.namespace.trim() || typeof facts.factWriter !== "function")) {
    throw new Error("Explicit local fact writer and identity required");
  }
  const factTimeoutMs = conversationFactTimeout(facts?.factTimeoutMs);
  return {
    pack: (results, budget) => {
      // DEV measures the opted-in source-evidence pack (strict complete-render budget); say so explicitly.
      const pack = buildContextPack([...results], { maxEntries: 10, tokenBudget: budget, strictBudget: true, answerFromRecalledEvidence: true });
      return { recordIds: pack.entries.map((entry) => entry.record.id), renderedContext: renderContextPack(pack),
        renderedTokens: pack.totalEstimatedTokens };
    },
    ...(facts === undefined ? {} : {
      factWriterNamespace: facts.namespace,
      augmentFacts: async (store: MemoryStore, raw: readonly MemoryRecord[]): Promise<void> => {
        const ordered = raw.map((record) => {
          const source = conversationSource(record);
          if (source === undefined) throw new Error("M01 requires validated conversation source metadata");
          return { record, source };
        }).sort((a, b) => a.source.conversationId.localeCompare(b.source.conversationId) ||
          a.source.sessionId.localeCompare(b.source.sessionId) || a.source.turnIndex - b.source.turnIndex);
        // Replay source acceptance boundaries, not one entire multi-session corpus (which would
        // extract only its final window). M01 reads only same-session history up to this turn,
        // bounds the window, validates exact spans/participants and owns persistence/deduplication.
        for (const { record, source } of ordered) {
          if (source.role !== "user") continue;
          const state: { called: boolean; error?: Error; signal?: AbortSignal } = { called: false };
          await writeAcceptedConversationFacts([record], { store, factTimeoutMs,
            factWriter: async (input) => {
              state.called = true;
              state.signal = input.signal;
              try { return await facts.factWriter(input); }
              catch (error) {
                state.error = error instanceof Error ? error : new Error(String(error));
                throw state.error;
              }
            }
          });
          // Product enrichment is best-effort; a measurement must not silently count a missing
          // local proposal or an inadmissible window as a successfully measured raw-only arm.
          if (state.error !== undefined) throw state.error;
          if (!state.called || state.signal?.aborted) throw new Error(`M01 fact window unavailable or abandoned: ${source.turnId}`);
        }
      }
    })
  };
}
export interface ActualSnapshot {
  readonly records: readonly MemoryRecord[];
  readonly rankedRecordIds: readonly string[];
  readonly sourceIds: readonly string[];
  readonly sourceIdsByRecord: Readonly<Record<string, readonly string[]>>;
}
export function snapshotActualResults(results: readonly MemorySearchResult[], raw: readonly MemoryRecord[]): ActualSnapshot {
  const records = results.map(({ record }) => structuredClone(record));
  if (new Set(records.map((r) => r.id)).size !== records.length) throw new Error("Duplicate actual returned record");
  const byRecord = Object.fromEntries(records.map((r) => [r.id, evalSourceIdsOf(r, raw)]));
  return { records, rankedRecordIds: records.map((r) => r.id), sourceIdsByRecord: byRecord,
    sourceIds: [...new Set(records.flatMap((r) => byRecord[r.id] ?? []))] };
}
export interface SelectedAnswerInput extends ProductPackedContext {
  readonly questionId: string;
  readonly question: string;
  readonly records: readonly MemoryRecord[];
  readonly sourceIds: readonly string[];
  readonly sourceIdsByRecord: Readonly<Record<string, readonly string[]>>;
  readonly rendering: DevArm["rendering"];
  readonly renderedTokenBudget: number;
  readonly instruction: string;
  readonly typedResolutionBeforeRefusal: boolean;
  readonly citedRecheck: boolean;
}

/** Explicit legacy control: chronological ACTUAL selected content, never provenance-expanded turns. */
function historicalSelected(snapshot: ActualSnapshot, budget: number): ProductPackedContext {
  const items = snapshot.records.map((record) => {
    const stamp = record.metadata?.evalTimestamp;
    return { id: record.id, text: record.content, sessionId: "selected",
      ...(typeof stamp === "string" ? { timestamp: stamp } : {}) };
  });
  const ordered = orderChronologically(items, "chronological");
  const selected: string[] = [];
  const lines: string[] = [];
  for (const item of ordered.items) {
    const line = `${item.timestamp === undefined ? "" : `(${item.timestamp}) `}${item.text}`;
    const proposed = [...lines, line].join("\n");
    if (Math.ceil(proposed.length / 4) > budget) break;
    lines.push(line);
    selected.push(item.id);
  }
  const renderedContext = lines.join("\n");
  return { recordIds: selected, renderedContext, renderedTokens: Math.ceil(renderedContext.length / 4) };
}
export function buildSelectedAnswerInput(
  questionId: string, question: string, snapshot: ActualSnapshot, arm: DevArm, packed?: ProductPackedContext
): SelectedAnswerInput {
  if (snapshot.records.length > 10) throw new Error("Answer input exceeds ten actual returned records");
  if (!Number.isSafeInteger(arm.renderedTokenBudget) || arm.renderedTokenBudget < 1) throw new Error("Invalid rendered budget");
  if (typeof arm.instruction !== "string" || typeof arm.typedResolutionBeforeRefusal !== "boolean" ||
      typeof arm.citedRecheck !== "boolean") throw new Error("Explicit instruction and postprocessing settings required");
  if (arm.rendering === "product-compact" && packed === undefined) throw new Error("M02 product pack required");
  const context = arm.rendering === "historical-selected" ? historicalSelected(snapshot, arm.renderedTokenBudget) : packed!;
  if (!Number.isSafeInteger(context.renderedTokens) || context.renderedTokens < 0 ||
      context.renderedTokens > arm.renderedTokenBudget) throw new Error("Rendered context exceeds budget");
  const byId = new Map(snapshot.records.map((r) => [r.id, r]));
  if (new Set(context.recordIds).size !== context.recordIds.length) throw new Error("Duplicate packed record");
  const records = context.recordIds.map((id) => {
    const record = byId.get(id);
    if (record === undefined) throw new Error("Product pack added a nonreturned record");
    return record;
  });
  const byRecord = Object.fromEntries(records.map((r) => [r.id, snapshot.sourceIdsByRecord[r.id] ?? []]));
  return { ...context, questionId, question, records, sourceIdsByRecord: byRecord,
    sourceIds: [...new Set(records.flatMap((r) => byRecord[r.id] ?? []))], rendering: arm.rendering,
    renderedTokenBudget: arm.renderedTokenBudget, instruction: arm.instruction,
    typedResolutionBeforeRefusal: arm.typedResolutionBeforeRefusal, citedRecheck: arm.citedRecheck };
}

export function assertMatchedAnswerInputs(left: SelectedAnswerInput, right: SelectedAnswerInput): void {
  const match = ({ instruction: _instruction, ...rest }: SelectedAnswerInput) => JSON.stringify(rest);
  if (match(left) !== match(right)) throw new Error("Content/order/budget/postprocessing differ: use a separate arm");
}
export interface RequestSpec {
  readonly stage: "answer" | "judge";
  readonly rendererVersion: string;
  readonly parserVersion: string;
  readonly rubricVersion: string;
  readonly replicate: number;
  /** Complete wire request body, including model and ALL decoding options. Not a question-ID cache. */
  readonly body: string;
  readonly postprocessing: { readonly typedResolutionBeforeRefusal: boolean; readonly citedRecheck: boolean };
}
export interface RequestEntry {
  readonly request: RequestSpec;
  readonly transport: "success";
  readonly parsed: string | number;
}
export function buildSelectedAnswerRequest(input: SelectedAnswerInput, decoding: Readonly<Record<string, unknown>>): RequestSpec {
  if (typeof decoding.model !== "string" || decoding.model.length === 0 || "messages" in decoding || "prompt" in decoding) {
    throw new Error("Explicit model/decoding required; caller cannot override selected messages");
  }
  const body = JSON.stringify({ ...decoding, messages: [
    { role: "system", content: input.instruction },
    { role: "user", content: `${input.renderedContext}\n\nQuestion: ${input.question}\n\nAnswer:` }
  ] });
  return { stage: "answer", rendererVersion: `selected-v1/${input.rendering}`, parserVersion: "explicit-postprocess-v1",
    rubricVersion: "none", replicate: 0, body,
    postprocessing: { typedResolutionBeforeRefusal: input.typedResolutionBeforeRefusal, citedRecheck: input.citedRecheck } };
}
/** Read-only cache lookup. There is intentionally no compute/provider callback or fallback. */
export function lookupRequest(cache: Pick<ContentCache<RequestEntry>, "get">, request: RequestSpec) {
  const bytes = JSON.stringify(request);
  const key = contentKey("memory-dev/full-request-v1", bytes);
  const entry = cache.get(key);
  const validParsed = request.stage === "answer" ? typeof entry?.parsed === "string" :
    typeof entry?.parsed === "number" && Number.isFinite(entry.parsed) && entry.parsed >= 0 && entry.parsed <= 1;
  if (entry?.transport !== "success" || JSON.stringify(entry.request) !== bytes || !validParsed) {
    return { status: "missing" as const, key, request, providerCalls: 0 as const };
  }
  return { status: "hit" as const, key, request, parsed: entry.parsed, reused: true, providerCalls: 0 as const };
}

/** Reuse the existing cache, partitioned by the product's actual document/query argument. */
export function cachedLocalEmbedder(adapter: LocalEmbedderAdapter, cache: ContentCache<readonly number[]>):
  MemoryEmbedder & { embedQuery(text: string): Promise<number[]>; assertHealthy(): void } {
  if (adapter.local !== true || !adapter.namespace || adapter.namespace.includes("\n")) throw new Error("Explicit local embedder identity required");
  let failed: Error | undefined;
  const embed = async (text: string, kind: "document" | "query" = "document"): Promise<number[]> => {
    try {
      const out = await computeCached<readonly number[]>([text], {
        namespace: `${adapter.namespace}/${kind}`, cache, batchSize: 1,
        compute: async (batch) => Promise.all(batch.map(async (value) => {
          let vector: readonly number[];
          if (kind === "query" && adapter.embedder.embedQuery !== undefined) {
            vector = await adapter.embedder.embedQuery(value);
          } else if (adapter.embedder.embedMany !== undefined) {
            const rows = await adapter.embedder.embedMany([value], kind);
            if (rows.length !== 1 || rows[0]?.degraded === true) throw new Error("Local embedding missing/degraded");
            vector = rows[0]!.vector;
          } else {
            vector = await adapter.embedder.embed(value, kind);
          }
          if (vector.length === 0 || vector.some((n) => !Number.isFinite(n))) throw new Error("Invalid local vector");
          return vector;
        }))
      });
      const vector = out.values[0]!;
      if (!Array.isArray(vector) || vector.length === 0 || vector.some((n) => !Number.isFinite(n))) throw new Error("Invalid cached local vector");
      return [...vector];
    } catch (error) {
      failed = error instanceof Error ? error : new Error(String(error));
      throw failed;
    }
  };
  return { id: `local-cache:${adapter.namespace}`, embed, embedQuery: (text) => embed(text, "query"),
    assertHealthy: () => { if (failed !== undefined) throw failed; } };
}

export interface HistoricalRow {
  readonly questionId: string;
  readonly category: string;
  readonly question: string;
  readonly gold: string;
  readonly goldEvidenceIds: readonly string[];
  readonly arms: Readonly<Record<string, { readonly j?: number; readonly strictRefusal?: boolean; readonly goldInContextAny?: boolean }>>;
}
export function fixedScreen<T extends { readonly questionId: string }>(rows: readonly T[]) {
  if (A9_IDS.length !== 160 || idsSha256(A9_IDS) !== A9_ID_SHA256) throw new Error("Frozen A9 screen mismatch");
  const byId = new Map(rows.map((row) => [row.questionId, row]));
  if (byId.size !== rows.length) throw new Error("Duplicate question ID");
  return { rows: A9_IDS.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []),
    missingIds: A9_IDS.filter((id) => !byId.has(id)) };
}
const BASELINE = "omega/default-bge@10|z-ai/glm-5.3-flash";
function stratumOf(row: HistoricalRow): string {
  const b = row.arms[BASELINE];
  if (typeof b?.strictRefusal !== "boolean" || typeof b.goldInContextAny !== "boolean") return "unknown";
  return `${row.category}/${b.strictRefusal ? (b.goldInContextAny ? "evidence_present_refusal" : "retrieval_miss_refusal") : "nonrefusal"}`;
}
/** Free historical DATA replay only. Missing values make the entire weighted estimate unavailable. */
export function replayHistoricalScreen(rows: readonly HistoricalRow[], baseline: string, candidate: string) {
  const screen = fixedScreen(rows);
  const missing = new Set(screen.missingIds);
  const changedQuestionIds: string[] = [];
  const strata = A9_STRATA.map((s) => {
    const group = screen.rows.filter((row) => stratumOf(row) === `${s.category}/${s.baselineOutcome}`);
    const deltas: number[] = [];
    for (const row of group) {
      const a = row.arms[baseline]?.j;
      const b = row.arms[candidate]?.j;
      if (typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a) || !Number.isFinite(b) ||
          a < 0 || a > 1 || b < 0 || b > 1) { missing.add(row.questionId); continue; }
      deltas.push(b - a);
      if (a !== b) changedQuestionIds.push(row.questionId);
    }
    const complete = group.length === s.subsetN && deltas.length === s.subsetN;
    return { ...s, observed: group.length, scored: deltas.length, weight: s.populationN / 798,
      delta: complete ? deltas.reduce((n, d) => n + d, 0) / s.subsetN : null };
  });
  for (const row of screen.rows) if (stratumOf(row) === "unknown") missing.add(row.questionId);
  const complete = missing.size === 0 && strata.every((s) => s.delta !== null);
  const byCategory = [...new Set(A9_STRATA.map((s) => s.category))].map((category) => {
    const members = strata.filter((s) => s.category === category);
    const populationN = members.reduce((n, s) => n + s.populationN, 0);
    return { category, populationN, delta: members.every((s) => s.delta !== null)
      ? members.reduce((n, s) => n + s.populationN * s.delta!, 0) / populationN : null };
  });
  return { kind: "historical-DATA-replay" as const, subsetId: "A9-DEV160-OD44-v1", available: 160,
    missingIds: [...missing], strata, byCategory, changedQuestionIds,
    weightedDelta: complete ? strata.reduce((n, s) => n + s.weight * s.delta!, 0) : null,
    newCandidateJ: null, providerCalls: 0 as const };
}

/**
 * Cache-only answer screen. Successful parsed answer entries must include the declared postprocessing;
 * this function does not run a typed converter or a cited-recheck model. Historical journal import is
 * an explicit future adapter: never pretend a question-ID/J row is a complete request cache hit.
 * The selected-v1 renderer is NOT a byte-compatible replay of the frozen historical DATA prompts.
 */
export function cacheOnlyScreen(
  inputs: ReadonlyMap<string, SelectedAnswerInput>, data: readonly HistoricalRow[],
  cache: Pick<ContentCache<RequestEntry>, "get">,
  answerDecoding: Readonly<Record<string, unknown>>, judgeDecoding: Readonly<Record<string, unknown>>
) {
  if (typeof judgeDecoding.model !== "string" || !judgeDecoding.model || "messages" in judgeDecoding || "prompt" in judgeDecoding) {
    throw new Error("Explicit judge model/decoding required; rubric messages cannot be overridden");
  }
  const screen = fixedScreen(data);
  const byId = new Map(screen.rows.map((row) => [row.questionId, row]));
  const missingRequests: { questionId: string; key: string; request: RequestSpec }[] = [];
  const outcomes: { questionId: string; j: number | null; reason?: string; blockedJudgeReplicates?: readonly number[] }[] = [];
  for (const id of A9_IDS) {
    const input = inputs.get(id);
    const row = byId.get(id);
    if (input === undefined || row === undefined) {
      outcomes.push({ questionId: id, j: null, reason: "missing selected context or DEV question row" });
      continue;
    }
    if (input.questionId !== id || input.question !== row.question) throw new Error("Selected context/question binding mismatch");
    const request = buildSelectedAnswerRequest(input, answerDecoding);
    const answer = lookupRequest(cache, request);
    if (answer.status === "missing") {
      missingRequests.push({ questionId: id, key: answer.key, request });
      outcomes.push({ questionId: id, j: null, reason: "missing exact answer request", blockedJudgeReplicates: [0, 1, 2] });
      continue;
    }
    const scores: number[] = [];
    for (const replicate of [0, 1, 2]) {
      const judgeRequest: RequestSpec = {
        stage: "judge", rendererVersion: "locomo-jscore-wire-v1", parserVersion: "parseJScoreVerdict-v1",
        rubricVersion: sha256(`${LOCOMO_JSCORE_SYSTEM_PROMPT}\n${LOCOMO_JSCORE_TEMPLATE}`), replicate,
        postprocessing: request.postprocessing,
        body: JSON.stringify({ ...judgeDecoding, messages: [
          { role: "system", content: LOCOMO_JSCORE_SYSTEM_PROMPT },
          { role: "user", content: locomoJScorePrompt(row.question, row.gold, String(answer.parsed)) }
        ] })
      };
      const judged = lookupRequest(cache, judgeRequest);
      if (judged.status === "missing") missingRequests.push({ questionId: id, key: judged.key, request: judgeRequest });
      else scores.push(Number(judged.parsed));
    }
    outcomes.push({ questionId: id, j: scores.length === 3 ? scores.reduce((n, j) => n + j, 0) / 3 : null,
      ...(scores.length === 3 ? {} : { reason: "missing exact judge request(s)" }) });
  }
  const scores = new Map(outcomes.map((row) => [row.questionId, row.j]));
  const weighted = A9_STRATA.map((s) => {
    const group = screen.rows.filter((row) => stratumOf(row) === `${s.category}/${s.baselineOutcome}`);
    const values = group.map((row) => scores.get(row.questionId));
    return { ...s, weight: s.populationN / 798, j: group.length === s.subsetN &&
      values.every((v) => typeof v === "number") ? values.reduce<number>((n, j) => n + (j as number), 0) / s.subsetN : null };
  });
  return { subsetId: "A9-DEV160-OD44-v1", outcomes, missingRequests, strata: weighted, available: 160,
    scored: outcomes.filter((row) => row.j !== null).length,
    weightedJ: outcomes.every((row) => row.j !== null) && weighted.every((s) => s.j !== null)
      ? weighted.reduce((n, s) => n + s.weight * s.j!, 0) : null,
    providerCalls: 0 as const, reusedResponsesOnly: true,
    caveat: "Diagnostic weighted screen, not the unweighted mean or a newly independent trial. No missing response is zero or success." };
}

export interface DevDataset {
  readonly scoring: MemoryEvalDataset;
  readonly runtimeCorpus: readonly MemoryEvalCorpusItem[];
  readonly scoringIdByRuntimeId: ReadonlyMap<string, string>;
  readonly sourceOrder: NonNullable<IngestOptions["sourceOrder"]>;
  /** Scoring only: never passed to ingestion, embedding, fact writers or search. */
  readonly longMemEval?: LongMemEvalDevLabels;
}
export function locomoRuntime(scoring: MemoryEvalDataset): DevDataset {
  const counters = new Map<string, number>();
  // LoCoMo is human-to-human dialogue: both source speakers are user assertions, not
  // alternating user/assistant roles. Names are source-authored and conversation-scoped by M01.
  const speakers = [...new Set(scoring.corpus.flatMap((item) => item.speaker === undefined ? [] : [item.speaker]))];
  return { scoring, runtimeCorpus: scoring.corpus,
    scoringIdByRuntimeId: new Map(scoring.corpus.map((item) => [item.id, item.id])),
    sourceOrder: { conversationId: scoring.corpusScopeKey ?? scoring.split,
      participants: speakers.map((name) => ({ id: name, name })),
      positions: scoring.corpus.map((item) => {
        const turnIndex = counters.get(item.sessionId) ?? 0;
        counters.set(item.sessionId, turnIndex + 1);
        // Missing speaker stays invalid for product ingestion; never invent a participant.
        return { turnId: item.id, sessionId: item.sessionId, turnIndex, speaker: item.speaker ?? "", role: "user" as const };
      }) } };
}
/** Calls the existing adapter unchanged; labels remain in the scoring sidecar, not runtime metadata. */
export function isolateLongMemEvalDev(entries: readonly LongMemEvalRawQuestion[]): readonly DevDataset[] {
  const seen = new Set<string>();
  const labels = entries.map((entry, index) => {
    let sidecar: LongMemEvalDevLabels;
    try { sidecar = buildLongMemEvalDevLabels(entry); }
    catch (error) { throw new Error(`LongMemEval DEV entry[${index}]: ${error instanceof Error ? error.message : "invalid entry"}`); }
    if (seen.has(entry.question_id!)) throw new Error(`Duplicate LongMemEval DEV question_id at entry[${index}]`);
    seen.add(entry.question_id!);
    return sidecar;
  });
  const datasets = buildLongMemEvalDatasets(entries, { source: "explicit-development-input", split: "dev", granularity: "turn" });
  return datasets.map((scoring, index) => {
    const longMemEval = labels[index]!;
    const sessionIndices = new Map(entries[index]!.haystack_session_ids!.map((id, i) => [id, i]));
    const runtimeCorpus: MemoryEvalCorpusItem[] = scoring.corpus.map((item, i) => {
      const source = longMemEval.sources[i]!;
      const sessionIndex = sessionIndices.get(source.sessionId);
      if (sessionIndex === undefined || source.scoringId !== item.id) throw new Error("LongMemEval source binding mismatch");
      return { id: `turn-${i}`, sessionId: `session-${sessionIndex}`, text: item.text,
        ...(item.timestamp === undefined ? {} : { timestamp: item.timestamp }), speaker: "user", kind: "episodic" };
    });
    return { scoring, runtimeCorpus, longMemEval,
      scoringIdByRuntimeId: new Map(runtimeCorpus.map((item, i) => [item.id, longMemEval.sources[i]!.scoringId])),
      sourceOrder: { conversationId: `development-index-${index}`, participants: [{ id: "user", name: "User" }],
        positions: runtimeCorpus.map((item, i) => ({ turnId: item.id, sessionId: item.sessionId,
          turnIndex: longMemEval.sources[i]!.turnIndex, speaker: "user", role: "user" as const })) } };
  });
}

/** Only these two explicitly supplied files are read. Never a dataset root or historical broad loader. */
export async function loadPinnedDev(questionsFile: string, corpusFile: string) {
  const [qbytes, cbytes] = await Promise.all([readFile(questionsFile), readFile(corpusFile)]);
  if (sha256(qbytes) !== DEV_QUESTIONS_SHA256 || sha256(cbytes) !== DEV_CORPUS_SHA256) {
    throw new Error("Pinned complete DEV798 questions/corpus digest mismatch; snippets are not a corpus");
  }
  const rows = qbytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as HistoricalRow);
  if (rows.length !== 798 || new Set(rows.map((r) => r.questionId)).size !== 798) throw new Error("DEV798 denominator mismatch");
  const input = JSON.parse(cbytes.toString("utf8")) as { schema: string; conversations: readonly LocomoRawSample[] };
  if (input.schema !== "omega-memory/locomo-dev-corpus/v1") throw new Error("Complete corpus-only DEV export required");
  const expected = ["conv-41", "conv-43", "conv-44", "conv-48", "conv-50"];
  const datasets = buildLocomoDatasets(input.conversations, { source: "SHA-bound DEV corpus-only export" });
  if (datasets.map((d) => d.split).sort().join(",") !== expected.join(",") ||
      datasets.reduce((n, d) => n + d.corpus.length, 0) !== 3267) throw new Error("Complete DEV corpus population mismatch");
  const assigned = new Set<string>();
  const prepared = datasets.map((dataset) => {
    const known = new Set(dataset.corpus.map((item) => item.id));
    const questions = rows.filter((row) => row.questionId.startsWith(`${dataset.split}:`)).map((row) => {
      assigned.add(row.questionId);
      const dangling = row.goldEvidenceIds.some((id) => !known.has(id));
      return { id: row.questionId, text: row.question, goldAnswer: row.gold, questionType: row.category,
        evidenceIds: row.goldEvidenceIds, ...(dangling ? { retrievalExcludedReason: "unknown evidence reference" } : {}) };
    });
    return locomoRuntime({ ...dataset, questions });
  });
  if (assigned.size !== 798) throw new Error("Question is not in an allowed DEV conversation");
  return { rows, datasets: prepared };
}

export interface LongMemEvalDevInput {
  readonly benchmark: "longmemeval-s";
  readonly population: "DEV";
  readonly sourcePath: string;
  readonly expectedSha256: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly questionCount: number;
  readonly questionIdsSha256: string;
  readonly referenceFileMatch: boolean;
  readonly protocol: "longmemeval-user-turn-dev-v1";
}
const LONGMEMEVAL_S_REFERENCE_SHA256 = "08d8dad4be43ee2049a22ff5674eb86725d0ce5ff434cde2627e5e8e7e117894";
/** One explicit file and external byte pin. No discovery, sampling or alternative-format fallback. */
export async function loadPinnedLongMemEvalDev(datasetFile: string, expectedSha256: string): Promise<{
  datasets: readonly DevDataset[]; input: LongMemEvalDevInput;
}> {
  if (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw new Error("LongMemEval expected SHA256 must be 64 hex characters");
  }
  const expected = expectedSha256.toLowerCase();
  const sourcePath = path.resolve(datasetFile);
  const bytes = await readFile(sourcePath);
  const actual = sha256(bytes);
  if (actual !== expected) throw new Error("LongMemEval DEV input digest mismatch");
  let entries: unknown;
  try { entries = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("LongMemEval DEV input must be a valid UTF-8 JSON array"); }
  if (!Array.isArray(entries) || entries.length === 0) throw new Error("LongMemEval DEV population must be a nonempty JSON array");
  const datasets = isolateLongMemEvalDev(entries as LongMemEvalRawQuestion[]);
  return { datasets, input: { benchmark: "longmemeval-s", population: "DEV", sourcePath,
    expectedSha256: expected, sha256: actual, bytes: bytes.length, questionCount: datasets.length,
    questionIdsSha256: idsSha256(datasets.map((d) => d.scoring.questions[0]!.id)),
    referenceFileMatch: actual === LONGMEMEVAL_S_REFERENCE_SHA256 && datasets.length === 500,
    protocol: "longmemeval-user-turn-dev-v1" } };
}

/** Packed coverage uses the original search rank, never its renumbered rendered subsequence. */
export function sourceMetrics(
  snapshot: Pick<ActualSnapshot, "records" | "sourceIds" | "sourceIdsByRecord">,
  dataset: DevDataset, evidenceIds: readonly string[], observedRecords: readonly MemoryRecord[] = snapshot.records
) {
  const evidence = new Set(evidenceIds);
  const scoringId = (id: string): string => {
    const mapped = dataset.scoringIdByRuntimeId.get(id);
    if (mapped === undefined) throw new Error("Unknown runtime source reference");
    return mapped;
  };
  const sourceIds = [...new Set(snapshot.sourceIds.map(scoringId))];
  const kept = new Set(snapshot.records.map((r) => r.id));
  const rank = observedRecords.findIndex((r) => kept.has(r.id) &&
    (snapshot.sourceIdsByRecord[r.id] ?? []).some((id) => evidence.has(scoringId(id))));
  return { sourceIds, sourceAny: sourceIds.some((id) => evidence.has(id)),
    sourceAll: evidence.size > 0 && [...evidence].every((id) => sourceIds.includes(id)),
    firstGoldRecordRank: rank < 0 ? null : rank + 1, reciprocalRank: rank < 0 ? 0 : 1 / (rank + 1) };
}
export interface CoverageAtCutoff {
  readonly any: boolean;
  readonly all: boolean;
  /** One-based actual returned MEMORY RECORD rank, never a distinct-source/session ordinal. */
  readonly firstGoldRank: number | null;
  readonly reciprocalRank: number;
}
const LONGMEMEVAL_AXES = ["annotatedUserTurns", "goldSessions", "legacySessionExpandedTurns"] as const;
export type LongMemEvalAxis = typeof LONGMEMEVAL_AXES[number];
export type LongMemEvalCoverageByAxis = Readonly<Record<LongMemEvalAxis, CoverageAtCutoff>>;
function axisRecord<T>(make: (axis: LongMemEvalAxis) => T): Record<LongMemEvalAxis, T> {
  return { annotatedUserTurns: make("annotatedUserTurns"), goldSessions: make("goldSessions"),
    legacySessionExpandedTurns: make("legacySessionExpandedTurns") };
}

/** Only call with snapshots from snapshotActualResults: provenance was validated against this store's raw records. */
export function longMemEvalCoverageMetrics(snapshot: ActualSnapshot, dataset: DevDataset): LongMemEvalCoverageByAxis {
  const labels = dataset.longMemEval;
  if (labels === undefined) throw new Error("LongMemEval scoring sidecar required");
  const sourceByScoringId = new Map(labels.sources.map((source) => [source.scoringId, source]));
  const byRecord = snapshot.records.map((record) => {
    const ids = snapshot.sourceIdsByRecord[record.id];
    if (ids === undefined || ids.length === 0) throw new Error("Missing validated runtime source reference");
    return ids.map((id) => {
      const scoringId = dataset.scoringIdByRuntimeId.get(id);
      const source = scoringId === undefined ? undefined : sourceByScoringId.get(scoringId);
      if (source === undefined) throw new Error("Unknown runtime source reference");
      return source;
    });
  });
  return axisRecord((axis) => {
    const gold = new Set(axis === "annotatedUserTurns" ? labels.goldTurnIds :
      axis === "goldSessions" ? labels.goldSessionIds : labels.expandedGoldTurnIds);
    const observed = new Set<string>();
    let firstGoldRank: number | null = null;
    for (const [index, sources] of byRecord.entries()) {
      for (const source of sources) {
        const id = axis === "annotatedUserTurns" ? source.scoringId :
          axis === "goldSessions" ? source.sessionId : source.originalTurnId;
        observed.add(id);
        if (firstGoldRank === null && gold.has(id)) firstGoldRank = index + 1;
      }
    }
    return { any: firstGoldRank !== null, all: gold.size > 0 && [...gold].every((id) => observed.has(id)),
      firstGoldRank, reciprocalRank: firstGoldRank === null ? 0 : 1 / firstGoldRank };
  });
}
export type LongMemEvalExclusion = "abstention" | "empty-gold";
export interface LongMemEvalAxisResult {
  readonly goldCount: number;
  readonly excludedReason?: LongMemEvalExclusion;
  readonly top10?: CoverageAtCutoff;
  readonly pool50?: CoverageAtCutoff;
}
export interface LongMemEvalQuestionResult {
  readonly questionType: string;
  readonly reportingQuestionType: string;
  readonly abstention: boolean;
  readonly sessionLabelSource: LongMemEvalDevLabels["sessionLabelSource"];
  readonly goldTurnCount: number;
  readonly goldSessionCount: number;
  readonly expandedGoldTurnCount: number;
  readonly unretrievableExpandedGoldTurnCount: number;
  readonly goldSessionsWithoutUserCount: number;
  readonly axes: Readonly<Record<LongMemEvalAxis, LongMemEvalAxisResult>>;
}
function longMemEvalRow(
  dataset: DevDataset, question: MemoryEvalDataset["questions"][number], top?: ActualSnapshot, pool?: ActualSnapshot
): Pick<DevQuestionResult, "longMemEval"> {
  const labels = dataset.longMemEval;
  if (labels === undefined) return {};
  const abstention = question.abstention === true;
  const counts = { annotatedUserTurns: labels.goldTurnIds.length, goldSessions: labels.goldSessionIds.length,
    legacySessionExpandedTurns: labels.expandedGoldTurnIds.length };
  // Compute the two actual rankings independently; neither is derived from the other or the pack.
  const top10 = top === undefined ? undefined : longMemEvalCoverageMetrics(top, dataset);
  const pool50 = pool === undefined ? undefined : longMemEvalCoverageMetrics(pool, dataset);
  const userSessions = new Set(labels.sources.map((source) => source.sessionId));
  return { longMemEval: { questionType: question.questionType,
    reportingQuestionType: abstention ? "abstention" : question.questionType, abstention,
    sessionLabelSource: labels.sessionLabelSource, goldTurnCount: counts.annotatedUserTurns,
    goldSessionCount: counts.goldSessions, expandedGoldTurnCount: counts.legacySessionExpandedTurns,
    unretrievableExpandedGoldTurnCount: labels.unretrievableExpandedGoldTurnCount,
    goldSessionsWithoutUserCount: labels.goldSessionIds.filter((id) => !userSessions.has(id)).length,
    axes: axisRecord((axis): LongMemEvalAxisResult => {
      const excludedReason = axis === "legacySessionExpandedTurns" ? undefined :
        abstention ? "abstention" : counts[axis] === 0 ? "empty-gold" : undefined;
      return { goldCount: counts[axis], ...(excludedReason === undefined ? {
        ...(top10 === undefined ? {} : { top10: top10[axis] }),
        ...(pool50 === undefined ? {} : { pool50: pool50[axis] })
      } : { excludedReason }) };
    }) } };
}

export interface DevQuestionResult {
  readonly questionId: string;
  readonly category: string;
  readonly status: "ok" | "missing";
  readonly reason?: string;
  readonly retrievalExcludedReason?: string;
  readonly actualTop10?: ActualSnapshot;
  readonly actualPool50?: ActualSnapshot;
  /** Coverage/rank of the actual first search, before any packing omissions. */
  readonly top10Metrics?: ReturnType<typeof sourceMetrics>;
  /** Packed-context coverage; firstGoldRecordRank remains the rank in actualTop10. */
  readonly selectedMetrics?: ReturnType<typeof sourceMetrics>;
  readonly poolMetrics?: ReturnType<typeof sourceMetrics>;
  readonly answerInput?: SelectedAnswerInput;
  readonly latencyMs?: number;
  readonly longMemEval?: LongMemEvalQuestionResult;
}
/** Missing/excluded rows remain in available; rates explicitly use only observed scored rows. */
export function aggregateRetrieval(rows: readonly DevQuestionResult[]) {
  const aggregate = (group: readonly DevQuestionResult[]) => {
    const denominator = {
      available: group.length,
      returned: group.filter((r) => r.status === "ok").length,
      missing: group.filter((r) => r.status === "missing").length,
      retrievalScored: group.filter((r) => r.status === "ok" && r.retrievalExcludedReason === undefined && r.top10Metrics !== undefined).length,
      retrievalExcluded: group.filter((r) => r.retrievalExcludedReason !== undefined).length,
      retrievalMissing: group.filter((r) => r.status === "missing" && r.retrievalExcludedReason === undefined).length
    };
    const coverage = (key: "top10Metrics" | "poolMetrics" | "selectedMetrics") => {
      const scored = group.flatMap((r) => r.status === "ok" && r.retrievalExcludedReason === undefined && r[key] !== undefined ? [r[key]!] : []);
      const rate = (metric: "sourceAny" | "sourceAll") => {
        const count = scored.filter((m) => m[metric]).length;
        return { count, denominator: scored.length, rate: scored.length === 0 ? null : count / scored.length };
      };
      return { goldAny: rate("sourceAny"), goldAll: rate("sourceAll") };
    };
    return { denominator, actualTop10: coverage("top10Metrics"), actualPool50: coverage("poolMetrics"),
      packedContext: coverage("selectedMetrics") };
  };
  return { overall: aggregate(rows), byCategory: [...new Set(rows.map((r) => r.category))].sort().map((category) =>
    ({ category, ...aggregate(rows.filter((r) => r.category === category)) })) };
}
export interface LongMemEvalRate { readonly count: number; readonly denominator: number; readonly rate: number | null }
export interface LongMemEvalMean { readonly sum: number; readonly denominator: number; readonly mean: number | null }
export interface LongMemEvalCutoffAggregate {
  readonly goldAny: LongMemEvalRate;
  readonly goldAll: LongMemEvalRate;
  readonly mrr: LongMemEvalMean;
}
export interface LongMemEvalAxisAggregate {
  readonly denominator: { readonly available: number; readonly scored: number; readonly excluded: number; readonly missingEligible: number };
  readonly exclusionReasons: Readonly<Record<LongMemEvalExclusion, number>>;
  readonly top10: LongMemEvalCutoffAggregate;
  readonly pool50: LongMemEvalCutoffAggregate;
}
export interface LongMemEvalGroupAggregate {
  readonly denominator: { readonly available: number; readonly returned: number; readonly missing: number };
  readonly labelDiagnostics: {
    readonly fallbackSessionLabelRows: number;
    readonly goldCountsOver10: Readonly<Record<LongMemEvalAxis, number>>;
    readonly goldCountsOver50: Readonly<Record<LongMemEvalAxis, number>>;
    readonly unretrievableExpandedGold: { readonly rows: number; readonly units: number };
    readonly goldSessionsWithoutUsers: { readonly rows: number; readonly units: number };
  };
  readonly axes: Readonly<Record<LongMemEvalAxis, LongMemEvalAxisAggregate>>;
}
export interface LongMemEvalDevAggregate {
  readonly schema: "omega-memory/longmemeval-dev-metrics/v1";
  readonly protocol: "longmemeval-user-turn-dev-v1";
  readonly cutoffs: readonly [10, 50];
  readonly overall: LongMemEvalGroupAggregate;
  readonly byQuestionType: readonly (LongMemEvalGroupAggregate & { readonly questionType: string })[];
  readonly caveat: string;
}
const LONGMEMEVAL_QUESTION_TYPES = ["knowledge-update", "temporal-reasoning", "multi-session",
  "single-session-user", "single-session-assistant", "single-session-preference", "abstention"] as const;

/** No blended benchmark/axis totals. Every rate uses observations of that particular axis and cutoff. */
export function aggregateLongMemEval(rows: readonly DevQuestionResult[]): LongMemEvalDevAggregate {
  const longRows = rows.filter((row) => row.longMemEval !== undefined);
  const aggregate = (group: readonly DevQuestionResult[]): LongMemEvalGroupAggregate => {
    const labels = group.map((row) => row.longMemEval!);
    const units = (key: "unretrievableExpandedGoldTurnCount" | "goldSessionsWithoutUserCount") => ({
      rows: labels.filter((label) => label[key] > 0).length, units: labels.reduce((n, label) => n + label[key], 0)
    });
    return { denominator: { available: group.length, returned: group.filter((row) => row.status === "ok").length,
      missing: group.filter((row) => row.status === "missing").length },
      labelDiagnostics: {
        fallbackSessionLabelRows: labels.filter((label) => label.sessionLabelSource === "official-user-evidence-fallback").length,
        goldCountsOver10: axisRecord((axis) => labels.filter((label) => label.axes[axis].goldCount > 10).length),
        goldCountsOver50: axisRecord((axis) => labels.filter((label) => label.axes[axis].goldCount > 50).length),
        unretrievableExpandedGold: units("unretrievableExpandedGoldTurnCount"),
        goldSessionsWithoutUsers: units("goldSessionsWithoutUserCount")
      },
      axes: axisRecord((axis) => {
        const eligible = group.filter((row) => row.longMemEval!.axes[axis].excludedReason === undefined);
        const observed = eligible.filter((row) => row.status === "ok");
        const scored = observed.filter((row) => row.longMemEval!.axes[axis].top10 !== undefined &&
          row.longMemEval!.axes[axis].pool50 !== undefined).length;
        const cutoff = (key: "top10" | "pool50"): LongMemEvalCutoffAggregate => {
          const values = observed.flatMap((row) => {
            const value = row.longMemEval!.axes[axis][key];
            return value === undefined ? [] : [value];
          });
          const rate = (key: "any" | "all"): LongMemEvalRate => {
            const count = values.filter((value) => value[key]).length;
            return { count, denominator: values.length, rate: values.length === 0 ? null : count / values.length };
          };
          const sum = values.reduce((n, value) => n + value.reciprocalRank, 0);
          return { goldAny: rate("any"), goldAll: rate("all"),
            mrr: { sum, denominator: values.length, mean: values.length === 0 ? null : sum / values.length } };
        };
        return { denominator: { available: group.length, scored, excluded: group.length - eligible.length,
          missingEligible: eligible.length - scored }, exclusionReasons: {
          abstention: labels.filter((label) => label.axes[axis].excludedReason === "abstention").length,
          "empty-gold": labels.filter((label) => label.axes[axis].excludedReason === "empty-gold").length
        }, top10: cutoff("top10"), pool50: cutoff("pool50") };
      }) };
  };
  const known = new Set<string>(LONGMEMEVAL_QUESTION_TYPES);
  const extra = [...new Set(longRows.map((row) => row.longMemEval!.reportingQuestionType))].filter((type) => !known.has(type)).sort();
  return { schema: "omega-memory/longmemeval-dev-metrics/v1", protocol: "longmemeval-user-turn-dev-v1", cutoffs: [10, 50],
    overall: aggregate(longRows), byQuestionType: [...LONGMEMEVAL_QUESTION_TYPES, ...extra].map((questionType) => ({
      questionType, ...aggregate(longRows.filter((row) => row.longMemEval!.reportingQuestionType === questionType))
    })), caveat: "DEV retrieval and source coverage only; no answer correctness, abstention accuracy or new J. Legacy session-expanded all-turn gold is a diagnostic on newly observed user-only pools, not annotated-answer-turn coverage, an upstream headline or a reproduction of T0 pools/denominators/rates." };
}

/** Preserve ordinary spread values, but never materialize strict opt-in accessors. */
function forwardDevRetrieval(policy: DevArm["retrieval"]): NonNullable<DevArm["retrieval"]> {
  const copy = {};
  for (const key of Reflect.ownKeys(policy ?? {})) {
    const descriptor = Object.getOwnPropertyDescriptor(policy!, key);
    if (descriptor?.enumerable !== true) continue;
    const strict = key === "replyQueryGate" || key === "gistBlend";
    if (strict && !Object.hasOwn(descriptor, "value")) continue;
    const data = Object.create(null) as PropertyDescriptor;
    data.value = strict ? descriptor.value : Reflect.get(policy!, key);
    data.enumerable = true;
    data.writable = true;
    data.configurable = true;
    Object.defineProperty(copy, key, data);
  }
  return copy;
}

function retrievalExclusion(question: MemoryEvalDataset["questions"][number]): string | undefined {
  return question.abstention === true ? "abstention excluded only from retrieval scoring" :
    question.retrievalExcludedReason ?? (question.evidenceIds.length === 0 ? "no evidence labels" : undefined);
}
export async function runDevDatasets(
  datasets: readonly DevDataset[], arm: DevArm, local: LocalEmbedderAdapter,
  vectorCache: ContentCache<readonly number[]>, suppliedHooks: DevProductHooks = {}
) {
  const hooks = { ...createDevProductHooks(), ...suppliedHooks };
  if (!["raw", "source-ordered", "facts"].includes(arm.ingest) ||
      !["historical-selected", "product-compact"].includes(arm.rendering)) throw new Error("Explicit ingest/rendering arm required");
  if (arm.ingest === "facts" && hooks.augmentFacts === undefined) throw new Error("M01 production fact helper required");
  if (arm.rendering === "product-compact" && hooks.pack === undefined) throw new Error("M02 production compact pack required");
  if (arm.retrieval?.answerTimeSelection === true) throw new Error("Paid selection is unavailable in DEV retrieval");
  const embedder = cachedLocalEmbedder(local, vectorCache);
  const rows: DevQuestionResult[] = [];
  const ids = datasets.flatMap((d) => d.scoring.questions.map((q) => q.id));
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate development question ID");
  for (const [index, dataset] of datasets.entries()) {
    // One fresh store per haystack. No labels, answer-marked IDs, or questions enter the write helper.
    const workspaceId = `memory-dev-${index}`;
    const store = new InMemoryMemoryStore({ embedder, selector: null,
      ...(arm.graph === undefined ? {} : { graph: arm.graph }),
      ...(arm.lexical === undefined ? {} : { lexical: arm.lexical }),
      ...(arm.embeddingWeight === undefined ? {} : { embeddingWeight: arm.embeddingWeight }) });
    let raw: readonly MemoryRecord[];
    try {
      const ingest = await ingestCorpus(store, dataset.runtimeCorpus, { scope: "workspace", workspaceId, runId: arm.id,
        ...(arm.ingest === "raw" ? {} : { sourceOrder: dataset.sourceOrder }) });
      if (ingest.lost.length > 0) throw new Error(`Lost ${ingest.lost.length} corpus writes`);
      raw = structuredClone(await store.list("workspace"));
      hooks.observeIngest?.(raw);
      if (arm.ingest === "facts") await hooks.augmentFacts!(store, raw);
    } catch (error) {
      for (const question of dataset.scoring.questions) {
        const excluded = retrievalExclusion(question);
        rows.push({ questionId: question.id, category: question.questionType,
          status: "missing", reason: `ingest: ${error instanceof Error ? error.message : String(error)}`,
          ...longMemEvalRow(dataset, question),
          ...(excluded === undefined ? {} : { retrievalExcludedReason: excluded }) });
      }
      continue;
    }
    for (const question of dataset.scoring.questions) {
      const started = Date.now();
      const excluded = retrievalExclusion(question);
      try {
        const query = { text: question.text, scopes: ["workspace" as const], workspaceId,
          retrieval: { mode: "hybrid" as const, ...forwardDevRetrieval(arm.retrieval), answerTimeSelection: false,
            selectionPool: 50, selectionRerankPool: 50 } };
        const selected = await store.search({ ...query, limit: 10 });
        embedder.assertHealthy();
        const actualTop10 = snapshotActualResults(selected, raw);
        const pool = await store.search({ ...query, limit: 50 });
        embedder.assertHealthy();
        if (pool.length > 50) throw new Error("Store exceeded requested pool bound");
        const actualPool50 = snapshotActualResults(pool, raw);
        const packed = arm.rendering === "product-compact" ? hooks.pack!(selected, arm.renderedTokenBudget) : undefined;
        const answerInput = buildSelectedAnswerInput(question.id, question.text, actualTop10, arm, packed);
        rows.push({ questionId: question.id, category: question.questionType, status: "ok", actualTop10, actualPool50,
          answerInput, latencyMs: Date.now() - started,
          ...longMemEvalRow(dataset, question, actualTop10, actualPool50),
          ...(excluded === undefined ? {
            top10Metrics: sourceMetrics(actualTop10, dataset, question.evidenceIds),
            selectedMetrics: sourceMetrics(answerInput, dataset, question.evidenceIds, actualTop10.records),
            poolMetrics: sourceMetrics(actualPool50, dataset, question.evidenceIds)
          } : { retrievalExcludedReason: excluded }) });
      } catch (error) {
        rows.push({ questionId: question.id, category: question.questionType, status: "missing",
          reason: error instanceof Error ? error.message : String(error),
          ...longMemEvalRow(dataset, question),
          ...(excluded === undefined ? {} : { retrievalExcludedReason: excluded }) });
      }
    }
  }
  await vectorCache.flush();
  const aggregates = aggregateRetrieval(rows);
  return { schema: "omega-memory/dev-loop/v2", arm, cutoffs: [10, 50], rows, ...aggregates,
    denominator: aggregates.overall.denominator,
    ...(rows.some((row) => row.longMemEval !== undefined) ? { longMemEval: aggregateLongMemEval(rows) } : {}),
    factWriterNamespace: arm.ingest === "facts" ? hooks.factWriterNamespace ?? null : null,
    providerCalls: 0 as const, newCandidateJ: null,
    caveat: "DEV diagnostic only. Provenance coverage is not retained-fact accuracy or answer J. Gold rates use scored rows, not all available rows; missing is not failure or success. Packed ranks retain actualTop10 positions. Both renderers use labelled character/4 token estimates, including M02's full rendered content." };
}

/** Small retrieval entrypoint; never imports a provider or reads credentials. Adapters are caller-supplied local code. */
export async function memoryDevMain(argv: readonly string[]): Promise<void> {
  if (argv[0] !== "retrieval") throw new Error("Only retrieval is supported; no paid execution mode");
  const allowed = new Set(["--questions", "--corpus", "--benchmark", "--dataset-file", "--dataset-sha256",
    "--embedder-adapter", "--product-adapter", "--arm", "--cutoffs", "--cache-dir", "--out"]);
  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (!allowed.has(flag) || flags.has(flag) || value === undefined || value.length === 0 || value.startsWith("--")) throw new Error(`Invalid argument: ${flag}`);
    flags.set(flag, value);
  }
  const required = (flag: string): string => { const v = flags.get(flag); if (!v) throw new Error(`Required ${flag}`); return v; };
  if ((flags.get("--cutoffs") ?? "10,50") !== "10,50") throw new Error("This bounded loop only supports top10/pool50");
  const benchmark = flags.get("--benchmark") ?? "locomo";
  if (benchmark !== "locomo" && benchmark !== "longmemeval-s") throw new Error("Unknown benchmark; use locomo or longmemeval-s");
  const incompatible = benchmark === "locomo" ? ["--dataset-file", "--dataset-sha256"] : ["--questions", "--corpus"];
  if (incompatible.some((flag) => flags.has(flag))) throw new Error(`Mutually exclusive ${benchmark} inputs: forbid ${incompatible.join("/")}`);
  for (const flag of benchmark === "locomo" ? ["--questions", "--corpus"] : ["--dataset-file", "--dataset-sha256"]) required(flag);
  const embedderPath = required("--embedder-adapter");
  const armPath = required("--arm");
  const cacheDir = required("--cache-dir");
  const out = path.resolve(required("--out"));
  const input = benchmark === "locomo" ? await loadPinnedDev(required("--questions"), required("--corpus")) :
    await loadPinnedLongMemEvalDev(required("--dataset-file"), required("--dataset-sha256"));
  const arm = JSON.parse(await readFile(armPath, "utf8")) as DevArm;
  // Validate arm restrictions before any trusted caller module or vector cache is opened.
  if (arm === null || typeof arm !== "object" || !["raw", "source-ordered", "facts"].includes(arm.ingest) ||
      !["historical-selected", "product-compact"].includes(arm.rendering)) throw new Error("Explicit ingest/rendering arm required");
  if (!Number.isSafeInteger(arm.renderedTokenBudget) || arm.renderedTokenBudget < 1) throw new Error("Invalid rendered budget");
  if (typeof arm.instruction !== "string" || typeof arm.typedResolutionBeforeRefusal !== "boolean" ||
      typeof arm.citedRecheck !== "boolean") throw new Error("Explicit instruction and postprocessing settings required");
  if (arm.retrieval?.answerTimeSelection === true) throw new Error("Paid selection is unavailable in DEV retrieval");
  const productPath = flags.get("--product-adapter");
  if (productPath !== undefined && arm.ingest !== "facts") throw new Error("--product-adapter is only for the explicit facts arm");
  if (arm.ingest === "facts" && productPath === undefined) throw new Error("M01 production fact helper required: --product-adapter");
  const local = (await import(pathToFileURL(path.resolve(embedderPath)).href)).default as LocalEmbedderAdapter;
  const factAdapter = productPath === undefined ? undefined :
    (await import(pathToFileURL(path.resolve(productPath)).href)).default as LocalFactWriterAdapter;
  // The module supplies only local proposals. Admission/persistence and packing are bound here,
  // not delegated to an arbitrary external augmentFacts/pack implementation.
  const hooks = createDevProductHooks(factAdapter);
  const cache = await JsonlContentCache.open<readonly number[]>(path.join(cacheDir, "vectors.jsonl"));
  const result = await runDevDatasets(input.datasets, arm, local, cache, hooks);
  const report = "input" in input ? { ...result, input: input.input } : result;
  await mkdir(out, { recursive: false });
  await writeFile(path.join(out, "retrieval.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o444 });
  if (result.denominator.missing !== 0) throw new Error(`DEV retrieval incomplete: ${result.denominator.missing} missing rows (see retrieval.json)`);
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  memoryDevMain(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
