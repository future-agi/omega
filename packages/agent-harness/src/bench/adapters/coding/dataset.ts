// Coding-bench task format + the bundled sample set. One concern: WHAT a coding task is and where
// the bundled ones come from — no execution, no grading (that is adapter.ts).
//
// A coding task is verified by EXECUTION, not by matching prose: the agent edits/creates files in a
// workspace, then a fixed verify command (a test runner) is run over that same workspace and the exit
// code is the verdict. To keep the sample set dependency-free and offline, python tasks verify with
// `python3 tests/run_tests.py` (plain `assert`, NO pytest) and node tasks with `node tests/run_tests.js`
// (node:assert). Withheld verification files are written only AFTER the attempt (anti-peek), so a task whose tests
// live in `hiddenTestFiles` cannot be read or tampered with by the agent during the run.
//
// This is a small, hand-authored "coding-style smoke set" — NOT a public benchmark (not HumanEval, not
// SWE-bench). Five tasks, each real work with an honest execution verifier.

import { readFileSync } from "node:fs";

/** A file written into the task workspace (path is RELATIVE to the workspace root). */
export interface CodingTaskFile {
  readonly path: string;
  readonly contents: string;
}

/** The fixed command that decides pass/fail by exit code (run over the post-attempt workspace). */
export interface CodingVerify {
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

/** One coding task. Visible tests go in `seedFiles`; anti-peek tests go in `hiddenTestFiles`. */
export interface CodingTask {
  readonly taskId: string;
  readonly goal: string;
  readonly language: "python" | "node";
  /** Written into the workspace BEFORE the run (the module under repair + any visible tests). */
  readonly seedFiles: readonly CodingTaskFile[];
  /** Written into the workspace AFTER the attempt, right before verify (so the agent never sees them). */
  readonly hiddenTestFiles?: readonly CodingTaskFile[];
  readonly verify: CodingVerify;
  /** Optional produced-file path the verifier captures into details.actual for diagnosis. */
  readonly expectedArtifact?: string;
}

// Header that lets `python3 tests/run_tests.py` import a module that lives at the workspace ROOT
// (Python puts the script's own dir — tests/ — on sys.path[0], not the workspace root).
const PY_ROOT_ON_PATH =
  "import os, sys\nsys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))\n";

const PY_VERIFY: CodingVerify = { command: "python3", args: ["tests/run_tests.py"], timeoutMs: 20_000 };
const NODE_VERIFY: CodingVerify = { command: "node", args: ["tests/run_tests.js"], timeoutMs: 20_000 };

// (1) fix-off-by-one — seeded buggy function + VISIBLE failing plain-assert test; agent fixes the module.
const FIX_OFF_BY_ONE: CodingTask = {
  taskId: "fix-off-by-one",
  language: "python",
  goal:
    "The function sum_to(n) in sum_range.py is meant to return the sum of the integers from 1 to n " +
    "inclusive, but it has an off-by-one bug and excludes n. Fix sum_range.py so that the tests in " +
    "tests/run_tests.py pass. Verify with `python3 tests/run_tests.py` (exit code 0 means all asserts hold).",
  seedFiles: [
    {
      path: "sum_range.py",
      contents:
        "def sum_to(n):\n" +
        '    """Return the sum of the integers 1..n inclusive."""\n' +
        "    total = 0\n" +
        "    for i in range(1, n):  # BUG: range stops at n-1, so n is never added\n" +
        "        total += i\n" +
        "    return total\n"
    },
    {
      path: "tests/run_tests.py",
      contents:
        PY_ROOT_ON_PATH +
        "from sum_range import sum_to\n\n" +
        'assert sum_to(1) == 1, f"sum_to(1) should be 1, got {sum_to(1)}"\n' +
        'assert sum_to(5) == 15, f"sum_to(5) should be 15, got {sum_to(5)}"\n' +
        'assert sum_to(10) == 55, f"sum_to(10) should be 55, got {sum_to(10)}"\n' +
        'assert sum_to(0) == 0, f"sum_to(0) should be 0, got {sum_to(0)}"\n' +
        'print("ok")\n'
    }
  ],
  verify: PY_VERIFY
};

// (2) implement-from-docstring — documented empty function; an independent verification suite checks behavior including edge cases.
const IMPLEMENT_FROM_DOCSTRING: CodingTask = {
  taskId: "implement-from-docstring",
  language: "python",
  goal:
    "Implement the function rle_encode(text) in rle.py according to its docstring: run-length encode a " +
    "string so each run of a repeated character becomes the character followed by its count (e.g. " +
    '"aaabbc" -> "a3b2c1"), a single character becomes the character followed by "1", and the empty ' +
    "string returns \"\". An independent verification suite runs `python3 tests/run_tests.py` to verify it.",
  seedFiles: [
    {
      path: "rle.py",
      contents:
        "def rle_encode(text):\n" +
        '    """Run-length encode a string.\n\n' +
        "    Replace each run of a repeated character with the character followed by the number of\n" +
        '    repeats. A single character is followed by "1". Example: "aaabbc" -> "a3b2c1".\n' +
        '    The empty string returns "".\n' +
        '    """\n' +
        "    pass\n"
    }
  ],
  hiddenTestFiles: [
    {
      path: "tests/run_tests.py",
      contents:
        PY_ROOT_ON_PATH +
        "from rle import rle_encode\n\n" +
        'assert rle_encode("") == "", f"empty -> {rle_encode(\'\')!r}"\n' +
        'assert rle_encode("a") == "a1", f"single -> {rle_encode(\'a\')!r}"\n' +
        'assert rle_encode("abc") == "a1b1c1", f"no-runs -> {rle_encode(\'abc\')!r}"\n' +
        'assert rle_encode("aaabbc") == "a3b2c1", f"mixed -> {rle_encode(\'aaabbc\')!r}"\n' +
        'assert rle_encode("aaaa") == "a4", f"one-run -> {rle_encode(\'aaaa\')!r}"\n' +
        'print("ok")\n'
    }
  ],
  verify: PY_VERIFY
};

// (3) make-node-test-pass — seeded VISIBLE failing node test; agent implements the stubbed module.
const MAKE_NODE_TEST_PASS: CodingTask = {
  taskId: "make-node-test-pass",
  language: "node",
  goal:
    'Implement deepGet(obj, path) in deep_get.js: look up a dot-separated path (e.g. "a.b.c") in a ' +
    "nested object and return the value found there, or undefined if any segment along the path is " +
    "missing or not an object. Make the seeded test pass: `node tests/run_tests.js` (exit 0 = pass).",
  seedFiles: [
    {
      path: "deep_get.js",
      contents:
        "// Implement deepGet(obj, path): resolve a dot-separated path in a nested object.\n" +
        "// Return the value at the path, or undefined if any segment is missing.\n" +
        "function deepGet(obj, path) {\n" +
        "  // TODO: implement\n" +
        "}\n\n" +
        "module.exports = { deepGet };\n"
    },
    {
      path: "tests/run_tests.js",
      contents:
        'const assert = require("node:assert");\n' +
        'const path = require("node:path");\n' +
        'const { deepGet } = require(path.join(__dirname, "..", "deep_get.js"));\n\n' +
        'assert.strictEqual(deepGet({ a: { b: { c: 42 } } }, "a.b.c"), 42, "nested hit");\n' +
        'assert.strictEqual(deepGet({ a: { b: {} } }, "a.b.c"), undefined, "missing leaf");\n' +
        'assert.strictEqual(deepGet({ a: 1 }, "a"), 1, "single segment");\n' +
        'assert.strictEqual(deepGet({}, "x.y"), undefined, "missing root");\n' +
        'console.log("ok");\n'
    }
  ],
  verify: NODE_VERIFY
};

// (4) refactor-keep-green — add memoization to a slow recursive fib while existing asserts stay green.
// n=40: the seeded naive version is reliably > 2s on any machine; a memoized rewrite is instant.
const REFACTOR_KEEP_GREEN: CodingTask = {
  taskId: "refactor-keep-green",
  language: "python",
  goal:
    "fib(n) in fib.py is a correct but exponentially slow recursive Fibonacci. Refactor fib.py so it is " +
    "fast (e.g. add memoization) WITHOUT changing its results: fib(0)=0, fib(1)=1, etc. The test in " +
    "tests/run_tests.py asserts the known values AND that fib(40) returns in under 2 seconds. Verify with " +
    "`python3 tests/run_tests.py`.",
  seedFiles: [
    {
      path: "fib.py",
      contents:
        "def fib(n):\n" +
        '    """Return the nth Fibonacci number (fib(0)=0, fib(1)=1)."""\n' +
        "    if n < 2:\n" +
        "        return n\n" +
        "    return fib(n - 1) + fib(n - 2)\n"
    },
    {
      path: "tests/run_tests.py",
      contents:
        PY_ROOT_ON_PATH +
        "import time\n" +
        "from fib import fib\n\n" +
        'assert fib(0) == 0, f"fib(0) -> {fib(0)}"\n' +
        'assert fib(1) == 1, f"fib(1) -> {fib(1)}"\n' +
        'assert fib(10) == 55, f"fib(10) -> {fib(10)}"\n' +
        'assert fib(20) == 6765, f"fib(20) -> {fib(20)}"\n' +
        "start = time.time()\n" +
        "value = fib(40)\n" +
        "elapsed = time.time() - start\n" +
        'assert value == 102334155, f"fib(40) should be 102334155, got {value}"\n' +
        'assert elapsed < 2.0, f"fib(40) took {elapsed:.2f}s, must be under 2s (add memoization)"\n' +
        'print("ok")\n'
    }
  ],
  verify: { command: "python3", args: ["tests/run_tests.py"], timeoutMs: 30_000 }
};

// (5) csv-edge-cases — node CSV-line parser handling quoted commas + escaped quotes; an independent verification suite checks edge cases.
const CSV_EDGE_CASES: CodingTask = {
  taskId: "csv-edge-cases",
  language: "node",
  goal:
    "Implement parseCsvLine(line) in parse_csv_line.js: parse ONE CSV line into an array of field " +
    "strings. Fields are comma-separated; a field may be wrapped in double quotes and then may contain " +
    'commas; inside a quoted field a doubled quote ("") is a single literal quote. Return the unquoted ' +
    "field values. An independent verification suite runs `node tests/run_tests.js` to verify the edge cases.",
  seedFiles: [
    {
      path: "parse_csv_line.js",
      contents:
        "// Implement parseCsvLine(line): parse a single CSV line into an array of field strings.\n" +
        "// - Comma separates fields.\n" +
        "// - A field wrapped in double quotes may contain commas.\n" +
        '// - Inside a quoted field, a doubled double-quote ("") is one literal quote.\n' +
        "function parseCsvLine(line) {\n" +
        "  // TODO: implement\n" +
        "}\n\n" +
        "module.exports = { parseCsvLine };\n"
    }
  ],
  hiddenTestFiles: [
    {
      path: "tests/run_tests.js",
      contents:
        'const assert = require("node:assert");\n' +
        'const path = require("node:path");\n' +
        'const { parseCsvLine } = require(path.join(__dirname, "..", "parse_csv_line.js"));\n\n' +
        'assert.deepStrictEqual(parseCsvLine("a,b,c"), ["a", "b", "c"], "plain");\n' +
        'assert.deepStrictEqual(parseCsvLine("single"), ["single"], "one field");\n' +
        'assert.deepStrictEqual(parseCsvLine(\'a,"b,c",d\'), ["a", "b,c", "d"], "quoted comma");\n' +
        'assert.deepStrictEqual(parseCsvLine(\'"she said ""hi""",ok\'), [\'she said "hi"\', "ok"], "escaped quotes");\n' +
        'assert.deepStrictEqual(parseCsvLine(\'"",x\'), ["", "x"], "empty quoted");\n' +
        'console.log("ok");\n'
    }
  ],
  verify: NODE_VERIFY
};

/** The bundled coding-style smoke set: five hand-authored, exec-graded tasks. Stable order. */
export const BUNDLED_CODING_TASKS: readonly CodingTask[] = [
  FIX_OFF_BY_ONE,
  IMPLEMENT_FROM_DOCSTRING,
  MAKE_NODE_TEST_PASS,
  REFACTOR_KEEP_GREEN,
  CSV_EDGE_CASES
];

/**
 * Load coding tasks. With `datasetPath` given, parse an external JSONL file (one CodingTask per line,
 * shape-validated with clear per-line errors); absent ⇒ the bundled sample set. Blank lines are skipped.
 */
export function loadCodingTasks(datasetPath?: string): readonly CodingTask[] {
  if (datasetPath === undefined) {
    return BUNDLED_CODING_TASKS;
  }
  const raw = readFileSync(datasetPath, "utf8");
  const tasks: CodingTask[] = [];
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`coding dataset ${datasetPath} line ${i + 1}: invalid JSON — ${(error as Error).message}`);
    }
    tasks.push(validateCodingTask(parsed, datasetPath, i + 1));
  }
  if (tasks.length === 0) {
    throw new Error(`coding dataset ${datasetPath} contained no tasks`);
  }
  return tasks;
}

/** Validate one parsed JSONL row into a CodingTask, throwing a line-anchored error on any shape problem. */
function validateCodingTask(value: unknown, datasetPath: string, lineNo: number): CodingTask {
  const at = `coding dataset ${datasetPath} line ${lineNo}`;
  if (typeof value !== "object" || value === null) {
    throw new Error(`${at}: expected a JSON object`);
  }
  const row = value as Record<string, unknown>;
  const taskId = requireString(row.taskId, `${at}: "taskId"`);
  const goal = requireString(row.goal, `${at}: "goal"`);
  const language = row.language;
  if (language !== "python" && language !== "node") {
    throw new Error(`${at}: "language" must be "python" or "node"`);
  }
  const seedFiles = requireFiles(row.seedFiles, `${at}: "seedFiles"`);
  const verify = requireVerify(row.verify, `${at}: "verify"`);
  const hiddenTestFiles =
    row.hiddenTestFiles === undefined ? undefined : requireFiles(row.hiddenTestFiles, `${at}: "hiddenTestFiles"`);
  const expectedArtifact =
    row.expectedArtifact === undefined ? undefined : requireString(row.expectedArtifact, `${at}: "expectedArtifact"`);
  return {
    taskId,
    goal,
    language,
    seedFiles,
    verify,
    ...(hiddenTestFiles !== undefined ? { hiddenTestFiles } : {}),
    ...(expectedArtifact !== undefined ? { expectedArtifact } : {})
  };
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireFiles(value: unknown, label: string): CodingTaskFile[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  return value.map((entry, idx) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`${label}[${idx}] must be an object with path + contents`);
    }
    const file = entry as Record<string, unknown>;
    return {
      path: requireString(file.path, `${label}[${idx}].path`),
      contents: typeof file.contents === "string" ? file.contents : reject(`${label}[${idx}].contents must be a string`)
    };
  });
}

function requireVerify(value: unknown, label: string): CodingVerify {
  if (typeof value !== "object" || value === null) {
    throw new Error(`${label} must be an object`);
  }
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.args) || v.args.some((a) => typeof a !== "string")) {
    throw new Error(`${label}.args must be an array of strings`);
  }
  if (typeof v.timeoutMs !== "number" || !Number.isFinite(v.timeoutMs) || v.timeoutMs <= 0) {
    throw new Error(`${label}.timeoutMs must be a positive number`);
  }
  return { command: requireString(v.command, `${label}.command`), args: v.args as string[], timeoutMs: v.timeoutMs };
}

function reject(message: string): never {
  throw new Error(message);
}
