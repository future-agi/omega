#!/usr/bin/env node
/**
 * `omega-memory-eval` — run the memory evaluation harness and print the honest baseline.
 *
 * Usage:
 *   node dist/memory-eval-cli.js --dataset-root <dir> [options]
 *
 *   --dataset-root <dir>   directory holding locomo/data/locomo10.json and
 *                          longmemeval/data/longmemeval_<split>.json
 *   --benchmarks <list>    comma list of: holdout,formats,livesource,locomo,longmemeval
 *                          (default: holdout,locomo,longmemeval). `livesource` starts a loopback HTTP server and an
 *                          in-process SQLite database; it makes no outbound network call.
 *   --lme-split <name>     oracle | s                                   (default: oracle)
 *   --limit <n>            cap questions per benchmark
 *   --mode <m>             keyword | hybrid                             (default: hybrid)
 *   --store <s>            memory | sqlite-vector: the store the retrieval and held-out lanes measure
 *                          (default: memory, i.e. InMemoryMemoryStore; the format and live-source lanes
 *                          always use the in-memory store)
 *
 *   THE ARM FLAGS are parsed by `memory-eval-flags.ts` and are IDENTICAL in this CLI and in
 *   `memory-eval-resume-cli.ts`; `--help` prints the live table with every default read from its
 *   constant. Every one is tri-state: OMITTING it runs the product default and sends the store an
 *   ABSENT KEY, so the default arm is byte-identically what a shipping caller constructs; a bare or
 *   malformed value THROWS rather than being re-read as `on`.
 *
 *   `--join <on|off>` is the flag whose ABSENCE was itself a finding. `joinCompletion` shipped
 *   default-ON and costs LongMemEval `s` `recall_all@5` −0.2005 (b=93, c=9, p=9.98e-19) at the arm
 *   that ships, and the lane that measured it could not close the attribution through this runner
 *   because no such flag existed. See `docs/programs/memory-eval/JOIN-DEFAULT-2026-07-29.md`.
 *
 *   --cutoffs <list>       default 1,5,10,50
 *   --answer               run the LIVE answering + judging lanes (costs model calls)
 *   --provider <kind>      the model the answering and judge lanes call: codex (default, Codex OAuth),
 *                          vertex (a Vertex AI service account), or an API-key vendor: anthropic, openai,
 *                          gemini, groq, openrouter, xai, deepseek, mistral. See `memory-eval-provider.ts`.
 *   --model <id>           default gpt-5.6-terra with codex, gemini-3.5-flash with vertex; required otherwise
 *   --judge-runs <n>       default 1 (>=3 recommended before publishing)
 *   --context-k <n>        answerer context budget, default 20
 *   --answer-controls      ALSO run the no-memory control arm for every answering lane (M3)
 *   --probe-only           run ONLY the judge discrimination probe
 *   --out <dir>            write report.md and report.json here
 *
 *   THE J-SCORE ARM — the metric the field competes on, at the field's n. The LoCoMo J-score lane
 *   now runs through `buildJScoreReport`, which VALIDATES the judge before it scores anything and
 *   prices the two asymmetries (the answerer's output cap, and our refusals) as report rows.
 *   --answerer-max-output-tokens <n>   REQUIRED with `--answer` for the J-score lane: the generation
 *                          budget the answers were produced under. The columns published BEFORE
 *                          2026-07-29 were made at 256 with the model's reasoning tokens on and 137
 *                          of 1527 answers were cut off by it; every recorded arm on disk now runs at
 *                          1024 with 0 MAX_TOKENS. There is still no default, because a default is
 *                          how that went unnoticed for a programme.
 *   --competitor-max-output-tokens <n> what the systems being compared against used. Printed, never
 *                          used in arithmetic; absent, the report says the asymmetry is unstated.
 *   --cost-ceiling-usd <n> refuse the run BEFORE the first call if the estimate exceeds this.
 *   --price-in / --price-out <usd-per-million>   override the assumed price table for this run.
 *   --judge-validation-only   run the judge validation gate and stop. ~78 calls.
 *
 * There is no offline/mock model. `--answer` and `--probe-only` require a live model's credential
 * (Codex OAuth by default, or what `--provider` names); without one the run fails rather than emitting
 * a number nothing produced. Only a caller of `main` can inject a provider (`MemoryEvalCliDeps`).
 */

import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  answerAll,
  assertJudgeValidated,
  buildAnswerPrompt,
  buildJScoreReport,
  buildReport,
  CHARS_PER_TOKEN,
  estimateJudgeCost,
  holdoutDataset,
  holdoutForeignCorpus,
  HOLDOUT_ITEMS,
  ingestCorpus,
  judgeValidationReport,
  JUDGE_VALIDATION_GATE,
  locomoCategory,
  locomoJScorePrompt,
  LOCOMO_JSCORE_JUDGE,
  LOCOMO_JSCORE_SYSTEM_PROMPT,
  LOCOMO_OFFICIAL_GRADER,
  LOCOMO_SCORED_CATEGORIES,
  longMemEvalJudgePrompt,
  LONGMEMEVAL_OFFICIAL_JUDGE,
  memoryStoreRanker,
  MEMORY_EVAL_HARNESS_VERSION,
  parseJScoreVerdict,
  parseYesNoVerdict,
  PREFLIGHT_ANSWER_CHARS,
  priceFor,
  renderCostEstimate,
  renderSuiteMarkdown,
  runJudge,
  runJudgeDiscriminationProbe,
  runJudgeValidation,
  scoreHoldoutRanking,
  scoreLocomoAnswer,
  suiteToJson,
  totalCost,
  assertCostCeiling,
  type BenchmarkReport,
  type JudgeDefinition,
  type JudgeRequest,
  type JudgeValidationResult,
  type MemoryEvalDataset,
  type ReportMetric
} from "@omega/core/harness-os-memory-eval";
import { hardenOmegaEntryPoint, setDefaultMemoryEmbedderSource, type ModelProvider } from "@omega/core";

import { liveJudgeModel, type LiveModelStats } from "./memory-eval-codex-model.js";
import { MEMORY_EVAL_DEFAULT_MODELS, resolveMemoryEvalProvider } from "./memory-eval-provider.js";
import { armFlags, armFlagUsage, hasFlag } from "./memory-eval-flags.js";
import { JUDGE_DISCRIMINATION_CASES } from "./memory-eval-probe-cases.js";
import { createEvalStore, evalEmbedderFallbacks, evalRetrievalPolicy, evalStoreKind, limitDatasets, loadBenchmarks, runRetrievalLane, systemUnderTest, type RunOptions } from "./memory-eval-run.js";
import { resolveVertexEvalEmbedder } from "./memory-eval-embedder.js";
import { runFormatLane } from "./memory-format-lane.js";
import { runLiveSourceLane } from "./memory-livesource-lane.js";

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
}
const has = hasFlag;

/** The held-out lane. Positive items score recall; negative items score NOT leaking. */
async function runHoldoutLane(options: RunOptions): Promise<BenchmarkReport> {
  const startedAt = new Date().toISOString();
  const dataset = holdoutDataset();
  const { store, release } = await createEvalStore(options);
  await ingestCorpus(store, dataset.corpus, { scope: "workspace", workspaceId: "holdout-tenant-a", runId: options.runId });
  // The other tenant's records exist in the SAME store, under a different workspace. That is the
  // only honest way to test isolation: a leak is possible, and the gate has to stop it.
  await ingestCorpus(store, holdoutForeignCorpus(), {
    scope: "workspace",
    workspaceId: "holdout-tenant-b",
    runId: options.runId
  });
  const ranker = memoryStoreRanker(store, {
    // The policy comes from `evalRetrievalPolicy`, not from a second literal built here. This lane's
    // literal had drifted: it carried `mode` and `strategy` and nothing else, so `--term-specificity`
    // was silently inert on the held-out lane while the report label said `on`. One builder, both lanes.
    label: systemUnderTest(options),
    query: {
      scopes: ["workspace"],
      workspaceId: "holdout-tenant-a",
      retrieval: evalRetrievalPolicy(options)
    }
  });

  const byCategory = new Map<string, number[]>();
  const details: string[] = [];
  for (const item of HOLDOUT_ITEMS) {
    const question = dataset.questions.find((entry) => entry.id === item.id);
    if (question === undefined) {
      continue;
    }
    const returned = await ranker.rank(question, dataset);
    const scored = scoreHoldoutRanking(item, returned, { k: options.contextK, returnedCount: returned.length });
    const bucket = byCategory.get(item.category) ?? [];
    bucket.push(scored.score);
    byCategory.set(item.category, bucket);
    // `requires` is printed because a reader of this report is the person who decides what a 0 means.
    // `supersession` has read 0.0000 for the whole programme and was taken as a verdict on the
    // bi-temporal envelope; its two items are `requires: inference`, and the envelope is not what they
    // exercise. See `held-out.ts`'s header for the four-arm measurement behind that sentence.
    details.push(`${item.id} [${item.category}, requires ${item.requires}] = ${scored.score} :: ${scored.detail}`);
  }
  await release();

  const allScores = [...byCategory.values()].flat();
  // M4 (2026-07-28). The isolation items are NEGATIVE: they score 1 when nothing is returned. An EMPTY
  // STORE therefore scores 2/2 on them, and a null ranker scores the same — measured:
  //   real store 0.5556 (5/9) | EMPTY store 0.2222 (2/9) | null ranker 0.2222 (2/9) | LEAKY store 0.3333
  // So the set's FLOOR is 0.2222, not 0, and `README.md`'s design rule ("every item is built so that a
  // system lacking the capability must FAIL it") is false for 2 of the 9. The items are worth keeping —
  // the leaky arm scores 0/2 on them, so they do catch a real scope break — but the headline must not
  // count a free 2 as capability. Both numbers are published, and the memory-dependent subset is named.
  const memoryDependent = [...byCategory.entries()].filter(([category]) => category !== "isolation");
  const memoryDependentScores = memoryDependent.flatMap(([, values]) => values);
  const metrics: ReportMetric[] = [
    {
      name: `holdout pass rate @k=${options.contextK}`,
      value: allScores.reduce((sum, value) => sum + value, 0) / allScores.length,
      n: allScores.length,
      byType: [...byCategory.entries()].map(([type, values]) => ({
        // The category is labelled with the MECHANISM its items require, derived from the items rather
        // than spelled here, so a category can never be described as testing something its items do
        // not. This is the row that was misread: `supersession (inference)` is a different claim from
        // `supersession`, and only one of them is what the 0.0000 supports.
        type: `${type} (${mechanismsOf(type)})`,
        value: values.reduce((sum, value) => sum + value, 0) / values.length,
        n: values.length
      }))
    },
    {
      name: `memory-dependent subset @k=${options.contextK} (isolation items excluded: an empty store passes them)`,
      value: memoryDependentScores.reduce((sum, value) => sum + value, 0) / memoryDependentScores.length,
      n: memoryDependentScores.length
    },
    {
      name: `[floor] empty-store pass rate @k=${options.contextK} (what a system with NO memory scores)`,
      value: emptyStoreFloor(byCategory) / allScores.length,
      n: allScores.length
    }
  ];
  return buildReport({
    benchmarkId: "omega-mem-holdout",
    split: "v1",
    source: "omega/packages/core/src/harness-os/memory-eval/held-out.ts",
    granularity: "fact",
    systemUnderTest: systemUnderTest(options),
    grader: {
      kind: "labelled-substitute",
      name: "omega held-out rule-based scorer (deterministic, no model)",
      source: "omega/packages/core/src/harness-os/memory-eval/held-out.ts:scoreHoldoutRanking",
      deviations: [
        "Hand-built by this project and not comparable to any published benchmark. Isolation items " +
          "are NEGATIVE: a recall scores 0 and is reported as a leak."
      ]
    },
    denominator: { scored: allScores.length, available: HOLDOUT_ITEMS.length, exclusions: [] },
    metrics,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes: details
  });
}

/**
 * How many held-out items a system with NO memory at all still passes. Exactly the negative (isolation)
 * items: they score 1 when nothing is returned, so returning nothing passes them. Derived from the item
 * set rather than measured, because it is a property of the SCORING RULE, not of any run — and stating
 * it as a floor is what stops a reader reading 5/9 as "five capabilities demonstrated".
 */
function emptyStoreFloor(byCategory: ReadonlyMap<string, readonly number[]>): number {
  return byCategory.get("isolation")?.length ?? 0;
}

/**
 * The mechanisms a held-out CATEGORY's items require, read off the items.
 *
 * Derived, never spelled: a hardcoded label would let the report keep describing a category after its
 * items changed, which is the failure this whole label exists to fix.
 */
function mechanismsOf(category: string): string {
  const values = [...new Set(HOLDOUT_ITEMS.filter((item) => item.category === category).map((item) => item.requires))].sort();
  return values.length === 0 ? "unknown" : values.join("+");
}

/** What a caller of `main` may inject instead of what the command line and the process provide. */
export interface MemoryEvalCliDeps {
  /** The model the answering and judge lanes call, instead of resolving `--provider`. Tests pass a scripted one. */
  readonly provider?: ModelProvider;
  /** The environment credentials are read from. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export async function main(argv: readonly string[] = process.argv.slice(2), deps: MemoryEvalCliDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  if (has(argv, "help")) {
    process.stdout.write(`omega-memory-eval — arm flags\n\n${armFlagUsage()}\n`);
    return;
  }
  // THIS harness is a composition root too, so it installs the same default embedding leg the CLI's
  // `main` installs. Without it an omitted `--embedder` would measure "no embedder" while the product
  // measures "the process's embedder", and the harness would once again be describing an arm nobody
  // ships. No credential ⇒ the source resolves nothing ⇒ the run is exactly the pre-default arm.
  setDefaultMemoryEmbedderSource(() => resolveVertexEvalEmbedder({ ...env }, evalEmbedderFallbacks));
  const datasetRoot = flag(argv, "dataset-root") ?? "";
  const outDir = flag(argv, "out") ?? path.join(process.cwd(), "memory-eval-out");
  const runId = flag(argv, "run-id") ?? `memeval-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`;
  const limitRaw = flag(argv, "limit");
  const store = evalStoreKind(flag(argv, "store"));
  const options: RunOptions = {
    datasetRoot,
    cutoffs: (flag(argv, "cutoffs") ?? "1,5,10,50").split(",").map((value) => Number(value.trim())),
    ...(limitRaw !== undefined ? { questionLimit: Number(limitRaw) } : {}),
    graph: !has(argv, "no-graph"),
    // THE WHOLE ARM, from ONE parser shared with `memory-eval-resume-cli`. Every field is spread
    // conditionally by `armFlags` itself, so an omitted flag is an absent key here too.
    ...armFlags(argv),
    retrievalMode: (flag(argv, "mode") as "keyword" | "hybrid" | undefined) ?? "hybrid",
    judgeRuns: Number(flag(argv, "judge-runs") ?? "1"),
    contextK: Number(flag(argv, "context-k") ?? "20"),
    concurrency: Number(flag(argv, "concurrency") ?? "4"),
    // M3 (2026-07-28). The RETRIEVAL lane has always shipped a chance floor (`shuffleRanker`) and a
    // ceiling (`oracleRanker`) through the identical code path. The ANSWERING lanes shipped ONE arm and
    // reported it. That is how §5's LongMemEval answering number was published as a memory result when a
    // control would have shown it was not: measured after the fact, the SUT scored 0.7333 and an arm with
    // the memory layer REMOVED — the answerer fed the raw corpus order — scored 0.7000. The whole memory
    // layer was worth one question in thirty on that number. Opt-in because it doubles the model spend.
    answerControls: has(argv, "answer-controls"),
    ...(() => {
      const value = flag(argv, "event-time");
      if (value === undefined) return {};
      if (value !== "off" && value !== "annotate" && value !== "phrase-only") {
        throw new Error(`--event-time must be off, annotate or phrase-only, not '${value}'`);
      }
      return { eventTimeResolution: value as "off" | "annotate" | "phrase-only" };
    })(),
    ...(() => {
      const value = flag(argv, "cited-recheck");
      if (value === undefined) return {};
      if (value !== "on" && value !== "off") throw new Error(`--cited-recheck must be on or off, not '${value}'`);
      return { citedRecheck: value === "on" };
    })(),
    ...(store === undefined ? {} : { store }),
    runId
  };
  const requested = (flag(argv, "benchmarks") ?? "holdout,locomo,longmemeval").split(",").map((v) => v.trim());
  const reports: BenchmarkReport[] = [];
  const stats: LiveModelStats = { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, totalLatencyMs: 0 };

  const providerKind = flag(argv, "provider");
  const modelId =
    flag(argv, "model") ??
    deps.provider?.id ??
    MEMORY_EVAL_DEFAULT_MODELS[(providerKind ?? "codex").trim().toLowerCase()] ??
    "";

  // Validated BEFORE any credential is read, as it always was: a missing answerer budget is a usage
  // error, and finding it after the model is wired would make the cheap failure an expensive one.
  const jscore = jscoreOptions(argv, modelId, options);

  let model: ReturnType<typeof liveJudgeModel> | undefined;
  if (has(argv, "answer") || has(argv, "probe-only") || has(argv, "judge-validation-only")) {
    if (deps.provider !== undefined) {
      process.stdout.write(`[memory-eval] live model: ${modelId} via an injected provider (${deps.provider.id})\n`);
      model = liveJudgeModel(deps.provider, { stats });
    } else {
      const setup = await resolveMemoryEvalProvider(providerKind, flag(argv, "model"), env);
      process.stdout.write(`[memory-eval] live model: ${setup.modelId} via ${setup.route}\n`);
      model = liveJudgeModel(setup.provider, { stats });
    }
  }

  // ---- judge validation: the grader is measured BEFORE it grades ------------------------------
  //
  // This runs first, before the discrimination probe and before any answer is generated, because the
  // J-score IS the metric on LoCoMo and an unvalidated grader produces a number that later has to be
  // retracted. `buildJScoreReport` re-asserts the gate, so skipping this block cannot produce a J-score
  // — the throw happens either way, and running it here is what makes the failure cheap.
  let validation: JudgeValidationResult | undefined;
  if (model !== undefined) {
    const validationStartedAt = new Date().toISOString();
    validation = await runJudgeValidation(model, jscore.judge, {
      runs: options.judgeRuns,
      concurrency: options.concurrency
    });
    process.stdout.write(
      `[memory-eval] judge validation (${JUDGE_VALIDATION_GATE.id}): accuracy=${validation.accuracy.toFixed(4)} ` +
        `sensitivity=${validation.sensitivity.toFixed(4)} specificity=${validation.specificity.toFixed(4)} ` +
        `kappa=${validation.kappa.toFixed(4)} unstable=${validation.unstable}/${validation.cases} ` +
        `| floors: constant=${validation.constantFloor.toFixed(4)} ` +
        `lexical=${validation.lexicalFloor.accuracy.toFixed(4)}\n`
    );
    reports.push(judgeValidationReport(validation, { startedAt: validationStartedAt, finishedAt: new Date().toISOString() }));
    if (has(argv, "judge-validation-only")) {
      // Assert AFTER emitting, so a failed gate leaves the table on disk to argue with.
      await emit(outDir, runId, reports, stats);
      assertJudgeValidated(validation);
      return;
    }
  }

  // ---- judge discrimination probe -------------------------------------------------------------
  if (model !== undefined) {
    const judge: JudgeDefinition = {
      provenance: LONGMEMEVAL_OFFICIAL_JUDGE(modelId, 0, options.judgeRuns),
      buildPrompt: (request: JudgeRequest) =>
        longMemEvalJudgePrompt(request.questionType, request.question, request.goldAnswer, request.response, false),
      parse: parseYesNoVerdict
    };
    const probe = await runJudgeDiscriminationProbe(model, judge, JUDGE_DISCRIMINATION_CASES, {
      runs: options.judgeRuns,
      concurrency: options.concurrency
    });
    process.stdout.write(
      `[memory-eval] judge discrimination: accepted_correct=${probe.acceptedCorrect.toFixed(4)} ` +
        `accepted_near_miss=${probe.acceptedNearMiss.toFixed(4)} discrimination=${probe.discrimination.toFixed(4)}\n`
    );
    reports.push(
      buildReport({
        benchmarkId: "judge-discrimination-probe",
        split: "v1",
        source: "omega/packages/bench/src/memory-eval-probe-cases.ts",
        granularity: "fact",
        systemUnderTest: `judge ${modelId}`,
        grader: probe.judge,
        denominator: { scored: probe.cases, available: JUDGE_DISCRIMINATION_CASES.length, exclusions: [] },
        metrics: [
          { name: "accepted_correct (want 1.0)", value: probe.acceptedCorrect, n: probe.cases },
          { name: "accepted_near_miss (want 0.0)", value: probe.acceptedNearMiss, n: probe.cases },
          { name: "discrimination (correct - near_miss)", value: probe.discrimination, n: probe.cases }
        ],
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        notes: [
          "A stub, a fixture or a coin-flip judge scores 0 discrimination by construction; a " +
            "lexical-overlap judge scores below 0 because every near miss shares MORE tokens with " +
            "the gold answer than the correct paraphrase does.",
          ...probe.perCase.map(
            (entry) => `${entry.id}: correct=${entry.correctAccepted} near_miss=${entry.nearMissAccepted}`
          )
        ]
      })
    );
    if (has(argv, "probe-only")) {
      await emit(outDir, runId, reports, stats);
      return;
    }
  }

  // ---- held-out lane ---------------------------------------------------------------------------
  if (requested.includes("holdout")) {
    reports.push(await runHoldoutLane(options));
  }

  // ---- format lane -----------------------------------------------------------------------------
  //
  // The three public benchmarks all ship corpora that are ALREADY TEXT, so none of them can measure
  // whether this layer can read a CSV or an HTML page. This lane is the measurement that absence
  // required; it runs two arms (raw bytes as text, versus the connector seam) through the identical
  // store, ranking law and query. See `dataset-formats.ts`.
  if (requested.includes("formats")) {
    reports.push(...(await runFormatLane(options.cutoffs)));
  }

  // ---- live-source lane ------------------------------------------------------------------------
  //
  // The format lane measures a FILE: bytes already in hand. A live source's defining properties only
  // exist when something is on the other end — a result set with real types, a fact spread across
  // two tables, pages you were not given, boilerplate that only repetition can identify. This lane
  // drives a REAL SQLite database and a REAL HTTP server on a loopback socket through the shipped
  // adapters. See `dataset-livesource.ts`.
  if (requested.includes("livesource")) {
    reports.push(...(await runLiveSourceLane(options.cutoffs)));
  }

  const loaded = await loadBenchmarks(options, {
    locomo: requested.includes("locomo"),
    longmemeval: requested.includes("longmemeval"),
    longMemEvalSplit: flag(argv, "lme-split") ?? "oracle"
  });

  // ---- LoCoMo ----------------------------------------------------------------------------------
  if (loaded.locomo.length > 0) {
    const datasets = limitDatasets(loaded.locomo, options.questionLimit);
    const lane = await runRetrievalLane(datasets, options, {
      benchmarkId: "locomo",
      split: "locomo10",
      source: loaded.sources.locomo ?? "",
      officialGrader: false,
      sessionRollup: false,
      notes: [
        "Category 5 (adversarial) carries no retrievable evidence and is excluded, matching every " +
          "published LoCoMo comparison.",
        "Retrieval on LoCoMo is a labelled SUBSTITUTE: the benchmark publishes no retrieval task."
      ]
    });
    reports.push(lane.report);

    if (model !== undefined && validation !== undefined) {
      reports.push(
        ...(await runLocomoAnswerLanes(datasets, lane.rankings, options, model, modelId, jscore, validation, stats))
      );
    }
  }

  // ---- LongMemEval ----------------------------------------------------------------------------
  if (loaded.longmemeval.length > 0) {
    const datasets = limitDatasets(loaded.longmemeval, options.questionLimit);
    const split = flag(argv, "lme-split") ?? "oracle";
    const lane = await runRetrievalLane(datasets, options, {
      benchmarkId: "longmemeval",
      split,
      source: loaded.sources.longmemeval ?? "",
      officialGrader: true,
      sessionRollup: true,
      notes: [
        "Corpus construction is a port of run_retrieval.py:process_item_flat_index (user turns only, " +
          "1-based all-turn ids, answer/noans rename).",
        "Abstention (`_abs`) questions are excluded from retrieval exactly as upstream excludes them."
      ]
    });
    reports.push(lane.report);

    if (model !== undefined) {
      reports.push(...(await runLongMemEvalAnswerLaneWithPlacement(datasets, lane.rankings, options, model, modelId, split, { outDir, jscore, stats, validation, reports, argv, datasetFile: loaded.sources.longmemeval })));
    }
  }

  await emit(outDir, runId, reports, stats);
}

/**
 * Everything the J-score arm needs that the shared `RunOptions` has no business carrying.
 *
 * `answererMaxOutputTokens` has NO DEFAULT on purpose. The columns published before 2026-07-29 were
 * generated at 256 with the model's own reasoning tokens on, 137 of 1527 answers were cut off by it,
 * and nothing on the row said so. A flag with a default reproduces exactly that failure; a flag that
 * throws cannot. The fault is now closed on the recorded arms — audited 2026-08-02, 23 arm-columns and
 * 26,331 rows, all at 1024, 0 `MAX_TOKENS` — and this flag is a reason it stays closed.
 */
interface JScoreArmOptions {
  readonly judge: JudgeDefinition;
  readonly answererMaxOutputTokens: number;
  readonly competitorMaxOutputTokens?: number;
  readonly costCeilingUsd?: number;
  readonly price: ReturnType<typeof priceFor>;
}

function jscoreOptions(argv: readonly string[], modelId: string, options: RunOptions): JScoreArmOptions {
  const judge: JudgeDefinition = {
    provenance: LOCOMO_JSCORE_JUDGE(modelId, 0, options.judgeRuns),
    system: LOCOMO_JSCORE_SYSTEM_PROMPT,
    buildPrompt: (request) => locomoJScorePrompt(request.question, request.goldAnswer, request.response),
    parse: parseJScoreVerdict
  };
  const capRaw = flag(argv, "answerer-max-output-tokens");
  const cap = Number(capRaw);
  if (has(argv, "answer") && (capRaw === undefined || !Number.isFinite(cap) || cap <= 0)) {
    throw new Error(
      "--answerer-max-output-tokens is REQUIRED with --answer and has no default. It is the generation " +
        "budget the answers are produced under, and it is one of the two asymmetries the J-score arm " +
        "prices: the columns published before 2026-07-29 were made at 256 with reasoning tokens on, " +
        "137 of 1527 answers were cut off by it against 0 for cognee, and nothing on the row said so."
    );
  }
  const competitorRaw = flag(argv, "competitor-max-output-tokens");
  const ceilingRaw = flag(argv, "cost-ceiling-usd");
  const priceIn = flag(argv, "price-in");
  const priceOut = flag(argv, "price-out");
  return {
    judge,
    answererMaxOutputTokens: Number.isFinite(cap) && cap > 0 ? cap : 0,
    ...(competitorRaw !== undefined ? { competitorMaxOutputTokens: Number(competitorRaw) } : {}),
    ...(ceilingRaw !== undefined ? { costCeilingUsd: Number(ceilingRaw) } : {}),
    price: priceFor(modelId, {
      ...(priceIn !== undefined ? { inputUsdPerMillion: Number(priceIn) } : {}),
      ...(priceOut !== undefined ? { outputUsdPerMillion: Number(priceOut) } : {})
    })
  };
}

/** LoCoMo answering, scored twice: official token-F1 AND the industry LLM judge. */
async function runLocomoAnswerLanes(
  datasets: readonly MemoryEvalDataset[],
  rankings: Map<string, readonly string[]>,
  options: RunOptions,
  model: ReturnType<typeof liveJudgeModel>,
  modelId: string,
  jscore: JScoreArmOptions,
  validation: JudgeValidationResult,
  stats: LiveModelStats
): Promise<readonly BenchmarkReport[]> {
  const startedAt = new Date().toISOString();
  const work: { question: Parameters<typeof answerAll>[1][number]["question"]; rankedIds: readonly string[]; corpus: MemoryEvalDataset["corpus"] }[] = [];
  const goldByQuestion = new Map<string, { gold: string; category: number; type: string; text: string }>();
  let available = 0;
  // M9 (closed 2026-07-28). The exclusion count used to be `available - flat.length`, hard-labelled
  // "category 5 (adversarial)". THREE distinct drop paths feed that residual — the cat-5 filter, a missing
  // ranking, and a missing gold — so a sampled zero-evidence question would have been reported to a reader
  // as adversarial. Count each reason where it happens instead of subtracting at the end.
  const dropped = { adversarial: 0, noRanking: 0, noGold: 0 };
  for (const dataset of datasets) {
    for (const question of dataset.questions) {
      available += 1;
      const category = locomoCategory(question);
      if (!LOCOMO_SCORED_CATEGORIES.includes(category)) {
        dropped.adversarial += 1;
        continue;
      }
      const ranking = rankings.get(question.id);
      if (ranking === undefined) {
        dropped.noRanking += 1;
        continue;
      }
      work.push({ question, rankedIds: ranking, corpus: dataset.corpus });
      goldByQuestion.set(question.id, {
        gold: question.goldAnswer,
        category,
        type: question.questionType,
        text: question.text
      });
    }
  }
  // ---- COST PREFLIGHT: say what it costs BEFORE spending it ------------------------------------
  //
  // The reason the published J-score on this benchmark is n=30 and mem0's is n≈1540 is not that thirty is
  // a defensible sample; it is that nobody costed the other 1,497. Both legs are counted from the REAL
  // prompt strings — the answering prompts are built here exactly as `answerAll` will build them, and the
  // judge prompts from the real question and gold with a stand-in response whose length is grounded in the
  // recorded run. Nothing has been spent at this point, so a ceiling breach is free.
  const answeringPrompts = work.map(
    (job) => buildAnswerPrompt(job.question, job.rankedIds, job.corpus, {
      ...answerOptions(options),
      ...(job.question.referenceDate !== undefined ? { referenceDate: job.question.referenceDate } : {})
    }).prompt
  );
  const answeringEstimate = estimateJudgeCost({
    prompts: answeringPrompts,
    runs: 1,
    price: jscore.price,
    outputTokensPerVerdict: Math.ceil(PREFLIGHT_ANSWER_CHARS / CHARS_PER_TOKEN),
    concurrency: options.concurrency
  });
  const judgePreflight = estimateJudgeCost({
    prompts: [...goldByQuestion.values()].map((gold) =>
      locomoJScorePrompt(gold.text, gold.gold, "x".repeat(PREFLIGHT_ANSWER_CHARS))
    ),
    runs: options.judgeRuns,
    price: jscore.price,
    systemPrompt: LOCOMO_JSCORE_SYSTEM_PROMPT,
    concurrency: options.concurrency
  });
  const preflight = totalCost([answeringEstimate, judgePreflight]);
  process.stdout.write(renderCostEstimate(`locomo answering, n=${work.length}`, answeringEstimate));
  process.stdout.write(renderCostEstimate(`locomo J-score judging, n=${work.length} x ${options.judgeRuns} runs`, judgePreflight));
  process.stdout.write(renderCostEstimate("locomo J-score arm TOTAL (before any call)", preflight));
  if (jscore.costCeilingUsd !== undefined) {
    assertCostCeiling(preflight, jscore.costCeilingUsd);
  }

  const attempts = await answerAll(model, work, answerOptions(options));

  // Official, deterministic scorer.
  const officialScores = new Map<string, number[]>();
  for (const attempt of attempts) {
    const gold = goldByQuestion.get(attempt.questionId);
    if (gold === undefined) {
      dropped.noGold += 1;
      continue;
    }
    const bucket = officialScores.get(gold.type) ?? [];
    bucket.push(scoreLocomoAnswer(gold.category, attempt.answer, gold.gold));
    officialScores.set(gold.type, bucket);
  }
  const flat = [...officialScores.values()].flat();
  const officialReport = buildReport({
    benchmarkId: "locomo",
    split: "locomo10 (answering, official scorer)",
    source: datasets[0]?.source ?? "",
    granularity: "turn",
    systemUnderTest: `${systemUnderTest(options)} + answerer ${modelId} @ contextK=${options.contextK}`,
    grader: LOCOMO_OFFICIAL_GRADER,
    denominator: {
      scored: flat.length,
      available,
      exclusions: exclusionsFromDrops(dropped)
    },
    metrics: [
      {
        name: "token-F1 (official)",
        value: flat.reduce((sum, value) => sum + value, 0) / flat.length,
        n: flat.length,
        byType: [...officialScores.entries()].map(([type, values]) => ({
          type,
          value: values.reduce((sum, value) => sum + value, 0) / values.length,
          n: values.length
        }))
      }
    ],
    startedAt,
    finishedAt: new Date().toISOString(),
    notes: ["This is the number LoCoMo's own code produces. Nobody in the field publishes it."]
  });

  // Industry LLM judge (the number everyone else publishes), through the J-SCORE ARM.
  const judge = jscore.judge;
  const requests: JudgeRequest[] = attempts.flatMap((attempt) => {
    const gold = goldByQuestion.get(attempt.questionId);
    return gold === undefined
      ? []
      : [
          {
            questionId: attempt.questionId,
            questionType: gold.type,
            question: gold.text,
            goldAnswer: gold.gold,
            response: attempt.answer
          }
        ];
  });
  const judged = await runJudge(model, judge, requests, { runs: options.judgeRuns, concurrency: options.concurrency });
  const judgedFlat = judged.graded.map((entry) => entry.score);
  // M3: the control arm. LoCoMo's corpus is ~588 turns and contextK=20 is 3.4% of it, so unlike the
  // LongMemEval oracle split this lane genuinely depends on retrieval — but that has to be MEASURED,
  // not asserted, which is what this row is for.
  const control = await answerControlArm(
    options,
    model,
    judge,
    work,
    new Map([...goldByQuestion].map(([id, gold]) => [id, { gold: gold.gold, type: gold.type, text: gold.text }])),
    "locomo answering"
  );
  // The judged cost, recomputed from the prompts that were actually sent rather than from the stand-in
  // the preflight used. This is the figure that lands in the report next to the number.
  const judgeActual = estimateJudgeCost({
    prompts: requests.map((request) => judge.buildPrompt(request)),
    runs: options.judgeRuns,
    price: jscore.price,
    systemPrompt: LOCOMO_JSCORE_SYSTEM_PROMPT,
    concurrency: options.concurrency
  });
  // `buildJScoreReport` re-asserts the validation gate and the truncation floor. Both throws are the
  // point: an unvalidated judge and an instrument-limited answer set cannot reach a published row.
  const judgeReport = buildJScoreReport({
    benchmarkId: "locomo",
    split: "locomo10 (answering, industry J-score)",
    source: datasets[0]?.source ?? "",
    systemUnderTest: `${systemUnderTest(options)} + answerer ${modelId} @ contextK=${options.contextK}, maxOutputTokens=${jscore.answererMaxOutputTokens}`,
    grader: judged.provenance,
    graded: judged.graded,
    attempts,
    validation,
    answererMaxOutputTokens: jscore.answererMaxOutputTokens,
    ...(jscore.competitorMaxOutputTokens !== undefined
      ? { competitorMaxOutputTokens: jscore.competitorMaxOutputTokens }
      : {}),
    available,
    exclusions: exclusionsFromDrops(dropped, judgedFlat.length, flat.length),
    cost: judgeActual,
    // The TOTAL failed-call count for this run, not just the judging leg. `liveJudgeModel` returns the
    // empty string after its retries are exhausted, and an empty string is a wrong ANSWER on the
    // answering leg and a WRONG verdict on the judging leg. Either way a rate limit shows up in the
    // headline as a memory failure, so either one refuses the report.
    judgeCallFailures: stats.failures,
    startedAt,
    finishedAt: new Date().toISOString(),
    ...(control === undefined
      ? {}
      : {
          extraMetrics: [
            {
              name: "[control] NO-MEMORY J-score (same budget, same judge, corpus order)",
              value: control.value,
              n: control.n
            }
          ]
        }),
    extraNotes:
      control === undefined
        ? [
            "NO CONTROL ARM WAS RUN. This number is the answerer AND the memory layer together, and it " +
              "does not say how much of it the memory layer contributed. Re-run with --answer-controls " +
              "before quoting it as a memory result."
          ]
        : [
            `NO-MEMORY control arm (same budget, same judge, raw corpus order) scored ${control.value.toFixed(4)} ` +
              `over n=${control.n}. If that is near the headline, this row is a measurement of the ANSWERER.`
          ]
  });
  return [officialReport, judgeReport];
}

/** What one question contributes to the answering lane, and which arm's context it will carry. */
export interface LongMemEvalAnswerPlan {
  /** Every question, in dataset order. The lane answers all of them — see `fallback`. */
  readonly work: readonly Parameters<typeof answerAll>[1][number][];
  /** Question ids the retrieval lane ranked. These, and only these, carry the MEMORY label. */
  readonly ranked: readonly string[];
  /** Question ids answered over raw corpus order — the CONTROL arm's context — and why. */
  readonly fallback: readonly { readonly questionId: string; readonly reason: string }[];
  readonly meta: ReadonlyMap<string, { gold: string; type: string; text: string; abstention: boolean }>;
  readonly available: number;
}

/**
 * Partition the answering work by WHICH ARM'S CONTEXT each question will actually carry.
 *
 * THE DEFECT THIS REPLACES. The previous rule was one expression — `ranking ?? corpus.map(id)` —
 * and it silently made the no-memory control wear the memory arm's label: raw corpus order is
 * BY CONSTRUCTION what `answerControlArm` below feeds the control. `retrieval.ts` produces no
 * ranking for abstention questions, zero-evidence questions and adapter-excluded ones, so at the
 * published `b775c1d3` run this was 81 of 500 questions — 16.2% of the headline. Re-scored from the
 * recorded rows it cost the published number −0.0120 (0.5860 → 0.5740) and `single-session-assistant`
 * −0.1250 (0.1786 → 0.0536), measured in the 2026-08-12 LongMemEval relabeling pass.
 *
 * The lane still ANSWERS every question — upstream's n=500 denominator and the abstention-accuracy
 * cell both require it — but the memory label's denominator no longer contains a control row.
 *
 * The partition is on `rankings.get(id) === undefined`, which is the runner's own ground truth. The
 * question's labels supply only the REASON string, so a skip branch nobody enumerated here still
 * lands in `fallback` (named generically) instead of being mislabelled as memory.
 */
export function planLongMemEvalAnswerWork(
  datasets: readonly MemoryEvalDataset[],
  rankings: ReadonlyMap<string, readonly string[]>
): LongMemEvalAnswerPlan {
  const work: Parameters<typeof answerAll>[1][number][] = [];
  const meta = new Map<string, { gold: string; type: string; text: string; abstention: boolean }>();
  const ranked: string[] = [];
  const fallback: { questionId: string; reason: string }[] = [];
  let available = 0;
  for (const dataset of datasets) {
    for (const question of dataset.questions) {
      available += 1;
      const ranking = rankings.get(question.id);
      if (ranking === undefined) {
        fallback.push({ questionId: question.id, reason: noRankingReason(question) });
      } else {
        ranked.push(question.id);
      }
      work.push({
        question,
        rankedIds: ranking ?? dataset.corpus.map((item) => item.id),
        corpus: dataset.corpus
      });
      meta.set(question.id, {
        gold: question.goldAnswer,
        type: question.questionType,
        text: question.text,
        abstention: question.abstention === true
      });
    }
  }
  return { work, ranked, fallback, meta, available };
}

/** Why `retrieval.ts` produced no ranking, in its own words, for the report to print. */
function noRankingReason(question: MemoryEvalDataset["questions"][number]): string {
  if (question.abstention === true) {
    return "abstention question has no retrievable evidence (upstream drops it too)";
  }
  if (question.evidenceIds.length === 0) {
    return "no usable evidence labels in source data";
  }
  return question.retrievalExcludedReason ?? "the retrieval lane produced no ranking for this question";
}

/** LongMemEval answering under the official per-type judge prompts. */
export async function runLongMemEvalAnswerLane(
  datasets: readonly MemoryEvalDataset[],
  rankings: Map<string, readonly string[]>,
  options: RunOptions,
  model: ReturnType<typeof liveJudgeModel>,
  modelId: string,
  split: string, recorder?: ContextPlacementRecorder
): Promise<BenchmarkReport> {
  const startedAt = new Date().toISOString();
  const { work, ranked, fallback, meta, available } = planLongMemEvalAnswerWork(datasets, rankings);
  const fallbackIds = new Set(fallback.map((entry) => entry.questionId));
  const attempts = await answerAllPlaced(model, work, answerOptions(options), contextPlacementOf(options), recorder);
  const judge: JudgeDefinition = {
    provenance: LONGMEMEVAL_OFFICIAL_JUDGE(modelId, 0, options.judgeRuns),
    buildPrompt: (request) =>
      longMemEvalJudgePrompt(
        request.questionType,
        request.question,
        request.goldAnswer,
        request.response,
        request.abstention === true
      ),
    parse: parseYesNoVerdict
  };
  const requests: JudgeRequest[] = attempts.flatMap((attempt) => {
    const entry = meta.get(attempt.questionId);
    return entry === undefined
      ? []
      : [
          {
            questionId: attempt.questionId,
            questionType: entry.type,
            question: entry.text,
            goldAnswer: entry.gold,
            response: attempt.answer,
            abstention: entry.abstention
          }
        ];
  });
  const judged = await judgeForLane(model, judge, requests, { runs: options.judgeRuns, concurrency: options.concurrency }, recorder);
  const byType = new Map<string, number[]>();
  for (const entry of judged.graded) {
    const bucket = byType.get(entry.questionType) ?? [];
    bucket.push(entry.score);
    byType.set(entry.questionType, bucket);
  }
  const scores = judged.graded.map((entry) => entry.score);
  const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
  // THE MIX, SPLIT. `graded` holds both populations; the memory label may only carry the rows whose
  // context the memory layer actually chose.
  const rankedScores = judged.graded.filter((entry) => !fallbackIds.has(entry.questionId)).map((entry) => entry.score);
  const fallbackScores = judged.graded.filter((entry) => fallbackIds.has(entry.questionId)).map((entry) => entry.score);
  const mixName =
    fallbackScores.length === 0
      ? "accuracy (official per-type judge)"
      : `accuracy (official per-type judge) — MIXED: ${rankedScores.length} memory-ranked + ${fallbackScores.length} control-context`;
  const control = await answerControlArm(options, model, judge, work, meta, "longmemeval answering");
  const reasonCounts = new Map<string, number>();
  for (const entry of fallback) reasonCounts.set(entry.reason, (reasonCounts.get(entry.reason) ?? 0) + 1);
  return buildReport({
    benchmarkId: "longmemeval",
    split: `${split} (answering, official judge)`,
    source: datasets[0]?.source ?? "",
    granularity: "turn",
    systemUnderTest: `${systemUnderTest(options)} + answerer ${modelId} @ contextK=${options.contextK}${describeContextPlacement(options, recorder)}`,
    grader: judged.provenance,
    denominator: { scored: scores.length, available, exclusions: contextPlacementExclusions(recorder, available - scores.length) },
    metrics: [
      {
        name: mixName,
        value: mean(scores),
        n: scores.length,
        byType: [...byType.entries()].map(([type, values]) => ({
          type,
          value: mean(values),
          n: values.length
        }))
      },
      ...(rankedScores.length === 0
        ? []
        : [
            {
              name: "accuracy on the MEMORY-RANKED questions only (the memory layer's own denominator)",
              value: mean(rankedScores),
              n: rankedScores.length
            }
          ]),
      ...(fallbackScores.length === 0
        ? []
        : [
            {
              name: "accuracy on the CONTROL-CONTEXT fallback questions (raw corpus order, no ranking existed)",
              value: mean(fallbackScores),
              n: fallbackScores.length
            }
          ]),
      ...(control === undefined
        ? []
        : [
            {
              name: "[control] NO-MEMORY accuracy (same budget, same judge, corpus order)",
              value: control.value,
              n: control.n
            }
          ])
    ],
    startedAt,
    finishedAt: new Date().toISOString(),
    notes: [
      `Retrieval budget contextK=${options.contextK}. mem0's own results move LongMemEval from 93.4 ` +
        "at top_200 to 90.4 at top_50, so a number without its k is not a number.",
      ...(fallbackScores.length === 0
        ? ["Every question carried a retrieval ranking: the headline is a pure memory-arm number."]
        : [
            `${fallbackScores.length} of ${scores.length} questions had NO retrieval ranking and were answered over ` +
              `RAW CORPUS ORDER — which is exactly the no-memory control's context. Those rows are NOT a ` +
              `measurement of the memory layer, and the headline above is a MIX of two arms; it is reported ` +
              `because upstream's denominator is every question. Reasons: ` +
              `${[...reasonCounts.entries()].map(([reason, count]) => `${count} × ${reason}`).join("; ")}.`,
            "The memory-ranked-only number has a DIFFERENT DENOMINATOR and is not comparable to any " +
              "full-set number published by upstream or by a competitor."
          ]),
      ...(control === undefined
        ? [
            "NO CONTROL ARM WAS RUN. This number is the answerer AND the memory layer together, and it " +
              "does not say how much of it the memory layer contributed. Re-run with --answer-controls " +
              "before quoting it as a memory result. See docs/programs/memory-eval/VERDICT.md."
          ]
        : [
            `Control arm ran: the same questions, same contextK, same judge, ranked by RAW CORPUS ORDER ` +
              `instead of by the store. The memory layer is worth ${(mean(scores) - control.value).toFixed(4)} ` +
              "on this number; if that is near zero, this is a measurement of the ANSWERER."
          ])
    ]
  });
}

/** An own DATA boolean, or undefined: accessors and inherited values (Object.prototype included) are never read. */
function ownDataBoolean(value: object, key: string): boolean | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") && typeof descriptor.value === "boolean" ? descriptor.value : undefined;
}

/** The answering options every lane and its control share, so an answer-step arm reaches all of them. */
function answerOptions(options: RunOptions): Parameters<typeof answerAll>[2] {
  return {
    contextK: options.contextK,
    concurrency: options.concurrency,
    // Own data only: an inherited or accessor value never becomes an own answer opt-in.
    ...(ownDataBoolean(options, "answerFromRecalledEvidence") === undefined ? {} : { answerFromRecalledEvidence: ownDataBoolean(options, "answerFromRecalledEvidence")! }),
    ...(options.eventTimeResolution === undefined ? {} : { eventTimeResolution: options.eventTimeResolution }),
    ...(options.citedRecheck === undefined ? {} : { citedRecheck: options.citedRecheck })
  };
}

/**
 * M3 — THE MISSING CONTROL ARM.
 *
 * Answer the same questions, with the same budget, the same model and the same judge, but rank the
 * corpus by nothing at all: raw corpus order. That is what "this system has no memory layer" looks like,
 * and it is the only thing that turns an answering score into a statement about memory.
 *
 * Returns `undefined` when the caller did not ask for it, so the cost is opt-in and the report says
 * plainly that no control ran.
 */
async function answerControlArm(
  options: RunOptions,
  model: ReturnType<typeof liveJudgeModel>,
  judge: JudgeDefinition,
  work: readonly Parameters<typeof answerAll>[1][number][],
  meta: ReadonlyMap<string, { gold: string; type: string; text: string; abstention?: boolean }>,
  label: string
): Promise<{ value: number; n: number } | undefined> {
  if (options.answerControls !== true) {
    return undefined;
  }
  process.stdout.write(`[memory-eval] ${label}: running the NO-MEMORY control arm (corpus order)\n`);
  const controlWork = work.map((item) => ({ ...item, rankedIds: item.corpus.map((entry) => entry.id) }));
  const attempts = await answerAll(model, controlWork, answerOptions(options));
  const requests: JudgeRequest[] = attempts.flatMap((attempt) => {
    const entry = meta.get(attempt.questionId);
    return entry === undefined
      ? []
      : [
          {
            questionId: attempt.questionId,
            questionType: entry.type,
            question: entry.text,
            goldAnswer: entry.gold,
            response: attempt.answer,
            ...(entry.abstention !== undefined ? { abstention: entry.abstention } : {})
          }
        ];
  });
  const judged = await runJudge(model, judge, requests, { runs: options.judgeRuns, concurrency: options.concurrency });
  const scores = judged.graded.map((entry) => entry.score);
  if (scores.length === 0) {
    return undefined;
  }
  return { value: scores.reduce((sum, value) => sum + value, 0) / scores.length, n: scores.length };
}

async function emit(
  outDir: string,
  runId: string,
  reports: readonly BenchmarkReport[],
  stats: LiveModelStats
): Promise<void> {
  const suite = { harnessVersion: MEMORY_EVAL_HARNESS_VERSION, runId, reports };
  await mkdir(outDir, { recursive: true });
  // The embedding leg is FAIL-SOFT: a dead network yields a lexical fallback vector under the real
  // embedder's id. An arm that fell back is token overlap wearing a semantic label, so the count is
  // published next to the numbers rather than left for the reader to wonder about.
  const embeddingLine = evalEmbedderFallbacks.count === 0
    ? "Embedder fail-soft fallbacks: 0 (every vector came from the model).\n"
    : `Embedder fail-soft fallbacks: ${evalEmbedderFallbacks.count} — THESE NUMBERS ARE NOT A SEMANTIC ` +
      `MEASUREMENT. First reasons: ${evalEmbedderFallbacks.reasons.join(" | ")}\n`;
  const markdown = `${renderSuiteMarkdown(suite)}\n\n---\n\nLive model calls: ${stats.calls} (failures ${stats.failures}), ` +
    `input tokens ${stats.inputTokens}, output tokens ${stats.outputTokens}, ` +
    `total model latency ${(stats.totalLatencyMs / 1000).toFixed(1)}s.\n${embeddingLine}`;
  await writeFile(path.join(outDir, "report.md"), markdown, "utf8");
  await writeFile(path.join(outDir, "report.json"), suiteToJson(suite), "utf8");
  process.stdout.write(markdown);
  process.stdout.write(`\n[memory-eval] wrote ${path.join(outDir, "report.md")}\n`);
}

/**
 * Turn counted drop reasons into report exclusions, omitting the ones that did not bite.
 *
 * M9: `buildReport` throws when exclusions do not reconcile with `available - scored`, and that check is
 * load-bearing, so any residual left over after the named reasons is reported AS a residual and named
 * "unaccounted" rather than absorbed into a label that happens to be adjacent.
 */
function exclusionsFromDrops(
  dropped: { adversarial: number; noRanking: number; noGold: number },
  scored?: number,
  reference?: number
): { reason: string; count: number }[] {
  const named = [
    { reason: "category 5 (adversarial), excluded by every published comparison", count: dropped.adversarial },
    { reason: "no retrieval ranking was produced for this question", count: dropped.noRanking },
    { reason: "no gold answer was available for this question", count: dropped.noGold }
  ].filter((entry) => entry.count > 0);
  if (scored !== undefined && reference !== undefined && scored !== reference) {
    named.push({ reason: "answered but not returned by the judge", count: reference - scored });
  }
  return named;
}

// ---- --context-placement ---------------------------------------------------------------------
//
// Appended, with its import, below every line the docs cite by number, so no cited line moves. An
// ES module's imports are hoisted: the names below are bound before any statement above runs.
import {
  answerAllPlaced,
  answerPlacedArms,
  assertContextPlacementJudgeGates,
  CONTEXT_PLACEMENT_PREFLIGHT_JUDGE_OUTPUT_TOKENS,
  contextPlacementArms,
  contextPlacementExclusions,
  contextPlacementNotes,
  contextPlacementOf,
  contextPlacementRowFile,
  contextPlacementRows,
  createContextPlacementRecorder,
  describeContextPlacement,
  fileSha256,
  judgeForLane,
  openContextPlacementAnswerLogs,
  placeAnswerPrompt,
  spendGuardedModel,
  writeContextPlacementRows,
  type ContextPlacementRecorder,
} from "./memory-eval-context-placement.js";

/**
 * The LongMemEval answering lane, with `--context-placement` applied when the run set it.
 *
 * Omitted, this IS `runLongMemEvalAnswerLane` with the same arguments: the same requests, the same
 * one report and no extra file. Set, it
 *  - refuses the lane unless the judge passed this run's validation gate and its discrimination probe
 *    scored above 0, before any answer is paid for;
 *  - builds every arm's placed request for every question BEFORE the first answer call, so a prompt
 *    the placement cannot split fails the run before anything is spent;
 *  - prices the lane (every arm's answers at the answer budget, the worst case because this lane sends
 *    no output cap, plus judging at `--judge-runs`) and refuses it over `--cost-ceiling-usd`; then
 *    wraps the model so the lane stops once its provider-reported spend passes that ceiling;
 *  - answers every question in every arm (`answerPlacedArms`: two arms are answered back to back over
 *    the one retrieval, the first arm alternating by question), logging each answer as it lands;
 *  - judges and reports each arm through `runLongMemEvalAnswerLane`, and writes one row per question
 *    to `<out>/context-placement-<arm>.jsonl`, which `memory-eval-context-placement.ts` compares.
 */
async function runLongMemEvalAnswerLaneWithPlacement(
  datasets: readonly MemoryEvalDataset[],
  rankings: Map<string, readonly string[]>,
  options: RunOptions,
  model: ReturnType<typeof liveJudgeModel>,
  modelId: string,
  split: string,
  run: {
    readonly outDir: string;
    readonly jscore: JScoreArmOptions;
    readonly stats: LiveModelStats;
    readonly validation: JudgeValidationResult | undefined;
    readonly reports: readonly BenchmarkReport[];
    readonly argv: readonly string[];
    readonly datasetFile: string | undefined;
  },
): Promise<readonly BenchmarkReport[]> {
  const setting = contextPlacementOf(options);
  if (setting === undefined) {
    return [await runLongMemEvalAnswerLane(datasets, rankings, options, model, modelId, split)];
  }
  if (options.answerControls === true) {
    throw new Error("--context-placement does not shape the --answer-controls arm's requests.");
  }
  assertContextPlacementJudgeGates(run.validation, run.reports);
  const arms = contextPlacementArms(setting);
  const plan = planLongMemEvalAnswerWork(datasets, rankings);
  const placedRequests = arms.flatMap((arm) =>
    plan.work.map((job) => {
      const built = buildAnswerPrompt(job.question, job.rankedIds, job.corpus, {
        ...answerOptions(options),
        ...(job.question.referenceDate !== undefined
          ? { referenceDate: job.question.referenceDate }
          : {}),
      });
      const placed = placeAnswerPrompt(built.prompt, `${job.question.text}`, arm.placement);
      return `${placed.system}\n${placed.prompt}`;
    }),
  );
  const judgePrompts = [...plan.meta.values()].map((entry) =>
    longMemEvalJudgePrompt(
      entry.type,
      entry.text,
      entry.gold,
      "x".repeat(PREFLIGHT_ANSWER_CHARS),
      entry.abstention,
    ),
  );
  const answering = estimateJudgeCost({
    prompts: placedRequests,
    runs: 1,
    price: run.jscore.price,
    outputTokensPerVerdict: run.jscore.answererMaxOutputTokens,
    concurrency: options.concurrency,
  });
  const judging = estimateJudgeCost({
    prompts: arms.flatMap(() => judgePrompts),
    runs: options.judgeRuns,
    price: run.jscore.price,
    outputTokensPerVerdict: CONTEXT_PLACEMENT_PREFLIGHT_JUDGE_OUTPUT_TOKENS,
    concurrency: options.concurrency,
  });
  const preflight = totalCost([answering, judging]);
  process.stdout.write(
    renderCostEstimate(
      `longmemeval answering (context placement ${setting}), n=${plan.work.length} x ${arms.length} arms`,
      answering,
    ),
  );
  process.stdout.write(
    renderCostEstimate(
      `longmemeval judging, n=${plan.meta.size} x ${arms.length} arms x ${options.judgeRuns} runs`,
      judging,
    ),
  );
  process.stdout.write(
    renderCostEstimate("longmemeval answering lane TOTAL (before any answer call)", preflight),
  );
  const ceiling = run.jscore.costCeilingUsd;
  if (ceiling !== undefined) {
    assertCostCeiling(preflight, ceiling);
  }
  const laneModel =
    ceiling === undefined ? model : spendGuardedModel(model, run.stats, run.jscore.price, ceiling);
  const identity = {
    answeredBy: modelId,
    judgeRuns: options.judgeRuns,
    contextK: options.contextK,
    split,
    datasetSha256: await fileSha256(run.datasetFile),
    commit: flag(run.argv, "run-commit") ?? "",
    runId: options.runId,
  };
  const recorders = arms.map((arm) => createContextPlacementRecorder(arm, setting));
  const onAnswer = await openContextPlacementAnswerLogs(run.outDir, recorders);
  const before = { calls: run.stats.calls, failures: run.stats.failures };
  await answerPlacedArms(laneModel, plan.work, answerOptions(options), recorders, onAnswer);
  const answeringPhase = {
    arms: arms.length,
    calls: run.stats.calls - before.calls,
    failures: run.stats.failures - before.failures,
  };
  const reports: BenchmarkReport[] = [];
  for (const recorder of recorders) {
    const report = await runLongMemEvalAnswerLane(
      datasets,
      rankings,
      options,
      laneModel,
      modelId,
      split,
      recorder,
    );
    const rows = contextPlacementRows(recorder, plan, identity);
    const file = contextPlacementRowFile(run.outDir, recorder);
    await writeContextPlacementRows(file, rows);
    process.stdout.write(`[memory-eval] wrote ${file}\n`);
    reports.push({
      ...report,
      notes: [
        ...(report.notes ?? []),
        ...contextPlacementNotes(recorder, rows, file, answeringPhase),
      ],
    });
  }
  return reports;
}

// Run ONLY when this module is the process entry point. `package.json` maps the `omega-memory-eval`
// bin straight at `dist/memory-eval-cli.js`, so `argv[1]` is this file and CLI behaviour is
// unchanged; `realpath` keeps it true through a symlinked bin. Importing the module — which the
// labeling regression test does — must not start a run. This block is the file's last statement, so
// every import, the appended `--context-placement` one included, sits above the code that starts a
// run (`pnpm check:late-imports`).
if (process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  // Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
  hardenOmegaEntryPoint({ entry: "omega-memory-eval" });
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`memory-eval failed: ${String(error)}\n`);
    process.exitCode = 1;
  });
}
