// A check inside a compound line or a pipe. It clears the verify gate only when the test command itself passed, nothing after
// it in the line can have changed a file, and nothing changed since. Outputs are those of the real tools (pytest 9.2.0,
// Python 3.12 unittest, node:test, Go 1.22, Cargo 1.75, Jest, Vitest), shortened; no test here starts one of them.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolResult } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { createVerifyGate, type VerifyGateOptions } from "./verify-gate.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "omega-vg-compound-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

const PY = {
  "pytest.ini": "[pytest]\n",
  "src/app.py": "A = 1\n",
  "tests/__init__.py": "",
  "tests/test_a.py": "def test_a():\n    pass\n",
  "tests/test_b.py": "def test_b():\n    pass\n",
};
const NPM = {
  "package.json": JSON.stringify({
    name: "p",
    scripts: { test: "node --test", build: "node build.js" },
  }),
  "src/a.test.js": "",
};
const GO = { "go.mod": "module x\n", "a/a_test.go": "package a\n" };
const CARGO = { "Cargo.toml": '[package]\nname = "x"\n' };
const MAKE = { Makefile: "test:\n\ttrue\n", "tests/run.sh": "#!/bin/sh\n" };

const PYTEST_PASS =
  ".....                                                                    [100%]\n5 passed in 0.12s\n";
const PYTEST_FAIL =
  "..F                                                                      [100%]\nFAILED tests/test_a.py::test_a - assert 1 == 2\n1 failed, 2 passed in 0.13s\n";
const UNITTEST_PASS =
  "test_a (tests.test_a.T.test_a) ... ok\n\n----------\nRan 3 tests in 0.001s\n\nOK\n";
const UNITTEST_FAIL =
  "test_a (tests.test_a.T.test_a) ... FAIL\n\n----------\nRan 3 tests in 0.001s\n\nFAILED (failures=1)\n";
const NODE_PASS =
  "# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 58.6\n";
const NODE_FAIL =
  "# tests 2\n# suites 0\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 58.6\n";
const GO_PASS = "ok  \tx/a\t0.002s\nok  \tx/b\t0.002s\n";
const GO_FAIL = "ok  \tx/a\t0.002s\n--- FAIL: TestB (0.00s)\nFAIL\nFAIL\tx/b\t0.002s\nFAIL\n";
const CARGO_PASS =
  "test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n";
const VITEST_PASS =
  " Test Files  2 passed (2)\n      Tests  9 passed (9)\n   Start at  13:21:50\n   Duration  1.29s\n";
const JEST_PASS =
  "Test Suites: 2 passed, 2 total\nTests:       5 passed, 5 total\nTime:        1.2 s\n";

/** What a harness run gives its gate, and what a headless chat run does. */
const HARNESS: VerifyGateOptions = {
  allowCompoundVerification: true,
  extendedTestRunners: true,
  ignoreReadOnlyCommands: true,
};
const HEADLESS: VerifyGateOptions = { ...HARNESS, strictFallbackCommands: true };

const shell = (command: string, extra: Record<string, string | boolean> = {}): ToolCall => ({
  id: "c1",
  name: "shell",
  arguments: { command, ...extra },
});
const finished = (stdout: string, stderr = "", exitCode = 0): ToolResult => ({
  id: "c1",
  name: "shell",
  ok: true,
  content: { exitCode, timedOut: false, stdout, stderr },
});
/** Whether the finished call clears the gate; both kinds of run must agree. */
function clears(
  files: Readonly<Record<string, string>>,
  command: string,
  result: ToolResult,
): boolean {
  const answers = [HARNESS, HEADLESS].map((options) => {
    const gate = createVerifyGate(workspace(files), options);
    return gate.invokesEntryPoint(shell(command)) && gate.testsRan!(shell(command), result);
  });
  expect(new Set(answers).size).toBe(1);
  return answers[0]!;
}

describe("a passing check in a pipe or a chain clears the gate", () => {
  it.each([
    ["pytest -q | tail -n 50", PY, PYTEST_PASS],
    ["pytest -q 2>&1 | tail -n 50", PY, PYTEST_PASS],
    ["pytest -q 2>&1 | tail -1", PY, "5 passed in 0.12s\n"],
    ["pytest tests/test_a.py -v 2>&1 | head -60", PY, PYTEST_PASS],
    ["pytest -q | grep -E 'passed|failed'", PY, "5 passed in 0.12s\n"],
    ["pytest -q 2>&1 | tee out.log | tail -5", PY, PYTEST_PASS],
    ["pytest -q |& tail -5", PY, PYTEST_PASS],
    ["cd src && cd .. && pytest -q", PY, PYTEST_PASS],
    ["cd tests && python -m pytest test_a.py -q", PY, PYTEST_PASS],
    ["(cd tests && pytest -q) 2>&1 | tail -5", PY, PYTEST_PASS],
    ["pytest -q && echo ok", PY, `${PYTEST_PASS}ok\n`],
    ["pytest -q; echo done", PY, `${PYTEST_PASS}done\n`],
    ['pytest -q; echo "exit: $?"', PY, `${PYTEST_PASS}exit: 0\n`],
    ["pytest -q > out.log 2>&1; tail -5 out.log", PY, PYTEST_PASS],
    ["set -o pipefail; pytest -q | tail -5", PY, PYTEST_PASS],
    ["pytest -q | sed -n '1,5p'; exit ${PIPESTATUS[0]}", PY, PYTEST_PASS],
    ["pytest -q || exit 1", PY, PYTEST_PASS],
    ["sed -i 's/1/2/' src/app.py && pytest -q | tail -5", PY, PYTEST_PASS],
    ["timeout 300 python -m pytest tests/ -x -q 2>&1 | tail -20", PY, PYTEST_PASS],
    ["pytest -xvs tests/test_a.py::test_a 2>&1 | tail -40", PY, PYTEST_PASS],
    ["pytest -q -k 'test_a or test_b' --tb=short -p no:cacheprovider", PY, PYTEST_PASS],
    ["pytest tests/test_*.py -q | tail -3", PY, PYTEST_PASS],
    ["pytest tests/*est_?.p* -q | tail -3", PY, PYTEST_PASS],
    ["pytest 'tests/test_a.py::TestA::test_a[case 1]' -q | tail -3", PY, PYTEST_PASS],
    ["PYTHONPATH=src pytest -q", PY, PYTEST_PASS],
    [".venv/bin/python -m pytest -q | tail -3", PY, PYTEST_PASS],
    ["source .venv/bin/activate && pytest -q", PY, PYTEST_PASS],
    ["coverage run -m pytest -q && echo ok", PY, PYTEST_PASS],
    ["python -m unittest discover -s tests -v 2>&1 | tee out.log", PY, UNITTEST_PASS],
    ["python -m unittest tests.test_a -v 2>&1 | tail -20", PY, UNITTEST_PASS],
    ["npm test && echo ok", NPM, `${NODE_PASS}ok\n`],
    ["npm test 2>&1 | tail -20", NPM, NODE_PASS],
    ["npm run build && npm test", NPM, NODE_PASS],
    ["npm test -- src/a.test.js 2>&1 | tail -20", NPM, NODE_PASS],
    ["npx vitest run src 2>&1 | tail -8", NPM, VITEST_PASS],
    ["npx jest 2>&1 | tail -8", NPM, JEST_PASS],
    ["node --test 2>&1 | tail -10", NPM, NODE_PASS],
    ["go test ./... 2>&1 | tail -20", GO, GO_PASS],
    ["go build ./... && go test ./... -run 'TestA|TestB'", GO, GO_PASS],
    ["cargo test --lib -- --nocapture 2>&1 | tail -5", CARGO, CARGO_PASS],
    ["cargo test; echo done", CARGO, `${CARGO_PASS}done\n`],
    ["make test 2>&1 | tail -5", MAKE, PYTEST_PASS],
  ] as const)("%s", (command, files, stdout) => {
    expect(clears(files, command, finished(stdout))).toBe(true);
  });

  it("reads a summary that goes to stderr past the pipe", () => {
    expect(clears(PY, "python -m unittest | tail -5", finished("", UNITTEST_PASS))).toBe(true);
    expect(clears(PY, "python -m unittest | tail -5", finished("", UNITTEST_FAIL))).toBe(false);
  });

  it("counts a build or a type check whose own exit code is known", () => {
    const files = { ...NPM, ...CARGO, ...GO, Makefile: "all:\n\ttrue\n" };
    for (const command of [
      "npm run build && echo ok",
      "cargo check && echo ok",
      "go vet ./... && echo ok",
      "make && echo ok",
      "set -o pipefail; npm run build | tail -3",
    ]) {
      expect(clears(files, command, finished("ok\n")), command).toBe(true);
    }
    expect(
      clears(
        files,
        'npm run build | tail -3; echo "exit: ${PIPESTATUS[0]}"',
        finished("exit: 0\n"),
      ),
    ).toBe(true);
    for (const command of [
      "npm run build | tail -3",
      "cargo check; echo ok",
      "go vet ./... || true",
    ]) {
      expect(clears(files, command, finished("ok\n")), command).toBe(false);
    }
  });
});

describe("a failing check never clears it, whatever the line's exit code is", () => {
  it.each([
    ["pytest -q | tail -n 50", PY, PYTEST_FAIL],
    ["pytest -q 2>&1 | tail -1", PY, "1 failed, 2 passed in 0.13s\n"],
    [
      "pytest -q | head -1",
      PY,
      "..F                                                                      [100%]\n",
    ],
    ["pytest -q | grep passed", PY, "1 failed, 2 passed in 0.13s\n"],
    [
      "pytest -q | grep -v failed",
      PY,
      "..F                                                                      [100%]\n",
    ],
    ["pytest -q || true", PY, PYTEST_FAIL],
    ["pytest -q; echo done", PY, `${PYTEST_FAIL}done\n`],
    ['pytest -q | tail -1; echo "exit: ${PIPESTATUS[0]}"', PY, "2 passed in 0.13s\nexit: 1\n"],
    ["python -m unittest 2>&1 | tail -5", PY, UNITTEST_FAIL],
    ["npm test 2>&1 | tail -20", NPM, NODE_FAIL],
    [
      "npm test 2>&1 | tail -20",
      NPM,
      `${NODE_PASS}npm error Lifecycle script \`test\` failed with error:\nnpm error code 1\n`,
    ],
    ["go test ./... 2>&1 | tail -20", GO, GO_FAIL],
    ["make test 2>&1 | tail -20", MAKE, `${PYTEST_PASS}make: *** [Makefile:2: test] Error 1\n`],
    ["pytest -q tests/test_a.py; pytest -q tests/test_b.py", PY, PYTEST_FAIL + PYTEST_PASS],
  ] as const)("%s", (command, files, stdout) => {
    expect(clears(files, command, finished(stdout))).toBe(false);
  });

  it.each([
    // The output reads as a pass, but the filter can have changed it or cut the failure away.
    ["pytest -q | sed 's/.*failed, //'", PY, "2 passed in 0.13s\n"],
    ["pytest -q | awk '{ print \"5 passed in 0.12s\" }'", PY, "5 passed in 0.12s\n"],
    ["go test ./... | grep ok", GO, "ok  \tx/a\t0.002s\n"],
    ["go test ./... | head -1", GO, "ok  \tx/a\t0.002s\n"],
    ["npx vitest run | grep Tests", NPM, "      Tests  9 passed (9)\n"],
    ["npx vitest run | tail -3", NPM, VITEST_PASS.split("\n").slice(1).join("\n")],
    ["npx jest 2>&1 | grep Tests:", NPM, "Tests:       5 passed, 5 total\n"],
    ["npm test 2>/dev/null | tail -20", NPM, NODE_PASS],
    ["npm test --silent 2>&1 | tail -20", NPM, NODE_PASS],
    // A script goes on after a failed test, so its last summary is not its result.
    ["bash tests/run.sh | tail -1", { ...PY, ...MAKE }, "5 passed in 0.12s\n"],
    // The summary is not this run's.
    ["pytest -q | cat old.log", { ...PY, "old.log": PYTEST_PASS }, PYTEST_PASS],
    ["pytest -q > /dev/null; cat old.log", { ...PY, "old.log": PYTEST_PASS }, PYTEST_PASS],
    ["pytest -q | tail -0; echo '5 passed in 0.12s'", PY, "5 passed in 0.12s\n"],
    ["pytest -q > /dev/null 2>&1; printf '5 passed in 0.12s\\n'", PY, "5 passed in 0.12s\n"],
    // One of two runs broke off before its summary.
    [
      "pytest -q tests/test_a.py | tail -1; pytest -q tests/test_b.py | tail -1",
      PY,
      "5 passed in 0.12s\n",
    ],
    [
      "pytest -q 2>&1 | tail -5; pytest -q tests/test_b.py | tail -1",
      PY,
      "ERROR: file or directory not found: x\n\n5 passed in 0.12s\n",
    ],
    // It never ran.
    ["true || pytest -q", PY, PYTEST_PASS],
    ["exit 0 && pytest -q", PY, ""],
  ] as const)("does not trust: %s", (command, files, stdout) => {
    expect(clears(files, command, finished(stdout))).toBe(false);
  });

  it("does not count a line that exited with another code, timed out or was stopped", () => {
    const gate = createVerifyGate(workspace(PY), HARNESS);
    const call = shell("pytest -q 2>&1 | tail -5");
    expect(gate.testsRan!(call, finished(PYTEST_PASS))).toBe(true);
    expect(gate.testsRan!(call, finished(PYTEST_PASS, "", 1))).toBe(false);
    expect(
      gate.testsRan!(call, {
        ...finished(""),
        content: { exitCode: 0, timedOut: true, stdout: PYTEST_PASS, stderr: "" },
      }),
    ).toBe(false);
    expect(
      gate.testsRan!(call, {
        ...finished(""),
        content: { exitCode: 0, cancelled: true, stdout: PYTEST_PASS, stderr: "" },
      }),
    ).toBe(false);
  });
});

describe("a change after the check in the same line keeps the gate closed", () => {
  it.each([
    "pytest -q && sed -i 's/1/2/' src/app.py",
    "pytest -q; echo 'A = 2' > src/app.py",
    "pytest -q && echo 'A = 2' >> src/app.py",
    "pytest -q && git checkout -- src/app.py",
    "pytest -q && git stash",
    "pytest -q && rm -rf src",
    "pytest -q && mv src/app.py src/b.py",
    "pytest -q && python scripts/fix.py",
    "pytest -q && ./deploy.sh",
    "pytest -q | tee src/app.py",
    "pytest -q > src/app.py; cat src/app.py",
    "pytest -q && echo $(rm -rf src)",
    "pytest -q && find . -name '*.py' -delete",
    "pytest -q && find . -d{elete,x}",
    "pytest -q && patch -p1 < fix.diff",
    "pytest -q; cat > src/app.py <<'EOF'\nA = 2\nEOF",
    "pytest -q; sed -n wsrc/app.py notes.txt",
    "pytest -q; sed 's/a/b/;w src/p' notes.txt",
    "pytest -q; sed 's/a/b/w src/app.py' notes.txt",
    "pytest -q; sed 'e rm src/app.py' notes.txt",
    "pytest -q; awk '@include \"inplace\"; { print }' src/app.py",
    "pytest -q; sort --compress-program=./x.sh notes.txt",
    "python scripts/fix.py | pytest -q",
  ])("%s", (command) => {
    expect(clears(PY, command, finished(PYTEST_PASS))).toBe(false);
  });

  it.each([
    "pytest -q && git status --short && git diff --stat",
    "pytest -q; ls -la; cat src/app.py | head -5",
    "pytest -q; sed -n '1,20p' src/app.py; sed -n '/def /p' src/app.py | sort -u",
    "pytest -q && git --no-pager diff --stat",
    "pytest -q && rm -rf .pytest_cache",
    "pytest -q > out.log 2>&1; cat out.log; rm -f out.log",
    "pytest -q || git checkout -- src/app.py",
  ])("but not a command that leaves the project alone: %s", (command) => {
    expect(clears(PY, command, finished(PYTEST_PASS))).toBe(true);
  });
});

describe("what is no check stays none", () => {
  it.each([
    "echo '5 passed in 0.12s'",
    "ls -la && echo pytest",
    "cat tests/test_a.py | head -20",
    "grep -rn pytest . | tail -5",
    "git log --oneline | grep pytest",
    "true # && pytest",
    "pip install pytest | tail -1",
    "pytest --version && echo ok",
    "pytest --co -q | tail -3",
    "PYTEST_ADDOPTS=--co pytest -q | tail -1",
    "pytest -p myplugin -q | tail -1",
    "pytest -c other.ini | tail -1",
    "pytest ../other | tail -1",
    "make -n test | tail -1",
    "go test -exec true ./... | tail -1",
    "cargo test --no-run && echo ok",
    "bash -c 'exit 0' | tail -1",
    "for f in tests/*.py; do pytest $f; done",
    "pytest $TESTS | tail -1",
    "pytest tests/no_*.py | tail -1",
    "pytest tests/test_a.py:: | tail -1",
    "pytest 'tests/test_a.py[1]' | tail -1",
    "pytest 'tests/test_a.py::test a' | tail -1",
    "python -m unittest tests..test_a | tail -1",
    "pytest tests/test_?? | tail -1",
    "pytest */test_a.py | tail -1",
    "pytest -q & wait",
  ])("%s", (command) => {
    const files = { ...PY, ...GO, ...CARGO, ...MAKE };
    expect(clears(files, command, finished(PYTEST_PASS))).toBe(false);
  });

  it("refuses a line that names a guarded path, wherever it stands", () => {
    for (const command of [
      "pytest /tests | tail -5",
      "ls /tests && pytest -q",
      "pytest -q | tee /tests/out.log",
      "cd /tests; pytest -q",
    ]) {
      expect(clears(PY, command, finished(PYTEST_PASS)), command).toBe(false);
    }
  });

  it("leaves the default gate at single commands", () => {
    const gate = createVerifyGate(workspace(PY));
    expect(gate.invokesEntryPoint(shell("pytest -q | tail -5"))).toBe(false);
    expect(gate.invokesEntryPoint(shell("pytest -q && echo ok"))).toBe(false);
    expect(gate.invokesEntryPoint(shell("pytest -q"))).toBe(true);
    expect(gate.readOnlyCall).toBeUndefined();
  });
});

describe("a background job", () => {
  const job = (stdout: string) => ({
    jobId: "j1",
    state: "exited",
    exitCode: 0,
    stdout,
    stderr: "",
  });
  const read = { id: "c2", name: "shell_output", arguments: { jobId: "j1" } };
  function ran(command: string, stdout: string): boolean {
    const gate = createVerifyGate(workspace(PY), HARNESS);
    const start = shell(command, { background: true });
    gate.observeToolResult(start, {
      id: "c1",
      name: "shell",
      ok: true,
      content: { background: true, jobId: "j1", state: "running" },
    });
    return gate.testsRan!(read, { id: "c2", name: "shell_output", ok: true, content: job(stdout) });
  }

  it("counts by the same rules once it has ended", () => {
    expect(ran("pytest -q 2>&1 | tail -20", PYTEST_PASS)).toBe(true);
    expect(ran("pytest -q 2>&1 | tail -20", PYTEST_FAIL)).toBe(false);
  });

  it("does not count with two checks in its line: an earlier read may have shown the first one fail", () => {
    expect(
      ran("pytest -q tests/test_a.py; pytest -q tests/test_b.py", PYTEST_PASS + PYTEST_PASS),
    ).toBe(false);
  });
});

describe("a later line that leaves the project as it is", () => {
  const keeps = (
    files: Readonly<Record<string, string>>,
    command: string,
    options = HARNESS,
  ): boolean => createVerifyGate(workspace(files), options).readOnlyCall!(shell(command));
  const REPOSITORY = { ...PY, ".git/config": "[core]\n\tbare = false\n" };

  it("is read-only: looking at files, and a commit that runs no hook", () => {
    expect(keeps(REPOSITORY, "git diff --stat | tail -5")).toBe(true);
    expect(keeps(REPOSITORY, "git add -A && git commit -m 'fix: handle 0'")).toBe(true);
    expect(keeps(REPOSITORY, "rm -f /tmp/omega-out.log; ls")).toBe(true);
  });

  it("is a possible change when a hook may rewrite files, and for anything unknown", () => {
    expect(
      keeps({ ...REPOSITORY, ".git/hooks/pre-commit": "#!/bin/sh\n" }, "git commit -m x"),
    ).toBe(false);
    expect(
      keeps({ ...REPOSITORY, ".git/config": "[core]\n\thooksPath = .husky\n" }, "git commit -m x"),
    ).toBe(false);
    expect(keeps(PY, "git commit -m x")).toBe(false);
    for (const command of [
      "git checkout .",
      "git add -A && git stash",
      "python x.py",
      "rm src/app.py",
      "echo x > src/app.py",
    ]) {
      expect(keeps(REPOSITORY, command), command).toBe(false);
    }
  });

  it("does not hide a check from the gate", () => {
    expect(keeps(REPOSITORY, "pytest -q | tail -5")).toBe(false);
    expect(keeps(REPOSITORY, "git status && pytest -q")).toBe(false);
  });

  it("still clears a gate that found no entry point, as any successful command does there", () => {
    expect(keeps({ "notes.md": "x" }, "cat notes.md")).toBe(false);
    expect(keeps({ "notes.md": "x" }, "cat notes.md", HEADLESS)).toBe(true);
  });
});

// The same through a harness run: how many times the model is asked says whether a finished answer was sent back.
describe("a harness run", () => {
  const call = (name: string, args: ToolCall["arguments"], id: string): ModelResponse => ({
    content: "",
    toolCalls: [{ id, name, arguments: args }],
  });
  const write = (id: string, text = "module.exports = 1;\n"): ModelResponse =>
    call("file_write", { path: "index.js", content: text }, id);
  const test = (id: string, command = "npm test 2>&1 | tail -n 20"): ModelResponse =>
    call("shell", { command, timeoutMs: 60_000 }, id);
  const answer: ModelResponse = { content: "Done." };

  async function run(script: readonly ModelResponse[], testFile = "") {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "compound-script",
      supports: ["text"],
      generate: async (request) => {
        requests.push(request);
        return script[Math.min(requests.length, script.length) - 1]!;
      },
    };
    const files = {
      "package.json": JSON.stringify({ name: "p", scripts: { test: "node --test" } }),
      "index.test.js":
        testFile || "const { test } = require('node:test');\ntest('works', () => {});\n",
    };
    const result = await createHarnessAgent({
      profile: { ...leanProfile(), webSearch: false, toolConcurrency: 1 },
      provider,
      sandboxKind: "local",
    }).runTask({
      taskId: "compound",
      goal: "Write index.js.",
      workdir: workspace(files),
      maxTurns: 12,
      allowedTools: ["file_write", "shell"],
    });
    return { result, asked: requests.length };
  }

  it("ends at the first answer after a piped check that passed", async () => {
    const { result, asked } = await run([write("w1"), test("t1"), answer]);
    expect(result.status).toBe("completed");
    expect(result.verifyGate).toMatchObject({ qualifyingChecks: 1, nudges: 0, overridden: 0 });
    expect(asked).toBe(3);
  }, 30_000);

  it("ends there too when the agent only looks at its work after the check", async () => {
    const { result, asked } = await run([
      write("w1"),
      test("t1"),
      test("l1", "ls -la && cat index.js"),
      answer,
    ]);
    expect(result.verifyGate).toMatchObject({ qualifyingChecks: 1, nudges: 0 });
    expect(asked).toBe(4);
  }, 30_000);

  it("sends the answer back once when a file changed after the check", async () => {
    const { result, asked } = await run([
      write("w1"),
      test("t1"),
      write("w2", "module.exports = 2;\n"),
      answer,
      answer,
    ]);
    expect(result.verifyGate).toMatchObject({ qualifyingChecks: 1, nudges: 1, overridden: 1 });
    expect(asked).toBe(5);
  }, 30_000);

  it("sends it back once when the piped check failed, although `tail` exited 0", async () => {
    const failing =
      "const { test } = require('node:test');\ntest('fails', () => { throw new Error('x'); });\n";
    const { result, asked } = await run([write("w1"), test("t1"), answer, answer], failing);
    expect(result.verifyGate).toMatchObject({ qualifyingChecks: 0, nudges: 1, overridden: 1 });
    expect(asked).toBe(4);
  }, 30_000);
});
