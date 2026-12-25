import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  FileWeakTaskDatasetStore,
  runOmegaSelfLearningLoop,
  computeLifelongRetention,
  isValidRetentionReceipt,
  distillFromPeerTrace,
  type OmegaSelfLearningLoopReceipt,
  type OmegaWeakTaskTrainingCohortPolicy,
  type OmegaLifelongRetentionReport,
  type PeerTrace,
  type SocialLearningTaskDescriptor,
  type SocialLearningCandidate
} from "@omega/core";
import * as heldOut from "./learn-loop-evaluation.js";
import { learnLoopDryRunReport, learnLoopEvaluationReport, learnLoopReceiptReport } from "./learn-loop-reports.js";
import type { LearnLoopEvaluationPlan } from "./learn-loop-reports.js";

/**
 * `omega learn loop` runs the closed self-learning loop from the CLI so CI can gate on it. It loads
 * weak-task rows from a `--dataset` store (the one `omega learn cohort` reads), curates them, splits
 * them by capability into train and held-out rows, and runs {@link runOmegaSelfLearningLoop} with:
 *   - the candidate the user trained on the train rows (`--candidate-model`; this command trains
 *     nothing, and `--train-file` names the file the candidate was trained on), and
 *   - a held-out evaluator: the base model and the candidate each answer every held-out row, by a
 *     model call or from recorded answers (`--outputs`), and each answer is scored against the
 *     row's correction (learn-loop-evaluation.ts). The gate promotes only a candidate that fixes
 *     more held-out rows than it breaks (learn-loop-reports.ts prints each held-out row's two
 *     scores beside the receipt).
 * No row is marked passed or failed without an answer to score: there is no default evaluator, a
 * held-out row that is in the training file is refused, recorded answers must cover every held-out
 * row for both models, and a failed model call stops the run instead of counting as a failed row.
 * `--dry-run` trains and evaluates nothing, prints readiness and the split, and never promotes.
 * Exit 0 on promote only; 1 on reject, a governed early abort, a dry run or a failed model call;
 * 2 on an input to fix (no candidate, a held-out row in the training file, a missing answer).
 */
export interface LearnLoopCommandIo {
  readonly stdout: { write(chunk: string): void };
  /** Where warnings go (default: the process's stderr), so stdout stays one JSON document. */
  readonly stderr?: { write(chunk: string): void };
}

export async function learnLoopCommand(
  args: string[],
  io: LearnLoopCommandIo = { stdout: process.stdout },
  options: LearnLoopCommandOptions = {}
): Promise<number> {
  const first = args[0];
  if (first === "help" || first === "--help" || first === "-h") {
    printLearnLoopHelp(io);
    return 0;
  }

  if (first === "retention") {
    return retentionSubcommand(args.slice(1), io);
  }

  if (first === "imitate") {
    return imitateSubcommand(args.slice(1), io);
  }

  const flags = parseFlags(args);

  const dataset = stringFlag(flags, "dataset");
  if (!dataset) {
    io.stdout.write("error: --dataset <weak-task-store.json> is required\n");
    printLearnLoopHelp(io);
    return 2;
  }

  // The dataset store reads a missing file as an empty dataset; a path that does not exist is an
  // input error, not an empty loop.
  if (!existsSync(dataset)) {
    io.stdout.write(`error: cannot read dataset ${maskEchoedValue(dataset)}: file not found\n`);
    return 2;
  }

  const rows = await new FileWeakTaskDatasetStore(dataset).list();
  const policy = policyFromFlags(flags);

  // Deterministic timestamp keeps the receipt fingerprint reproducible across CI runs when the
  // operator pins it; otherwise the loop stamps `nowIso()` (the fingerprint excludes `at`).
  const at = stringFlag(flags, "at");
  const holdoutRatio = numberFlag(flags, "holdout-ratio");
  const maxRegressions = numberFlag(flags, "max-regressions");
  const minNetImprovement = numberFlag(flags, "min-net-improvement");

  if (args.includes("--dry-run")) {
    const evaluationFlags = ["candidate-model", "outputs", "train-file"].filter((key) => flags[key] !== undefined);
    if (evaluationFlags.length > 0) {
      io.stdout.write(
        `error: --dry-run evaluates nothing, so it takes no ${maskEchoedSpan(evaluationFlags.map((key) => `--${key}`).join(", "))}; ` +
          "leave those out, or drop --dry-run to evaluate the candidate\n"
      );
      return 2;
    }
    io.stdout.write(`${JSON.stringify(learnLoopDryRunReport(rows, policy, holdoutRatio, at), null, 2)}\n`);
    // A dry run is never a promotion: exit 0 means promoted, and CI branches on the exit code alone.
    return 1;
  }

  const plan = evaluationPlanFromFlags(flags);
  if ("error" in plan) {
    io.stdout.write(`error: ${maskEchoedValue(plan.error)}\n`);
    return 2;
  }

  let receipt: OmegaSelfLearningLoopReceipt;
  let evaluation: Record<string, unknown>, scoring: heldOut.LearnLoopEvaluation | undefined;
  let reportPlan = plan;
  try {
    const trainFile = await heldOut.readLearnLoopTrainFile(plan.trainFile);
    const modelIds = [plan.baseModel, plan.candidateModel];
    const source: heldOut.LearnLoopAnswerSource = plan.outputs !== undefined
      ? { kind: "recorded-outputs", path: plan.outputs, outputs: await heldOut.readLearnLoopOutputsFile(plan.outputs) }
      : {
          kind: "models",
          providers: heldOut.buildLearnLoopProviders(
            modelIds,
            options.providerFactory ?? heldOut.defaultLearnLoopProviderFactory,
            options.env ?? process.env
          )
        };
    // The grader is resolved before any answer is fetched, so one that cannot be built exits 2 with nothing evaluated.
    const grader = heldOut.resolveLearnLoopGrader(plan, source, options.providerFactory ?? heldOut.defaultLearnLoopProviderFactory, options.env ?? process.env, io.stderr ?? process.stderr);
    if (grader !== undefined) reportPlan = { ...plan, graderModel: grader.model };
    scoring = heldOut.createLearnLoopEvaluation({ source, trainFile, modelIds, passThreshold: plan.passThreshold, ...(grader !== undefined ? { grader } : {}), datasetRows: rows });
    receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel: plan.baseModel,
      deps: {
        trainer: heldOut.suppliedCandidateTrainer(plan.candidateModel, trainFile, at),
        evaluate: scoring.evaluate
      },
      ...(Object.keys(policy).length > 0 ? { policy } : {}),
      ...(holdoutRatio !== undefined ? { holdoutRatio } : {}),
      ...(maxRegressions !== undefined || minNetImprovement !== undefined
        ? {
            gate: {
              ...(maxRegressions !== undefined ? { maxRegressions } : {}),
              ...(minNetImprovement !== undefined ? { minNetImprovement } : {})
            }
          }
        : {}),
      ...(at !== undefined ? { at } : {}),
      metadata: { mode: "held-out-evaluation", answers: source.kind, source: dataset, trainFile: trainFile.path }
    });
    evaluation = learnLoopEvaluationReport(receipt, reportPlan, source, trainFile, scoring.scored, scoring.graderCalls());
  } catch (error) {
    if (error instanceof heldOut.LearnLoopInputError) {
      io.stdout.write(`error: ${maskEchoedValue(error.message)}\n`);
      return 2;
    }
    if (error instanceof heldOut.LearnLoopEvaluationError) {
      io.stdout.write(`error: ${maskEchoedValue(modelCallFailure(error.message, plan.baseModel, scoring))}\n`);
      return 1;
    }
    throw error;
  }

  const payload = flags.json ? receipt : learnLoopReceiptReport(receipt);
  io.stdout.write(`${JSON.stringify({ ...payload, evaluation }, null, 2)}\n`);

  // Exit-code gateable: 0 only on a clean promote; 1 on reject OR any governed early abort
  // (not-ready / empty-train-split / empty-holdout). CI can branch on the exit code alone.
  return receipt.outcome === "promoted" ? 0 : 1;
}

/** Test seams for the model calls of the held-out evaluation. */
export interface LearnLoopCommandOptions {
  /** Builds the provider for a `<provider>:<model>` spec. Default: `createProviderFromModel(spec, { env })`. */
  readonly providerFactory?: heldOut.LearnLoopProviderFactory;
  /** The environment the providers read their keys from. Default: `process.env`. */
  readonly env?: Record<string, string | undefined>;
}

/** The evaluation flags, or the reason they cannot evaluate a candidate (exit 2, nothing run). */
function evaluationPlanFromFlags(flags: ParsedFlags): LearnLoopEvaluationPlan | { readonly error: string } {
  const candidateModel = stringFlag(flags, "candidate-model");
  const baseModel = stringFlag(flags, "base-model");
  const trainFile = stringFlag(flags, "train-file");
  const outputs = stringFlag(flags, "outputs");
  if (candidateModel === undefined) {
    return {
      error: "omega learn loop needs a candidate to evaluate: pass --candidate-model <id> with --base-model <id> and " +
        "--train-file <train.jsonl>, or --dry-run to see the split without evaluating anything"
    };
  }
  if (baseModel === undefined) {
    return { error: "--base-model <id> is required with --candidate-model: the candidate is compared with it on the held-out rows" };
  }
  if (trainFile === undefined) {
    return {
      error: "--train-file <train.jsonl> is required with --candidate-model: it is the file the candidate was trained on, " +
        "and the loop checks that no held-out row is in it"
    };
  }
  if (candidateModel === baseModel) {
    return { error: `--candidate-model and --base-model are both ${maskEchoedSpan(candidateModel)}; there is nothing to compare` };
  }
  if (outputs === undefined) {
    for (const [flag, spec] of [["--base-model", baseModel], ["--candidate-model", candidateModel]] as const) {
      if (!/^[^:\s]+:\S+$/.test(spec)) {
        return {
          error: `${maskEchoedSpan(flag)} must be <provider>:<model> to be called, for example openai:gpt-6-luna (got ${maskEchoedSpan(JSON.stringify(spec))}); ` +
            "to score recorded answers instead, pass --outputs <outputs.json>"
        };
      }
    }
  }
  const graderModel = stringFlag(flags, "grader-model");
  const overlapScoring = flags["overlap-scoring"] === true;
  if (flags["grader-model"] !== undefined && graderModel === undefined) {
    return { error: "--grader-model must be <provider>:<model>, for example openai:gpt-6-luna (it was given no value)" };
  }
  if (graderModel !== undefined && overlapScoring) {
    return { error: "--overlap-scoring and --grader-model both choose how answers are scored; pass --grader-model to score by meaning, or --overlap-scoring for word overlap, not both" };
  }
  if (graderModel !== undefined && !/^[^:\s]+:\S+$/.test(graderModel)) {
    return { error: `--grader-model must be <provider>:<model>, for example openai:gpt-6-luna (got ${maskEchoedSpan(JSON.stringify(graderModel))})` };
  }
  const rawThreshold = flags["pass-threshold"];
  let passThreshold = heldOut.LEARN_LOOP_DEFAULT_PASS_THRESHOLD;
  if (rawThreshold !== undefined) {
    const value = typeof rawThreshold === "string" ? Number(rawThreshold) : Number.NaN;
    if (!(value > 0 && value <= 1)) {
      return { error: `--pass-threshold must be a number above 0 and at most 1 (got ${maskEchoedSpan(JSON.stringify(rawThreshold))})` };
    }
    passThreshold = value;
  }
  // The gate's net is the candidate's passed held-out rows minus the base model's, so at 1 or more only a
  // candidate that passes more of them is promoted. Below 1 a candidate no better than the base model would be.
  const rawMinNet = flags["min-net-improvement"];
  if (rawMinNet !== undefined) {
    const value = typeof rawMinNet === "string" ? Number(rawMinNet) : Number.NaN;
    if (!(Number.isFinite(value) && value >= 1)) {
      return {
        error: `--min-net-improvement must be a number of at least 1 (got ${maskEchoedSpan(JSON.stringify(rawMinNet))}): omega learn loop promotes ` +
          "a candidate only when it passes more held-out rows than the base model. To accept one that does not, score the " +
          "answers yourself and run omega learn gate"
      };
    }
  }
  return { baseModel, candidateModel, trainFile, ...(outputs !== undefined ? { outputs } : {}), passThreshold, overlapScoring, ...(graderModel !== undefined ? { graderModel } : {}) };
}

function policyFromFlags(flags: ParsedFlags): OmegaWeakTaskTrainingCohortPolicy {
  const policy: {
    minRowsPerCapability?: number;
    minCapabilitiesReady?: number;
    minTotalRows?: number;
    maxRowsPerCapability?: number;
  } = {};
  const minRows = numberFlag(flags, "min-rows-per-capability");
  const minCaps = numberFlag(flags, "min-capabilities-ready");
  const minTotal = numberFlag(flags, "min-total-rows");
  const maxRows = numberFlag(flags, "max-rows-per-capability");
  if (minRows !== undefined) policy.minRowsPerCapability = minRows;
  if (minCaps !== undefined) policy.minCapabilitiesReady = minCaps;
  if (minTotal !== undefined) policy.minTotalRows = minTotal;
  if (maxRows !== undefined) policy.maxRowsPerCapability = maxRows;
  return policy;
}

interface ParsedFlags {
  readonly [key: string]: string | boolean | undefined;
}

function parseFlags(args: string[]): ParsedFlags {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function stringFlag(flags: ParsedFlags, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

function numberFlag(flags: ParsedFlags, key: string): number | undefined {
  const value = flags[key];
  if (typeof value !== "string") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function printLearnLoopHelp(io: LearnLoopCommandIo): void {
  io.stdout.write(
    [
      "omega learn loop — evaluate a candidate model on held-out weak tasks it was not trained on, and promote it",
      "                   only when it beats the base model there",
      "",
      "  omega learn loop --dataset <store.json> --base-model <id> --candidate-model <id> --train-file <train.jsonl>",
      "                   [--grader-model <provider:model> | --overlap-scoring]",
      "                   [--outputs <answers.json>] [--pass-threshold 0.8] [--holdout-ratio 0.2]",
      "                   [--min-rows-per-capability N] [--min-total-rows N] [--min-capabilities-ready N]",
      "                   [--max-regressions 0] [--min-net-improvement 1] [--at <iso>] [--json]",
      "  omega learn loop --dataset <store.json> --dry-run [--holdout-ratio 0.2] [--min-... N] [--json]",
      "",
      "  Curates the dataset and splits it by capability into train and held-out rows. The base model and",
      "  the candidate each answer every held-out row, and each answer is scored against the row's correction",
      "  by meaning, graded by --grader-model, or by --base-model when none is given (an answer equal to the",
      "  correction passes without a call); it",
      "  passes at --pass-threshold, default 0.8. --overlap-scoring scores by the words an answer shares with",
      "  the correction instead and prints a warning: a right answer worded differently can fail and a wrong one",
      "  that repeats the correction's words can pass. Pass one of the two, not both.",
      "  Grading by meaning makes one model call per answer on the grader model, billed to it; --overlap-scoring makes none.",
      "  The promotion gate",
      "  promotes the candidate only when it fixes at least --min-net-improvement more held-out rows than it",
      "  breaks, and breaks no more than --max-regressions. The report lists every held-out row's two scores.",
      "  --min-net-improvement must be at least 1 (a lower value exits 2), so",
      "  a candidate that passes no more held-out rows than the base model is never promoted.",
      "",
      "  This command does not train the candidate. Train it yourself on the --out file of",
      "  `learn export --holdout-out <file>` (the same --holdout-ratio), and pass that file as --train-file:",
      "  the loop refuses (exit 2) when a held-out row is in it.",
      "",
      "  --base-model and --candidate-model are <provider>:<model> specs (for example openai:gpt-6-luna and",
      "  openai:ft:gpt-4o-mini:acme::abc123), called with the provider's key from the environment; each",
      "  held-out task is sent as one user message. With --outputs no model is called: the file holds recorded",
      "  answers, {\"<model id>\": {\"<rowId>\": \"<answer>\"}}, and needs one from both models for every held-out row.",
      "",
      "  --dry-run trains and evaluates nothing: it prints readiness and the train/held-out split, and its",
      "  outcome is \"dry-run\", never a promotion.",
      "",
      "  Exit 0 = promoted; exit 1 = rejected, a governed early abort (not-ready / empty split), a dry run,",
      "  or a model call that failed (nothing is promoted then); exit 2 = an input to fix: no --dataset or a",
      "  dataset file that does not exist, no --candidate-model and no --dry-run, a missing --base-model or",
      "  --train-file, the same model as base and candidate, a model that is not <provider>:<model> (without",
      "  --outputs), both --grader-model and --overlap-scoring, a grader (--grader-model, else --base-model) that is not",
      "  <provider>:<model> or cannot be built,",
      "  --pass-threshold outside (0, 1], --min-net-improvement below 1, an unreadable or empty",
      "  --train-file, a held-out row in --train-file, or a recorded answer missing from --outputs.",
      "",
      "omega learn loop retention — compute lifelong retention score over an ordered stream of loop receipts",
      "",
      "  omega learn loop retention --receipts <receipts.json> [--json]",
      "",
      "  Loads an ordered array of OmegaSelfLearningLoopReceipt objects, runs computeLifelongRetention,",
      "  and prints the retention score (0..1), forgetting count, monotonic-curve status, and per-competency",
      "  retained/regressed summary.",
      "",
      "  Exit 0 = report produced; exit 1 = invalid/missing receipts (fail-closed).",
      "",
      "omega learn loop imitate — distill a transferable skill candidate from a peer's successful trace",
      "",
      "  omega learn loop imitate --peer-trace <trace.json> --task <task.json> [--json]",
      "",
      "  Loads a peer trace and task descriptor from JSON files, runs distillFromPeerTrace (default",
      "  deterministic extractor — no model spend), and prints the distilled candidate skill with the",
      "  transferable pattern, confidence score, and provenance (source: imitation, peer id).",
      "",
      "  FAIL-CLOSED: a failed/unsuccessful peer trace (outcome != \"passed\") prints a \"nothing learned\"",
      "  message and exits 0 (clean non-imitation). The candidate is a PROPOSAL — not auto-adopted.",
      "",
      "  Exit 0 = candidate produced or nothing-learned (fail-closed on failed trace);",
      "  exit 2 = missing required flags; exit 1 = invalid/missing input files.",
      ""
    ].join("\n")
  );
}

// ---------------------------------------------------------------------------
// `omega learn loop retention` subcommand
// ---------------------------------------------------------------------------

/**
 * `omega learn loop retention --receipts <receipts.json> [--json]`
 *
 * Loads an ordered array of {@link OmegaSelfLearningLoopReceipt} objects from a JSON file,
 * runs {@link computeLifelongRetention}, and prints the human-readable retention report or
 * the full JSON artifact (with `--json`).
 *
 * Fail-closed: any missing file, parse error, or invalid receipt array exits non-zero with no
 * partial report.
 *
 * Exit codes:
 *   0 — report produced successfully
 *   1 — invalid or missing receipts (fail-closed)
 *   2 — missing --receipts flag
 */
async function retentionSubcommand(
  args: string[],
  io: LearnLoopCommandIo
): Promise<number> {
  const flags = parseFlags(args);

  if (flags["help"] === true || flags["h"] === true) {
    printRetentionHelp(io);
    return 0;
  }

  const receiptsPath = stringFlag(flags, "receipts");
  if (!receiptsPath) {
    io.stdout.write("error: --receipts <receipts.json> is required\n");
    printRetentionHelp(io);
    return 2;
  }

  // Load the receipts file — fail-closed on any I/O or parse error.
  let raw: string;
  try {
    raw = await readTextFile(receiptsPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stdout.write(`error: could not read receipts file "${maskEchoedValue(receiptsPath)}": ${maskEchoedValue(msg)}\n`);
    return 1;
  }

  let parsed: unknown;
  try {
    parsed = parseJsonText(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stdout.write(`error: receipts file "${maskEchoedValue(receiptsPath)}" is not valid JSON: ${maskEchoedValue(msg)}\n`);
    return 1;
  }

  if (!Array.isArray(parsed)) {
    io.stdout.write("error: receipts file must contain a JSON array of loop receipts\n");
    return 1;
  }

  // Validate each element with the guard from @omega/core.
  const invalid: number[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    if (!isValidRetentionReceipt(parsed[i])) {
      invalid.push(i);
    }
  }
  if (invalid.length > 0) {
    io.stdout.write(
      `error: ${invalid.length} receipt(s) at index(es) [${invalid.join(", ")}] failed validation (missing protocol/loopId/at/outcome)\n`
    );
    return 1;
  }

  const receipts = parsed as OmegaSelfLearningLoopReceipt[];

  const report = computeLifelongRetention({ receipts });

  if (flags["json"] === true) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.stdout.write(`${JSON.stringify(retentionReport(report), null, 2)}\n`);
  }

  return 0;
}

/**
 * Default (non-`--json`) operator report: headline metrics + per-competency retained/regressed.
 */
function retentionReport(report: OmegaLifelongRetentionReport): Record<string, unknown> {
  const retained = report.competencies.filter((c) => c.retained);
  const regressed = report.competencies.filter((c) => !c.retained);
  return {
    reportId: report.reportId,
    retentionScore: report.retentionScore,
    forgettingCount: report.forgettingCount,
    isRisingCurveMonotonic: report.isRisingCurveMonotonic,
    totalCycles: report.totalCycles,
    totalLearnedCompetencies: report.totalLearnedCompetencies,
    retained: retained.map((c) => ({ capability: c.capability, learnedAtCycle: c.learnedAtCycle })),
    regressed: regressed.map((c) => ({
      capability: c.capability,
      learnedAtCycle: c.learnedAtCycle,
      regressedAtCycle: c.regressedAtCycle
    })),
    summary: report.summary
  };
}

function printRetentionHelp(io: LearnLoopCommandIo): void {
  io.stdout.write(
    [
      "omega learn loop retention — compute lifelong retention over an ordered stream of loop receipts",
      "",
      "  omega learn loop retention --receipts <receipts.json> [--json]",
      "",
      "  receipts.json: a JSON array of OmegaSelfLearningLoopReceipt objects in chronological order.",
      "  Each element must have protocol, loopId, at, and outcome fields.",
      "",
      "  Exit 0 = report produced; exit 2 = missing --receipts; exit 1 = invalid file/receipts.",
      ""
    ].join("\n")
  );
}

// ---------------------------------------------------------------------------
// `omega learn loop imitate` subcommand
// ---------------------------------------------------------------------------

/**
 * `omega learn loop imitate --peer-trace <trace.json> --task <task.json> [--json]`
 *
 * Loads a peer's trace and a task descriptor from JSON files, runs
 * {@link distillFromPeerTrace} with the default deterministic extractor (no model spend),
 * and prints the distilled candidate skill proposal.
 *
 * FAIL-CLOSED contract:
 *   - A FAILED peer trace (outcome != "passed") prints a "nothing learned" message and exits 0.
 *     We never imitate failure.
 *   - Missing or invalid input exits non-zero (2 for missing flags, 1 for bad files).
 *   - The candidate is a PROPOSAL — never auto-adopted. Output makes this explicit.
 *
 * Exit codes:
 *   0 — candidate produced (successful peer trace distilled) OR nothing-learned (failed trace)
 *   1 — invalid or missing input file (fail-closed)
 *   2 — missing --peer-trace or --task flag
 */
async function imitateSubcommand(
  args: string[],
  io: LearnLoopCommandIo
): Promise<number> {
  const flags = parseFlags(args);

  if (flags["help"] === true || flags["h"] === true) {
    printImitateHelp(io);
    return 0;
  }

  const peerTracePath = stringFlag(flags, "peer-trace");
  const taskPath = stringFlag(flags, "task");

  if (!peerTracePath || !taskPath) {
    if (!peerTracePath) {
      io.stdout.write("error: --peer-trace <trace.json> is required\n");
    }
    if (!taskPath) {
      io.stdout.write("error: --task <task.json> is required\n");
    }
    printImitateHelp(io);
    return 2;
  }

  // Load peer trace — fail-closed on any I/O or parse error.
  let rawTrace: string;
  try {
    rawTrace = await readFile(peerTracePath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stdout.write(`error: could not read peer trace file "${maskEchoedValue(peerTracePath)}": ${maskEchoedValue(msg)}\n`);
    return 1;
  }

  let peerTrace: PeerTrace;
  try {
    const parsed = parseJsonText(rawTrace);
    if (!isValidPeerTrace(parsed)) {
      io.stdout.write(
        `error: peer trace file "${maskEchoedSpan(peerTracePath)}" is missing required fields (peerId, steps, outcome)\n`
      );
      return 1;
    }
    peerTrace = parsed as PeerTrace;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stdout.write(`error: peer trace file "${maskEchoedValue(peerTracePath)}" is not valid JSON: ${maskEchoedValue(msg)}\n`);
    return 1;
  }

  // Load task descriptor — fail-closed on any I/O or parse error.
  let rawTask: string;
  try {
    rawTask = await readFile(taskPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stdout.write(`error: could not read task file "${maskEchoedValue(taskPath)}": ${maskEchoedValue(msg)}\n`);
    return 1;
  }

  let task: SocialLearningTaskDescriptor;
  try {
    const parsed = parseJsonText(rawTask);
    if (!isValidTaskDescriptor(parsed)) {
      io.stdout.write(
        `error: task file "${maskEchoedSpan(taskPath)}" is missing required fields (taskId, taskName)\n`
      );
      return 1;
    }
    task = parsed as SocialLearningTaskDescriptor;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stdout.write(`error: task file "${maskEchoedValue(taskPath)}" is not valid JSON: ${maskEchoedValue(msg)}\n`);
    return 1;
  }

  // FAIL-CLOSED: only imitate a successful trace.
  if (peerTrace.outcome !== "passed") {
    const nothingLearned = {
      nothingLearned: true,
      reason: `Peer trace outcome is "${peerTrace.outcome}" — only successful traces (outcome: "passed") are imitated. Fail-closed: no candidate produced.`,
      peerId: peerTrace.peerId,
      taskId: task.taskId
    };
    io.stdout.write(`${JSON.stringify(nothingLearned, null, 2)}\n`);
    return 0;
  }

  // Distill the candidate using the default deterministic extractor (no model spend).
  const candidate = distillFromPeerTrace({ trace: peerTrace, task });

  // The gate default accepts all proposals from successful traces, so candidate should always
  // be defined here. Guard defensively.
  if (candidate === undefined) {
    const nothingLearned = {
      nothingLearned: true,
      reason: "Discernment gate suppressed the candidate.",
      peerId: peerTrace.peerId,
      taskId: task.taskId
    };
    io.stdout.write(`${JSON.stringify(nothingLearned, null, 2)}\n`);
    return 0;
  }

  if (flags["json"] === true) {
    io.stdout.write(`${JSON.stringify(candidate, null, 2)}\n`);
  } else {
    io.stdout.write(`${JSON.stringify(imitateCandidateReport(candidate), null, 2)}\n`);
  }

  return 0;
}

/**
 * Default (non-`--json`) operator report for an imitation candidate.
 * Surfaces the transferable pattern, confidence, provenance, and the explicit PROPOSAL notice.
 */
function imitateCandidateReport(candidate: SocialLearningCandidate): Record<string, unknown> {
  return {
    candidateId: candidate.id,
    status: candidate.status,
    proposalNotice: "This is a PROPOSAL — not auto-adopted. Review and promote via your discernment gate.",
    pattern: candidate.pattern,
    skillSummary: candidate.skillSummary,
    confidence: candidate.confidence,
    provenance: {
      source: candidate.provenance.source,
      peerId: candidate.provenance.peerId,
      ...(candidate.provenance.peerLabel !== undefined ? { peerLabel: candidate.provenance.peerLabel } : {}),
      taskId: candidate.provenance.taskId,
      taskName: candidate.provenance.taskName,
      protocol: candidate.provenance.protocol
    },
    tags: candidate.tags,
    createdAt: candidate.createdAt,
    evidence: candidate.evidence
  };
}

/** Minimal structural guard for a PeerTrace object. */
function isValidPeerTrace(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["peerId"] === "string" &&
    Array.isArray(v["steps"]) &&
    typeof v["outcome"] === "string"
  );
}

/** Minimal structural guard for a SocialLearningTaskDescriptor object. */
function isValidTaskDescriptor(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v["taskId"] === "string" && typeof v["taskName"] === "string";
}

function printImitateHelp(io: LearnLoopCommandIo): void {
  io.stdout.write(
    [
      "omega learn loop imitate — distill a transferable skill candidate from a peer's successful trace",
      "",
      "  omega learn loop imitate --peer-trace <trace.json> --task <task.json> [--json]",
      "",
      "  peer-trace.json: a PeerTrace object with peerId, steps (array), and outcome fields.",
      "  task.json: a SocialLearningTaskDescriptor with taskId and taskName fields.",
      "",
      "  FAIL-CLOSED: only a successful peer trace (outcome: \"passed\") yields a candidate.",
      "  A failed/unknown outcome prints \"nothing learned\" and exits 0.",
      "  The candidate is a PROPOSAL — not auto-adopted.",
      "",
      "  Exit 0 = candidate produced or nothing-learned; exit 2 = missing flags; exit 1 = invalid input.",
      ""
    ].join("\n")
  );
}

// Kept below the subcommands so the learnLoopCommand lines the docs cite stay where they are.
/**
 * The error for a failed model call (exit 1). The loop scores the base model on every held-out row before it calls
 * the candidate, so when the candidate's call fails the base model's score is real: say so, with the score, and that
 * nothing was promoted. When the base model's own call failed, nothing was scored.
 */
function modelCallFailure(reason: string, baseModel: string, scoring: heldOut.LearnLoopEvaluation | undefined): string {
  const baseline = scoring?.scored.get(baseModel);
  if (reason.startsWith("the grader ")) return `${reason}; nothing was promoted`;
  if (baseline === undefined) return `${reason}; nothing was scored or promoted`;
  const results = Object.values(baseline);
  const passed = results.filter((result) => result.passed).length;
  return `the base model ${baseModel} was scored (${passed} of ${results.length} held-out rows passed), but the candidate failed: ` +
    `${reason}. Nothing was promoted. Fix the candidate's model call, then run omega learn loop again.`;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";

// Imported last (hoisted) so the lines above keep their numbers.
import { parseJsonText, readTextFile } from "./json-file.js";
