import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileWeakTaskDatasetStore,
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type OmegaWeakTaskDatasetRow,
  type PeerTrace,
  type SocialLearningTaskDescriptor
} from "@omega/core";
import { learnCommand } from "./learn-command.js";
import { learnLoopCommand } from "./learn-loop-command.js";

function row(n: number, capability: string, metadata?: JsonObject): OmegaWeakTaskDatasetRow {
  return {
    protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
    rowId: `${capability}-${n}`,
    fingerprint: `${capability}-fp-${n}`,
    createdAt: `2026-06-02T00:00:${String(n).padStart(2, "0")}.000Z`,
    capability,
    judgeKind: "correctness",
    taskInput: `${capability} task ${n}`,
    correction: `${capability} fix ${n}`,
    failedJudge: { kind: "correctness", reason: "wrong" },
    evidenceRefs: [`eval:run-${capability}-${n}`],
    sourceExperienceId: `exp-${capability}-${n}`,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

async function seededDataset(rows: OmegaWeakTaskDatasetRow[]): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-loop-"));
  const file = path.join(dir, "weak-tasks.json");
  const store = new FileWeakTaskDatasetStore(file);
  for (const r of rows) await store.save(r);
  return file;
}

function captureIo() {
  let out = "";
  return { io: { stdout: { write: (chunk: string) => { out += chunk; } } }, read: () => out };
}

// 8 weak-task rows, 4 per capability. At --holdout-ratio 0.5 the capability-stratified split holds out
// the last two row ids of each capability (`*-2`, `*-3`) and trains on `*-0`, `*-1`.
const ROWS = [0, 1, 2, 3].flatMap((i) => [row(i, "code.repair"), row(i, "sql.fix")]);
const HELD_OUT = ["code.repair-2", "code.repair-3", "sql.fix-2", "sql.fix-3"];
const SPLIT = ["--holdout-ratio", "0.5", "--min-rows-per-capability", "1", "--min-total-rows", "1"];
const AT = ["--at", "2026-06-02T00:00:00.000Z"];
const BASE = "acme:base-model";
const CANDIDATE = "acme:base-model-ft-1";

/** The documented flow: `omega learn export --out train.jsonl --holdout-out holdout.jsonl`, same ratio. */
async function exportTrainFile(dataset: string, withHoldout = true): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-loop-train-"));
  const out = path.join(dir, "train.jsonl");
  const args = ["export", "--dataset", dataset, "--out", out, ...SPLIT];
  if (withHoldout) args.push("--holdout-out", path.join(dir, "holdout.jsonl"));
  expect(await learnCommand(args, captureIo().io)).toBe(0);
  return out;
}

/** Recorded answers for every held-out row: `answer(rowId)` per model. */
async function answersFile(answers: Record<string, (rowId: string) => string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-loop-answers-"));
  const file = path.join(dir, "answers.json");
  const outputs: Record<string, Record<string, string>> = {};
  for (const [modelId, answer] of Object.entries(answers)) {
    outputs[modelId] = Object.fromEntries(HELD_OUT.map((rowId) => [rowId, answer(rowId)]));
  }
  await writeFile(file, JSON.stringify(outputs), "utf8");
  return file;
}

const correctionOf = (rowId: string): string => ROWS.find((r) => r.rowId === rowId)!.correction;
const wrong = (): string => "I am not sure.";

/** A provider that answers each task through `answer(taskInput)` and counts its calls. */
type FakeProvider = ModelProvider & { readonly calls: string[] };

function fakeProvider(id: string, answer: (task: string) => string): FakeProvider {
  const calls: string[] = [];
  return {
    id,
    supports: ["text"],
    calls,
    async generate(request: ModelRequest) {
      const task = String(request.messages.at(-1)?.content ?? "");
      calls.push(task);
      return { content: answer(task) };
    }
  };
}

const correctionForTask = (task: string): string => ROWS.find((r) => r.taskInput === task)?.correction ?? "";

// These tests score by word overlap (the fixtures' answers are the correction or a near copy of it), which
// learn loop refuses unless it is asked for: --overlap-scoring. The default (a grader model) is covered by
// learn-loop-grader.test.ts.
async function runLoop(args: string[], options?: Parameters<typeof learnLoopCommand>[2]) {
  const { io, read } = captureIo();
  const code = await learnLoopCommand([...args, "--overlap-scoring"], { ...io, stderr: { write: () => {} } }, options);
  return { code, out: read() };
}

describe("omega learn loop", () => {
  it("evaluates nothing and promotes nothing by default: with no candidate it exits 2", async () => {
    // At 2afe4a0cc this exact call promoted an echo candidate (exit 0): the default evaluator marked
    // every held-out row fixed without asking any model anything.
    const dataset = await seededDataset(ROWS);
    const { code, out } = await runLoop(["--dataset", dataset, ...SPLIT, ...AT]);
    expect(code).toBe(2);
    expect(out).toContain("needs a candidate to evaluate");
    expect(out).not.toContain("promote");
    expect(out).not.toContain("omega-echo-");
  });

  it("promotes a candidate that beats the base model on held-out rows it was not trained on (recorded answers)", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    const outputs = await answersFile({ [BASE]: wrong, [CANDIDATE]: correctionOf });
    const { code, out } = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
      "--train-file", trainFile, "--outputs", outputs, ...SPLIT, ...AT
    ]);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.outcome).toBe("promoted");
    expect(report.decision).toBe("promote");
    expect(report.candidateModelId).toBe(CANDIDATE);
    expect(report.rollbackModelId).toBe(BASE);
    expect(report.lineage.holdoutRowIds).toEqual(HELD_OUT);
    expect(report.lineage.trainRowIds).toEqual(["code.repair-0", "code.repair-1", "sql.fix-0", "sql.fix-1"]);
    expect(report.gate.improved).toEqual(HELD_OUT);
    expect(report.gate.regressed).toEqual([]);
    expect(report.evaluation).toMatchObject({
      evaluated: true,
      heldOutChecked: true,
      answers: `recorded answers in ${outputs}`,
      passThreshold: 0.8,
      trainFile: { path: trainFile, examples: 4 },
      baseline: { model: BASE, passed: 0, of: 4 },
      candidate: { model: CANDIDATE, passed: 4, of: 4 }
    });
    expect(report.evaluation.rows[0]).toEqual({
      rowId: "code.repair-2",
      baseline: { passed: false, score: 0 },
      candidate: { passed: true, score: 1 }
    });
  });

  it("does NOT promote a candidate that answers the held-out rows no better than the base model", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    // Both models get the same two held-out rows right and the same two wrong: no net improvement.
    const sameAsBase = (rowId: string): string => (rowId.startsWith("code.repair") ? correctionOf(rowId) : wrong());
    const outputs = await answersFile({ [BASE]: sameAsBase, [CANDIDATE]: sameAsBase });
    const { code, out } = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
      "--train-file", trainFile, "--outputs", outputs, ...SPLIT, ...AT
    ]);
    expect(code).toBe(1);
    const report = JSON.parse(out);
    expect(report.outcome).toBe("rejected");
    expect(report.decision).toBe("reject");
    expect(report.gate.improved).toEqual([]);
    expect(report.gate.unchanged).toHaveLength(4);
    expect(report.evaluation.baseline).toEqual({ model: BASE, passed: 2, of: 4 });
    expect(report.evaluation.candidate).toEqual({ model: CANDIDATE, passed: 2, of: 4 });
  });

  it("never promotes a candidate that passes no more held-out rows than the base model, whatever --min-net-improvement says", async () => {
    // At a86d5acf0 `--min-net-improvement 0` promoted a candidate whose answers were the base model's own (exit 0, net 0).
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    const sameAsBase = (rowId: string): string => (rowId.startsWith("code.repair") ? correctionOf(rowId) : wrong());
    const outputs = await answersFile({ [BASE]: sameAsBase, [CANDIDATE]: sameAsBase });
    const args = ["--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE, "--train-file", trainFile, ...SPLIT, ...AT];
    for (const value of ["0", "-1", "0.5", "abc"]) {
      const run = await runLoop([...args, "--outputs", outputs, "--min-net-improvement", value]);
      expect(run.code, `--min-net-improvement ${value}`).toBe(2);
      expect(run.out).toContain(`--min-net-improvement must be a number of at least 1 (got "${value}")`);
      expect(run.out).not.toContain("promoted");
    }
    // Refused before any model is called.
    const providers: Record<string, FakeProvider> = { [BASE]: fakeProvider(BASE, wrong), [CANDIDATE]: fakeProvider(CANDIDATE, wrong) };
    const called = await runLoop([...args, "--min-net-improvement", "0"], { providerFactory: (spec) => providers[spec]!, env: {} });
    expect(called.code).toBe(2);
    expect(providers[BASE]!.calls).toEqual([]);
    expect(providers[CANDIDATE]!.calls).toEqual([]);
    // At 1, the lowest value accepted, the same answers are rejected.
    const atOne = await runLoop([...args, "--outputs", outputs, "--min-net-improvement", "1"]);
    expect(atOne.code).toBe(1);
    expect(JSON.parse(atOne.out).gate).toMatchObject({ decision: "reject", netImprovement: 0 });
    // The option still raises the bar: a candidate +4 on held-out passes at 4 and is rejected at 5.
    const better = await answersFile({ [BASE]: wrong, [CANDIDATE]: correctionOf });
    expect((await runLoop([...args, "--outputs", better, "--min-net-improvement", "4"])).code).toBe(0);
    expect((await runLoop([...args, "--outputs", better, "--min-net-improvement", "5"])).code).toBe(1);
  });

  it("the receipt says the candidate was supplied, not trained by the loop", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    const outputs = await answersFile({ [BASE]: wrong, [CANDIDATE]: correctionOf });
    const { code, out } = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
      "--train-file", trainFile, "--outputs", outputs, "--json", ...SPLIT, ...AT
    ]);
    expect(code).toBe(0);
    const receipt = JSON.parse(out);
    // At a86d5acf0 the first reason read "curated 8 rows; trained candidate acme:base-model-ft-1 on 4 rows".
    expect(receipt.reasons[0]).toBe(`curated 8 rows; candidate ${CANDIDATE} was supplied, not trained by the loop (train split: 4 rows)`);
    expect(receipt.reasons.join("\n")).not.toContain("trained candidate");
    expect(receipt.trainerResult.metadata).toMatchObject({ status: "supplied", trainedBy: "user", trainFileExamples: 4 });
  });

  it("rejects a candidate that fixes held-out rows but breaks one the base model passed", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    const outputs = await answersFile({
      [BASE]: (rowId) => (rowId === "code.repair-3" ? correctionOf(rowId) : wrong()),
      [CANDIDATE]: (rowId) => (rowId === "code.repair-3" ? wrong() : correctionOf(rowId))
    });
    const { code, out } = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
      "--train-file", trainFile, "--outputs", outputs, ...SPLIT, ...AT
    ]);
    // Net +2 on held-out, but the strict default gate allows no regression.
    expect(code).toBe(1);
    const report = JSON.parse(out);
    expect(report.outcome).toBe("rejected");
    expect(report.gate.regressed).toEqual(["code.repair-3"]);
    expect(report.gate.improved).toHaveLength(3);
  });

  it("calls both models on every held-out row and promotes only the one that answers better", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    const built: string[] = [];
    const providers: Record<string, FakeProvider> = {
      [BASE]: fakeProvider(BASE, wrong),
      [CANDIDATE]: fakeProvider(CANDIDATE, correctionForTask)
    };
    const factory = (spec: string, env: Record<string, string | undefined>) => {
      built.push(spec);
      expect(env.LEARN_LOOP_TEST_KEY).toBe("set");
      return providers[spec]!;
    };
    const args = ["--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE, "--train-file", trainFile, ...SPLIT, ...AT];
    const { code, out } = await runLoop(args, { providerFactory: factory, env: { LEARN_LOOP_TEST_KEY: "set" } });
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.outcome).toBe("promoted");
    expect(report.evaluation.answers).toBe("model calls");
    expect(built).toEqual([BASE, CANDIDATE]);
    // Each model answered exactly the held-out tasks, never a training row.
    const heldOutTasks = HELD_OUT.map((id) => ROWS.find((r) => r.rowId === id)!.taskInput);
    expect(providers[BASE]!.calls).toEqual(heldOutTasks);
    expect(providers[CANDIDATE]!.calls).toEqual(heldOutTasks);

    // The same candidate answering like the base model is not promoted.
    const same: Record<string, FakeProvider> = { [BASE]: fakeProvider(BASE, wrong), [CANDIDATE]: fakeProvider(CANDIDATE, wrong) };
    const notBetter = await runLoop(args, { providerFactory: (spec) => same[spec]!, env: {} });
    expect(notBetter.code).toBe(1);
    expect(JSON.parse(notBetter.out).outcome).toBe("rejected");
  });

  it("a candidate call that fails after the base model was scored stops the run: nothing is promoted (exit 1)", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    const failing: ModelProvider = {
      id: CANDIDATE,
      supports: ["text"],
      async generate() {
        throw new Error("401 invalid key");
      }
    };
    const providers: Record<string, ModelProvider> = { [BASE]: fakeProvider(BASE, wrong), [CANDIDATE]: failing };
    const { code, out } = await runLoop(
      ["--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE, "--train-file", trainFile, ...SPLIT, ...AT],
      { providerFactory: (spec) => providers[spec]!, env: {} }
    );
    expect(code).toBe(1);
    expect(out).toBe(
      `error: the base model ${BASE} was scored (0 of 4 held-out rows passed), but the candidate failed: ` +
        `${CANDIDATE} failed on held-out row code.repair-2: 401 invalid key. Nothing was promoted. ` +
        "Fix the candidate's model call, then run omega learn loop again.\n"
    );
  });

  it("refuses a training file that holds held-out rows, before any model is called (exit 2)", async () => {
    const dataset = await seededDataset(ROWS);
    // `learn export --out` without --holdout-out exports every curated row, held-out ones included.
    const trainFile = await exportTrainFile(dataset, false);
    expect((await readFile(trainFile, "utf8")).trim().split("\n")).toHaveLength(8);
    const providers: Record<string, FakeProvider> = { [BASE]: fakeProvider(BASE, wrong), [CANDIDATE]: fakeProvider(CANDIDATE, correctionForTask) };
    const { code, out } = await runLoop(
      ["--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE, "--train-file", trainFile, ...SPLIT, ...AT],
      { providerFactory: (spec) => providers[spec]!, env: {} }
    );
    expect(code).toBe(2);
    expect(out).toContain(`held-out row(s) ${HELD_OUT.join(", ")} are in --train-file ${trainFile}`);
    expect(out).toContain("Train on the --out file of `learn export --holdout-out <file>` with the same --holdout-ratio.");
    expect(providers[BASE]!.calls).toEqual([]);
    expect(providers[CANDIDATE]!.calls).toEqual([]);
  });

  it("one task filed under two capabilities: the refusal names the training row with the same task, not advice already followed", async () => {
    // sql.fix-3 (held out) carries code.repair-0's task text. The cohort keeps one row per capability and
    // task, so both rows survive and the split puts them on opposite sides; the documented export then
    // trains on that task. At a86d5acf0 the refusal told the user to do what they had already done.
    const twin = ROWS.map((r) => (r.rowId === "sql.fix-3" ? { ...r, taskInput: "code.repair task 0" } : r));
    const dataset = await seededDataset(twin);
    const trainFile = await exportTrainFile(dataset);
    const outputs = await answersFile({ [BASE]: wrong, [CANDIDATE]: correctionOf });
    const { code, out } = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
      "--train-file", trainFile, "--outputs", outputs, ...SPLIT, ...AT
    ]);
    expect(code).toBe(2);
    expect(out).toContain(`held-out row(s) sql.fix-3 are in --train-file ${trainFile}`);
    expect(out).toContain("sql.fix-3 has the same task text as code.repair-0 (capability code.repair), which is not held out");
    expect(out).toContain("remove one copy from the dataset, or file both under one capability");
    expect(out).not.toContain("Train on the --out file");
  });

  it("refuses recorded answers that leave out a held-out row instead of scoring it as a failure (exit 2)", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-loop-partial-"));
    const outputs = path.join(dir, "answers.json");
    // Only the candidate's answers: a missing base answer would have counted as a base failure.
    await writeFile(outputs, JSON.stringify({ [CANDIDATE]: Object.fromEntries(HELD_OUT.map((id) => [id, correctionOf(id)])) }), "utf8");
    const { code, out } = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
      "--train-file", trainFile, "--outputs", outputs, ...SPLIT, ...AT
    ]);
    expect(code).toBe(2);
    expect(out).toContain(`has no ${BASE} answer for held-out row(s) ${HELD_OUT.join(", ")}`);
  });

  it("--pass-threshold sets how close an answer must be to the correction", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    // "<capability> fix <n> please" shares 3 of 4 tokens with the correction: score 0.75.
    const outputs = await answersFile({ [BASE]: wrong, [CANDIDATE]: (rowId) => `${correctionOf(rowId)} please` });
    const args = ["--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE, "--train-file", trainFile, "--outputs", outputs, ...SPLIT, ...AT];
    const strict = await runLoop(args);
    expect(strict.code).toBe(1);
    expect(JSON.parse(strict.out).evaluation.candidate.passed).toBe(0);
    const lenient = await runLoop([...args, "--pass-threshold", "0.7"]);
    expect(lenient.code).toBe(0);
    expect(JSON.parse(lenient.out).evaluation.candidate).toEqual({ model: CANDIDATE, passed: 4, of: 4 });
    expect((await runLoop([...args, "--pass-threshold", "2"])).code).toBe(2);
  });

  it("rejects a candidate whose score on a held-out row falls by more than 0.05, though the row still passes", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    // The base model misses code.repair-2 and answers the rest exactly (score 1). The candidate fixes
    // code.repair-2 and answers sql.fix-3 with one extra word: score 0.75, a pass at --pass-threshold 0.7.
    const base = (rowId: string): string => (rowId === "code.repair-2" ? wrong() : correctionOf(rowId));
    const candidate = (rowId: string): string => (rowId === "sql.fix-3" ? `${correctionOf(rowId)} please` : correctionOf(rowId));
    const outputs = await answersFile({ [BASE]: base, [CANDIDATE]: candidate });
    const { code, out } = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
      "--train-file", trainFile, "--outputs", outputs, "--pass-threshold", "0.7", ...SPLIT, ...AT
    ]);
    expect(code).toBe(1);
    const report = JSON.parse(out);
    expect(report.decision).toBe("reject");
    expect(report.evaluation.candidate).toEqual({ model: CANDIDATE, passed: 4, of: 4 });
    expect(report.gate.improved).toEqual(["code.repair-2"]);
    expect(report.gate.regressed).toEqual(["sql.fix-3"]);
    expect(report.gate.reasons).toContain("task sql.fix-3: candidate mean score 0.75 is below the baseline's 1 by more than the 0.05 tolerance");
  });

  it("does not list every held-out row as 'variance not assessed', though it scores each row once", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    const base = (rowId: string): string => (rowId === "code.repair-2" ? wrong() : correctionOf(rowId));
    const outputs = await answersFile({ [BASE]: base, [CANDIDATE]: correctionOf });
    const { code, out } = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
      "--train-file", trainFile, "--outputs", outputs, ...SPLIT, ...AT
    ]);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.gate.improved).toEqual(["code.repair-2"]);
    expect(report.gate.reasons.join("\n")).not.toContain("variance not assessed");
  });

  it("--dry-run trains and evaluates nothing, prints the split, and is never a promotion (exit 1)", async () => {
    const dataset = await seededDataset(ROWS);
    const { code, out } = await runLoop(["--dataset", dataset, "--dry-run", ...SPLIT, ...AT]);
    expect(code).toBe(1);
    const report = JSON.parse(out);
    expect(report).toMatchObject({ mode: "dry-run", outcome: "dry-run", promoted: false });
    expect(report.readiness.readyForTraining).toBe(true);
    expect(report.split.holdoutRowIds).toEqual(HELD_OUT);
    expect(report.gate).toBeUndefined();
    expect(report.decision).toBeUndefined();
    expect(report.candidateModelId).toBeUndefined();
    expect(report.summary).toContain("nothing was trained or evaluated, and nothing is promoted");

    const withCandidate = await runLoop(["--dataset", dataset, "--dry-run", "--candidate-model", CANDIDATE]);
    expect(withCandidate.code).toBe(2);
    expect(withCandidate.out).toContain("--dry-run evaluates nothing");
  });

  it("refuses incomplete evaluation flags with exit 2", async () => {
    const dataset = await seededDataset(ROWS);
    const trainFile = await exportTrainFile(dataset);
    const noBase = await runLoop(["--dataset", dataset, "--candidate-model", CANDIDATE, "--train-file", trainFile]);
    expect(noBase.code).toBe(2);
    expect(noBase.out).toContain("--base-model <id> is required");
    const noTrainFile = await runLoop(["--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE]);
    expect(noTrainFile.code).toBe(2);
    expect(noTrainFile.out).toContain("--train-file <train.jsonl> is required");
    const same = await runLoop(["--dataset", dataset, "--base-model", BASE, "--candidate-model", BASE, "--train-file", trainFile]);
    expect(same.code).toBe(2);
    expect(same.out).toBe(`error: --candidate-model and --base-model are both ${BASE}; there is nothing to compare\n`);
    // With recorded answers no vendor check runs, so only the equal-models refusal stops this call.
    const sameAnswers = await answersFile({ [BASE]: correctionOf });
    const sameRecorded = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", BASE, "--train-file", trainFile, "--outputs", sameAnswers, ...SPLIT, ...AT
    ]);
    expect(sameRecorded.code).toBe(2);
    expect(sameRecorded.out).toContain("there is nothing to compare");
    const notASpec = await runLoop(["--dataset", dataset, "--base-model", "omega-base/v0", "--candidate-model", CANDIDATE, "--train-file", trainFile]);
    expect(notASpec.code).toBe(2);
    expect(notASpec.out).toContain("--base-model must be <provider>:<model>");
    const missingTrainFile = await runLoop(["--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE, "--train-file", `${trainFile}.missing`]);
    expect(missingTrainFile.code).toBe(2);
    expect(missingTrainFile.out).toContain("cannot read --train-file");
  });

  it("refuses an empty --train-file: it cannot be the file the candidate was trained on (exit 2)", async () => {
    // At a86d5acf0 a training file with no example passed the held-out check trivially and the candidate was promoted.
    const dataset = await seededDataset(ROWS);
    const outputs = await answersFile({ [BASE]: wrong, [CANDIDATE]: correctionOf });
    const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-loop-empty-"));
    for (const [name, content] of [["empty.jsonl", ""], ["blank.jsonl", "\n  \n\n"]] as const) {
      const trainFile = path.join(dir, name);
      await writeFile(trainFile, content, "utf8");
      const { code, out } = await runLoop([
        "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
        "--train-file", trainFile, "--outputs", outputs, ...SPLIT, ...AT
      ]);
      expect(code, name).toBe(2);
      expect(out).toBe(
        `error: --train-file ${trainFile} holds no training example, so it cannot be the file the candidate was trained on; ` +
          "pass the --out file of `learn export --holdout-out <file>` the candidate was trained on\n"
      );
    }
  });

  it("not-ready abort: too few rows for readiness -> exit 1 (governed early abort, nothing evaluated)", async () => {
    // 2 rows but the default readiness gate needs >= 10 total / >= 5 per capability: the loop
    // stops before training and is NOT a promote, so the command exits 1 for CI to gate on.
    const dataset = await seededDataset([row(0, "code.repair"), row(1, "code.repair")]);
    const trainFile = await exportTrainFile(dataset);
    const providers: Record<string, FakeProvider> = { [BASE]: fakeProvider(BASE, wrong), [CANDIDATE]: fakeProvider(CANDIDATE, correctionForTask) };
    const { code, out } = await runLoop(
      ["--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE, "--train-file", trainFile, ...AT],
      { providerFactory: (spec) => providers[spec]!, env: {} }
    );
    expect(code).toBe(1);
    const summary = JSON.parse(out);
    expect(summary.outcome).toBe("not-ready");
    expect(summary.decision).toBeUndefined();
    expect(summary.candidateModelId).toBeUndefined();
    // The most useful thing on an abort: the readiness verdict + its reasons must be present.
    expect(summary.readiness.readyForTraining).toBe(false);
    expect(summary.readiness.reasons.length).toBeGreaterThan(0);
    expect(summary.gate).toBeUndefined();
    expect(summary.evaluation).toMatchObject({ evaluated: false, heldOutChecked: false });
    expect(providers[BASE]!.calls).toEqual([]);
  });

  it("row metadata cannot steer the score: a row tagged echoEval \"fixed\" is still evaluated", async () => {
    // At 2afe4a0cc `metadata.echoEval` decided each held-out row's result; nothing reads it now.
    const tagged = ROWS.map((r) => ({ ...r, metadata: { echoEval: "fixed" } as JsonObject }));
    const dataset = await seededDataset(tagged);
    const trainFile = await exportTrainFile(dataset);
    const outputs = await answersFile({ [BASE]: wrong, [CANDIDATE]: wrong });
    const { code, out } = await runLoop([
      "--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE,
      "--train-file", trainFile, "--outputs", outputs, ...SPLIT, ...AT
    ]);
    expect(code).toBe(1);
    expect(JSON.parse(out).gate.improved).toEqual([]);
  });

  it("requires --dataset", async () => {
    const { io, read } = captureIo();
    expect(await learnLoopCommand([], io)).toBe(2);
    expect(read()).toContain("--dataset");
  });

  it("help: prints usage and exits 0, and says what is evaluated", async () => {
    const { io, read } = captureIo();
    expect(await learnLoopCommand(["help"], io)).toBe(0);
    const help = read();
    expect(help).toContain("omega learn loop");
    expect(help).toContain("--candidate-model");
    expect(help).toContain("--train-file");
    expect(help).toContain("This command does not train the candidate");
    expect(help).toContain("--min-net-improvement must be at least 1");
    expect(help).toContain("a candidate that passes no more held-out rows than the base model is never promoted");
    expect(help).not.toContain("echoEval");
  });
});

// ---------------------------------------------------------------------------
// omega learn retention tests
// ---------------------------------------------------------------------------

/**
 * Minimal receipt fixture that satisfies isValidRetentionReceipt (protocol, loopId, at, outcome)
 * and provides the fields computeLifelongRetention reads (readiness.readyCapabilities, replayGate).
 */
function makeReceipt(
  loopId: string,
  outcome: "promoted" | "rejected" | "not-ready",
  readyCapabilities: string[] = [],
  regressedCapabilities: string[] = []
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    protocol: OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
    loopId,
    at: `2026-06-02T00:00:00.000Z`,
    outcome,
    baseModel: "omega-base/v0",
    fingerprint: `fp-${loopId}`,
    stage: outcome === "promoted" ? "gated" : "not-ready",
    readiness: {
      readyForTraining: outcome === "promoted",
      selectedRowCount: readyCapabilities.length,
      readyCapabilities,
      reasons: []
    },
    provenance: {
      cohortFingerprint: `cf-${loopId}`,
      cohortId: `cid-${loopId}`,
      holdoutRatio: 0.2,
      trainRowIds: [],
      holdoutRowIds: [],
      sourceExperienceIds: [],
      evidenceRefs: [],
      rollbackModelId: "omega-base/v0"
    },
    reasons: [],
    summary: `${outcome} for ${loopId}`
  };
  if (regressedCapabilities.length > 0) {
    base["replayGate"] = {
      protocol: "omega-self-learning-replay-gate/v0",
      gateId: `rg-${loopId}`,
      fingerprint: `rgfp-${loopId}`,
      at: `2026-06-02T00:00:00.000Z`,
      decision: "reject",
      immediateGateOnly: false,
      replayFixtureCount: regressedCapabilities.length,
      competencyResults: [],
      regressedCapabilities,
      passedCapabilities: [],
      maxRegressionFraction: 0,
      reasons: []
    };
  }
  return base;
}

async function writeReceiptsFile(receipts: Record<string, unknown>[]): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-retention-"));
  const file = path.join(dir, "receipts.json");
  await writeFile(file, JSON.stringify(receipts, null, 2), "utf8");
  return file;
}

describe("omega learn retention", () => {
  it("no-forgetting stream: retention 1.0, forgetting 0, monotonic rising curve, exit 0", async () => {
    // Three promoted cycles, no regressions → perfect retention.
    const receipts = [
      makeReceipt("loop-1", "promoted", ["code.repair", "sql.fix"]),
      makeReceipt("loop-2", "promoted", ["nlp.classify"]),
      makeReceipt("loop-3", "promoted", ["code.repair"]) // re-promotion, not a duplicate competency
    ];
    const file = await writeReceiptsFile(receipts);
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention", "--receipts", file], io);
    expect(code).toBe(0);
    const report = JSON.parse(read());
    expect(report.retentionScore).toBe(1.0);
    expect(report.forgettingCount).toBe(0);
    expect(report.isRisingCurveMonotonic).toBe(true);
    expect(report.totalCycles).toBe(3);
    // All 3 distinct competencies retained (code.repair, sql.fix, nlp.classify)
    expect(report.totalLearnedCompetencies).toBe(3);
    expect(report.retained).toHaveLength(3);
    expect(report.regressed).toHaveLength(0);
    expect(report.summary).toContain("retention");
  });

  it("regression stream: forgetting >= 1, retention < 1.0, non-monotonic rising curve, exit 0", async () => {
    // Cycle 0 promotes code.repair; cycle 1 promotes sql.fix; cycle 2's replay gate detects
    // code.repair regressed → forgettingCount=1, retentionScore < 1.
    const receipts = [
      makeReceipt("loop-A", "promoted", ["code.repair"]),
      makeReceipt("loop-B", "promoted", ["sql.fix"]),
      makeReceipt("loop-C", "not-ready", [], ["code.repair"]) // replayGate marks code.repair regressed
    ];
    const file = await writeReceiptsFile(receipts);
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention", "--receipts", file], io);
    expect(code).toBe(0);
    const report = JSON.parse(read());
    expect(report.forgettingCount).toBeGreaterThanOrEqual(1);
    expect(report.retentionScore).toBeLessThan(1.0);
    expect(report.regressed.length).toBeGreaterThanOrEqual(1);
    // The regressed entry must name code.repair
    const regressedNames = (report.regressed as Array<{ capability: string }>).map((r) => r.capability);
    expect(regressedNames).toContain("code.repair");
  });

  it("missing --receipts flag: exits 2, fail-closed, no report", async () => {
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention"], io);
    expect(code).toBe(2);
    expect(read()).toContain("--receipts");
  });

  it("non-existent receipts file: exits 1, fail-closed, no report", async () => {
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention", "--receipts", "/nonexistent/path/receipts.json"], io);
    expect(code).toBe(1);
    expect(read()).toContain("error");
  });

  it("invalid JSON receipts file: exits 1, fail-closed", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-retention-bad-"));
    const file = path.join(dir, "bad.json");
    await writeFile(file, "{ not valid json ]]]", "utf8");
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention", "--receipts", file], io);
    expect(code).toBe(1);
    expect(read()).toContain("error");
  });

  it("receipts file is not an array: exits 1, fail-closed", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-retention-notarray-"));
    const file = path.join(dir, "notarray.json");
    await writeFile(file, JSON.stringify({ protocol: "omega-self-learning-loop/v0" }), "utf8");
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention", "--receipts", file], io);
    expect(code).toBe(1);
    expect(read()).toContain("error");
  });

  it("receipt missing required fields: exits 1, fail-closed", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-retention-invalid-"));
    const file = path.join(dir, "invalid.json");
    // Missing protocol and loopId → fails isValidRetentionReceipt
    await writeFile(file, JSON.stringify([{ at: "2026-06-02T00:00:00.000Z", outcome: "promoted" }]), "utf8");
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention", "--receipts", file], io);
    expect(code).toBe(1);
    expect(read()).toContain("error");
  });

  it("--json flag emits full report with protocol field, exit 0", async () => {
    const receipts = [
      makeReceipt("loop-json-1", "promoted", ["tool.use"])
    ];
    const file = await writeReceiptsFile(receipts);
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention", "--receipts", file, "--json"], io);
    expect(code).toBe(0);
    const full = JSON.parse(read());
    expect(full.protocol).toBe("omega-lifelong-retention/v0");
    expect(full.retentionScore).toBe(1.0);
    expect(full.risingCurve).toHaveLength(1);
  });

  it("empty receipts array: retention 1.0 (vacuous), 0 forgetting, exit 0", async () => {
    const file = await writeReceiptsFile([]);
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention", "--receipts", file], io);
    expect(code).toBe(0);
    const report = JSON.parse(read());
    expect(report.retentionScore).toBe(1.0);
    expect(report.forgettingCount).toBe(0);
    expect(report.totalCycles).toBe(0);
  });

  it("existing omega learn loop subcommands unchanged: help still exits 0", async () => {
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["help"], io);
    expect(code).toBe(0);
    expect(read()).toContain("omega learn loop");
  });

  it("existing omega learn loop subcommands unchanged: missing --dataset still exits 2", async () => {
    const { io, read } = captureIo();
    const code = await learnLoopCommand([], io);
    expect(code).toBe(2);
    expect(read()).toContain("--dataset");
  });
});

// ---------------------------------------------------------------------------
// omega learn imitate tests
// ---------------------------------------------------------------------------

/**
 * Helpers for building peer trace and task descriptor fixtures for the imitate tests.
 */
function makePeerTrace(
  outcome: "passed" | "failed" | "unknown",
  overrides: Partial<PeerTrace> = {}
): PeerTrace {
  const base: PeerTrace = {
    peerId: "agent-peer-42",
    peerLabel: "Peer Agent Alpha",
    steps: [
      { step: 1, action: "read_file", description: "Read the input file", input: { path: "input.txt" } },
      { step: 2, action: "bash", description: "Run the processing script", input: { cmd: "process.sh" } },
      { step: 3, action: "write_file", description: "Write results", input: { path: "output.txt" } }
    ],
    outcome,
    recordedAt: "2026-06-10T12:00:00.000Z"
  };
  if (outcome === "passed") {
    return { ...base, note: "Completed using the standard 3-step pipeline.", ...overrides };
  }
  return { ...base, ...overrides };
}

function makeTaskDescriptor(overrides: Partial<SocialLearningTaskDescriptor> = {}): SocialLearningTaskDescriptor {
  return {
    taskId: "task-file-processing-01",
    taskName: "File Processing Pipeline",
    description: "Read, process, and write a file using standard tools.",
    tags: ["file_ops", "bash"],
    ...overrides
  };
}

async function writeJsonFile(obj: unknown): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-imitate-"));
  const file = path.join(dir, "data.json");
  await writeFile(file, JSON.stringify(obj, null, 2), "utf8");
  return file;
}

describe("omega learn imitate", () => {
  it("successful peer trace: exits 0, prints candidate with pattern, imitation provenance, and peer id", async () => {
    const trace = makePeerTrace("passed");
    const task = makeTaskDescriptor();
    const tracePath = await writeJsonFile(trace);
    const taskPath = await writeJsonFile(task);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(["imitate", "--peer-trace", tracePath, "--task", taskPath], io);

    expect(code).toBe(0);
    const report = JSON.parse(read());

    // Must carry the transferable pattern
    expect(typeof report.pattern).toBe("string");
    expect(report.pattern).toContain("File Processing Pipeline");

    // Provenance: source = "imitation", peer id present
    expect(report.provenance.source).toBe("imitation");
    expect(report.provenance.peerId).toBe("agent-peer-42");
    expect(report.provenance.taskId).toBe("task-file-processing-01");
    expect(report.provenance.taskName).toBe("File Processing Pipeline");

    // Status: must be "proposal" — not auto-adopted
    expect(report.status).toBe("proposal");

    // Proposal notice must be explicit
    expect(report.proposalNotice).toContain("PROPOSAL");

    // Confidence must be a number in [0, 1]
    expect(typeof report.confidence).toBe("number");
    expect(report.confidence).toBeGreaterThanOrEqual(0);
    expect(report.confidence).toBeLessThanOrEqual(1);

    // Skill summary must reference the peer and task
    expect(report.skillSummary).toContain("agent-peer-42");
  });

  it("successful peer trace with --json: exits 0, emits full SocialLearningCandidate (id, protocol, evidence)", async () => {
    const trace = makePeerTrace("passed");
    const task = makeTaskDescriptor();
    const tracePath = await writeJsonFile(trace);
    const taskPath = await writeJsonFile(task);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(
      ["imitate", "--peer-trace", tracePath, "--task", taskPath, "--json"],
      io
    );

    expect(code).toBe(0);
    const full = JSON.parse(read());

    // Full candidate fields
    expect(typeof full.id).toBe("string");
    expect(full.id).toMatch(/^slc_/);
    expect(full.status).toBe("proposal");
    expect(full.provenance.source).toBe("imitation");
    expect(full.provenance.protocol).toBe("omega-social-learning/v0");
    expect(typeof full.evidence).toBe("object");
    expect(full.evidence.stepCount).toBe(3);
    expect(full.tags).toContain("imitation");
    expect(full.tags).toContain("agent-peer-42");
  });

  it("failed peer trace: exits 0, prints nothing-learned (fail-closed — never imitate failure)", async () => {
    const trace = makePeerTrace("failed");
    const task = makeTaskDescriptor();
    const tracePath = await writeJsonFile(trace);
    const taskPath = await writeJsonFile(task);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(["imitate", "--peer-trace", tracePath, "--task", taskPath], io);

    expect(code).toBe(0);
    const result = JSON.parse(read());

    // Fail-closed: no candidate
    expect(result.nothingLearned).toBe(true);
    expect(typeof result.reason).toBe("string");
    expect(result.reason).toContain("failed");
    // Must not have a pattern or provenance (no candidate produced)
    expect(result.pattern).toBeUndefined();
    expect(result.provenance).toBeUndefined();
  });

  it("unknown outcome peer trace: exits 0, prints nothing-learned (fail-closed)", async () => {
    const trace = makePeerTrace("unknown");
    const task = makeTaskDescriptor();
    const tracePath = await writeJsonFile(trace);
    const taskPath = await writeJsonFile(task);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(["imitate", "--peer-trace", tracePath, "--task", taskPath], io);

    expect(code).toBe(0);
    const result = JSON.parse(read());
    expect(result.nothingLearned).toBe(true);
    expect(result.reason).toContain("unknown");
  });

  it("missing --peer-trace flag: exits 2, fail-closed", async () => {
    const task = makeTaskDescriptor();
    const taskPath = await writeJsonFile(task);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(["imitate", "--task", taskPath], io);

    expect(code).toBe(2);
    expect(read()).toContain("--peer-trace");
  });

  it("missing --task flag: exits 2, fail-closed", async () => {
    const trace = makePeerTrace("passed");
    const tracePath = await writeJsonFile(trace);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(["imitate", "--peer-trace", tracePath], io);

    expect(code).toBe(2);
    expect(read()).toContain("--task");
  });

  it("missing both flags: exits 2, fail-closed", async () => {
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["imitate"], io);

    expect(code).toBe(2);
    expect(read()).toContain("--peer-trace");
  });

  it("non-existent peer trace file: exits 1, fail-closed", async () => {
    const task = makeTaskDescriptor();
    const taskPath = await writeJsonFile(task);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(
      ["imitate", "--peer-trace", "/nonexistent/trace.json", "--task", taskPath],
      io
    );

    expect(code).toBe(1);
    expect(read()).toContain("error");
  });

  it("non-existent task file: exits 1, fail-closed", async () => {
    const trace = makePeerTrace("passed");
    const tracePath = await writeJsonFile(trace);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(
      ["imitate", "--peer-trace", tracePath, "--task", "/nonexistent/task.json"],
      io
    );

    expect(code).toBe(1);
    expect(read()).toContain("error");
  });

  it("invalid JSON peer trace file: exits 1, fail-closed", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-imitate-bad-"));
    const badFile = path.join(dir, "bad.json");
    await writeFile(badFile, "{ not json ]]]", "utf8");

    const task = makeTaskDescriptor();
    const taskPath = await writeJsonFile(task);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(
      ["imitate", "--peer-trace", badFile, "--task", taskPath],
      io
    );

    expect(code).toBe(1);
    expect(read()).toContain("error");
  });

  it("peer trace missing required fields (peerId/steps/outcome): exits 1, fail-closed", async () => {
    const incomplete = { peerId: "agent-x" }; // missing steps and outcome
    const tracePath = await writeJsonFile(incomplete);
    const task = makeTaskDescriptor();
    const taskPath = await writeJsonFile(task);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(
      ["imitate", "--peer-trace", tracePath, "--task", taskPath],
      io
    );

    expect(code).toBe(1);
    expect(read()).toContain("error");
  });

  it("task descriptor missing required fields (taskId/taskName): exits 1, fail-closed", async () => {
    const trace = makePeerTrace("passed");
    const tracePath = await writeJsonFile(trace);
    const incompleteTask = { description: "Missing taskId and taskName" };
    const taskPath = await writeJsonFile(incompleteTask);

    const { io, read } = captureIo();
    const code = await learnLoopCommand(
      ["imitate", "--peer-trace", tracePath, "--task", taskPath],
      io
    );

    expect(code).toBe(1);
    expect(read()).toContain("error");
  });

  it("existing learn loop subcommands unchanged: retention still works after imitate added", async () => {
    // Verify the retention subcommand still dispatches correctly
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["retention"], io);
    // Missing --receipts should exit 2 (not hit imitate logic)
    expect(code).toBe(2);
    expect(read()).toContain("--receipts");
  });

  it("existing learn loop subcommands unchanged: help includes omega learn loop", async () => {
    const { io, read } = captureIo();
    const code = await learnLoopCommand(["help"], io);
    expect(code).toBe(0);
    const output = read();
    expect(output).toContain("omega learn loop");
    // The real subcommands live under `learn loop` (F-101): help used to name `omega learn retention`
    // and `omega learn imitate`, which do not exist, and this assertion passed only through that bug.
    expect(output).toContain("omega learn loop retention");
    expect(output).toContain("omega learn loop imitate");
    expect(output).not.toMatch(/omega learn (retention|imitate)\b/);
  });
});
