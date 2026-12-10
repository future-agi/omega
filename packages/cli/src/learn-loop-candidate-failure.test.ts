import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileWeakTaskDatasetStore,
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  type ModelProvider,
  type ModelRequest,
  type OmegaWeakTaskDatasetRow
} from "@omega/core";
import { learnCommand } from "./learn-command.js";
import { learnLoopCommand } from "./learn-loop-command.js";

// `omega learn loop` scores the base model on every held-out row before it calls the candidate. When the
// candidate's call then fails, the base model's score is real: the error must say so, with the score, and that
// nothing was promoted, instead of "nothing was scored or promoted".

function row(n: number, capability: string): OmegaWeakTaskDatasetRow {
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
    sourceExperienceId: `exp-${capability}-${n}`
  };
}

function captureIo() {
  let out = "";
  return { io: { stdout: { write: (chunk: string) => { out += chunk; } } }, read: () => out };
}

// 8 rows, 4 per capability. At --holdout-ratio 0.5 the split holds out `*-2` and `*-3` of each capability.
const ROWS = [0, 1, 2, 3].flatMap((i) => [row(i, "code.repair"), row(i, "sql.fix")]);
const HELD_OUT_TASKS = ["code.repair task 2", "code.repair task 3", "sql.fix task 2", "sql.fix task 3"];
const SPLIT = ["--holdout-ratio", "0.5", "--min-rows-per-capability", "1", "--min-total-rows", "1"];
const AT = ["--at", "2026-06-02T00:00:00.000Z"];
const BASE = "acme:base-model";
const CANDIDATE = "acme:base-model-ft-1";

async function seededDataset(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-loop-failure-"));
  const file = path.join(dir, "weak-tasks.json");
  const store = new FileWeakTaskDatasetStore(file);
  for (const r of ROWS) await store.save(r);
  return file;
}

/** The documented flow: `omega learn export --out train.jsonl --holdout-out holdout.jsonl`, same ratio. */
async function exportTrainFile(dataset: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-loop-failure-train-"));
  const out = path.join(dir, "train.jsonl");
  const args = ["export", "--dataset", dataset, "--out", out, ...SPLIT, "--holdout-out", path.join(dir, "holdout.jsonl")];
  expect(await learnCommand(args, captureIo().io)).toBe(0);
  return out;
}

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

function failingProvider(id: string, message: string): FakeProvider {
  return fakeProvider(id, () => {
    throw new Error(message);
  });
}

const correctionForTask = (task: string): string => ROWS.find((r) => r.taskInput === task)?.correction ?? "";

async function runLoop(providers: Record<string, ModelProvider>) {
  const dataset = await seededDataset();
  const trainFile = await exportTrainFile(dataset);
  const { io, read } = captureIo();
  const code = await learnLoopCommand(
    // Word-overlap scoring (the fixtures answer with the correction itself); the default grader is covered in learn-loop-grader.test.ts.
    ["--dataset", dataset, "--base-model", BASE, "--candidate-model", CANDIDATE, "--train-file", trainFile, ...SPLIT, ...AT, "--overlap-scoring"],
    { ...io, stderr: { write: () => {} } },
    { providerFactory: (spec) => providers[spec]!, env: {} }
  );
  return { code, out: read() };
}

describe("omega learn loop: a model call fails", () => {
  it("the candidate fails after the base model finished: it says the base model was scored, with its score, and nothing was promoted (exit 1)", async () => {
    // The base model answers the two code.repair rows right and the two sql.fix rows wrong: 2 of 4 pass.
    const base = fakeProvider(BASE, (task) => (task.startsWith("code.repair") ? correctionForTask(task) : "I am not sure."));
    const candidate = failingProvider(CANDIDATE, "401 invalid key");
    const { code, out } = await runLoop({ [BASE]: base, [CANDIDATE]: candidate });

    expect(code).toBe(1);
    // The base model answered every held-out row before the candidate was called once.
    expect(base.calls).toEqual(HELD_OUT_TASKS);
    expect(candidate.calls).toEqual(["code.repair task 2"]);
    expect(out).toBe(
      "error: the base model acme:base-model was scored (2 of 4 held-out rows passed), but the candidate failed: " +
        "acme:base-model-ft-1 failed on held-out row code.repair-2: 401 invalid key. Nothing was promoted. " +
        "Fix the candidate's model call, then run omega learn loop again.\n"
    );
    expect(out).not.toContain("nothing was scored");
  });

  it("the base model fails first: nothing was scored or promoted, and the candidate is never called (exit 1)", async () => {
    const base = failingProvider(BASE, "503 overloaded");
    const candidate = fakeProvider(CANDIDATE, correctionForTask);
    const { code, out } = await runLoop({ [BASE]: base, [CANDIDATE]: candidate });

    expect(code).toBe(1);
    expect(base.calls).toEqual(["code.repair task 2"]);
    expect(candidate.calls).toEqual([]);
    expect(out).toBe("error: acme:base-model failed on held-out row code.repair-2: 503 overloaded; nothing was scored or promoted\n");
  });
});
