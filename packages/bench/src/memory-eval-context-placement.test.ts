import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setDefaultMemoryEmbedderSource, type ModelProvider } from "@omega/core";
import {
  buildAnswerPrompt,
  DIRECT_ANSWERER_PROMPT_GROUNDED,
  JUDGE_VALIDATION_CASES,
  LONGMEMEVAL_OFFICIAL_JUDGE,
  locomoJScorePrompt,
  longMemEvalJudgePrompt,
  parseYesNoVerdict,
  priceFor,
  RUBRIC_AMBIGUITY_CASES,
  type JudgeDefinition,
  type JudgeRequest,
  type MemoryEvalCorpusItem,
  type MemoryEvalQuestion,
} from "@omega/core/harness-os-memory-eval";

import { main } from "./memory-eval-cli.js";
import {
  liveJudgeModel,
  type LiveCallUsage,
  type LiveModelStats,
} from "./memory-eval-codex-model.js";
import {
  answerAllPlaced,
  answerPlacedArms,
  compareContextPlacement,
  contextPlacementArms,
  GUIDED_MEMORY_LINE,
  contextPlacementOf,
  contextPlacementRows,
  createContextPlacementRecorder,
  describeContextPlacement,
  judgeForLane,
  parseContextPlacementRows,
  placeAnswerPrompt,
  placedAnswerModel,
  RECALLED_MEMORY_CLOSE,
  RECALLED_MEMORY_OPEN,
  renderContextPlacementComparison,
  spendGuardedModel,
  splitAnswerPrompt,
  type ContextPlacementArm,
  type ContextPlacementRow,
  type ContextPlacementRunIdentity,
} from "./memory-eval-context-placement.js";
import { armFlags, armFlagUsage, type ContextPlacementSetting } from "./memory-eval-flags.js";
import { JUDGE_DISCRIMINATION_CASES } from "./memory-eval-probe-cases.js";
import { evalRetrievalPolicy, systemUnderTest, type RunOptions } from "./memory-eval-run.js";

/**
 * `--context-placement`: the runner's own request is unchanged when the flag is omitted, and each arm
 * sends the one shape it names. The answer requests are asserted at the `JudgeModel` seam (a recording
 * model) and, end to end, at the `ModelProvider` seam with the injected provider the CLI tests use.
 */

const BASE: RunOptions = {
  datasetRoot: "",
  cutoffs: [1, 5, 10, 50],
  graph: true,
  retrievalMode: "hybrid",
  judgeRuns: 1,
  contextK: 20,
  concurrency: 1,
  runId: "context-placement",
};

const LME_ANSWER = ["--answer", "--benchmarks", "longmemeval", "--run-commit", "abc1234"] as const;

const REFERENCE_DATE = "2023/05/30 (Tue) 10:00";

const CORPUS: readonly MemoryEvalCorpusItem[] = [
  {
    id: "c1",
    text: "User: I signed the lease in Lisbon.",
    sessionId: "s1",
    timestamp: "2023/01/02 (Mon) 09:00",
  },
  {
    id: "c2",
    text: "User: I moved to Porto last spring.",
    sessionId: "s2",
    timestamp: "2023/04/04 (Tue) 09:00",
  },
];

const QUESTION: MemoryEvalQuestion = {
  id: "q1",
  text: "Which city did the user move to?",
  goldAnswer: "Porto",
  questionType: "single-session-user",
  evidenceIds: ["c2"],
  referenceDate: REFERENCE_DATE,
};

const UNDATED: MemoryEvalQuestion = {
  id: "q2",
  text: "Where did the user sign a lease?",
  goldAnswer: "Lisbon",
  questionType: "single-session-user",
  evidenceIds: ["c1"],
};

const RANKED = ["c2", "c1"];

const ANSWER_OPTIONS = { contextK: 2, concurrency: 1 } as const;

const WORK = [{ question: QUESTION, rankedIds: RANKED, corpus: CORPUS }];

const BOTH_QUESTIONS = [...WORK, { question: UNDATED, rankedIds: RANKED, corpus: CORPUS }];

/** The prompt `answerQuestion` builds for QUESTION: its reference date is forwarded from the question. */
const BUILT = buildAnswerPrompt(QUESTION, RANKED, CORPUS, {
  ...ANSWER_OPTIONS,
  referenceDate: REFERENCE_DATE,
});

const IDENTITY: ContextPlacementRunIdentity = {
  answeredBy: "recording-model",
  judgeRuns: 3,
  contextK: 20,
  split: "s",
  datasetSha256: "0".repeat(64),
  commit: "abc1234",
  runId: "context-placement",
};

/** A model that records the system and user message of every request and answers from `reply`. */
function recordingModel(reply: string | ((prompt: string) => string)) {
  const calls: { readonly system?: string; readonly prompt: string }[] = [];
  const model = {
    id: "recording-model",
    complete: (input: { readonly system?: string; readonly prompt: string }): Promise<string> => {
      const { system, prompt } = input;
      calls.push(system === undefined ? { prompt } : { system, prompt });
      return Promise.resolve(typeof reply === "string" ? reply : reply(prompt));
    },
  };
  return { calls, model };
}

/** The arm at `index` of a setting. */
function armOf(setting: ContextPlacementSetting, index = 0): ContextPlacementArm {
  const arm = contextPlacementArms(setting)[index];
  if (arm === undefined) {
    throw new Error(`${setting} has no arm ${index}`);
  }
  return arm;
}

function recorderFor(setting: ContextPlacementSetting, index = 0) {
  return createContextPlacementRecorder(armOf(setting, index), setting);
}

/** The arm a recorded answer request belongs to: the `user` arm's system message is the instruction. */
function shapeOf(call: { readonly system?: string }): "system" | "user" {
  return call.system === DIRECT_ANSWERER_PROMPT_GROUNDED ? "user" : "system";
}

/** The plan `contextPlacementRows` reads, for questions that all carried a ranking. */
function planOf(questions: readonly MemoryEvalQuestion[]) {
  const meta = new Map<string, { readonly type: string; readonly abstention: boolean }>();
  for (const question of questions) {
    meta.set(question.id, { type: question.questionType, abstention: false });
  }
  return { ranked: questions.map((question) => question.id), meta };
}

describe("--context-placement flag", () => {
  it("is an absent key when omitted, so the default arm is unchanged", () => {
    expect(armFlags([...LME_ANSWER])).toEqual({});
    expect(armFlags([])).not.toHaveProperty("contextPlacement");
    expect(contextPlacementOf(BASE)).toBeUndefined();
    expect(describeContextPlacement(BASE)).toBe("");
  });

  it.each(["system", "user", "system,user", "system,system"] as const)(
    "parses %s as an answer-step arm that never reaches retrieval",
    (setting) => {
      const flags = armFlags([...LME_ANSWER, "--context-placement", setting]);
      expect(flags).toEqual({ contextPlacement: setting });
      const options = { ...BASE, ...flags };
      expect(contextPlacementOf(options)).toBe(setting);
      expect(describeContextPlacement(options)).toBe(` contextPlacement=${setting}`);
      expect(evalRetrievalPolicy(options)).toEqual({ mode: "hybrid" });
      expect(systemUnderTest(options)).toBe(systemUnderTest(BASE));
    },
  );

  it("names each arm of a setting, and labels the A/A control's second arm system-repeat", () => {
    expect(contextPlacementArms("system,user").map((arm) => arm.label)).toEqual(["system", "user"]);
    expect(contextPlacementArms("system,system")).toEqual([
      { label: "system", placement: "system" },
      { label: "system-repeat", placement: "system" },
    ]);
    expect(contextPlacementArms("user")).toEqual([{ label: "user", placement: "user" }]);
    const options = { ...BASE, contextPlacement: "system,user" };
    expect(describeContextPlacement(options, recorderFor("system,user", 1))).toBe(
      " contextPlacement=user (paired run system,user)",
    );
  });

  it("refuses a bare or unknown value", () => {
    expect(() => armFlags([...LME_ANSWER, "--context-placement"])).toThrow(
      /requires one of: system, user, guided, system,user, system,guided, system,system \(got nothing\)/,
    );
    for (const value of ["", "SYSTEM", "assistant", "both", "user,system", "user,user"]) {
      expect(() => armFlags([...LME_ANSWER, "--context-placement", value])).toThrow(
        /--context-placement requires one of/,
      );
    }
  });

  it("refuses every combination whose requests it could not shape", () => {
    const cases: readonly (readonly [readonly string[], RegExp])[] = [
      [["--benchmarks", "longmemeval"], /without --answer/],
      [["--answer"], /the locomo lane/],
      [["--answer", "--benchmarks", "longmemeval,locomo"], /the locomo lane/],
      [[...LME_ANSWER, "--cited-recheck", "on"], /--cited-recheck on/],
      [
        [...LME_ANSWER, "--answer-from-recalled-evidence", "on"],
        /--answer-from-recalled-evidence on/,
      ],
      [[...LME_ANSWER, "--answer-controls"], /--answer-controls/],
    ];
    for (const [argv, message] of cases) {
      expect(() => armFlags([...argv, "--context-placement", "user"])).toThrow(message);
    }
    expect(
      armFlags([
        ...LME_ANSWER,
        "--cited-recheck",
        "off",
        "--answer-from-recalled-evidence",
        "off",
        "--context-placement",
        "user",
      ]),
    ).toEqual({ contextPlacement: "user", answerFromRecalledEvidence: false });
  });

  it("requires --run-commit, so every row names the code that wrote it", () => {
    const lane = ["--answer", "--benchmarks", "longmemeval", "--context-placement", "user"];
    expect(() => armFlags(lane)).toThrow(/requires --run-commit/);
    expect(() => armFlags([...lane, "--run-commit"])).toThrow(/requires --run-commit/);
    expect(() => armFlags([...lane, "--run-commit", "--out"])).toThrow(/requires --run-commit/);
  });

  it("is documented in the usage text both CLIs print, as a memory-eval-cli flag", () => {
    expect(armFlagUsage()).toContain("--context-placement <p>       memory-eval-cli only");
    expect(armFlagUsage()).toContain("system,user | system,system");
  });
});

describe("the two request shapes", () => {
  it("splits the built prompt exactly into instruction, date line, memories and cue", () => {
    const parts = splitAnswerPrompt(BUILT.prompt, QUESTION.text);
    expect(parts.instruction).toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
    expect(parts.dateLine).toBe(
      `Today's date for this question is ${REFERENCE_DATE}. Ground all relative time to it.`,
    );
    expect(parts.memories).toContain("I moved to Porto last spring.");
    expect(parts.memories).toContain("I signed the lease in Lisbon.");
    expect(parts.cue).toBe(`Question: ${QUESTION.text}\n\nAnswer:`);
    // Nothing is dropped or added: the parts reassemble the built prompt byte for byte.
    expect(`${parts.instruction}\n${parts.dateLine}\n\n${parts.memories}\n\n${parts.cue}`).toBe(
      BUILT.prompt,
    );
  });

  it("system: memories in the system message after the instruction, date and question in the user message", () => {
    const parts = splitAnswerPrompt(BUILT.prompt, QUESTION.text);
    const placed = placeAnswerPrompt(BUILT.prompt, QUESTION.text, "system");
    expect(placed.system).toBe(`${DIRECT_ANSWERER_PROMPT_GROUNDED}\n${parts.memories}`);
    expect(placed.prompt).toBe(`${parts.dateLine}\n\n${parts.cue}`);
    expect(placed.prompt).not.toContain("Porto");
  });

  it("user: the instruction alone in the system message, fenced memories before the date and question", () => {
    const parts = splitAnswerPrompt(BUILT.prompt, QUESTION.text);
    const placed = placeAnswerPrompt(BUILT.prompt, QUESTION.text, "user");
    expect(placed.system).toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
    expect(placed.prompt).toBe(
      `${RECALLED_MEMORY_OPEN}\n${parts.memories}\n${RECALLED_MEMORY_CLOSE}\n\n` +
        `${parts.dateLine}\n\n${parts.cue}`,
    );
  });

  it("keeps the instruction text and the memory block identical between the arms", () => {
    const system = placeAnswerPrompt(BUILT.prompt, QUESTION.text, "system");
    const user = placeAnswerPrompt(BUILT.prompt, QUESTION.text, "user");
    expect(system.system.startsWith(user.system)).toBe(true);
    const memories = system.system.slice(user.system.length + 1);
    expect(user.prompt).toBe(
      `${RECALLED_MEMORY_OPEN}\n${memories}\n${RECALLED_MEMORY_CLOSE}\n\n${system.prompt}`,
    );
  });

  it("puts no date line in either arm for a question without a reference date", () => {
    const undated = buildAnswerPrompt(UNDATED, RANKED, CORPUS, ANSWER_OPTIONS);
    const cue = `Question: ${UNDATED.text}\n\nAnswer:`;
    expect(placeAnswerPrompt(undated.prompt, UNDATED.text, "system").prompt).toBe(cue);
    const user = placeAnswerPrompt(undated.prompt, UNDATED.text, "user").prompt;
    expect(user.endsWith(`${RECALLED_MEMORY_CLOSE}\n\n${cue}`)).toBe(true);
  });

  it("refuses a prompt it cannot split and a system message it did not write, before any call", async () => {
    expect(() => splitAnswerPrompt("Answer this.", QUESTION.text)).toThrow(/could not split/);
    expect(() => splitAnswerPrompt(BUILT.prompt, "A different question?")).toThrow(
      /could not split/,
    );
    const { model, calls } = recordingModel("Porto");
    const placed = placedAnswerModel(model, "user", QUESTION.text);
    await expect(placed.complete({ prompt: "Answer this." })).rejects.toThrow(/could not split/);
    await expect(placed.complete({ system: "x", prompt: BUILT.prompt })).rejects.toThrow(
      /its own system message/,
    );
    expect(calls).toEqual([]);
  });
});

describe("answering under a placement", () => {
  it("without a placement sends the runner's own request: one prompt, no system message", async () => {
    const { model, calls } = recordingModel("Porto");
    const attempts = await answerAllPlaced(model, WORK, ANSWER_OPTIONS, undefined);
    expect(attempts.map((attempt) => attempt.answer)).toEqual(["Porto"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.system).toBeUndefined();
    expect(calls[0]?.prompt).toBe(BUILT.prompt);
  });

  it.each(["system", "user"] as const)(
    "with %s sends the placed request and records the call against the question",
    async (placement) => {
      const { model, calls } = recordingModel("Porto");
      const recorder = recorderFor(placement);
      const attempts = await answerAllPlaced(model, WORK, ANSWER_OPTIONS, placement, recorder);
      expect(attempts.map((attempt) => attempt.answer)).toEqual(["Porto"]);
      const expected = placeAnswerPrompt(BUILT.prompt, QUESTION.text, placement);
      expect(calls).toEqual([expected]);
      const recorded = recorder.answers.get(QUESTION.id);
      expect(recorded?.calls).toHaveLength(1);
      expect(recorded?.calls[0]).toMatchObject({
        systemChars: expected.system.length,
        userChars: expected.prompt.length,
      });
      expect(recorded?.attempt?.contextIds).toEqual(attempts[0]?.contextIds);
      expect(recorder.collected).toBe(true);
    },
  );

  it("answers both arms of a pair back to back, the first arm alternating by question", async () => {
    const { model, calls } = recordingModel("Porto");
    const recorders = [recorderFor("system,user", 0), recorderFor("system,user", 1)];
    await answerPlacedArms(model, BOTH_QUESTIONS, ANSWER_OPTIONS, recorders);
    expect(calls.map(shapeOf)).toEqual(["system", "user", "user", "system"]);
    const [system, user] = recorders;
    expect(system?.answers.get(QUESTION.id)?.order).toBe(0);
    expect(user?.answers.get(QUESTION.id)?.order).toBe(1);
    expect(user?.answers.get(UNDATED.id)?.order).toBe(0);
    expect(system?.answers.get(UNDATED.id)?.order).toBe(1);
    expect(user?.answers.get(QUESTION.id)?.attempt?.contextIds).toEqual(
      system?.answers.get(QUESTION.id)?.attempt?.contextIds,
    );
    expect(recorders.every((recorder) => recorder.collected)).toBe(true);
  });

  it("records an answer the model left blank as missing, and answers the rest", async () => {
    const { model } = recordingModel((prompt) => (prompt.includes(UNDATED.text) ? "" : "Porto"));
    const recorder = recorderFor("user");
    const attempts = await answerAllPlaced(model, BOTH_QUESTIONS, ANSWER_OPTIONS, "user", recorder);
    expect(attempts.map((attempt) => attempt.questionId)).toEqual([QUESTION.id]);
    expect(recorder.answers.get(UNDATED.id)?.attempt).toBeNull();
    const rows = contextPlacementRows(recorder, planOf([QUESTION, UNDATED]), IDENTITY);
    expect(rows[1]).toMatchObject({
      questionId: UNDATED.id,
      answerMissing: true,
      answer: null,
      contextIds: [],
      judgeScore: null,
      correct: null,
    });
  });

  it("turns recorded answers and judge scores into one row per question, carrying the run", async () => {
    const { model } = recordingModel("Porto");
    const recorder = recorderFor("user");
    await answerAllPlaced(model, WORK, ANSWER_OPTIONS, "user", recorder);
    recorder.scores.set(QUESTION.id, 2 / 3);
    const rows = contextPlacementRows(recorder, planOf([QUESTION]), IDENTITY);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ...IDENTITY,
      questionId: QUESTION.id,
      placement: "user",
      arm: "user",
      setting: "user",
      answerOrder: 0,
      memoryRanked: true,
      answerMissing: false,
      judgeMissing: false,
      judgeScore: 2 / 3,
      correct: 1,
      answer: "Porto",
      answerCalls: 1,
    });
    const text = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
    expect(parseContextPlacementRows(text, "rows.jsonl")).toEqual(rows);
  });

  it("refuses an answers-log line, which carries no verdict, as a row", () => {
    const entry = { questionId: "q1", arm: "user", placement: "user", contextIds: [] };
    expect(() => parseContextPlacementRows(JSON.stringify(entry), "log.jsonl")).toThrow(
      /not a context-placement/,
    );
  });
});

describe("judgeForLane", () => {
  const judge: JudgeDefinition = {
    provenance: LONGMEMEVAL_OFFICIAL_JUDGE("recording-model", 0, 1),
    buildPrompt: (request) => request.question,
    parse: parseYesNoVerdict,
  };
  const requests: JudgeRequest[] = [
    {
      questionId: "q1",
      questionType: "single-session-user",
      question: "first",
      goldAnswer: "a",
      response: "a",
    },
    {
      questionId: "q2",
      questionType: "single-session-user",
      question: "second",
      goldAnswer: "b",
      response: "b",
    },
  ];
  const options = { runs: 1, concurrency: 1 };

  it("without a recorder is runJudge: a blank verdict refuses the batch", async () => {
    const { model } = recordingModel((prompt) => (prompt === "second" ? "" : "yes"));
    await expect(judgeForLane(model, judge, requests, options, undefined)).rejects.toThrow(
      /no visible output/,
    );
  });

  it("with a recorder keeps the batch and records the blank verdict as missing", async () => {
    const { model } = recordingModel((prompt) => (prompt === "second" ? "" : "yes"));
    const recorder = recorderFor("user");
    const judged = await judgeForLane(model, judge, requests, options, recorder);
    expect(judged.graded.map((entry) => entry.questionId)).toEqual(["q1"]);
    expect(recorder.scores.get("q1")).toBe(1);
    expect([...recorder.judgeMissing]).toEqual(["q2"]);
  });
});

describe("the live model seam", () => {
  it("reports each call's provider usage to onUsage and never sends the callback", async () => {
    const sent: unknown[] = [];
    const provider = {
      id: "usage-model",
      generate(request: { messages: unknown[] }) {
        sent.push(request.messages);
        return Promise.resolve({ content: "ok", usage: { inputTokens: 7, outputTokens: 3 } });
      },
    } as unknown as ModelProvider;
    const usage: LiveCallUsage[] = [];
    const reply = await liveJudgeModel(provider).complete({
      system: "s",
      prompt: "p",
      onUsage: (entry) => {
        usage.push(entry);
      },
    });
    expect(reply).toBe("ok");
    expect(usage).toEqual([{ inputTokens: 7, outputTokens: 3 }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "p" },
    ]);
  });

  it("stops a placement lane once its provider-reported spend passes the ceiling", async () => {
    const stats: LiveModelStats = {
      calls: 0,
      failures: 0,
      inputTokens: 5_000_000,
      outputTokens: 0,
      totalLatencyMs: 0,
    };
    const inner = {
      id: "priced-model",
      complete: (): Promise<string> => {
        stats.inputTokens += 1_000_000;
        return Promise.resolve("ok");
      },
    };
    const price = priceFor("priced-model", { inputUsdPerMillion: 1, outputUsdPerMillion: 1 });
    // Tokens counted before the guard was made (judge validation, probe) are not lane spend.
    const guarded = spendGuardedModel(inner, stats, price, 1.5);
    await expect(guarded.complete({ prompt: "one" })).resolves.toBe("ok");
    await expect(guarded.complete({ prompt: "two" })).rejects.toThrow(/over the ceiling \$1\.50/);
    expect(stats.inputTokens).toBe(7_000_000);
    await expect(guarded.complete({ prompt: "three" })).rejects.toThrow(/--cost-ceiling-usd/);
    expect(stats.inputTokens).toBe(7_000_000);
  });
});

/** Rows for one arm: question `q<i>` scores `correct[i]`, null meaning no answer or no verdict. */
function armRows(
  arm: "system" | "user" | "system-repeat",
  correct: readonly (0 | 1 | null)[],
  contextIds: (index: number) => readonly string[] = (index) => [`c${index}`],
  identity: ContextPlacementRunIdentity = IDENTITY,
): ContextPlacementRow[] {
  return correct.map(
    (value, index): ContextPlacementRow => ({
      ...identity,
      questionId: `q${index}`,
      questionType: "single-session-user",
      placement: arm === "user" ? "user" : "system",
      arm,
      setting: arm === "system-repeat" ? "system,system" : "system,user",
      answerOrder: index % 2,
      memoryRanked: true,
      abstention: false,
      answerMissing: false,
      judgeMissing: value === null,
      judgeScore: value,
      correct: value,
      contextIds: contextIds(index),
      answer: "an answer",
      looksTruncated: false,
      answerCalls: 1,
      answerLatencyMs: 10,
      systemChars: 1,
      userChars: 1,
      inputTokens: 1,
      outputTokens: 1,
    }),
  );
}

/** Paired outcomes: `onlySystem` then `onlyUser` discordant questions, `both` right, the rest wrong. */
function paired(
  n: number,
  onlySystem: number,
  onlyUser: number,
  both: number,
): readonly [(0 | 1)[], (0 | 1)[]] {
  const system: (0 | 1)[] = [];
  const user: (0 | 1)[] = [];
  for (let index = 0; index < n; index += 1) {
    if (index < onlySystem) {
      system.push(1);
      user.push(0);
    } else if (index < onlySystem + onlyUser) {
      system.push(0);
      user.push(1);
    } else if (index < onlySystem + onlyUser + both) {
      system.push(1);
      user.push(1);
    } else {
      system.push(0);
      user.push(0);
    }
  }
  return [system, user];
}

describe("compareContextPlacement: the pre-registered decision rule", () => {
  const compare = (n: number, onlySystem: number, onlyUser: number, both: number) => {
    const [system, user] = paired(n, onlySystem, onlyUser, both);
    return compareContextPlacement(armRows("system", system), armRows("user", user));
  };

  it("recommends user on a tie whose interval stays inside the 2.0 pp margin", () => {
    const result = compare(500, 5, 5, 400);
    expect(result.decision).toBe("user");
    expect(result.differencePp).toBe(0);
    expect(result.mcnemar).toMatchObject({ onlyA: 5, onlyB: 5, pValue: 1 });
    // Half-width 1.96 * sqrt(10) / 500 * 100, about 1.24 pp.
    expect(result.interval95Pp[0]).toBeCloseTo(-1.2396, 3);
    expect(result.interval95Pp[0]).toBeGreaterThanOrEqual(-2);
  });

  it("is UNDECIDED on a tie whose interval reaches past the margin", () => {
    const result = compare(100, 5, 5, 70);
    expect(result.differencePp).toBe(0);
    expect(result.interval95Pp[0]).toBeLessThan(-2);
    expect(result.decision).toBe("undecided");
    expect(result.reasons.join(" ")).toMatch(/reaches below/);
  });

  it("recommends user when the interval's lower bound is within 2.0 pp and the test shows no loss", () => {
    const result = compare(1000, 8, 4, 800);
    expect(result.differencePp).toBeCloseTo(-0.4, 10);
    expect(result.mcnemar.pValue).toBeGreaterThan(0.05);
    expect(result.interval95Pp[0]).toBeGreaterThanOrEqual(-2);
    expect(result.decision).toBe("user");
  });

  it("is UNDECIDED when the point estimate is inside the margin but the interval is not", () => {
    const result = compare(500, 8, 4, 400);
    expect(result.differencePp).toBeCloseTo(-0.8, 10);
    expect(result.mcnemar.pValue).toBeGreaterThan(0.05);
    expect(result.interval95Pp[0]).toBeLessThan(-2);
    expect(result.decision).toBe("undecided");
  });

  it("recommends system when the whole interval lies below the margin", () => {
    const result = compare(500, 40, 5, 400);
    expect(result.differencePp).toBeCloseTo(-7, 10);
    expect(result.interval95Pp[1]).toBeLessThan(-2);
    expect(result.decision).toBe("system");
    expect(result.reasons.join(" ")).toMatch(/upper bound .* is below -2 pp/);
  });

  it("recommends system when McNemar shows user worse, even within the margin", () => {
    const result = compare(5000, 40, 15, 4000);
    expect(result.differencePp).toBeCloseTo(-0.5, 10);
    expect(result.mcnemar.pValue).toBeLessThan(0.05);
    expect(result.decision).toBe("system");
    expect(result.reasons.join(" ")).toMatch(/McNemar/);
  });

  it("is VOID when any pair read different memories", () => {
    const [system, user] = paired(100, 5, 5, 70);
    const differ = (index: number) => (index === 0 ? ["other"] : [`c${index}`]);
    const systemArm = armRows("system", system);
    const result = compareContextPlacement(systemArm, armRows("user", user, differ));
    expect(result.decision).toBe("void");
    expect(result.n).toBe(99);
    expect(result.excluded).toEqual([
      { questionId: "q0", reason: "the two arms carried different context ids" },
    ]);
    expect(result.excludedNoScore).toBe(0);
    expect(result.reasons.join(" ")).toMatch(/no mismatch is tolerated/);
  });

  it("counts pairs with no answer or no judge score toward VOID above 1%", () => {
    const [system, user] = paired(100, 5, 5, 70);
    const unscored = (count: number) =>
      armRows("user", user).map((row, index) =>
        index < count ? { ...row, judgeScore: null, correct: null } : row,
      );
    const one = compareContextPlacement(armRows("system", system), unscored(1));
    expect(one.decision).not.toBe("void");
    expect(one.excludedNoScore).toBe(1);
    expect(one.n).toBe(99);
    expect(one.excluded).toEqual([
      { questionId: "q0", reason: "no answer or no judge score on one side" },
    ]);
    const two = compareContextPlacement(armRows("system", system), unscored(2));
    expect(two.decision).toBe("void");
    expect(two.excludedNoScore).toBe(2);
    expect(two.reasons.join(" ")).toMatch(/2 of 100 pairs had no answer or no judge score/);
  });

  it("is UNDECIDED when counting the no-score pairs against user would cross the margin", () => {
    const [system, user] = paired(500, 5, 5, 400);
    const result = compareContextPlacement(
      armRows("system", [...system, 1, 1, 1, 1, 1]),
      armRows("user", [...user, null, null, null, null, null]),
    );
    expect(result.excludedNoScore).toBe(5);
    expect(result.n).toBe(500);
    expect(result.interval95Pp[0]).toBeCloseTo(-1.2396, 3);
    expect(result.decision).toBe("undecided");
    expect(result.reasons.join(" ")).toMatch(/no score as system-only correct/);
  });

  it("refuses two files from different runs, such as a cheap system arm against a strong user arm", () => {
    const [system, user] = paired(10, 1, 1, 5);
    const strong = { ...IDENTITY, answeredBy: "strong-model" };
    expect(() =>
      compareContextPlacement(armRows("system", system), armRows("user", user, undefined, strong)),
    ).toThrow(/answeredBy/);
    const other = { ...IDENTITY, commit: "def5678" };
    expect(() =>
      compareContextPlacement(armRows("system", system), armRows("user", user, undefined, other)),
    ).toThrow(/commit/);
  });

  it("compares system with system-repeat as the A/A control and reports its check", () => {
    const [first, repeat] = paired(500, 5, 5, 400);
    const result = compareContextPlacement(
      armRows("system", first),
      armRows("system-repeat", repeat),
      { aa: true },
    );
    expect(result.aa).toBe(true);
    expect(result.decision).toBe("user");
    expect(result.aaCheck).toBe("pass");
    expect(renderContextPlacementComparison(result)).toMatch(/A\/A check: PASS/);
    const [better, worse] = paired(5000, 40, 15, 4000);
    const failed = compareContextPlacement(
      armRows("system", better),
      armRows("system-repeat", worse),
      { aa: true },
    );
    expect(failed.decision).toBe("system");
    expect(failed.aaCheck).toBe("fail");
    const user = armRows("user", repeat);
    expect(() => compareContextPlacement(armRows("system", first), user, { aa: true })).toThrow(
      /Swapped or mislabelled/,
    );
    expect(compare(500, 5, 5, 400)).not.toHaveProperty("aaCheck");
  });

  it("refuses swapped files, a duplicated question and two different question sets", () => {
    const [system, user] = paired(10, 1, 1, 5);
    expect(() => compareContextPlacement(armRows("user", user), armRows("system", system))).toThrow(
      /Swapped or mislabelled/,
    );
    const duplicated = [...armRows("system", system), ...armRows("system", system).slice(0, 1)];
    expect(() => compareContextPlacement(duplicated, armRows("user", user))).toThrow(
      /appears twice/,
    );
    expect(() =>
      compareContextPlacement(armRows("system", system), armRows("user", user).slice(1)),
    ).toThrow(/not scored on the same questions/);
  });
});

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-memory-eval-placement-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  setDefaultMemoryEmbedderSource(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The verdicts a competent judge gives on the requests this run's own judge gates send, keyed by the
 * exact prompt: the validation set (J-score prompt) and the discrimination probe (LongMemEval prompt).
 */
function gateVerdicts(): Map<string, string> {
  const verdicts = new Map<string, string>();
  for (const entry of [...RUBRIC_AMBIGUITY_CASES, ...JUDGE_VALIDATION_CASES]) {
    const prompt = locomoJScorePrompt(entry.question, entry.goldAnswer, entry.response);
    verdicts.set(prompt, `{"label": "${entry.label}"}`);
  }
  for (const entry of JUDGE_DISCRIMINATION_CASES) {
    const ask = (response: string) =>
      longMemEvalJudgePrompt(entry.questionType, entry.question, entry.goldAnswer, response, false);
    verdicts.set(ask(entry.correctAnswer), "yes");
    verdicts.set(ask(entry.nearMissAnswer), "no");
  }
  return verdicts;
}

/** What every placement run in these tests adds: the gates' judge runs and the commit. */
const PLACEMENT = ["--judge-runs", "3", "--run-commit", "abc1234"] as const;

const FREE = ["--price-in", "0", "--price-out", "0"] as const;

describe("memory-eval --answer --context-placement, end to end through an injected provider", () => {
  type Message = { readonly role: string; readonly content: string };
  type Suite = {
    reports: { benchmarkId: string; split: string; systemUnderTest: string; notes?: string[] }[];
  };

  async function setup(judge: "competent" | "yes-to-everything" = "competent") {
    const root = scratch();
    await mkdir(path.join(root, "longmemeval", "data"), { recursive: true });
    const session = (user: string, hasAnswer: boolean) => [
      { role: "user", content: user, has_answer: hasAnswer },
      { role: "assistant", content: "Noted." },
    ];
    const question = (id: string, text: string, answer: string, evidence: string) => ({
      question_id: id,
      question_type: "single-session-user",
      question: text,
      answer,
      question_date: "2023/05/30 (Tue) 10:00",
      haystack_session_ids: [`answer_${id}`, `other_${id}`],
      haystack_dates: ["2023/05/20 (Sat) 09:00", "2023/05/21 (Sun) 09:00"],
      haystack_sessions: [session(evidence, true), session("I like hiking in the hills.", false)],
      answer_session_ids: [`answer_${id}`],
    });
    writeFileSync(
      path.join(root, "longmemeval", "data", "longmemeval_oracle.json"),
      JSON.stringify([
        question(
          "q1",
          "What colour did I paint my bike?",
          "blue",
          "I painted my bike blue last weekend.",
        ),
        question("q2", "Which city did I move to?", "Lisbon", "I moved to Lisbon in March."),
      ]),
    );
    const verdicts = gateVerdicts();
    const requests: Message[][] = [];
    const provider = {
      id: "scripted-eval-model",
      generate(request: { messages: { role: string; content: unknown }[] }) {
        const messages = request.messages.map((message) => ({
          role: message.role,
          content: String(message.content),
        }));
        requests.push(messages);
        const verdict = verdicts.get(messages[messages.length - 1]?.content ?? "");
        const content = judge === "competent" && verdict !== undefined ? verdict : "yes";
        return Promise.resolve({ content, usage: { inputTokens: 1, outputTokens: 1 } });
      },
    } as unknown as ModelProvider;
    const out = path.join(root, "out");
    const argv = [
      "--dataset-root",
      root,
      "--benchmarks",
      "longmemeval",
      "--answer",
      "--answerer-max-output-tokens",
      "256",
      "--concurrency",
      "1",
      "--out",
      out,
    ];
    const read = (): Suite =>
      JSON.parse(readFileSync(path.join(out, "report.json"), "utf8")) as Suite;
    const answeringReports = (suite: Suite) =>
      suite.reports.filter(
        (report) => report.benchmarkId === "longmemeval" && report.split.includes("answering"),
      );
    const answering = (suite: Suite) => answeringReports(suite)[0];
    const rows = (arm: string) => {
      const file = path.join(out, `context-placement-${arm}.jsonl`);
      return parseContextPlacementRows(readFileSync(file, "utf8"), file);
    };
    return { argv, out, provider, requests, read, answering, answeringReports, rows };
  }

  /** Answer requests are the ones built under the grounded instruction, in either shape. */
  const isAnswerRequest = (messages: readonly Message[]) =>
    messages.some((message) => message.content.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED));

  it("without the flag sends each answer as one user message and writes no row file", async () => {
    const run = await setup();
    await main([...run.argv, ...FREE], { provider: run.provider, env: {} });
    const answers = run.requests.filter(isAnswerRequest);
    expect(answers).toHaveLength(2);
    for (const messages of answers) {
      expect(messages.map((message) => message.role)).toEqual(["user"]);
      expect(messages[0]?.content.endsWith("\n\nAnswer:")).toBe(true);
    }
    expect(run.answeringReports(run.read())).toHaveLength(1);
    expect(run.answering(run.read())?.systemUnderTest).not.toContain("contextPlacement");
    expect(existsSync(path.join(run.out, "context-placement-system.jsonl"))).toBe(false);
    expect(existsSync(path.join(run.out, "context-placement-user.jsonl"))).toBe(false);
  });

  it("with user sends the instruction as the system message and fenced memories as the user message", async () => {
    const run = await setup();
    await main([...run.argv, ...FREE, ...PLACEMENT, "--context-placement", "user"], {
      provider: run.provider,
      env: {},
    });
    const answers = run.requests.filter(isAnswerRequest);
    expect(answers).toHaveLength(2);
    for (const messages of answers) {
      expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
      expect(messages[0]?.content).toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
      expect(messages[1]?.content.startsWith(`${RECALLED_MEMORY_OPEN}\n`)).toBe(true);
      expect(messages[1]?.content.endsWith("\n\nAnswer:")).toBe(true);
    }
    const painted = answers.some((messages) => messages[1]?.content.includes("painted my bike"));
    expect(painted).toBe(true);
    const report = run.answering(run.read());
    expect(report?.systemUnderTest.endsWith(" contextPlacement=user")).toBe(true);
    expect(report?.notes?.some((note) => note.startsWith("CONTEXT PLACEMENT user"))).toBe(true);
    const rows = run.rows("user");
    expect(rows.map((row) => row.questionId).sort()).toEqual(["q1", "q2"]);
    for (const row of rows) {
      expect(row).toMatchObject({
        placement: "user",
        arm: "user",
        judgeScore: 1,
        correct: 1,
        answerCalls: 1,
        inputTokens: 1,
        outputTokens: 1,
        answeredBy: "scripted-eval-model",
        judgeRuns: 3,
        commit: "abc1234",
      });
      expect(row.datasetSha256).toMatch(/^[0-9a-f]{64}$/);
    }
    const log = path.join(run.out, "context-placement-user.answers.jsonl");
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
    expect(() => parseContextPlacementRows(readFileSync(log, "utf8"), log)).toThrow(
      /not a context-placement row/,
    );
  });

  it("with system sends the memories in the system message and the question alone in the user message", async () => {
    const run = await setup();
    await main([...run.argv, ...FREE, ...PLACEMENT, "--context-placement", "system"], {
      provider: run.provider,
      env: {},
    });
    const answers = run.requests.filter(isAnswerRequest);
    expect(answers).toHaveLength(2);
    for (const messages of answers) {
      expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
      expect(messages[0]?.content.startsWith(`${DIRECT_ANSWERER_PROMPT_GROUNDED}\n`)).toBe(true);
      expect(messages[0]?.content.length).toBeGreaterThan(
        DIRECT_ANSWERER_PROMPT_GROUNDED.length + 1,
      );
      expect(messages[1]?.content).not.toContain(RECALLED_MEMORY_OPEN);
      expect(messages[1]?.content).toMatch(/Question: .*\n\nAnswer:$/);
    }
    expect(run.answering(run.read())?.systemUnderTest.endsWith(" contextPlacement=system")).toBe(
      true,
    );
    expect(existsSync(path.join(run.out, "context-placement-system.jsonl"))).toBe(true);
  });

  it("with system,user answers both arms over one retrieval and writes both row files", async () => {
    const run = await setup();
    await main([...run.argv, ...FREE, ...PLACEMENT, "--context-placement", "system,user"], {
      provider: run.provider,
      env: {},
    });
    const answers = run.requests.filter(isAnswerRequest);
    const shapes = answers.map((messages) => shapeOf({ system: messages[0]?.content ?? "" }));
    expect(shapes).toEqual(["system", "user", "user", "system"]);
    const labels = run.answeringReports(run.read()).map((report) => report.systemUnderTest);
    expect(labels).toHaveLength(2);
    expect(labels[0]?.endsWith(" contextPlacement=system (paired run system,user)")).toBe(true);
    expect(labels[1]?.endsWith(" contextPlacement=user (paired run system,user)")).toBe(true);
    const system = run.rows("system");
    const user = run.rows("user");
    expect(system.map((row) => row.answerOrder)).toEqual([0, 1]);
    expect(user.map((row) => row.answerOrder)).toEqual([1, 0]);
    const result = compareContextPlacement(system, user);
    expect(result.n).toBe(2);
    expect(result.excluded).toEqual([]);
  });

  it("with system,system writes the A/A control's two row files", async () => {
    const run = await setup();
    await main([...run.argv, ...FREE, ...PLACEMENT, "--context-placement", "system,system"], {
      provider: run.provider,
      env: {},
    });
    const result = compareContextPlacement(run.rows("system"), run.rows("system-repeat"), {
      aa: true,
    });
    expect(result.n).toBe(2);
    expect(result.aaCheck).toBe("pass");
  });

  it("refuses the lane before any answer when the judge fails its validation gate", async () => {
    const run = await setup("yes-to-everything");
    await expect(
      main([...run.argv, ...FREE, ...PLACEMENT, "--context-placement", "user"], {
        provider: run.provider,
        env: {},
      }),
    ).rejects.toThrow(/Judge .*(FAILED|INCONCLUSIVE)/);
    expect(run.requests.filter(isAnswerRequest)).toEqual([]);
  });

  it("refuses the lane over --cost-ceiling-usd before the first answer request", async () => {
    const run = await setup();
    await expect(
      main(
        [
          ...run.argv,
          ...PLACEMENT,
          "--price-in",
          "1",
          "--price-out",
          "1",
          "--cost-ceiling-usd",
          "0",
          "--context-placement",
          "user",
        ],
        { provider: run.provider, env: {} },
      ),
    ).rejects.toThrow(/exceeds the ceiling/);
    expect(run.requests.filter(isAnswerRequest)).toEqual([]);
  });
});

describe("guided placement (v2)", () => {
  it("adds one fixed line to the system message and fences the memories in the user message", () => {
    const question = "What did I buy?";
    const prompt = `${DIRECT_ANSWERER_PROMPT_GROUNDED}\nMemories:\n- bought a lamp\n\nQuestion: ${question}\n\nAnswer:`;
    const guided = placeAnswerPrompt(prompt, question, "guided");
    const user = placeAnswerPrompt(prompt, question, "user");
    expect(guided.system).toBe(`${DIRECT_ANSWERER_PROMPT_GROUNDED}\n${GUIDED_MEMORY_LINE}`);
    expect(guided.prompt).toBe(user.prompt);
    const other = placeAnswerPrompt(
      `${DIRECT_ANSWERER_PROMPT_GROUNDED}\nMemories:\n- bought a chair\n\nQuestion: ${question}\n\nAnswer:`,
      question,
      "guided",
    );
    expect(other.system).toBe(guided.system);
  });

  it("runs system then guided for system,guided", () => {
    expect(contextPlacementArms("system,guided").map((arm) => arm.label)).toEqual([
      "system",
      "guided",
    ]);
  });
});
