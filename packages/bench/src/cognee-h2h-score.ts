/**
 * HEAD-TO-HEAD lane, step 4: score cognee and Omega on the SAME questions, through the SAME grader.
 *
 * Every arm below — cognee, our store, chance, ceiling — goes through `runRetrieval` and the
 * `evaluateRetrieval` port of LongMemEval's `eval_utils.py`. There is no second scorer anywhere in
 * this file. That is the whole design: a cross-system claim is worth nothing if the two systems were
 * measured by two pieces of code, and this project has already caught one comparison that was.
 *
 * cognee is replayed from a recorded ranking rather than queried live. A replay is not a fixture:
 * the ranking was produced by cognee's own `search` over cognee's own ingested corpus, and the file
 * records the pipeline, search type, model and wall clock that produced it. Replaying it means the
 * grader sees exactly the ids cognee returned, in cognee's order.
 *
 * The four arms are not optional. `shuffleRanker` is chance and `oracleRanker` is the ceiling; a
 * comparison that omits them cannot tell a reader whether a 0.05 gap is a capability difference or
 * noise on an easy corpus.
 *
 * Flags:
 *   --export <dir>              corpora exported by `cognee-h2h-export.ts` (both systems read these)
 *   <file>.jsonl ...            one recorded competitor ranking per retriever; each is its own column
 *   --cutoffs 1,5,10,50         k values
 *   --graph off                 build our store without the associative leg
 *   --vertex-credentials <sa>   INSTALL the SAME Vertex embedder cognee was given as this process's
 *                               DEFAULT embedder source, exactly as the CLI's composition root does,
 *                               and score the shipping arm through it. Since `DEFAULT_MEMORY_EMBEDDING_LEG`
 *                               and `DEFAULT_MEMORY_LEXICAL_LEG` (both 2026-07-28) the shipping store is
 *                               the one that passes NEITHER option, so this script builds exactly that
 *                               — `{ graph: true }` and nothing else — rather than a hand-assembled
 *                               lookalike. The leg-off columns pass `null` explicitly.
 *   --vertex-project <id>       the GCP project for that embedder; defaults to $GOOGLE_CLOUD_PROJECT,
 *                               and the script refuses to start when neither is set
 *   --legs-off                  ALSO score the two historical arms with a leg switched off (`embedder:
 *                               null`, `lexical: null`), so the pre-default numbers stay reproducible
 *                               at HEAD instead of only in git history.
 *   --all-questions             score questions the competitor never ran (off by default; a padded
 *                               denominator is the comparison this project bans)
 *   --fusion                    ALSO score the RANK-FUSION arms: the same stores, ordered by
 *                               `retrieval.rankFusion` instead of by the additive law, with BM25 both
 *                               off and on, and all three tie rules. The point of the arms is that
 *                               they carry NO per-leg constant, so `DEFAULT_EMBEDDING_WEIGHT` cannot
 *                               be mis-chosen and the BM25 default cannot re-break the arithmetic.
 *                               MEASURED 2026-07-29 at n=1527: none of them reaches the additive
 *                               law, and BM25 still costs multi-hop and open-domain under fusion.
 *                               The three tie rules land within 0.0033 of each other, which is why
 *                               all three are arms and not one. See
 *                               `harness-os/memory-rank/fusion.ts` (the measurement report is
 *                               not in the public tree).
 *
 * ONE STORE PER (LEG CONFIGURATION, CORPUS), not per arm. Two arms that differ only in the QUERY they
 * send — which is what every fusion arm is — must share the store they read, or a Vertex-embedded
 * benchmark pays a full re-embedding of every corpus per arm for an index that is identical by
 * construction. Arms that differ in how the store was BUILT still get their own: a BM25 index or an
 * embedding index built for one configuration and read by another would be a contamination no metric
 * could distinguish from a gain. The workspace id is derived from the same configuration key, so the
 * store and the scope it is read through cannot drift apart.
 */

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parseJsonOfFile } from "@omega/memory/json-fault";
import {
  createServiceAccountTokenSource,
  createVertexEmbedder, hardenOmegaEntryPoint,
  InMemoryMemoryStore,
  setDefaultMemoryEmbedderSource,
  type BatchMemoryEmbedder, type ServiceAccount,
  type MemoryRetrievalPolicy
} from "@omega/core";
import {
  aggregate,
  aggregateByType,
  ingestCorpus,
  memoryStoreRanker,
  oracleRanker,
  runRetrieval,
  shuffleRanker,
  type MemoryEvalDataset,
  type Ranker,
  type RetrievalQuestionResult
} from "@omega/core/harness-os-memory-eval";

interface ExportedQuestion {
  readonly benchmarkId: string;
  readonly questionId: string;
  readonly questionText: string;
  readonly questionType: string;
  readonly goldAnswer: string;
  readonly evidenceIds: readonly string[];
  readonly corpus: readonly {
    readonly id: string;
    readonly text: string;
    readonly sessionId: string;
    /** Present since 2026-07-30. Read here only so `datasetFor` can drop it deliberately. */
    readonly timestamp?: string;
  }[];
}

interface RecordedRanking {
  readonly questionId: string;
  readonly rankedIds: readonly string[];
  readonly unmappedResults: number;
  readonly latencyMs: number;
  readonly error: string | null;
}

/** The seed `memory-eval-run.ts` uses for its control arm. Restated here so the two agree. */
export const CANONICAL_SHUFFLE_SEED = 20260728;

/**
 * Build the SAME Vertex embedder cognee was given, for the controlled arm.
 *
 * Without this, the retrieval comparison is "cognee with a trained neural embedder" against "omega
 * with BM25 and a graph", because every LongMemEval/LoCoMo number this program has published was
 * measured with the embedding leg OFF. That comparison is real — those are the two systems as this
 * harness runs them — but it cannot separate "better memory system" from "has embeddings".
 *
 * `createVertexEmbedder` is FAIL-SOFT: on any network or auth error it returns a deterministic
 * lexical hash vector instead of throwing. Silently, that would turn this arm into a fixture — a
 * "semantic" column that is really token overlap. So degradation is counted, and the caller ABORTS
 * if any occurred. A degraded semantic arm is not a semantic arm.
 */
export async function buildVertexEmbedder(credentialsPath: string, project: string): Promise<{
  readonly embedder: BatchMemoryEmbedder;
  degradations: () => number;
}> {
  const sa = parseJsonOfFile(await readFile(credentialsPath, "utf8"), credentialsPath) as ServiceAccount;
  let degraded = 0;
  const embedder = createVertexEmbedder({
    getToken: createServiceAccountTokenSource(sa),
    project,
    onFallback: () => {
      degraded += 1;
    }
  });
  return { embedder, degradations: () => degraded };
}

/** Corpus identity, so one store is built per distinct corpus rather than per question. */
export function corpusKey(corpus: readonly { readonly id: string; readonly text: string }[]): string {
  let hash = 2166136261 >>> 0;
  for (const item of corpus) {
    for (const ch of `${item.id}\u0000${item.text}\u0001`) {
      hash = (hash ^ ch.charCodeAt(0)) >>> 0;
      hash = Math.imul(hash, 16777619) >>> 0;
    }
  }
  return `${corpus.length}-${hash.toString(16)}`;
}

/** Replay a recorded competitor ranking. Unknown question -> empty ranking, never a skip. */
export function replayRanker(label: string, rankings: ReadonlyMap<string, RecordedRanking>): Ranker {
  return {
    label,
    async rank(question) {
      return rankings.get(question.id)?.rankedIds ?? [];
    }
  };
}

/**
 * One exported question becomes a one-question dataset, exactly as the LongMemEval adapter builds them.
 *
 * THE TIMESTAMP IS DROPPED HERE ON PURPOSE, and dropping it is what keeps this lane equal.
 *
 * `cognee-h2h-export.ts` started carrying `timestamp` on 2026-07-30 so that cognee's ANSWERING arms
 * could be given the dates our answerer prints. Retrieval is a different question: our retrieval arm
 * scores `record.content`, cognee's retriever scores the chunk text, and neither receives a date.
 * `retrieval-input-audit.mjs` drives that claim rather than asserting it — a nonce placed in
 * `evalTimestamp` is unreachable by query, and `memoryRecordEmbeddingText` embeds content plus tags
 * (empty here). Passing the field through would therefore change no score today and would make the
 * registered retrieval columns depend on that probe staying true. So the field stops at this line, and
 * a future lane that wants dated retrieval has to give them to BOTH sides deliberately.
 */
function datasetFor(question: ExportedQuestion): MemoryEvalDataset {
  return {
    benchmarkId: question.benchmarkId,
    split: "h2h",
    source: "cognee-h2h-export",
    granularity: "turn",
    corpus: question.corpus.map(({ timestamp: _timestamp, ...item }) => ({ ...item, kind: "episodic" as const })),
    questions: [
      {
        id: question.questionId,
        text: question.questionText,
        goldAnswer: question.goldAnswer,
        questionType: question.questionType,
        evidenceIds: question.evidenceIds
      }
    ],
    corpusScopeKey: question.questionId
  };
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

function fmt(value: number): string {
  return value.toFixed(4);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const exportDir = flag(argv, "export") as string;
  const cutoffs = (flag(argv, "cutoffs") ?? "1,5,10,50").split(",").map(Number);
  const graph = flag(argv, "graph") !== "off";
  const competitorFiles = argv.filter((value) => value.endsWith(".jsonl"));
  const label = flag(argv, "label") ?? "cognee 1.4.0";
  const restrictToCompetitor = !argv.includes("--all-questions");

  const files = (await readdir(path.join(exportDir, "questions"))).filter((f) => f.endsWith(".json"));
  const questions: ExportedQuestion[] = [];
  for (const file of files) {
    questions.push(JSON.parse(await readFile(path.join(exportDir, "questions", file), "utf8")));
  }

  // Each competitor file is its OWN arm. cognee's vector retriever and its lexical retriever are
  // different systems and must never be silently merged into one "cognee" column.
  const competitors: { name: string; recorded: Map<string, RecordedRanking> }[] = [];
  for (const file of competitorFiles) {
    const recorded = new Map<string, RecordedRanking>();
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (line.trim() === "") {
        continue;
      }
      const entry = JSON.parse(line) as RecordedRanking;
      recorded.set(entry.questionId, entry);
    }
    // Column names must be DISTINCT or two arms silently merge in the reader's eye. Prefer the
    // dotted retriever suffix (`...cognee.CHUNKS.jsonl` -> `CHUNKS`), fall back to the whole basename.
    const base = path.basename(file).replace(/\.jsonl$/, "");
    const suffix = base.split(".").slice(1).join(".") || base;
    competitors.push({ name: `${label} ${suffix}`, recorded });
  }

  // The paired set: only questions EVERY competitor arm actually ran. Scoring our arm on questions
  // cognee never saw and printing the two side by side would be the comparison this project bans.
  const ranByAll = (id: string): boolean => competitors.every((c) => c.recorded.has(id));
  const scored = restrictToCompetitor ? questions.filter((q) => ranByAll(q.questionId)) : questions;
  scored.sort((a, b) => a.questionId.localeCompare(b.questionId));

  // Optional controlled arm: our store with the SAME Vertex embedder cognee was given.
  const vertexCreds = flag(argv, "vertex-credentials");
  const vertexProject = flag(argv, "vertex-project") ?? process.env.GOOGLE_CLOUD_PROJECT ?? "";
  if (vertexCreds !== undefined && vertexProject === "") {
    throw new Error("usage: --vertex-credentials needs a GCP project: pass --vertex-project <id> or set GOOGLE_CLOUD_PROJECT");
  }
  const vertex = vertexCreds === undefined ? undefined : await buildVertexEmbedder(vertexCreds, vertexProject);
  // The Vertex embedder is INSTALLED as the process default, exactly as the CLI's composition root
  // installs it. Without this the "shipping" column would have to be hand-assembled by passing an
  // embedder the product does not pass — a store that resembles the shipping store instead of being
  // it. With it, the shipping arm is the store that sets NO leg option at all, and the two defaults
  // (`DEFAULT_MEMORY_EMBEDDING_LEG`, `DEFAULT_MEMORY_LEXICAL_LEG`) do the rest.
  if (vertex !== undefined) {
    setDefaultMemoryEmbedderSource(() => vertex.embedder);
  }
  // Both legs default ON, so every arm that wants one OFF must say so. `--legs-off` scores the
  // historical arms — the numbers every table published before 2026-07-28 — beside the default one,
  // because "what does the default do" and "what did the arm we used to measure do" are different
  // questions and this table is asked both.
  const legsOff = argv.includes("--legs-off") || argv.includes("--lexical");
  const fusionArms = argv.includes("--fusion");
  const OMEGA_SHIPPING = "omega SHIPPING (defaults)";
  const OMEGA_NO_BM25 = "omega -bm25";
  const OMEGA_NO_BM25_NO_EMB = "omega -bm25 -emb";
  const OMEGA_NO_EMB = "omega -emb";
  const OMEGA_RRF = "omega RRF avg-ties";
  const OMEGA_RRF_COMP = "omega RRF comp-ties";
  const OMEGA_RRF_POS = "omega RRF pos-ties";
  const OMEGA_RRF_BM25 = "omega RRF avg +bm25";
  const OMEGA_LINEAR = "omega LINEAR fusion";
  const OMEGA_BM25_ON = "omega ADDITIVE +bm25";

  /**
   * The arms OUR store contributes, declared once so a column can never disagree with the store it
   * was built from.
   *
   * `undefined` on an axis means THE KEY IS ABSENT from the constructor call — the store a shipping
   * caller builds — and `null` means explicitly off. Writing `undefined` INTO the object would not be
   * the same thing, which is why the arm carries a tri-state and the construction spreads.
   */
  // `"default"` = THE KEY IS ABSENT from the constructor call (the store a shipping caller builds),
  // `"off"` = explicitly `null`, `"on"` = explicitly `true`. Since `DEFAULT_MEMORY_LEXICAL_LEG = false`
  // the BM25 axis needs all three: "what the product does" and "the leg switched on" stopped being
  // the same store on 2026-07-29, and an arm that cannot say which one it is cannot be read.
  type Leg = "default" | "off" | "on";
  type Arm = {
    readonly key: string;
    readonly embed: Leg;
    readonly bm25: Leg;
    /** Extra retrieval policy for THIS arm's query. Never changes how the store was built. */
    readonly retrieval?: MemoryRetrievalPolicy;
  };
  const ourArms: Arm[] = [
    // The shipping arm exists whether or not a credential was supplied; without one the process
    // default embedder resolves to nothing and the arm is honestly the graph+BM25 store.
    { key: OMEGA_SHIPPING, embed: "default", bm25: "default" },
    ...(legsOff
      ? [
          { key: OMEGA_NO_BM25, embed: "default" as Leg, bm25: "off" as Leg },
          { key: OMEGA_NO_EMB, embed: "off" as Leg, bm25: "default" as Leg },
          { key: OMEGA_NO_BM25_NO_EMB, embed: "off" as Leg, bm25: "off" as Leg }
        ]
      : []),
    // The fusion arms read the SAME store the shipping arm reads — `rankFusion` is a query field, not
    // a construction field — so they cost no extra ingestion and no extra embedding. Only the
    // BM25-ON pair builds a second store, and it builds ONE that both its arms share, so the additive
    // and fused columns for "BM25 switched on" differ in nothing but the ordering law.
    ...(fusionArms
      ? [
          { key: OMEGA_RRF, embed: "default" as Leg, bm25: "default" as Leg, retrieval: { rankFusion: true } },
          {
            key: OMEGA_RRF_COMP,
            embed: "default" as Leg,
            bm25: "default" as Leg,
            retrieval: { rankFusion: true, rankFusionTies: "competition" as const }
          },
          {
            key: OMEGA_RRF_POS,
            embed: "default" as Leg,
            bm25: "default" as Leg,
            retrieval: { rankFusion: true, rankFusionTies: "position" as const }
          },
          { key: OMEGA_LINEAR, embed: "default" as Leg, bm25: "default" as Leg, retrieval: { rankFusion: "linear" as const } },
          { key: OMEGA_BM25_ON, embed: "default" as Leg, bm25: "on" as Leg },
          { key: OMEGA_RRF_BM25, embed: "default" as Leg, bm25: "on" as Leg, retrieval: { rankFusion: true } }
        ]
      : [])
  ];

  const lanes = new Map<string, RetrievalQuestionResult[]>();
  const columnKeys = [
    ...competitors.map((c) => c.name),
    ...ourArms.map((arm) => arm.key),
    "chance",
    "ceiling"
  ];
  for (const key of columnKeys) {
    lanes.set(key, []);
  }
  const errors: string[] = [];
  const unmapped = new Map<string, number>();
  const emptyRankings = new Map<string, number>();
  // Two caches, on two different keys, and the difference is the whole safety argument.
  //
  // A STORE is cached per (leg CONFIGURATION, corpus). Two arms built the same way may share it: the
  // BM25 index and the embedding index are functions of the construction and the corpus alone, so a
  // shared store is the same object either arm would have built for itself. Two arms built
  // DIFFERENTLY never share, because an index built for one configuration and read by another is a
  // contamination no metric could distinguish from a gain.
  //
  // A RANKER is cached per (arm, corpus), because the arm is what decides the QUERY.
  const storeByConfigAndCorpus = new Map<string, InMemoryMemoryStore>();
  const ourRankerByArmAndCorpus = new Map<string, Ranker>();

  for (const question of scored) {
    const dataset = datasetFor(question);
    for (const competitor of competitors) {
      const entry = competitor.recorded.get(question.questionId);
      if (entry?.error != null) {
        errors.push(`[${competitor.name}] ${question.questionId}: ${entry.error}`);
      }
      unmapped.set(competitor.name, (unmapped.get(competitor.name) ?? 0) + (entry?.unmappedResults ?? 0));
      if ((entry?.rankedIds.length ?? 0) === 0) {
        emptyRankings.set(competitor.name, (emptyRankings.get(competitor.name) ?? 0) + 1);
      }
    }

    // ONE store per distinct CORPUS, not per question. This is what `rankerFor` does in the
    // canonical runner (`eval-${dataset.corpusScopeKey}`), and matching it matters twice over: it is
    // the configuration whose number this program publishes, and re-ingesting a shared LoCoMo
    // conversation once per question would be 1527 ingests of ~600 records instead of 10.
    const corpusId = corpusKey(question.corpus);
    const oursByArm: [string, Ranker][] = [];
    for (const arm of ourArms) {
      const cacheKey = `${arm.key}::${corpusId}`;
      let ranker = ourRankerByArmAndCorpus.get(cacheKey);
      if (ranker === undefined) {
        // The store's identity is its CONSTRUCTION, not its column name. The workspace id is derived
        // from the same key, so the scope a ranker reads through always names the store it reads.
        const configKey = `emb-${arm.embed}-bm25-${arm.bm25}-graph-${graph ? "on" : "off"}`;
        const workspaceId = `h2h-${configKey}-${corpusId}`;
        let store = storeByConfigAndCorpus.get(`${configKey}::${corpusId}`);
        if (store === undefined) {
          store = new InMemoryMemoryStore({
            ...(graph ? { graph: true } : {}),
            // ABSENT key = the product default. `null` = explicitly off. Never `undefined` written in.
            ...(arm.embed === "off" ? { embedder: null } : {}),
            ...(arm.bm25 === "off" ? { lexical: null } : {}),
            ...(arm.bm25 === "on" ? { lexical: true } : {})
          });
          await ingestCorpus(store, dataset.corpus, { scope: "workspace", workspaceId, runId: "cognee-h2h" });
          storeByConfigAndCorpus.set(`${configKey}::${corpusId}`, store);
        }
        const fusion = arm.retrieval?.rankFusion;
        ranker = memoryStoreRanker(store, {
          label:
            `omega InMemoryMemoryStore mode=hybrid graph=${graph ? "on" : "off"} strategy=default ` +
            `embedder=${arm.embed === "off" ? "off" : `default(${vertex === undefined ? "none" : "vertex:text-embedding-004"})`} ` +
            `bm25=${arm.bm25 === "off" ? "off" : arm.bm25 === "on" ? "on" : "default"} ` +
            `order=${
              fusion === undefined || fusion === false
                ? "additive"
                : `fusion:${fusion === true ? "rrf" : fusion}/ties:${arm.retrieval?.rankFusionTies ?? "default"}`
            }`,
          query: {
            scopes: ["workspace"],
            workspaceId,
            retrieval: { mode: "hybrid", ...(arm.retrieval ?? {}) }
          }
        });
        ourRankerByArmAndCorpus.set(cacheKey, ranker);
      }
      oursByArm.push([arm.key, ranker]);
    }

    const arms: [string, Ranker][] = [
      ...competitors.map((c): [string, Ranker] => [c.name, replayRanker(c.name, c.recorded)]),
      ...oursByArm,
      // SAME SEED as the canonical runner (`memory-eval-run.ts:301`). The default seed produced a
      // different chance floor (0.0119 vs 0.0048 on LongMemEval) -- both are honest estimates of
      // chance, but only the canonical seed makes this table's control column directly comparable
      // to every other control number this program has published.
      ["chance", shuffleRanker(CANONICAL_SHUFFLE_SEED)],
      ["ceiling", oracleRanker()]
    ];
    for (const [lane, ranker] of arms) {
      const outcome = await runRetrieval(ranker, dataset, { cutoffs });
      lanes.get(lane)?.push(...outcome.results);
    }
  }

  const lines: string[] = [];
  lines.push(`# Retrieval head-to-head — ${scored[0]?.benchmarkId ?? "unknown"}`);
  lines.push("");
  lines.push(
    `Denominator: **${scored.length}** questions, scored by \`evaluateRetrieval\` ` +
      `(port of LongMemEval \`eval_utils.py\`). Every arm ran through the identical code path.`
  );
  lines.push("");
  for (const competitor of competitors) {
    lines.push(
      `- \`${competitor.name}\`: empty rankings ${emptyRankings.get(competitor.name) ?? 0}, ` +
        `results mapping to no corpus id ${unmapped.get(competitor.name) ?? 0}.`
    );
  }
  // A fail-soft embedder that fell back is token overlap wearing a semantic label. Refuse to print it.
  if (vertex !== undefined && vertex.degradations() > 0) {
    throw new Error(
      `REFUSING TO REPORT: the Vertex embedder degraded to its lexical fallback ${vertex.degradations()} time(s). ` +
        `The "${OMEGA_SHIPPING}" column would not be a semantic arm. Fix the credential and re-run.`
    );
  }
  if (vertex !== undefined) {
    lines.push(
      `- \`${OMEGA_SHIPPING}\`: real Vertex \`text-embedding-004\` (768-d) via the process default ` +
        "embedder source, 0 fallback degradations; BM25 via `DEFAULT_MEMORY_LEXICAL_LEG`."
    );
  }
  lines.push("");
  const columns = columnKeys;
  lines.push(`| metric | ${columns.join(" | ")} | n |`);
  lines.push(`|---|${columns.map(() => "---:").join("|")}|---:|`);
  for (const k of cutoffs) {
    for (const metric of ["recallAll", "recallAny", "reciprocalRank"] as const) {
      const name = metric === "recallAll" ? `recall_all@${k}` : metric === "recallAny" ? `recall_any@${k}` : `MRR@${k}`;
      const cells = columns.map((column) => fmt(aggregate(lanes.get(column) ?? [], "turn", k, metric).value));
      const n = aggregate(lanes.get(OMEGA_SHIPPING) ?? [], "turn", k, metric).n;
      lines.push(`| ${name} | ${cells.join(" | ")} | ${n} |`);
    }
  }
  lines.push("");
  lines.push("## By the benchmark's own question type — recall_all@10");
  lines.push("");
  lines.push(`| type | ${columns.join(" | ")} | n |`);
  lines.push(`|---|${columns.map(() => "---:").join("|")}|---:|`);
  const byType = new Map<string, Map<string, number>>();
  for (const column of columns) {
    for (const entry of aggregateByType(lanes.get(column) ?? [], "turn", 10, "recallAll")) {
      const row = byType.get(entry.type) ?? new Map<string, number>();
      row.set(column, entry.value);
      row.set("__n", entry.n);
      byType.set(entry.type, row);
    }
  }
  for (const [type, row] of [...byType.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`| ${type} | ${columns.map((c) => fmt(row.get(c) ?? 0)).join(" | ")} | ${row.get("__n") ?? 0} |`);
  }
  if (errors.length > 0) {
    lines.push("");
    lines.push("## cognee search errors (scored as empty rankings, never skipped)");
    lines.push("");
    for (const error of errors.slice(0, 20)) {
      lines.push(`- ${error}`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (process.argv[1] !== undefined && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  // Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
  hardenOmegaEntryPoint({ entry: "cognee-h2h-score" });
  void main();
}
