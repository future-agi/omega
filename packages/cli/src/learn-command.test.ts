import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileWeakTaskDatasetStore, OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, type OmegaWeakTaskDatasetRow } from "@omega/core";
import { learnCommand } from "./learn-command.js";
import { learnLoopCommand } from "./learn-loop-command.js";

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
    evidenceRefs: [],
    sourceExperienceId: `exp-${capability}-${n}`
  };
}

async function seededDataset(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-"));
  const file = path.join(dir, "weak-tasks.json");
  const store = new FileWeakTaskDatasetStore(file);
  for (let i = 0; i < 4; i += 1) await store.save(row(i, "code.repair"));
  for (let i = 0; i < 4; i += 1) await store.save(row(i, "sql.fix"));
  return file;
}

function captureIo() {
  let out = "";
  return { io: { stdout: { write: (chunk: string) => { out += chunk; } } }, read: () => out };
}

describe("omega learn", () => {
  it("cohort: curates the dataset and reports readiness", async () => {
    const dataset = await seededDataset();
    const { io, read } = captureIo();
    const code = await learnCommand(["cohort", "--dataset", dataset, "--min-rows-per-capability", "1", "--min-total-rows", "1"], io);
    expect(code).toBe(0);
    const summary = JSON.parse(read());
    expect(summary.selectedRowCount).toBe(8);
    expect(summary.readyForTraining).toBe(true);
  });

  it("export: writes train + holdout JSONL split from the curated cohort", async () => {
    const dataset = await seededDataset();
    const dir = path.dirname(dataset);
    const trainPath = path.join(dir, "train.jsonl");
    const holdoutPath = path.join(dir, "holdout.jsonl");
    const { io, read } = captureIo();
    const code = await learnCommand(
      ["export", "--dataset", dataset, "--out", trainPath, "--holdout-out", holdoutPath, "--holdout-ratio", "0.25", "--min-rows-per-capability", "1", "--min-total-rows", "1"],
      io
    );
    expect(code).toBe(0);
    const report = JSON.parse(read());
    expect(report.trainRows).toBe(6);
    expect(report.holdoutRows).toBe(2);

    const trainLines = (await readFile(trainPath, "utf8")).trim().split("\n");
    expect(trainLines).toHaveLength(6);
    expect(JSON.parse(trainLines[0]!).messages).toBeDefined(); // openai-chat default
    const holdoutLines = (await readFile(holdoutPath, "utf8")).trim().split("\n");
    expect(holdoutLines).toHaveLength(2);
  });

  it("gate: promotes on clean improvement (exit 0) and rejects on regression (exit 1)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-gate-"));
    const baselinePath = path.join(dir, "baseline.json");
    const candidatePath = path.join(dir, "candidate.json");
    await writeFile(baselinePath, JSON.stringify({ t1: { passed: false }, t2: { passed: true } }), "utf8");

    // clean improvement -> promote (exit 0)
    await writeFile(candidatePath, JSON.stringify({ t1: { passed: true }, t2: { passed: true } }), "utf8");
    const promote = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath], promote.io)).toBe(0);
    expect(JSON.parse(promote.read()).decision).toBe("promote");

    // regression (t2 passed -> failed) -> reject (exit 1), strict anti-forgetting default
    await writeFile(candidatePath, JSON.stringify({ t1: { passed: true }, t2: { passed: false } }), "utf8");
    const reject = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath], reject.io)).toBe(1);
    expect(JSON.parse(reject.read()).decision).toBe("reject");
  });

  it("gate: requires --baseline and --candidate", async () => {
    const io = captureIo();
    expect(await learnCommand(["gate"], io.io)).toBe(2);
    expect(io.read()).toContain("--baseline");
  });

  it("requires --dataset and rejects unknown subcommands", async () => {
    const missing = captureIo();
    expect(await learnCommand(["cohort"], missing.io)).toBe(2);
    expect(missing.read()).toContain("--dataset");

    const unknown = captureIo();
    expect(await learnCommand(["bogus"], unknown.io)).toBe(2);
  });
});

describe("omega learn: a missing --dataset file is an input error (F-043)", () => {
  it("cohort, export and loop exit 2 with 'cannot read dataset' and write nothing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-missing-"));
    const missing = path.join(dir, "nope.json");
    const trainPath = path.join(dir, "train.jsonl");

    const cohort = captureIo();
    expect(await learnCommand(["cohort", "--dataset", missing], cohort.io)).toBe(2);
    expect(cohort.read()).toContain(`cannot read dataset ${missing}`);

    const exported = captureIo();
    expect(await learnCommand(["export", "--dataset", missing, "--out", trainPath], exported.io)).toBe(2);
    expect(exported.read()).toContain(`cannot read dataset ${missing}`);
    await expect(readFile(trainPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    const loop = captureIo();
    expect(await learnLoopCommand(["--dataset", missing], loop.io)).toBe(2);
    expect(loop.read()).toContain(`cannot read dataset ${missing}`);
  });
});

describe("omega learn loop --help names commands that exist (F-101)", () => {
  it("family help exposes the experimental loop and points to its full help", async () => {
    const io = captureIo();
    expect(await learnCommand(["--help"], io.io)).toBe(0);
    expect(io.read()).toMatch(/omega learn loop --dataset/);
    // `omega learn loop --help` prints the reference lines (cli-subcommand-help.ts); the full flags are `omega learn loop help`.
    expect(io.read()).toMatch(/Experimental[\s\S]*omega learn loop help/);
  });

  /** Dispatch the way cli-main does: `learn loop ...` goes to learnLoopCommand, the rest to learnCommand. */
  async function dispatchLearn(words: readonly string[]): Promise<number> {
    const io = captureIo();
    return words[0] === "loop"
      ? learnLoopCommand([...words.slice(1), "--help"], io.io)
      : learnCommand([...words, "--help"], io.io);
  }

  it("every `omega learn ...` command named in the loop help (and its sub-helps) dispatches without exit 2", async () => {
    const helps: string[] = [];
    for (const args of [["--help"], ["retention", "--help"], ["imitate", "--help"]]) {
      const io = captureIo();
      expect(await learnLoopCommand(args, io.io)).toBe(0);
      helps.push(io.read());
    }
    const commands = new Set<string>();
    for (const line of helps.join("\n").split("\n")) {
      const match = /omega learn((?: [a-z][a-z-]*)+)/.exec(line);
      if (match) commands.add(match[1]!.trim());
    }
    expect([...commands]).toEqual(expect.arrayContaining(["loop", "loop retention", "loop imitate"]));
    for (const command of commands) {
      expect({ command, code: await dispatchLearn(command.split(" ")) }).toEqual({ command, code: 0 });
    }
  });

  it("`omega learn --help` lists the loop commands cli-main dispatches (cli:491)", async () => {
    const io = captureIo();
    expect(await learnCommand(["--help"], io.io)).toBe(0);
    const help = io.read();
    const commands = new Set<string>();
    for (const line of help.split("\n")) {
      const match = /omega learn((?: [a-z][a-z-]*)+)/.exec(line);
      if (match) commands.add(match[1]!.trim());
    }
    expect([...commands]).toEqual(expect.arrayContaining(["cohort", "export", "gate", "loop", "loop retention", "loop imitate"]));
    // The loop trains nothing and promotes only on held-out rows: the help line must say both.
    expect(help).toMatch(/omega learn loop --dataset[\s\S]{0,400}held-out rows it was not trained[\s\S]{0,200}beats the base model/);
    expect(help).not.toMatch(/echo trainer|row-derived evaluator|no real model/);
    for (const command of [...commands].filter((name) => name.startsWith("loop"))) {
      expect({ command, code: await dispatchLearn(command.split(" ")) }).toEqual({ command, code: 0 });
    }
  });

  it("control: `omega learn retention` is not a learn subcommand (exit 2)", async () => {
    const io = captureIo();
    expect(await learnCommand(["retention", "--receipts", "receipts.json"], io.io)).toBe(2);
  });
});

describe.each(["baseline", "candidate"] as const)("DA-31: gate refuses invalid %s passed fields", (side) => {
  const invalidResults = [
    { label: "string false", result: { passed: "false" } },
    { label: "string true", result: { passed: "true" } },
    { label: "number one", result: { passed: 1 } },
    { label: "number zero", result: { passed: 0 } },
    { label: "null passed", result: { passed: null } },
    { label: "missing passed", result: {} },
    { label: "misspelled passed", result: { pass: true } }
  ];

  it.each(invalidResults)("exits 2 without promotion output ($label)", async ({ result }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-gate-invalid-"));
    const baselinePath = path.join(dir, "baseline.json");
    const candidatePath = path.join(dir, "candidate.json");
    await writeFile(baselinePath, JSON.stringify({ t1: side === "baseline" ? result : { passed: false } }), "utf8");
    await writeFile(candidatePath, JSON.stringify({ t1: side === "candidate" ? result : { passed: true } }), "utf8");
    const { io, read } = captureIo();
    const code = await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--json"], io);
    expect(code).toBe(2);
    const invalidPath = side === "baseline" ? baselinePath : candidatePath;
    expect(read()).toBe(`error: ${invalidPath}: task t1: passed must be true or false\n`);
    expect(read()).not.toContain('"promote"');
  });
});

it("gate: preserves top-level booleans, object booleans and ignored primitive entries", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-gate-booleans-"));
  const baselinePath = path.join(dir, "baseline.json");
  const candidatePath = path.join(dir, "candidate.json");
  const ignored = { ignoredNumber: 1, ignoredString: "true", ignoredNull: null };
  await writeFile(baselinePath, JSON.stringify({ t1: false, t2: { passed: true, score: 0.5 }, ...ignored }), "utf8");
  await writeFile(candidatePath, JSON.stringify({ t1: true, t2: { passed: true, score: 1 }, ...ignored }), "utf8");
  const { io, read } = captureIo();
  expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--json"], io)).toBe(0);
  expect(JSON.parse(read())).toMatchObject({
    decision: "promote",
    comparedTasks: 2,
    improved: ["t1"],
    regressed: [],
    unchanged: ["t2"],
    unmatched: []
  });
});

describe("KI-83: gate compares scores", () => {
  async function files(baseline: unknown, candidate: unknown): Promise<{ baselinePath: string; candidatePath: string }> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-gate-scores-"));
    const baselinePath = path.join(dir, "baseline.json");
    const candidatePath = path.join(dir, "candidate.json");
    await writeFile(baselinePath, JSON.stringify(baseline), "utf8");
    await writeFile(candidatePath, JSON.stringify(candidate), "utf8");
    return { baselinePath, candidatePath };
  }

  it("reads repeated scores and rejects a candidate whose mean falls", async () => {
    const { baselinePath, candidatePath } = await files(
      { t1: { passed: true, scores: [0.9, 0.9] }, t2: false },
      { t1: { passed: true, scores: [1, 0.2] }, t2: true }
    );
    const { io, read } = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--json"], io)).toBe(1);
    const gate = JSON.parse(read());
    expect(gate).toMatchObject({ decision: "reject", improved: ["t2"], regressed: ["t1"], scoreTolerance: 0.05, maxScoreVariance: 0.05 });
    expect(gate.scoreComparisons).toEqual([expect.objectContaining({ taskId: "t1", baselineRuns: 2, candidateRuns: 2, outcome: "regressed" })]);
  });

  it("takes --score-tolerance and --max-score-variance", async () => {
    const { baselinePath, candidatePath } = await files(
      { t1: { passed: true, scores: [0.9, 0.9] }, t2: false },
      { t1: { passed: true, scores: [1, 0.2] }, t2: true }
    );
    const { io, read } = captureIo();
    const args = ["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--score-tolerance", "0.5", "--max-score-variance", "0.2", "--json"];
    expect(await learnCommand(args, io)).toBe(0);
    expect(JSON.parse(read())).toMatchObject({ decision: "promote", improved: ["t2"], unchanged: ["t1"], scoreTolerance: 0.5, maxScoreVariance: 0.2 });
  });

  it("exits 2 when scores is not a list of numbers", async () => {
    const { baselinePath, candidatePath } = await files({ t1: { passed: true, scores: [0.9, "x"] } }, { t1: { passed: true } });
    const { io, read } = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--json"], io)).toBe(2);
    expect(read()).toBe(`error: ${baselinePath}: task t1: scores must be an array of finite numbers\n`);
  });
});

describe("gate: score flags and score values are checked, never defaulted silently", () => {
  async function files(baseline: string, candidate: string): Promise<{ baselinePath: string; candidatePath: string }> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-gate-checks-"));
    const baselinePath = path.join(dir, "baseline.json");
    const candidatePath = path.join(dir, "candidate.json");
    await writeFile(baselinePath, baseline, "utf8");
    await writeFile(candidatePath, candidate, "utf8");
    return { baselinePath, candidatePath };
  }
  const plain = () =>
    files(JSON.stringify({ t1: false, t2: { passed: true, score: 0.9 } }), JSON.stringify({ t1: true, t2: { passed: true, score: 0.9 } }));

  it.each([
    { flag: ["--score-tolerance", "abc"], says: 'error: --score-tolerance needs a number of 0 or more (got "abc")' },
    { flag: ["--score-tolerance", ""], says: 'error: --score-tolerance needs a number of 0 or more (got "")' },
    { flag: ["--score-tolerance", "-0.1"], says: 'error: --score-tolerance needs a number of 0 or more (got "-0.1")' },
    { flag: ["--score-tolerance"], says: "error: --score-tolerance needs a number of 0 or more" },
    { flag: ["--score-tolerance="], says: 'error: --score-tolerance needs a number of 0 or more (got "")' },
    { flag: ["--max-score-variance", "x"], says: 'error: --max-score-variance needs a number of 0 or more (got "x")' },
    { flag: ["--max-score-variance", "-1"], says: 'error: --max-score-variance needs a number of 0 or more (got "-1")' },
    { flag: ["--max-score-variance=NaN"], says: 'error: --max-score-variance needs a number of 0 or more (got "NaN")' }
  ])("exits 2 on $flag", async ({ flag, says }) => {
    const { baselinePath, candidatePath } = await plain();
    const { io, read } = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, ...flag], io)).toBe(2);
    expect(read()).toBe(`${says}\n`);
  });

  it("reads --score-tolerance=<n>", async () => {
    const { baselinePath, candidatePath } = await files(
      JSON.stringify({ t1: false, t2: { passed: true, score: 0.9 } }),
      JSON.stringify({ t1: true, t2: { passed: true, score: 0.6 } })
    );
    const { io, read } = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--score-tolerance=0.5", "--json"], io)).toBe(0);
    expect(JSON.parse(read())).toMatchObject({ decision: "promote", scoreTolerance: 0.5 });
  });

  it("exits 2 when a results file is not JSON, as a NaN score is not", async () => {
    const { baselinePath, candidatePath } = await files('{"t1": {"passed": true, "score": NaN}}', JSON.stringify({ t1: true }));
    const { io, read } = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath], io)).toBe(2);
    expect(read()).toBe(`error: ${baselinePath}: not valid JSON (write each score as a number from 0 to 1)\n`);
  });

  it.each([
    { label: "null score", result: { passed: true, score: null }, message: "score must be a finite number" },
    { label: "string score", result: { passed: true, score: "0.5" }, message: "score must be a finite number" },
    { label: "score above 1", result: { passed: true, score: 1.5 }, message: "score must be from 0 to 1" },
    { label: "a run below 0", result: { passed: true, scores: [0.5, -1] }, message: "scores must be from 0 to 1" }
  ])("exits 2 on a bad score in a results file ($label)", async ({ result, message }) => {
    const { baselinePath, candidatePath } = await files(JSON.stringify({ t1: { passed: true, score: 0.5 } }), JSON.stringify({ t1: result }));
    const { io, read } = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--json"], io)).toBe(2);
    expect(read()).toBe(`error: ${candidatePath}: task t1: ${message}\n`);
  });

  it("rejects a task scored on one side only unless --allow-one-sided-scores is given", async () => {
    const { baselinePath, candidatePath } = await files(
      JSON.stringify({ t1: false, t2: { passed: true, score: 0.9 } }),
      JSON.stringify({ t1: true, t2: true })
    );
    const strict = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--json"], strict.io)).toBe(1);
    expect(JSON.parse(strict.read())).toMatchObject({ decision: "reject", regressed: ["t2"], oneSidedScoreTasks: ["t2"] });
    const allowed = captureIo();
    const args = ["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--allow-one-sided-scores", "--json"];
    expect(await learnCommand(args, allowed.io)).toBe(0);
    expect(JSON.parse(allowed.read())).toMatchObject({ decision: "promote", unchanged: ["t2"], allowOneSidedScores: true });
  });
});

describe("gate: --allow-one-sided-scores is bare, =true or =false", () => {
  async function oneSided(): Promise<{ baselinePath: string; candidatePath: string }> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-learn-gate-one-sided-"));
    const baselinePath = path.join(dir, "baseline.json");
    const candidatePath = path.join(dir, "candidate.json");
    await writeFile(baselinePath, JSON.stringify({ t1: false, t2: { passed: true, score: 0.9 } }), "utf8");
    await writeFile(candidatePath, JSON.stringify({ t1: true, t2: true }), "utf8");
    return { baselinePath, candidatePath };
  }

  it("reads --allow-one-sided-scores=true and --allow-one-sided-scores=false", async () => {
    const { baselinePath, candidatePath } = await oneSided();
    const on = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--allow-one-sided-scores=true", "--json"], on.io)).toBe(0);
    expect(JSON.parse(on.read())).toMatchObject({ decision: "promote", unchanged: ["t2"], allowOneSidedScores: true });
    const off = captureIo();
    expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, "--allow-one-sided-scores=false", "--json"], off.io)).toBe(1);
    expect(JSON.parse(off.read())).toMatchObject({ decision: "reject", regressed: ["t2"], allowOneSidedScores: false });
  });

  it.each([["=maybe", '"maybe"'], ["=", '""'], ["=TRUE", '"TRUE"'], ["=yes", '"yes"']])(
    "exits 2 on --allow-one-sided-scores%s",
    async (suffix, got) => {
      const { baselinePath, candidatePath } = await oneSided();
      const { io, read } = captureIo();
      expect(await learnCommand(["gate", "--baseline", baselinePath, "--candidate", candidatePath, `--allow-one-sided-scores${suffix}`], io)).toBe(2);
      expect(read()).toBe(`error: --allow-one-sided-scores takes no value, or =true or =false (got ${got})\n`);
    }
  );

  it("does not take the word after --allow-one-sided-scores as its value", async () => {
    const { baselinePath, candidatePath } = await oneSided();
    for (const flag of ["--allow-one-sided-scores", "--allow-one-sided-scores=true"]) {
      const { io, read } = captureIo();
      expect(await learnCommand(["gate", flag, "stray", "--baseline", baselinePath, "--candidate", candidatePath, "--json"], io)).toBe(0);
      expect(JSON.parse(read())).toMatchObject({ decision: "promote", allowOneSidedScores: true });
    }
  });
});
