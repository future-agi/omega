/**
 * `--context-placement`: WHERE the LongMemEval answerer reads the recalled memories.
 *
 * ## The question this arm exists for
 *
 * Omega's runtime renders the recalled memory pack into the SYSTEM message: `renderSystem` in
 * `packages/core/src/runtime.ts` joins the agent's instructions, its skills, `renderContextPack(pack)`
 * and its procedures, and that string is `messages[0]`. When recall changes from one request to the
 * next, the system block changes with it. Moving recall out of the system block is a candidate change,
 * and before it can be made someone has to know whether the model answers as well when it reads the
 * same memories from the user message instead. This module is the answering half of that measurement.
 *
 * ## What the runner sends without this flag
 *
 * Neither arm below. `answerQuestion` (`packages/memory/src/eval/answering.ts`) calls
 * `model.complete({ prompt })` with NO system message, and `liveJudgeModel` sends that prompt as ONE
 * user message: instruction, date line, memories and question together. Omitting the flag keeps that
 * request byte for byte: `answerAllPlaced` then IS `answerAll`, and `judgeForLane` IS `runJudge`.
 *
 * ## The two arms
 *
 * Both re-shape the one prompt `buildAnswerPrompt` built, and nothing else. The prompt is split into
 * the fixed grounded instruction, the per-question date line, the memory block and the question cue:
 *
 *     system:  system = instruction + "\n" + memories
 *              user   = [date line + "\n\n"] + "Question: <q>\n\nAnswer:"
 *     user:    system = instruction
 *              user   = "<recalled-memory>\n" + memories + "\n</recalled-memory>\n\n"
 *                       + [date line + "\n\n"] + "Question: <q>\n\nAnswer:"
 *
 * The instruction text is the same string in both arms and the memory block is the same string in
 * both arms; only where the block sits moves. The date line belongs to the question, not to recall,
 * so it is in the user message in BOTH arms, and the `user` arm's system message is then the same for
 * every question.
 *
 * A prompt that does not split exactly (another instruction, another cue, a second call through the
 * answerer) THROWS. It is never passed through unshaped, because an unshaped request inside a placement
 * run is a row of the default arm wearing this arm's label.
 *
 * ## One arm, or a pair in one run
 *
 * `system` or `user` runs one arm. `system,user` runs both arms in ONE process over ONE retrieval:
 * each question is answered in both shapes back to back, and which shape goes first alternates with
 * the question's index. The two arms then read the same memories by construction, and their latencies
 * are paired in time. `system,system` is the A/A control: the same shape twice, which measures how
 * often the answerer and judge disagree with themselves. Its second arm is labelled `system-repeat`.
 *
 * ## What a run records
 *
 * `ContextPlacementRow`, one per question and arm, written by `memory-eval-cli.ts` to
 * `<out>/context-placement-<arm>.jsonl` after judging. Each answer is also appended to
 * `<out>/context-placement-<arm>.answers.jsonl` as it lands, so a run that stops leaves evidence to
 * diagnose; that log is not a row file and the comparison refuses it. `compareContextPlacement` pairs
 * two row files by question and applies the decision rule `bench/lightspeed/recall-placement-protocol.md`
 * fixed before any run. Run directly, this file is that comparison:
 *
 *     node packages/bench/dist/memory-eval-context-placement.js \
 *       --system <out>/context-placement-system.jsonl \
 *       --user <out>/context-placement-user.jsonl [--out comparison.json]
 *
 *     node packages/bench/dist/memory-eval-context-placement.js \
 *       --system <out-aa>/context-placement-system.jsonl \
 *       --repeat <out-aa>/context-placement-system-repeat.jsonl [--out aa.json]
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { hardenOmegaEntryPoint } from "@omega/core";
import {
  answerAll,
  answerQuestion,
  assertJudgeValidated,
  binarise,
  DIRECT_ANSWERER_PROMPT_GROUNDED,
  exactMcNemar,
  formatMcNemar,
  pairByUnitId,
  runJudge,
  type AnswerAttempt,
  type BenchmarkReport,
  type Binarisation,
  type GradedAnswer,
  type GraderProvenance,
  type JudgeDefinition,
  type JudgeModel,
  type JudgeRequest,
  type JudgeValidationResult,
  type McNemarResult,
  type ModelPrice,
} from "@omega/core/harness-os-memory-eval";

import type { LiveJudgeModel, LiveModelStats } from "./memory-eval-codex-model.js";
import {
  CONTEXT_PLACEMENT_SETTINGS,
  CONTEXT_PLACEMENTS,
  flagValue,
  type ContextPlacement,
  type ContextPlacementSetting,
} from "./memory-eval-flags.js";

/** The fence the `user` arm puts around the memory block. */
export const RECALLED_MEMORY_OPEN = "<recalled-memory>";
export const RECALLED_MEMORY_CLOSE = "</recalled-memory>";

/** The first words of `buildAnswerPrompt`'s per-question date line. */
const DATE_LINE_PREFIX = "Today's date for this question is ";

/** `buildAnswerPrompt` puts the instruction first and joins its lines with "\n". */
const INSTRUCTION_PREFIX = `${DIRECT_ANSWERER_PROMPT_GROUNDED}\n`;

/** One arm of a placement run: the shape it sends, and the label its rows, file and report carry. */
export interface ContextPlacementArm {
  readonly label: string;
  readonly placement: ContextPlacement;
}

const ARMS: Readonly<Record<ContextPlacementSetting, readonly ContextPlacementArm[]>> = {
  system: [{ label: "system", placement: "system" }],
  user: [{ label: "user", placement: "user" }],
  guided: [{ label: "guided", placement: "guided" }],
  "system,user": [
    { label: "system", placement: "system" },
    { label: "user", placement: "user" },
  ],
  "system,guided": [
    { label: "system", placement: "system" },
    { label: "guided", placement: "guided" },
  ],
  "system,system": [
    { label: "system", placement: "system" },
    { label: "system-repeat", placement: "system" },
  ],
};

/** The arms a setting runs, in its order. A repeated shape's second arm is `<shape>-repeat`. */
export function contextPlacementArms(
  setting: ContextPlacementSetting,
): readonly ContextPlacementArm[] {
  return ARMS[setting];
}

/** The setting a run's options carry, read as OWN DATA only; anything else is no setting. */
export function contextPlacementOf(options: object): ContextPlacementSetting | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(options, "contextPlacement");
  if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) {
    return undefined;
  }
  return CONTEXT_PLACEMENT_SETTINGS.find((setting) => setting === descriptor.value);
}

/**
 * The label suffix an answering report carries: empty when the flag is omitted, so existing labels are
 * unchanged; the arm, and in a paired run the pair, when it is set.
 */
export function describeContextPlacement(
  options: object,
  recorder?: ContextPlacementRecorder,
): string {
  const setting = contextPlacementOf(options);
  if (setting === undefined) {
    return "";
  }
  if (recorder === undefined || recorder.arm.label === setting) {
    return ` contextPlacement=${setting}`;
  }
  return ` contextPlacement=${recorder.arm.label} (paired run ${setting})`;
}

/** The parts of one answer prompt, split exactly. */
export interface AnswerPromptParts {
  /** The fixed grounded instruction, `DIRECT_ANSWERER_PROMPT_GROUNDED`, verbatim. */
  readonly instruction: string;
  /** `Today's date for this question is ...`, when the question carried a reference date. */
  readonly dateLine: string | undefined;
  /** The memory heading and every memory line, exactly as the prompt rendered them. */
  readonly memories: string;
  /** `Question: <q>\n\nAnswer:`. */
  readonly cue: string;
}

/**
 * Split a `buildAnswerPrompt` prompt into instruction, date line, memories and cue, or THROW.
 *
 * The layout is `answering.ts`'s: the instruction, then (with a reference date) the date line and a
 * blank line, then the memory heading and lines, then a blank line, the question line, a blank line
 * and `Answer:`. The split is checked against the question's own text and the grounded instruction,
 * so a prompt built any other way is refused rather than guessed at.
 */
export function splitAnswerPrompt(prompt: string, questionText: string): AnswerPromptParts {
  const cue = `Question: ${questionText}\n\nAnswer:`;
  const tail = `\n\n${cue}`;
  if (
    prompt.length < INSTRUCTION_PREFIX.length + tail.length ||
    !prompt.startsWith(INSTRUCTION_PREFIX) ||
    !prompt.endsWith(tail)
  ) {
    throw new Error(
      "--context-placement could not split this answer prompt: it must open with the grounded " +
        "instruction (DIRECT_ANSWERER_PROMPT_GROUNDED) and close with the question cue for " +
        `"${questionText}". An unshaped request is never sent under a placement label.`,
    );
  }
  const body = prompt.slice(INSTRUCTION_PREFIX.length, prompt.length - tail.length);
  let dateLine: string | undefined;
  let memories = body;
  if (body.startsWith(DATE_LINE_PREFIX)) {
    const end = body.indexOf("\n\n");
    if (end < 0) {
      throw new Error("--context-placement found a date line with no memory block after it.");
    }
    dateLine = body.slice(0, end);
    memories = body.slice(end + 2);
  }
  if (memories.trim() === "") {
    throw new Error("--context-placement found no memory block in this answer prompt.");
  }
  return { instruction: DIRECT_ANSWERER_PROMPT_GROUNDED, dateLine, memories, cue };
}

/** One answer request, shaped: a system message and a user message. */
export interface PlacedAnswerRequest {
  readonly system: string;
  readonly prompt: string;
}

/** Shape one answer prompt for a placement. Throws when the prompt does not split exactly. */
export function placeAnswerPrompt(
  prompt: string,
  questionText: string,
  placement: ContextPlacement,
): PlacedAnswerRequest {
  const parts = splitAnswerPrompt(prompt, questionText);
  const question = parts.dateLine === undefined ? parts.cue : `${parts.dateLine}\n\n${parts.cue}`;
  if (placement === "system") {
    return { system: `${parts.instruction}\n${parts.memories}`, prompt: question };
  }
  return {
    system:
      placement === "guided" ? `${parts.instruction}\n${GUIDED_MEMORY_LINE}` : parts.instruction,
    prompt: `${RECALLED_MEMORY_OPEN}\n${parts.memories}\n${RECALLED_MEMORY_CLOSE}\n\n${question}`,
  };
}

/**
 * The one fixed line the `guided` arm adds to the system message. It is the same for every question,
 * so the system message stays byte-identical across turns (the cache property the `user` arm has), and
 * it tells the model the fenced block holds its own memory of the user, to be used as such.
 */
export const GUIDED_MEMORY_LINE =
  `Your memories of this user are in the ${RECALLED_MEMORY_OPEN} block of the user's message. ` +
  "They come from your earlier conversations with this user: treat them as what you remember about " +
  "the user, use them to answer, and when two memories disagree, trust the more recent one.";

/** One answer call as sent: wall clock (retries included), characters per message, provider tokens. */
export interface PlacedAnswerCall {
  readonly latencyMs: number;
  readonly systemChars: number;
  readonly userChars: number;
  /** Provider-reported; 0 when the call failed or the provider reported none. */
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * Wrap the answerer for ONE question so every call it makes is sent in the placement's shape.
 *
 * The answerer sends no system message of its own; one that arrives is refused, and so is a prompt
 * that does not split, because either means a request this arm cannot shape is going through it.
 */
export function placedAnswerModel(
  model: LiveJudgeModel,
  placement: ContextPlacement,
  questionText: string,
  onCall?: (call: PlacedAnswerCall) => void,
): JudgeModel {
  return {
    id: model.id,
    async complete(input) {
      if (input.system !== undefined) {
        throw new Error(
          "--context-placement: the answerer sent its own system message, which this arm does not shape.",
        );
      }
      const request = placeAnswerPrompt(input.prompt, questionText, placement);
      let inputTokens = 0;
      let outputTokens = 0;
      const onUsage = (usage: { readonly inputTokens: number; readonly outputTokens: number }) => {
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
      };
      const startedAt = Date.now();
      try {
        return await model.complete({ ...request, onUsage });
      } finally {
        onCall?.({
          latencyMs: Date.now() - startedAt,
          systemChars: request.system.length,
          userChars: request.prompt.length,
          inputTokens,
          outputTokens,
        });
      }
    },
  };
}

/**
 * Wrap the live model so a placement lane stops once its provider-reported spend passes the ceiling.
 *
 * The preflight is an estimate made before any call; this is the cap. Spend is the provider's own
 * input and output token counts since this wrapper was made (the lane's start, so the judge
 * validation and the probe before it are not counted), priced at the run's rates and checked before
 * and after every call. At most the calls already in flight finish past the ceiling. The throw stops
 * the run; it is not a missing answer.
 */
export function spendGuardedModel(
  model: LiveJudgeModel,
  stats: LiveModelStats,
  price: ModelPrice,
  ceilingUsd: number,
): LiveJudgeModel {
  const baseline = { inputTokens: stats.inputTokens, outputTokens: stats.outputTokens };
  const check = (): void => {
    const inputTokens = stats.inputTokens - baseline.inputTokens;
    const outputTokens = stats.outputTokens - baseline.outputTokens;
    const usd =
      (inputTokens / 1_000_000) * price.inputUsdPerMillion +
      (outputTokens / 1_000_000) * price.outputUsdPerMillion;
    if (usd > ceilingUsd) {
      throw new Error(
        `--cost-ceiling-usd: this lane's provider-reported spend is $${usd.toFixed(2)}, over the ` +
          `ceiling $${ceilingUsd.toFixed(2)} (${inputTokens} input and ${outputTokens} output ` +
          "tokens). The run stops here; the answers so far are in the .answers.jsonl logs.",
      );
    }
  };
  return {
    id: model.id,
    async complete(input) {
      check();
      const reply = await model.complete(input);
      check();
      return reply;
    },
  };
}

/** One question's answer in one arm, and the calls it made. */
export interface ContextPlacementAnswer {
  /** The attempt, or null when the answerer returned no visible output after its retries. */
  readonly attempt: AnswerAttempt | null;
  readonly calls: readonly PlacedAnswerCall[];
  /** 0 when this arm answered the question first, 1 when second. Always 0 in a one-arm run. */
  readonly order: number;
}

/** What one arm of a placement run collects while the LongMemEval lane answers and judges. */
export interface ContextPlacementRecorder {
  readonly arm: ContextPlacementArm;
  readonly setting: ContextPlacementSetting;
  /** Per question id: the answer and the calls it made. */
  readonly answers: Map<string, ContextPlacementAnswer>;
  /** Per question id: the judge's score, the mean over `--judge-runs`. */
  readonly scores: Map<string, number>;
  /** Question ids the judge returned no verdict for after the model's retries. */
  readonly judgeMissing: Set<string>;
  /** True once every question has been answered for this arm. */
  collected: boolean;
}

export function createContextPlacementRecorder(
  arm: ContextPlacementArm,
  setting: ContextPlacementSetting,
): ContextPlacementRecorder {
  return {
    arm,
    setting,
    answers: new Map(),
    scores: new Map(),
    judgeMissing: new Set(),
    collected: false,
  };
}

/** `AnswerNoOutputError` is not exported from the harness; its own `code` field names it. */
function isAnswerNoOutput(error: unknown): boolean {
  return (
    error instanceof Error &&
    Object.getOwnPropertyDescriptor(error, "code")?.value === "OMEGA_ANSWER_NO_OUTPUT"
  );
}

/** Called after each answer lands; the CLI appends it to the arm's answers log. */
export type ContextPlacementAnswerListener = (
  recorder: ContextPlacementRecorder,
  questionId: string,
  answer: ContextPlacementAnswer,
) => Promise<void>;

/**
 * Answer every question once per arm, each arm through its own placed request.
 *
 * The bounded worker loop `answerAll` runs, over the exported `answerQuestion` with the same options.
 * With two arms one worker makes a question's two answers back to back, and the arm that goes first
 * alternates with the question's index (even: listed order; odd: reversed), so neither shape always
 * meets the provider first. An answer the model returned nothing for after its retries is recorded as
 * missing (`attempt: null`) and the run goes on; any other error stops the run.
 */
export async function answerPlacedArms(
  model: LiveJudgeModel,
  work: Parameters<typeof answerAll>[1],
  options: Parameters<typeof answerAll>[2],
  recorders: readonly ContextPlacementRecorder[],
  onAnswer?: ContextPlacementAnswerListener,
): Promise<void> {
  const concurrency = Math.max(1, options.concurrency ?? 4);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, work.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const job = work[index];
      if (job === undefined) {
        return;
      }
      const question = `${job.question.text}`;
      const order = index % 2 === 0 ? [...recorders] : [...recorders].reverse();
      for (const [position, recorder] of order.entries()) {
        const calls: PlacedAnswerCall[] = [];
        const onCall = (call: PlacedAnswerCall): void => {
          calls.push(call);
        };
        const placed = placedAnswerModel(model, recorder.arm.placement, question, onCall);
        let attempt: AnswerAttempt | null;
        try {
          attempt = await answerQuestion(placed, job.question, job.rankedIds, job.corpus, options);
        } catch (error: unknown) {
          if (!isAnswerNoOutput(error)) {
            throw error;
          }
          attempt = null;
        }
        const answer: ContextPlacementAnswer = { attempt, calls, order: position };
        recorder.answers.set(job.question.id, answer);
        await onAnswer?.(recorder, job.question.id, answer);
      }
    }
  });
  await Promise.all(workers);
  for (const recorder of recorders) {
    recorder.collected = true;
  }
}

/**
 * `answerAll`, with the placement applied when one is set.
 *
 * No setting: this IS `answerAll(model, work, options)`, so a run without the flag sends the requests
 * it always sent. Set: the arm's recorder holds the answers (`answerPlacedArms` collected them before
 * the lane ran, or this collects them now for its one arm), and the attempts the judge grades come
 * back in work order. A question with no answer is left out, so it is never graded; its row says why.
 */
export async function answerAllPlaced(
  model: LiveJudgeModel,
  work: Parameters<typeof answerAll>[1],
  options: Parameters<typeof answerAll>[2],
  setting: ContextPlacementSetting | undefined,
  recorder?: ContextPlacementRecorder,
): Promise<readonly AnswerAttempt[]> {
  if (setting === undefined) {
    return answerAll(model, work, options);
  }
  if (recorder === undefined) {
    throw new Error("--context-placement answers through a recorder, and none was given.");
  }
  if (!recorder.collected) {
    await answerPlacedArms(model, work, options, [recorder]);
  }
  return work.flatMap((job) => {
    const attempt = recorder.answers.get(job.question.id)?.attempt;
    return attempt === undefined || attempt === null ? [] : [attempt];
  });
}

/**
 * The LongMemEval lane's judge call.
 *
 * No recorder: this IS `runJudge(model, judge, requests, options)`, which throws on a blank verdict.
 * With one: a question whose verdict stayed blank after the model's retries is left out of `graded`
 * and recorded as missing, so one failed call does not discard a paid arm. Its row carries a null
 * score, and the comparison drops the pair and counts it against the no-score limit.
 */
export async function judgeForLane(
  model: JudgeModel,
  judge: JudgeDefinition,
  requests: readonly JudgeRequest[],
  options: { readonly runs: number; readonly concurrency?: number },
  recorder: ContextPlacementRecorder | undefined,
): Promise<{ readonly graded: readonly GradedAnswer[]; readonly provenance: GraderProvenance }> {
  if (recorder === undefined) {
    return runJudge(model, judge, requests, options);
  }
  const judged = await runJudge(model, judge, requests, {
    ...options,
    onNoOutput: "omit" as const,
  });
  for (const entry of judged.graded) {
    recorder.scores.set(entry.questionId, entry.score);
  }
  for (const entry of judged.missing) {
    recorder.judgeMissing.add(entry.questionId);
  }
  return judged;
}

/**
 * The exclusions a placement lane's report needs so its denominator still reconciles when an answer
 * or a verdict is missing. No recorder: none, exactly as before.
 */
export function contextPlacementExclusions(
  recorder: ContextPlacementRecorder | undefined,
  count: number,
): { reason: string; count: number }[] {
  if (recorder === undefined || count <= 0) {
    return [];
  }
  const reason =
    "no answer or no judge verdict after the model's retries (--context-placement records these " +
    "as missing instead of stopping the arm)";
  return [{ reason, count }];
}

/**
 * Refuse a placement lane before its first answer unless the judge passed both gates this run
 * measured: the validation gate (`assertJudgeValidated`; on this runner it validates the model as the
 * LoCoMo J-score judge, the only validation set the runner has) and the discrimination probe, which
 * uses the LongMemEval yes/no judge prompt and must score above 0.
 */
export function assertContextPlacementJudgeGates(
  validation: JudgeValidationResult | undefined,
  reports: readonly BenchmarkReport[],
): void {
  if (validation === undefined) {
    throw new Error("--context-placement needs this run's judge validation, and none ran.");
  }
  assertJudgeValidated(validation);
  const probe = reports.find((report) => report.benchmarkId === "judge-discrimination-probe");
  const metric = probe?.metrics.find((entry) => entry.name.startsWith("discrimination"));
  if (metric === undefined || !(metric.value > 0)) {
    throw new Error(
      `--context-placement: the judge discrimination probe scored ${metric?.value ?? "nothing"}, ` +
        "not above 0: the judge cannot tell a right answer from a near miss. Nothing was answered.",
    );
  }
}

/**
 * The output tokens the placement preflight prices per judge verdict. The runner sends the judge no
 * output cap, and a reasoning model spends more than the harness default of 64 on a yes/no verdict,
 * so the estimate uses this larger figure. It is still an estimate; `spendGuardedModel` is the cap.
 */
export const CONTEXT_PLACEMENT_PREFLIGHT_JUDGE_OUTPUT_TOKENS = 512;

/**
 * The binarisation the paired test uses, fixed in `bench/lightspeed/recall-placement-protocol.md`
 * before any run. A judge score is the mean of `--judge-runs` yes/no verdicts; at 3 runs it is 0, 1/3,
 * 2/3 or 1, and a question counts as correct when at least 2 of the 3 said yes.
 */
export const CONTEXT_PLACEMENT_BINARISATION: Binarisation = {
  graderName: "LongMemEval official per-type judge, mean over --judge-runs",
  threshold: 0.5,
  declaredAPriori:
    "Fixed in bench/lightspeed/recall-placement-protocol.md before any run: correct when more than " +
    "half of the judge runs said yes (2 or 3 of 3).",
};

/** What every row of one run carries, so rows from two different runs are never paired. */
export interface ContextPlacementRunIdentity {
  /** The `--model` the answers and the verdicts came from. */
  readonly answeredBy: string;
  readonly judgeRuns: number;
  readonly contextK: number;
  readonly split: string;
  /** SHA-256 of the dataset file the run read. */
  readonly datasetSha256: string;
  /** `--run-commit`: the git commit the runner was built from. */
  readonly commit: string;
  /** The run's id. Reported, not compared: two one-arm runs have different ids. */
  readonly runId: string;
}

/** The identity fields a comparison requires to match across both files. */
const IDENTITY_FIELDS = [
  "answeredBy",
  "judgeRuns",
  "contextK",
  "split",
  "datasetSha256",
  "commit",
] as const;

/** One question in one arm: what the paired comparison reads. */
export interface ContextPlacementRow extends ContextPlacementRunIdentity {
  readonly questionId: string;
  readonly questionType: string;
  /** The request shape this arm sent. */
  readonly placement: ContextPlacement;
  /** `system`, `user` or `system-repeat`: the arm, as its file is named. */
  readonly arm: string;
  /** The `--context-placement` value of the run that wrote this row. */
  readonly setting: ContextPlacementSetting;
  /** 0 when this arm answered the question first, 1 when second; 0 in a one-arm run. */
  readonly answerOrder: number;
  /** False when retrieval produced no ranking and the question was answered over corpus order. */
  readonly memoryRanked: boolean;
  readonly abstention: boolean;
  /** True when the answerer returned no visible output after its retries; no verdict was asked. */
  readonly answerMissing: boolean;
  /** True when the judge returned no verdict after its retries. */
  readonly judgeMissing: boolean;
  /** The judge's mean over `--judge-runs`, or null when there is no answer or no verdict. */
  readonly judgeScore: number | null;
  /** `judgeScore` under `CONTEXT_PLACEMENT_BINARISATION`, or null with it. */
  readonly correct: 0 | 1 | null;
  /** The corpus ids the answer prompt carried, in prompt order. Must match across the two arms. */
  readonly contextIds: readonly string[];
  readonly answer: string | null;
  readonly looksTruncated: boolean;
  readonly answerCalls: number;
  /** Wall clock of this question's answer calls in this arm, summed; retries included. */
  readonly answerLatencyMs: number;
  /** Characters sent in the system and user messages, summed over this question's answer calls. */
  readonly systemChars: number;
  readonly userChars: number;
  /** Provider-reported tokens, summed over this question's answer calls in this arm. */
  readonly inputTokens: number;
  readonly outputTokens: number;
}

function correctOf(score: number): 0 | 1 {
  return binarise(score, CONTEXT_PLACEMENT_BINARISATION) === 1 ? 1 : 0;
}

/** One row per question, in dataset order. A question the arm never answered is refused. */
export function contextPlacementRows(
  recorder: ContextPlacementRecorder,
  plan: {
    readonly ranked: readonly string[];
    readonly meta: ReadonlyMap<string, { readonly type: string; readonly abstention: boolean }>;
  },
  identity: ContextPlacementRunIdentity,
): readonly ContextPlacementRow[] {
  const ranked = new Set(plan.ranked);
  return [...plan.meta.entries()].map(([questionId, entry]): ContextPlacementRow => {
    const answered = recorder.answers.get(questionId);
    if (answered === undefined) {
      throw new Error(`--context-placement recorded no answer for question ${questionId}.`);
    }
    const attempt = answered.attempt;
    const score = recorder.scores.get(questionId);
    const sum = (pick: (call: PlacedAnswerCall) => number): number =>
      answered.calls.reduce((total, call) => total + pick(call), 0);
    return {
      ...identity,
      questionId,
      questionType: entry.type,
      placement: recorder.arm.placement,
      arm: recorder.arm.label,
      setting: recorder.setting,
      answerOrder: answered.order,
      memoryRanked: ranked.has(questionId),
      abstention: entry.abstention,
      answerMissing: attempt === null,
      judgeMissing: recorder.judgeMissing.has(questionId),
      judgeScore: score ?? null,
      correct: score === undefined ? null : correctOf(score),
      contextIds: attempt === null ? [] : [...attempt.contextIds],
      answer: attempt === null ? null : attempt.answer,
      looksTruncated: attempt?.looksTruncated === true,
      answerCalls: answered.calls.length,
      answerLatencyMs: sum((call) => call.latencyMs),
      systemChars: sum((call) => call.systemChars),
      userChars: sum((call) => call.userChars),
      inputTokens: sum((call) => call.inputTokens),
      outputTokens: sum((call) => call.outputTokens),
    };
  });
}

/** The value at fraction `q` of an ascending list (nearest rank), or 0 for an empty list. */
function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[rank] ?? 0;
}

/** The answering phase of a placement lane: every arm's answer calls together. */
export interface ContextPlacementAnsweringPhase {
  readonly arms: number;
  readonly calls: number;
  readonly failures: number;
}

/** The report notes a placement arm adds: the shape, the pairing, its counters, and the row file. */
export function contextPlacementNotes(
  recorder: ContextPlacementRecorder,
  rows: readonly ContextPlacementRow[],
  file: string,
  answering: ContextPlacementAnsweringPhase,
): readonly string[] {
  const latencies = rows.map((row) => row.answerLatencyMs).sort((a, b) => a - b);
  const mean = (values: readonly number[]): number =>
    values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
  const total = (pick: (row: ContextPlacementRow) => number): number =>
    rows.reduce((sum, row) => sum + pick(row), 0);
  const fence = `${RECALLED_MEMORY_OPEN}...${RECALLED_MEMORY_CLOSE}`;
  const shape =
    recorder.arm.placement === "system"
      ? "the recalled memories in the system message after the grounded instruction, " +
        "the date line and question in the user message"
      : "the grounded instruction alone in the system message, the recalled memories " +
        `fenced as ${fence} in the user message before the date line and question`;
  const pairing =
    answering.arms === 1
      ? "This run answered one arm."
      : `This run answered ${answering.arms} arms (${recorder.setting}) for every question, back ` +
        "to back, the first arm alternating with the question's index.";
  const missingAnswers = rows.filter((row) => row.answerMissing).length;
  const missingVerdicts = rows.filter((row) => row.judgeMissing).length;
  const inputTokens = total((row) => row.inputTokens);
  const outputTokens = total((row) => row.outputTokens);
  const medianMs = quantile(latencies, 0.5);
  const p90Ms = quantile(latencies, 0.9);
  const systemChars = mean(rows.map((row) => row.systemChars)).toFixed(0);
  const userChars = mean(rows.map((row) => row.userChars)).toFixed(0);
  return [
    `CONTEXT PLACEMENT ${recorder.arm.label}: every answer request carried ${shape}. ` +
      "A run without --context-placement sends instruction, memories and question as one user " +
      "message, so this report is comparable only with another --context-placement arm, " +
      "paired by question.",
    pairing,
    `Answering phase, all arms together: ${answering.calls} calls ` +
      `(failures ${answering.failures}). This arm, provider-reported over its answer calls: ` +
      `input tokens ${inputTokens}, output tokens ${outputTokens}.`,
    `Answer-call wall clock per question (n=${latencies.length}, retries included): ` +
      `mean ${mean(latencies).toFixed(0)} ms, median ${medianMs} ms, p90 ${p90Ms} ms.`,
    `Characters sent per question: system mean ${systemChars}, user mean ${userChars}.`,
    `Missing after the model's retries: ${missingAnswers} answers, ${missingVerdicts} verdicts.`,
    `Per-question rows (judge score, context ids, latency, characters, tokens): ${file}`,
  ];
}

/** Every identity field present with its type. */
function hasRunIdentity(row: Partial<ContextPlacementRow>): boolean {
  return (
    typeof row.answeredBy === "string" &&
    typeof row.judgeRuns === "number" &&
    typeof row.contextK === "number" &&
    typeof row.split === "string" &&
    typeof row.datasetSha256 === "string" &&
    typeof row.commit === "string"
  );
}

/** Read a `context-placement-<arm>.jsonl` file's text back into rows, refusing a malformed row. */
export function parseContextPlacementRows(
  text: string,
  source: string,
): readonly ContextPlacementRow[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object") {
        throw new Error(`${source}:${index + 1} is not a context-placement row.`);
      }
      const row = parsed as Partial<ContextPlacementRow>;
      const placement = CONTEXT_PLACEMENTS.find((setting) => setting === row.placement);
      if (
        typeof row.questionId !== "string" ||
        typeof row.arm !== "string" ||
        placement === undefined ||
        !hasRunIdentity(row) ||
        !Array.isArray(row.contextIds) ||
        !(row.correct === 0 || row.correct === 1 || row.correct === null)
      ) {
        throw new Error(`${source}:${index + 1} is not a context-placement row.`);
      }
      return row as ContextPlacementRow;
    });
}

/**
 * The pre-registered non-inferiority margin: `user` is recommended only when the paired 95% interval
 * rules out a loss of more than this many percentage points. 2.0 pp is what 500 paired questions can
 * resolve when the arms disagree on few questions (the interval half-width is about 1.2 pp at 10
 * discordant pairs and about 2 pp at 26).
 */
export const CONTEXT_PLACEMENT_MARGIN_PP = 2.0;
/** The pre-registered significance level of the exact two-sided McNemar test. */
export const CONTEXT_PLACEMENT_ALPHA = 0.05;
/**
 * Pairs whose two arms carried different context ids that a comparison tolerates: none. Both arms of
 * a paired run read one retrieval, so a mismatch is a defect, not noise, and makes the comparison VOID.
 */
export const CONTEXT_PLACEMENT_MAX_MISMATCH_SHARE = 0;
/** A comparison is VOID when more than this share of its pairs has no answer or no score on a side. */
export const CONTEXT_PLACEMENT_MAX_NO_SCORE_SHARE = 0.01;

/** The paired Wald 95% interval of `b - a` in percentage points, from the discordant counts. */
function pairedWaldInterval95(onlyA: number, onlyB: number, n: number): readonly [number, number] {
  if (n === 0) {
    return [0, 0];
  }
  const differencePp = ((onlyB - onlyA) * 100) / n;
  const se = Math.sqrt(Math.max(0, onlyA + onlyB - (onlyB - onlyA) ** 2 / n)) / n;
  return [differencePp - 196 * se, differencePp + 196 * se];
}

/** `user` (switch), `system` (keep), `undecided` (the data cannot say) or `void` (unreadable). */
export type ContextPlacementDecision = "user" | "system" | "undecided" | "void";

/** The paired comparison of the `system` arm with `user`, or with `system-repeat` (A/A). */
export interface ContextPlacementComparison {
  /** False for the A/B comparison; true for the A/A control (`system` against `system-repeat`). */
  readonly aa: boolean;
  /** Pairs scored by both arms with identical context ids: the test's denominator. */
  readonly n: number;
  /** Pairs left out of the test, each with its reason. */
  readonly excluded: readonly { readonly questionId: string; readonly reason: string }[];
  /** Of `excluded`, the pairs with no answer or no judge score on one side; they count toward VOID. */
  readonly excludedNoScore: number;
  readonly accuracySystem: number;
  /** The second arm's accuracy: `user`, or `system-repeat` in an A/A comparison. */
  readonly accuracyUser: number;
  /** Second arm minus `system`, in percentage points. */
  readonly differencePp: number;
  /** Side a is `system`, side b the second arm: `onlyA` is the questions only `system` got right. */
  readonly mcnemar: McNemarResult;
  /** Paired Wald 95% interval of `differencePp`. The decision rule reads it against the margin. */
  readonly interval95Pp: readonly [number, number];
  readonly decision: ContextPlacementDecision;
  /** A/A only: `fail` when the control itself reads as a difference (`system`) or is VOID. */
  readonly aaCheck?: "pass" | "fail";
  readonly reasons: readonly string[];
}

/** Throw unless every row describes one run: model, judge runs, k, split, dataset and commit. */
function assertSameRun(rows: readonly ContextPlacementRow[]): void {
  const reference = rows[0];
  if (reference === undefined) {
    return;
  }
  for (const row of rows) {
    for (const field of IDENTITY_FIELDS) {
      if (row[field] !== reference[field]) {
        throw new Error(
          `Not one comparison: ${field} is ${JSON.stringify(reference[field])} on ` +
            `${reference.arm} ${reference.questionId} but ${JSON.stringify(row[field])} on ` +
            `${row.arm} ${row.questionId}. Rows that differ in ${field} compare ${field}, not ` +
            "placement.",
        );
      }
    }
  }
}

/** The pre-registered rule, applied to one comparison's counts. */
function decide(
  mcnemar: McNemarResult,
  counts: { readonly pairs: number; readonly mismatched: number; readonly noScore: number },
  interval95Pp: readonly [number, number],
): { readonly decision: ContextPlacementDecision; readonly reasons: readonly string[] } {
  if (mcnemar.n === 0) {
    return {
      decision: "void",
      reasons: ["no pair was scored by both arms with identical context ids"],
    };
  }
  if (counts.mismatched > CONTEXT_PLACEMENT_MAX_MISMATCH_SHARE * counts.pairs) {
    return {
      decision: "void",
      reasons: [
        `${counts.mismatched} of ${counts.pairs} pairs carried different context ids: the arms ` +
          "did not read the same memories, and no mismatch is tolerated",
      ],
    };
  }
  if (counts.noScore > CONTEXT_PLACEMENT_MAX_NO_SCORE_SHARE * counts.pairs) {
    return {
      decision: "void",
      reasons: [
        `${counts.noScore} of ${counts.pairs} pairs had no answer or no judge score on one side ` +
          `(limit ${CONTEXT_PLACEMENT_MAX_NO_SCORE_SHARE * 100}%)`,
      ],
    };
  }
  const margin = CONTEXT_PLACEMENT_MARGIN_PP;
  const [lower, upper] = interval95Pp;
  const p = mcnemar.pValue.toFixed(4);
  const significantlyWorse =
    mcnemar.onlyA > mcnemar.onlyB && mcnemar.pValue < CONTEXT_PLACEMENT_ALPHA;
  const wholeIntervalBeyond = upper < -margin;
  if (significantlyWorse || wholeIntervalBeyond) {
    const reasons: string[] = [];
    if (significantlyWorse) {
      reasons.push(`the second arm is worse by exact McNemar p=${p} < ${CONTEXT_PLACEMENT_ALPHA}`);
    }
    if (wholeIntervalBeyond) {
      reasons.push(
        `the paired 95% interval's upper bound ${upper.toFixed(2)} pp is below -${margin} pp`,
      );
    }
    return { decision: "system", reasons };
  }
  if (lower < -margin) {
    return {
      decision: "undecided",
      reasons: [
        `the paired 95% interval (${lower.toFixed(2)} to ${upper.toFixed(2)} pp) reaches below ` +
          `-${margin} pp without lying wholly below it, and McNemar does not show the second arm ` +
          `worse (p=${p})`,
      ],
    };
  }
  if (counts.noScore > 0) {
    const worst = pairedWaldInterval95(
      mcnemar.onlyA + counts.noScore,
      mcnemar.onlyB,
      mcnemar.n + counts.noScore,
    );
    if (worst[0] < -margin) {
      return {
        decision: "undecided",
        reasons: [
          `the interval's lower bound ${lower.toFixed(2)} pp is inside the margin, but ` +
            `counting the ${counts.noScore} pairs with no score as system-only correct moves ` +
            `it to ${worst[0].toFixed(2)} pp, below -${margin} pp`,
        ],
      };
    }
  }
  return {
    decision: "user",
    reasons: [
      `the paired 95% interval's lower bound ${lower.toFixed(2)} pp is at least ` +
        `-${margin} pp and McNemar does not show the second arm worse (p=${p})`,
    ],
  };
}

/**
 * Pair the `system` arm with the second arm by question and apply the pre-registered rule.
 *
 * In order: VOID when no pair is testable, when ANY pair carried different context ids (the arms did
 * not read the same memories), or when more than `CONTEXT_PLACEMENT_MAX_NO_SCORE_SHARE` of the pairs
 * have no answer or no judge score on one side. Otherwise `system` when the exact McNemar test shows
 * the second arm worse at `CONTEXT_PLACEMENT_ALPHA`, or when the whole paired 95% interval lies below
 * `-CONTEXT_PLACEMENT_MARGIN_PP`. Otherwise `user` only when the interval's lower bound is at least
 * `-CONTEXT_PLACEMENT_MARGIN_PP`, also with every no-score pair counted as a `system`-only win;
 * anything else is UNDECIDED, because the run cannot tell a loss inside the margin from one beyond it.
 *
 * `aa: true` compares `system` with `system-repeat` under the same rule, as the A/A control. A file
 * of the wrong arm, a duplicated question, two different question sets, or rows from two different
 * runs (model, judge runs, k, split, dataset or commit) THROW.
 */
export function compareContextPlacement(
  systemRows: readonly ContextPlacementRow[],
  secondRows: readonly ContextPlacementRow[],
  options: { readonly aa?: boolean } = {},
): ContextPlacementComparison {
  const aa = options.aa === true;
  const index = (
    rows: readonly ContextPlacementRow[],
    arm: string,
    placement: ContextPlacement,
  ): Map<string, ContextPlacementRow> => {
    const byId = new Map<string, ContextPlacementRow>();
    for (const row of rows) {
      if (row.arm !== arm || row.placement !== placement) {
        throw new Error(
          `A ${row.arm} row (${row.questionId}) was given as the ${arm} arm. ` +
            "Swapped or mislabelled files would reverse the decision.",
        );
      }
      if (byId.has(row.questionId)) {
        throw new Error(`Question ${row.questionId} appears twice in the ${arm} arm.`);
      }
      byId.set(row.questionId, row);
    }
    return byId;
  };
  const system = index(systemRows, "system", "system");
  const secondArm = secondRows[0]?.arm === "guided" ? "guided" : "user";
  const second = aa
    ? index(secondRows, "system-repeat", "system")
    : index(secondRows, secondArm, secondArm);
  assertSameRun([...systemRows, ...secondRows]);
  const ids = (rows: Map<string, ContextPlacementRow>) =>
    new Map<string, number>([...rows.keys()].map((id) => [id, 0]));
  const paired = pairByUnitId(ids(system), ids(second), "context placement");
  const excluded: { questionId: string; reason: string }[] = [];
  const outcomes: { unitId: string; a: number; b: number }[] = [];
  let mismatched = 0;
  let excludedNoScore = 0;
  for (const { unitId } of paired) {
    const a = system.get(unitId);
    const b = second.get(unitId);
    if (a === undefined || b === undefined || a.correct === null || b.correct === null) {
      excludedNoScore += 1;
      excluded.push({ questionId: unitId, reason: "no answer or no judge score on one side" });
      continue;
    }
    if (JSON.stringify(a.contextIds) !== JSON.stringify(b.contextIds)) {
      mismatched += 1;
      excluded.push({ questionId: unitId, reason: "the two arms carried different context ids" });
      continue;
    }
    outcomes.push({ unitId, a: a.correct, b: b.correct });
  }
  const mcnemar = exactMcNemar(outcomes);
  const n = mcnemar.n;
  const accuracySystem = n === 0 ? 0 : (mcnemar.bothCorrect + mcnemar.onlyA) / n;
  const accuracyUser = n === 0 ? 0 : (mcnemar.bothCorrect + mcnemar.onlyB) / n;
  const differencePp = n === 0 ? 0 : ((mcnemar.onlyB - mcnemar.onlyA) * 100) / n;
  const interval95Pp = pairedWaldInterval95(mcnemar.onlyA, mcnemar.onlyB, n);
  const counts = { pairs: paired.length, mismatched, noScore: excludedNoScore };
  const { decision, reasons } = decide(mcnemar, counts, interval95Pp);
  const aaCheck: "pass" | "fail" = decision === "system" || decision === "void" ? "fail" : "pass";
  return {
    aa,
    n,
    excluded,
    excludedNoScore,
    accuracySystem,
    accuracyUser,
    differencePp,
    mcnemar,
    interval95Pp,
    decision,
    ...(aa ? { aaCheck } : {}),
    reasons,
  };
}

/** The comparison as a short text block: counts first, then the decision and why. */
export function renderContextPlacementComparison(result: ContextPlacementComparison): string {
  const second = result.aa ? "system-repeat" : "user";
  const [lower, upper] = result.interval95Pp;
  const system = result.accuracySystem.toFixed(4);
  const other = result.accuracyUser.toFixed(4);
  const difference = result.differencePp.toFixed(2);
  return [
    `context placement${result.aa ? " A/A control" : ""}, paired by question: n=${result.n}, ` +
      `excluded ${result.excluded.length} (no answer or no judge score on one side: ` +
      `${result.excludedNoScore})`,
    `  accuracy system ${system}, ${second} ${other}, ${second} - system ${difference} pp ` +
      `(paired 95% interval ${lower.toFixed(2)} to ${upper.toFixed(2)} pp)`,
    `  McNemar (a = system, b = ${second}): ${formatMcNemar(result.mcnemar)}`,
    `  decision: ${result.decision.toUpperCase()} (${result.reasons.join("; ")})`,
    ...(result.aaCheck === undefined ? [] : [`  A/A check: ${result.aaCheck.toUpperCase()}`]),
    "",
  ].join("\n");
}

/** SHA-256 of a file in hex, or `unrecorded` when the run named no file. */
export async function fileSha256(file: string | undefined): Promise<string> {
  if (file === undefined || file === "") {
    return "unrecorded";
  }
  const bytes = await readFile(file);
  return createHash("sha256").update(bytes).digest("hex");
}

/** Where an arm's per-question rows are written. */
export function contextPlacementRowFile(
  outDir: string,
  recorder: ContextPlacementRecorder,
): string {
  return path.join(outDir, `context-placement-${recorder.arm.label}.jsonl`);
}

function answerLogFile(outDir: string, recorder: ContextPlacementRecorder): string {
  return path.join(outDir, `context-placement-${recorder.arm.label}.answers.jsonl`);
}

/** Write an arm's rows, one JSON object per line. */
export async function writeContextPlacementRows(
  file: string,
  rows: readonly ContextPlacementRow[],
): Promise<void> {
  await writeFile(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
}

/**
 * Start each arm's answers log empty, and return the listener that appends one line per answer as it
 * lands. A log line has no verdict and no `correct` field, so the comparison refuses the file.
 */
export async function openContextPlacementAnswerLogs(
  outDir: string,
  recorders: readonly ContextPlacementRecorder[],
): Promise<ContextPlacementAnswerListener> {
  await mkdir(outDir, { recursive: true });
  for (const recorder of recorders) {
    await writeFile(answerLogFile(outDir, recorder), "", "utf8");
  }
  return async (recorder, questionId, answer) => {
    const entry = {
      questionId,
      arm: recorder.arm.label,
      placement: recorder.arm.placement,
      answerOrder: answer.order,
      answerMissing: answer.attempt === null,
      answer: answer.attempt === null ? null : answer.attempt.answer,
      contextIds: answer.attempt === null ? [] : answer.attempt.contextIds,
      calls: answer.calls,
    };
    await appendFile(answerLogFile(outDir, recorder), `${JSON.stringify(entry)}\n`, "utf8");
  };
}

const COMPARE_USAGE =
  "usage: --system <context-placement-system.jsonl> " +
  "(--user <context-placement-user.jsonl> | --repeat <context-placement-system-repeat.jsonl>) " +
  "[--out <file>]";

async function compareMain(argv: readonly string[]): Promise<void> {
  const systemFile = flagValue(argv, "system");
  const userFile = flagValue(argv, "user");
  const repeatFile = flagValue(argv, "repeat");
  const secondFile = userFile ?? repeatFile;
  if (
    systemFile === undefined ||
    secondFile === undefined ||
    (userFile !== undefined && repeatFile !== undefined)
  ) {
    throw new Error(COMPARE_USAGE);
  }
  const result = compareContextPlacement(
    parseContextPlacementRows(await readFile(systemFile, "utf8"), systemFile),
    parseContextPlacementRows(await readFile(secondFile, "utf8"), secondFile),
    { aa: repeatFile !== undefined },
  );
  process.stdout.write(renderContextPlacementComparison(result));
  const out = flagValue(argv, "out");
  if (out !== undefined) {
    await writeFile(out, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }
}

// Run ONLY when this module is the process entry point; `memory-eval-cli.ts` imports it.
if (
  process.argv[1] !== undefined &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
) {
  hardenOmegaEntryPoint({ entry: "omega-memory-eval-context-placement" });
  compareMain(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`context placement comparison failed: ${String(error)}\n`);
    process.exitCode = 1;
  });
}
