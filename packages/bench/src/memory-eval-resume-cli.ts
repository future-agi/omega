/**
 * `omega-memory-eval-resume` — CLI for the sharded, resumable retrieval lane.
 *
 * The whole-corpus CLI (`memory-eval-cli.ts`) is the right tool when the run finishes in one sitting.
 * This one exists for the run that does NOT: the cognee head-to-head measured ~17 h and ~205k LLM
 * calls for LongMemEval at scale, and reached 343 of 1527 LoCoMo questions before it was written up.
 * A run that must restart from zero is a run that never reports a full denominator.
 *
 * Usage:
 *   tsx packages/bench/src/memory-eval-resume-cli.ts \
 *     --dataset-root <dir> --benchmark longmemeval --lme-split s \
 *     --shards 20 --state ./.omega/resume/lme-s --out ./out/lme-s
 *
 *   --benchmark <b>     longmemeval | locomo
 *   --lme-split <name>  oracle | s                                (default: s)
 *   --shards <n>        how many pieces to cut the dataset list into (default: 10)
 *   --only-shard <i>    run exactly ONE shard (0-based) and stop without merging. Several machines or
 *                       sittings can share one --state directory; any later run without this flag
 *                       merges whatever is complete.
 *   --state <dir>       where shard checkpoints live. REQUIRED — resumption is the point.
 *   --out <dir>         write report.md / report.json for the merge
 *   --limit <n>         cap questions (stratified), same law as the whole-corpus CLI
 *   --cutoffs <list>    default 1,5,10,50
 *
 *   THE ARM FLAGS come from `memory-eval-flags.ts`, the SAME parser `memory-eval-cli` uses, so a
 *   sharded run and a whole-corpus run cannot describe different systems under test and neither can
 *   express an arm the other cannot. `--help` prints the live table. This CLI used to carry its own
 *   copy of `strategyFlag` and neither copy could reach `joinCompletion`, which is how a −0.2005
 *   LongMemEval regression became unmeasurable by the harness that published every number carrying it.
 *
 * Makes no model call by itself. A partial merge is LABELLED partial in the report notes and its
 * denominator is what was actually run.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { renderSuiteMarkdown, suiteToJson, MEMORY_EVAL_HARNESS_VERSION } from "@omega/core/harness-os-memory-eval";
import { createId, hardenOmegaEntryPoint, setDefaultMemoryEmbedderSource } from "@omega/core";

import { resolveVertexEvalEmbedder } from "./memory-eval-embedder.js";
import { armFlags, armFlagUsage, flagValue as flag, hasFlag as has } from "./memory-eval-flags.js";
import { runResumableLane } from "./memory-eval-resume.js";
import { evalEmbedderFallbacks, limitDatasets, loadBenchmarks, retrievalGrader, type RunOptions } from "./memory-eval-run.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (has(argv, "help")) {
    process.stdout.write(`omega-memory-eval-resume — arm flags\n\n${armFlagUsage()}\n`);
    return;
  }
  // THE SAME COMPOSITION ROOT `memory-eval-cli` installs, and its ABSENCE here was the same class of
  // defect as the missing `--join` flag, found by the same audit.
  //
  // Without this line an omitted `--embedder` resolved to NOTHING in this CLI and to the PROCESS'S
  // EMBEDDER in the whole-corpus CLI. Two runners, two different default arms, and a `System under
  // test:` label that reads `embedder=default(none)` on one and `default(vertex-embedder:...)` on the
  // other — so a sharded "default arm" run and a whole-corpus "default arm" run were measuring the
  // embedding leg off and on respectively, while this file's own docstring promised "the same arm
  // flags, with the same defaults, so a sharded run and a whole-corpus run describe the same system
  // under test". No credential ⇒ the source resolves nothing ⇒ the run is exactly the pre-default arm,
  // which is what makes this safe to add rather than a silent change of every past sharded number's
  // meaning: a run with no credential is unaffected.
  setDefaultMemoryEmbedderSource(() => resolveVertexEvalEmbedder(process.env, evalEmbedderFallbacks));
  const datasetRoot = flag(argv, "dataset-root");
  const stateDir = flag(argv, "state");
  const benchmark = flag(argv, "benchmark") ?? "longmemeval";
  if (datasetRoot === undefined) {
    throw new Error("--dataset-root is required");
  }
  if (stateDir === undefined) {
    throw new Error("--state <dir> is required: without a checkpoint directory nothing can resume");
  }
  if (benchmark !== "longmemeval" && benchmark !== "locomo") {
    throw new Error(`--benchmark must be longmemeval or locomo, got "${benchmark}"`);
  }
  const shards = Number(flag(argv, "shards") ?? 10);
  const onlyShardRaw = flag(argv, "only-shard");
  const limitRaw = flag(argv, "limit");
  const lmeSplit = flag(argv, "lme-split") ?? "s";
  const modeRaw = flag(argv, "mode") ?? "hybrid";
  if (modeRaw !== "hybrid" && modeRaw !== "keyword") {
    throw new Error(`--mode must be hybrid or keyword, got "${modeRaw}"`);
  }
  // The shared arm table lists `--context-placement` for both CLIs, but it shapes the answering lane
  // and this CLI has none: accepted here it would parse and change nothing while reading as an arm.
  if (has(argv, "context-placement")) {
    throw new Error("--context-placement is a memory-eval-cli answering flag; this CLI runs no answering lane.");
  }

  const options: RunOptions = {
    datasetRoot,
    cutoffs: (flag(argv, "cutoffs") ?? "1,5,10,50").split(",").map((value) => Number(value.trim())),
    ...(limitRaw === undefined ? {} : { questionLimit: Number(limitRaw) }),
    graph: !has(argv, "no-graph"),
    ...armFlags(argv),
    retrievalMode: modeRaw,
    judgeRuns: 1,
    contextK: 20,
    concurrency: 4,
    runId: createId("memory-eval-resume")
  };

  const loaded = await loadBenchmarks(options, {
    locomo: benchmark === "locomo",
    longmemeval: benchmark === "longmemeval",
    longMemEvalSplit: lmeSplit
  });
  const all = benchmark === "locomo" ? loaded.locomo : loaded.longmemeval;
  const datasets = limitDatasets(all, options.questionLimit);
  const meta =
    benchmark === "locomo"
      ? {
          benchmarkId: "locomo",
          split: "locomo10",
          source: loaded.sources.locomo ?? "",
          notes: [] as readonly string[],
          officialGrader: false,
          sessionRollup: false
        }
      : {
          benchmarkId: "longmemeval",
          split: lmeSplit,
          source: loaded.sources.longmemeval ?? "",
          notes: [] as readonly string[],
          officialGrader: true,
          sessionRollup: false
        };

  const outcome = await runResumableLane({
    datasets,
    options,
    meta,
    grader: retrievalGrader(meta.officialGrader),
    shards,
    stateDir,
    ...(onlyShardRaw === undefined ? {} : { onlyShard: Number(onlyShardRaw) })
  });

  process.stderr.write(`[resume] ${outcome.completed} of ${outcome.total} shards complete\n`);
  if (outcome.report === undefined) {
    process.stderr.write("[resume] --only-shard given: checkpoint written, no merge attempted\n");
    return;
  }
  const suite = {
    harnessVersion: MEMORY_EVAL_HARNESS_VERSION,
    runId: options.runId,
    reports: [outcome.report]
  };
  // THE EMBEDDING LEG IS FAIL-SOFT, AND THIS RUNNER NEVER SAID SO.
  //
  // `memory-eval-cli`'s `emit` prints the fail-soft count next to its numbers, because a dead network
  // yields a LEXICAL HASH VECTOR under the real embedder's id — an arm that fell back is token overlap
  // wearing a semantic label. This CLI counted the same fallbacks into the same module-level counter and
  // printed nothing, so a sharded run could report a semantic column measured partly on hash vectors
  // with nothing in the output able to say so. Found while trying to prove "0 degradations" for a
  // sharded arm and discovering the number had never been emitted.
  //
  // It goes to stderr AND into the report notes, so it survives into `report.json` rather than only into
  // whatever scrollback the operator kept.
  const embeddingLine = evalEmbedderFallbacks.count === 0
    ? "Embedder fail-soft fallbacks: 0 (every vector came from the model)."
    : `Embedder fail-soft fallbacks: ${evalEmbedderFallbacks.count} — THESE NUMBERS ARE NOT A SEMANTIC ` +
      `MEASUREMENT. First reasons: ${evalEmbedderFallbacks.reasons.join(" | ")}`;
  const markdown = `${renderSuiteMarkdown(suite)}\n\n> ${embeddingLine}\n`;
  process.stdout.write(`${markdown}\n`);
  process.stderr.write(`[resume] ${embeddingLine}\n`);
  const out = flag(argv, "out");
  if (out !== undefined) {
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, "report.md"), `${markdown}\n`, "utf8");
    // `suiteToJson` ALREADY returns serialized JSON. Re-stringifying it produced a file whose whole
    // content was one escaped string — valid JSON that no reader could use. Caught by trying to read it.
    await writeFile(path.join(out, "report.json"), `${suiteToJson(suite)}\n`, "utf8");
    process.stderr.write(`[resume] wrote ${path.join(out, "report.md")}\n`);
  }
}

// Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
hardenOmegaEntryPoint({ entry: "omega-memory-eval-resume" });
void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
