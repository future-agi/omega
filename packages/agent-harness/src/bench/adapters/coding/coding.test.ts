// Proof of the coding adapter's graders by REAL execution — python3 / node actually run over a temp
// workspace, so a green test means the exec grader genuinely distinguishes a correct solution from a
// broken one. Nothing here is mocked: we seed files, (for reference tests) drop in a known-correct
// solution, then let scoreByExecution spawn the verifier and read the exit code.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentTaskResult } from "../../../agent/contract.js";
import type { PrepareContext } from "../../types.js";
import { createCodingAdapter } from "./adapter.js";
import { BUNDLED_CODING_TASKS, loadCodingTasks, type CodingTask } from "./dataset.js";

const adapter = createCodingAdapter();

const HAS_PYTHON = spawnSync("python3", ["--version"]).status === 0;

/** Author the known-correct solution file(s) for each bundled task (overwrites the seeded module). */
const REFERENCE_SOLUTIONS: Record<string, readonly { path: string; contents: string }[]> = {
  "fix-off-by-one": [
    {
      path: "sum_range.py",
      contents: "def sum_to(n):\n    total = 0\n    for i in range(1, n + 1):\n        total += i\n    return total\n"
    }
  ],
  "implement-from-docstring": [
    {
      path: "rle.py",
      contents:
        "def rle_encode(text):\n" +
        "    if not text:\n" +
        '        return ""\n' +
        "    out = []\n" +
        "    prev = text[0]\n" +
        "    count = 1\n" +
        "    for ch in text[1:]:\n" +
        "        if ch == prev:\n" +
        "            count += 1\n" +
        "        else:\n" +
        "            out.append(prev + str(count))\n" +
        "            prev = ch\n" +
        "            count = 1\n" +
        "    out.append(prev + str(count))\n" +
        '    return "".join(out)\n'
    }
  ],
  "make-node-test-pass": [
    {
      path: "deep_get.js",
      contents:
        "function deepGet(obj, path) {\n" +
        '  const parts = path.split(".");\n' +
        "  let cur = obj;\n" +
        "  for (const p of parts) {\n" +
        '    if (cur === null || typeof cur !== "object") return undefined;\n' +
        "    cur = cur[p];\n" +
        "  }\n" +
        "  return cur;\n" +
        "}\n\n" +
        "module.exports = { deepGet };\n"
    }
  ],
  "refactor-keep-green": [
    {
      path: "fib.py",
      contents:
        "from functools import lru_cache\n\n" +
        "@lru_cache(maxsize=None)\n" +
        "def fib(n):\n" +
        "    if n < 2:\n" +
        "        return n\n" +
        "    return fib(n - 1) + fib(n - 2)\n"
    }
  ],
  "csv-edge-cases": [
    {
      path: "parse_csv_line.js",
      contents:
        "function parseCsvLine(line) {\n" +
        "  const fields = [];\n" +
        '  let field = "";\n' +
        "  let inQuotes = false;\n" +
        "  let i = 0;\n" +
        "  while (i < line.length) {\n" +
        "    const ch = line[i];\n" +
        "    if (inQuotes) {\n" +
        "      if (ch === '\"') {\n" +
        "        if (line[i + 1] === '\"') { field += '\"'; i += 2; continue; }\n" +
        "        inQuotes = false; i += 1; continue;\n" +
        "      }\n" +
        "      field += ch; i += 1; continue;\n" +
        "    }\n" +
        "    if (ch === '\"') { inQuotes = true; i += 1; continue; }\n" +
        '    if (ch === ",") { fields.push(field); field = ""; i += 1; continue; }\n' +
        "    field += ch; i += 1;\n" +
        "  }\n" +
        "  fields.push(field);\n" +
        "  return fields;\n" +
        "}\n\n" +
        "module.exports = { parseCsvLine };\n"
    }
  ]
};

function makeWorkdir(): string {
  return mkdtempSync(join(tmpdir(), "coding-bench-"));
}

function writeFiles(dir: string, files: readonly { path: string; contents: string }[]): void {
  for (const file of files) {
    const abs = join(dir, file.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, file.contents);
  }
}

function fakeResult(taskId: string): AgentTaskResult {
  const now = Date.now();
  return {
    taskId,
    status: "completed",
    output: "",
    turns: 1,
    toolCalls: 0,
    toolsUsed: [],
    toolFailures: 0,
    artifacts: [],
    startedAtMs: now,
    endedAtMs: now
  };
}

function ctxFor(workdir: string): PrepareContext {
  return { runId: "coding-test", trialIndex: 0, workdirRoot: workdir };
}

async function prepareFor(task: CodingTask, workdir: string) {
  const descriptors = await adapter.listTasks();
  const descriptor = descriptors.find((d) => d.id === task.taskId);
  expect(descriptor, `descriptor for ${task.taskId}`).toBeDefined();
  return adapter.prepare(descriptor!, ctxFor(workdir));
}

describe("coding adapter — reference solutions pass by real execution", () => {
  for (const task of BUNDLED_CODING_TASKS) {
    const runIt = it.skipIf(task.language === "python" && !HAS_PYTHON);
    runIt(`${task.taskId} (${task.language}) passes with the known-correct solution`, async () => {
      const workdir = makeWorkdir();
      // Seed the task as authored (buggy/stub module + any visible tests), then overwrite with the fix.
      writeFiles(workdir, task.seedFiles);
      writeFiles(workdir, REFERENCE_SOLUTIONS[task.taskId]!);

      const prepared = await prepareFor(task, workdir);
      const score = await prepared.score(fakeResult(task.taskId));

      expect(score.pass, `expected pass — reason=${score.reason ?? ""} details=${JSON.stringify(score.details)}`).toBe(
        true
      );
      expect(score.grader).toBe("coding-verify-exec");
      expect((score.details as { exitCode: number }).exitCode).toBe(0);
    });
  }
});

describe("coding adapter — broken seeds fail honestly with a real assertion reason", () => {
  const negatives = ["make-node-test-pass", "csv-edge-cases", "fix-off-by-one"];
  for (const taskId of negatives) {
    const task = BUNDLED_CODING_TASKS.find((t) => t.taskId === taskId)!;
    const runIt = it.skipIf(task.language === "python" && !HAS_PYTHON);
    runIt(`${taskId}: unmodified (broken) seed does NOT pass`, async () => {
      const workdir = makeWorkdir();
      writeFiles(workdir, task.seedFiles); // no reference solution — the module is buggy/stubbed
      const prepared = await prepareFor(task, workdir);
      const score = await prepared.score(fakeResult(taskId));

      expect(score.pass).toBe(false);
      expect(score.grader).toBe("coding-verify-exec");
      expect(score.reason, "a fail must carry a reason").toBeTruthy();
      expect(score.reason!, `reason should surface the assertion failure: ${score.reason}`).toMatch(/assert/i);
      expect((score.details as { exitCode: number }).exitCode).not.toBe(0);
    });
  }
});

describe("coding adapter — withheld verification is anti-peek (written only at grading time)", () => {
  const runIt = it.skipIf(!HAS_PYTHON);
  runIt("implement-from-docstring: workspace has no tests/ dir before scoring", async () => {
    const task = BUNDLED_CODING_TASKS.find((t) => t.taskId === "implement-from-docstring")!;
    const workdir = makeWorkdir();
    writeFiles(workdir, task.seedFiles);
    // The seeded workspace must NOT contain the hidden test yet.
    const testExists = spawnSync("test", ["-f", join(workdir, "tests/run_tests.py")]).status === 0;
    expect(testExists, "hidden test must not be present pre-grade").toBe(false);
    // Scoring writes the hidden test then runs it; the reference solution makes it pass.
    writeFiles(workdir, REFERENCE_SOLUTIONS["implement-from-docstring"]!);
    const prepared = await prepareFor(task, workdir);
    const score = await prepared.score(fakeResult(task.taskId));
    expect(score.pass, score.reason ?? "").toBe(true);
  });
});

describe("loadCodingTasks — JSONL round-trip and error reporting", () => {
  const T1: CodingTask = {
    taskId: "ext-1",
    goal: "do the first thing",
    language: "node",
    seedFiles: [{ path: "a.js", contents: "// stub\n" }],
    verify: { command: "node", args: ["tests/run_tests.js"], timeoutMs: 5_000 }
  };
  const T2: CodingTask = {
    taskId: "ext-2",
    goal: "do the second thing",
    language: "python",
    seedFiles: [{ path: "b.py", contents: "# stub\n" }],
    hiddenTestFiles: [{ path: "tests/run_tests.py", contents: "print('ok')\n" }],
    verify: { command: "python3", args: ["tests/run_tests.py"], timeoutMs: 5_000 }
  };

  it("round-trips two tasks from a JSONL file", () => {
    const dir = makeWorkdir();
    const file = join(dir, "tasks.jsonl");
    writeFileSync(file, `${JSON.stringify(T1)}\n\n${JSON.stringify(T2)}\n`); // blank line is skipped
    const loaded = loadCodingTasks(file);
    expect(loaded.map((t) => t.taskId)).toEqual(["ext-1", "ext-2"]);
    expect(loaded[1]!.hiddenTestFiles?.[0]?.path).toBe("tests/run_tests.py");
    expect(loaded[1]!.verify.timeoutMs).toBe(5_000);
  });

  it("throws with the line number on a malformed JSON line", () => {
    const dir = makeWorkdir();
    const file = join(dir, "bad.jsonl");
    writeFileSync(file, `${JSON.stringify(T1)}\n{ not valid json\n`);
    expect(() => loadCodingTasks(file)).toThrow(/line 2/);
  });

  it("throws with the line number and field on a shape-invalid line", () => {
    const dir = makeWorkdir();
    const file = join(dir, "shape.jsonl");
    const missingGoal = { taskId: "x", language: "node", seedFiles: [], verify: T1.verify };
    writeFileSync(file, `${JSON.stringify(missingGoal)}\n`);
    expect(() => loadCodingTasks(file)).toThrow(/line 1.*goal/i);
  });

  it("returns the bundled set when no dataset path is given", () => {
    expect(loadCodingTasks().map((t) => t.taskId)).toEqual([
      "fix-off-by-one",
      "implement-from-docstring",
      "make-node-test-pass",
      "refactor-keep-green",
      "csv-edge-cases"
    ]);
  });
});
