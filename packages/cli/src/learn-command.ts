import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import {
  FileWeakTaskDatasetStore,
  createOmegaAdaptationPromotionGate,
  createOmegaWeakTaskTrainingCohort,
  summarizeOmegaAdaptationPromotionGate,
  summarizeOmegaWeakTaskTrainingCohort,
  weakTaskCohortHoldoutSplit,
  weakTaskCohortToTrainingExport,
  type OmegaHoldoutResult,
  type OmegaTrainingExportFormat,
  type OmegaWeakTaskTrainingCohortPolicy
} from "@omega/core";

/**
 * `omega learn` — make the model-learning dataset pipeline operator-accessible from the CLI:
 * load accumulated weak-task rows from a dataset store, curate them into a training cohort, and
 * export a fine-tune-ready JSONL (with optional held-out split). This is the CLI surface over
 * the @omega/core/weak-task-training-cohort primitives (curation → readiness → export → split).
 */
export interface LearnCommandIo {
  readonly stdout: { write(chunk: string): void };
}

export async function learnCommand(args: string[], io: LearnCommandIo = { stdout: process.stdout }): Promise<number> {
  const command = args[0];
  const rest = args.slice(1);

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printLearnHelp(io);
    return 0;
  }
  if (command !== "cohort" && command !== "export" && command !== "gate") {
    io.stdout.write(`Unknown learn subcommand: ${maskEchoedValue(command)}\n`);
    printLearnHelp(io);
    return 2;
  }

  const flags = parseFlags(rest);

  if (command === "gate") {
    const baselinePath = stringFlag(flags, "baseline");
    const candidatePath = stringFlag(flags, "candidate");
    if (!baselinePath || !candidatePath) {
      io.stdout.write("error: --baseline <results.json> and --candidate <results.json> are required\n");
      return 2;
    }
    const scoreOptions = scoreOptionFlags(flags, io);
    const baseline = scoreOptions && (await readResultsFile(baselinePath, io));
    const candidate = baseline && (await readResultsFile(candidatePath, io));
    if (!scoreOptions || !baseline || !candidate) return 2;
    const maxRegressions = numberFlag(flags, "max-regressions");
    const minNetImprovement = numberFlag(flags, "min-net-improvement");
    const gate = createOmegaAdaptationPromotionGate({
      baseline,
      candidate,
      ...(maxRegressions !== undefined ? { maxRegressions } : {}),
      ...(minNetImprovement !== undefined ? { minNetImprovement } : {}),
      ...scoreOptions,
      ...(stringFlag(flags, "label") !== undefined ? { candidateLabel: stringFlag(flags, "label")! } : {})
    });
    io.stdout.write(`${JSON.stringify(flags.json ? gate : summarizeOmegaAdaptationPromotionGate(gate), null, 2)}\n`);
    return gate.decision === "promote" ? 0 : 1; // non-zero exit on reject so CI/operators can gate on it
  }

  const dataset = stringFlag(flags, "dataset");
  if (!dataset) {
    io.stdout.write("error: --dataset <weak-task-store.json> is required\n");
    return 2;
  }
  // The dataset store reads a missing file as an empty dataset, so a typo in the path would curate
  // (and export) nothing and exit 0. A path that does not exist is an input error.
  if (!existsSync(dataset)) {
    io.stdout.write(`error: cannot read dataset ${maskEchoedValue(dataset)}: file not found\n`);
    return 2;
  }

  const rows = await new FileWeakTaskDatasetStore(dataset).list();
  const policy = policyFromFlags(flags);
  const cohort = createOmegaWeakTaskTrainingCohort({ rows, policy });

  if (command === "cohort") {
    const payload = flags.json ? cohort : summarizeOmegaWeakTaskTrainingCohort(cohort);
    io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  // command === "export"
  const format = (stringFlag(flags, "format") as OmegaTrainingExportFormat | undefined) ?? "openai-chat";
  const out = stringFlag(flags, "out");
  const holdoutOut = stringFlag(flags, "holdout-out");

  if (holdoutOut) {
    const holdoutRatio = numberFlag(flags, "holdout-ratio") ?? 0.2;
    const split = weakTaskCohortHoldoutSplit(cohort, rows, { holdoutRatio });
    const train = weakTaskCohortToTrainingExport(cohort, rows, { format, rowIds: split.trainRowIds });
    const holdout = weakTaskCohortToTrainingExport(cohort, rows, { format, rowIds: split.holdoutRowIds });
    if (out) await writeFile(out, `${train.jsonl}\n`, "utf8");
    await writeFile(holdoutOut, `${holdout.jsonl}\n`, "utf8");
    io.stdout.write(
      `${JSON.stringify({ readyForTraining: cohort.readyForTraining, trainRows: train.rowCount, holdoutRows: holdout.rowCount, holdoutRatio, out: out ?? null, holdoutOut }, null, 2)}\n`
    );
    return 0;
  }

  const exported = weakTaskCohortToTrainingExport(cohort, rows, { format });
  if (out) {
    await writeFile(out, `${exported.jsonl}\n`, "utf8");
    io.stdout.write(`${JSON.stringify({ readyForTraining: cohort.readyForTraining, rows: exported.rowCount, out }, null, 2)}\n`);
  } else {
    io.stdout.write(`${exported.jsonl}\n`);
  }
  return 0;
}

function policyFromFlags(flags: ParsedFlags): OmegaWeakTaskTrainingCohortPolicy {
  const policy: { minRowsPerCapability?: number; minCapabilitiesReady?: number; minTotalRows?: number; maxRowsPerCapability?: number } = {};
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
    if (next !== undefined && !next.startsWith("--") && key.split("=")[0] !== "allow-one-sided-scores") {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

async function readResultsFile(filePath: string, io: LearnCommandIo): Promise<Record<string, OmegaHoldoutResult> | undefined> {
  const text = await readTextFile(filePath);
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // JSON has no NaN or Infinity, so a results file holding one fails here.
    io.stdout.write(`error: ${maskEchoedValue(filePath)}: not valid JSON (write each score as a number from 0 to 1)\n`);
    return undefined;
  }
  const results: Record<string, OmegaHoldoutResult> = {};
  for (const [taskId, value] of Object.entries(raw)) {
    if (typeof value === "boolean") {
      results[taskId] = { passed: value };
    } else if (value !== null && typeof value === "object") {
      const v = value as { passed?: unknown; score?: unknown; scores?: unknown };
      const problem = resultProblem(v);
      if (problem !== undefined) {
        io.stdout.write(`error: ${maskEchoedValue(filePath)}: task ${maskEchoedValue(taskId)}: ${problem}\n`);
        return undefined;
      }
      results[taskId] = {
        passed: v.passed as boolean,
        ...(Object.hasOwn(v, "score") ? { score: v.score as number } : {}),
        ...(Array.isArray(v.scores) ? { scores: v.scores as number[] } : {})
      };
    }
  }
  return results;
}

/** What is wrong with one task's result, if anything. A `score` key that is present must hold a score. */
function resultProblem(v: { passed?: unknown; score?: unknown; scores?: unknown }): string | undefined {
  if (typeof v.passed !== "boolean") return "passed must be true or false";
  const isNumber = (item: unknown): item is number => typeof item === "number" && Number.isFinite(item);
  const inRange = (item: number): boolean => item >= 0 && item <= 1;
  if (Object.hasOwn(v, "score") && !isNumber(v.score)) return "score must be a finite number";
  const scores = v.scores;
  if (scores != null && !(Array.isArray(scores) && scores.every(isNumber))) return "scores must be an array of finite numbers";
  if (isNumber(v.score) && !inRange(v.score)) return "score must be from 0 to 1";
  if (Array.isArray(scores) && !(scores as number[]).every(inRange)) return "scores must be from 0 to 1";
  return undefined;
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

function printLearnHelp(io: LearnCommandIo): void {
  io.stdout.write(
    [
      "omega learn — model-learning dataset pipeline (weak tasks → curated cohort → training data)",
      "",
      "  omega learn cohort --dataset <store.json> [--min-rows-per-capability N] [--min-total-rows N] [--json]",
      "      Curate the weak-task dataset into a training cohort and print readiness.",
      "  omega learn export --dataset <store.json> [--out train.jsonl] [--holdout-out holdout.jsonl]",
      "                     [--holdout-ratio 0.2] [--format openai-chat|prompt-completion]",
      "      Export a fine-tune-ready JSONL for the curated rows; with --holdout-out, split train/holdout.",
      "  omega learn gate --baseline <results.json> --candidate <results.json>",
      "                   [--max-regressions 0] [--min-net-improvement 1] [--score-tolerance 0.05]",
      "                   [--max-score-variance 0.05] [--allow-one-sided-scores] [--json]",
      "      Anti-forgetting promotion gate: compare baseline vs candidate holdout results",
      "      ({\"taskId\": {\"passed\": true|false, \"score\": n, \"scores\": [n, ...]}}; scores optional, 0 to 1;",
      "      a task scored on both sides also compares its mean score and spread; a task scored on one side",
      "      only is a regression unless --allow-one-sided-scores); exit 0 = promote, 1 = reject.",
      "  omega learn loop --dataset <store.json> --base-model <id> --candidate-model <id> --train-file <train.jsonl>",
      "      Experimental: score a candidate you trained, and the base model, on held-out rows it was not trained",
      "      on, and promote it only if it beats the base model there (--outputs scores recorded answers; --dry-run",
      "      only prints the split). Exit 0 = promote, 1 = not promoted. Full flags: omega learn loop help.",
      "  omega learn loop retention --receipts <receipts.json> [--json]",
      "      Score lifelong retention over an ordered list of loop receipts.",
      "  omega learn loop imitate --peer-trace <trace.json> --task <task.json> [--json]",
      "      Distill a candidate skill from a peer's successful trace (a proposal, never adopted).",
      "",
      "  A --dataset path that does not exist exits 2 (cannot read dataset).",
      ""
    ].join("\n")
  );
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedValue } from "./environment-variable-name.js";

/**
 * `--score-tolerance`, `--max-score-variance` and `--allow-one-sided-scores`. An unset threshold keeps the
 * gate's default; a threshold flag that is bare, empty, not a number or below 0 is an error (exit 2).
 */
function scoreOptionFlags(
  flags: ParsedFlags,
  io: LearnCommandIo
): { scoreTolerance?: number; maxScoreVariance?: number; allowOneSidedScores?: boolean } | undefined {
  const options: { scoreTolerance?: number; maxScoreVariance?: number; allowOneSidedScores?: boolean } = {};
  for (const [flag, key] of [["score-tolerance", "scoreTolerance"], ["max-score-variance", "maxScoreVariance"]] as const) {
    // `--flag=value` is read here too: parseFlags keeps it as one key.
    const joined = Object.keys(flags).find((name) => name.startsWith(`${flag}=`));
    const raw = joined !== undefined ? joined.slice(flag.length + 1) : flags[flag];
    if (raw === undefined) continue;
    const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
    if (!Number.isFinite(value) || value < 0) {
      const got = typeof raw === "string" ? ` (got ${maskEchoedValue(JSON.stringify(raw))})` : "";
      io.stdout.write(`error: --${flag} needs a number of 0 or more${got}\n`);
      return undefined;
    }
    options[key] = value;
  }
  if (!readAllowOneSidedScores(flags, options, io)) return undefined;
  return options;
}

/**
 * `--allow-one-sided-scores`: bare or `=true` turns it on, `=false` leaves it off, and any other value exits 2.
 * It never takes the next word as its value (see parseFlags). Returns false after printing the error.
 */
function readAllowOneSidedScores(flags: ParsedFlags, options: { allowOneSidedScores?: boolean }, io: LearnCommandIo): boolean {
  const flag = "allow-one-sided-scores";
  let allow = false;
  for (const name of Object.keys(flags)) {
    if (name === flag) {
      allow = true;
      continue;
    }
    if (!name.startsWith(`${flag}=`)) continue;
    const raw = name.slice(flag.length + 1);
    if (raw !== "true" && raw !== "false") {
      io.stdout.write(`error: --${flag} takes no value, or =true or =false (got ${maskEchoedValue(JSON.stringify(raw))})\n`);
      return false;
    }
    allow = raw === "true";
  }
  if (allow) options.allowOneSidedScores = true;
  return true;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readTextFile } from "./json-file.js";
