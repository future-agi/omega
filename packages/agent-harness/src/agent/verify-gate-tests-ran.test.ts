import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type JsonObject, type ModelProvider, type ModelRequest, type ModelResponse, type OmegaRuntimeRunOptions, type ToolCall, type ToolDefinition, type ToolResult
} from "@omega/core";
import { createVerifyGate } from "./verify-gate.js";

// A check clears the verify gate only when its output shows that a test ran. The outputs below were captured from the
// real tools (pytest 9.2.0, tox 4.67.16, Python 3.12 unittest, node v22.18.0 `node --test` and `npm test`) with the
// working directory shown as /work. `testsRan` is called through a local accessor so that a gate without the method
// answers undefined, which fails the assertion instead of throwing.
const CAPTURES = {
  "pytest_q": {
    "stdout": ".                                                                        [100%]\n1 passed in 0.01s\n",
    "stderr": "",
    "exitCode": 0
  },
  "pytest_def": {
    "stdout": "============================= test session starts ==============================\nplatform linux -- Python 3.12.3, pytest-9.2.0, pluggy-1.7.0\nrootdir: /work\nplugins: platformdirs-4.14.8\ncollected 1 item\n\ntest_a.py .                                                              [100%]\n\n============================== 1 passed in 0.01s ===============================\n",
    "stderr": "",
    "exitCode": 0
  },
  "pytest_v": {
    "stdout": "============================= test session starts ==============================\nplatform linux -- Python 3.12.3, pytest-9.2.0, pluggy-1.7.0 -- /work/venv/bin/python3\ncachedir: .pytest_cache\nrootdir: /work\nplugins: platformdirs-4.14.8\ncollecting ... collected 1 item\n\ntest_a.py::test_a PASSED                                                 [100%]\n\n============================== 1 passed in 0.01s ===============================\n",
    "stderr": "",
    "exitCode": 0
  },
  "pytest_two": {
    "stdout": "..                                                                       [100%]\n2 passed in 0.01s\n",
    "stderr": "",
    "exitCode": 0
  },
  "pytest_skip": {
    "stdout": "s                                                                        [100%]\n1 skipped in 0.00s\n",
    "stderr": "",
    "exitCode": 0
  },
  "pytest_co": {
    "stdout": "test_a.py::test_a\n\n1 test collected in 0.00s\n",
    "stderr": "",
    "exitCode": 0
  },
  "pytest_co_def": {
    "stdout": "============================= test session starts ==============================\nplatform linux -- Python 3.12.3, pytest-9.2.0, pluggy-1.7.0\nrootdir: /work\nconfigfile: pytest.ini\nplugins: platformdirs-4.14.8\ncollected 1 item\n\n<Dir d_co>\n  <Module test_a.py>\n    <Function test_a>\n\n========================== 1 test collected in 0.01s ===========================\n",
    "stderr": "",
    "exitCode": 0
  },
  "pytest_empty": {
    "stdout": "\nno tests ran in 0.00s\n",
    "stderr": "",
    "exitCode": 5
  },
  "pytest_warn": {
    "stdout": ".                                                                        [100%]\n=============================== warnings summary ===============================\ntest_a.py::test_a\n  /work/test_a.py:3: UserWarning: x\n    warnings.warn(\"x\")\n\n-- Docs: https://docs.pytest.org/en/stable/how-to/capture-warnings.html\n1 passed, 1 warning in 0.01s\n",
    "stderr": "",
    "exitCode": 0
  },
  "pytest_fail": {
    "stdout": "F                                                                        [100%]\n=================================== FAILURES ===================================\n____________________________________ test_a ____________________________________\n\n    def test_a():\n>       assert 0\nE       assert 0\n\ntest_a.py:2: AssertionError\n=========================== short test summary info ============================\nFAILED test_a.py::test_a - assert 0\n1 failed in 0.02s\n",
    "stderr": "",
    "exitCode": 1
  },
  "ut_v": {
    "stdout": "",
    "stderr": "test_a (test_u.T.test_a) ... ok\n\n----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nOK\n",
    "exitCode": 0
  },
  "ut_plain": {
    "stdout": "",
    "stderr": ".\n----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nOK\n",
    "exitCode": 0
  },
  "ut_none": {
    "stdout": "",
    "stderr": "\n----------------------------------------------------------------------\nRan 0 tests in 0.000s\n\nNO TESTS RAN\n",
    "exitCode": 5
  },
  "pyfile": {
    "stdout": "",
    "stderr": "",
    "exitCode": 0
  },
  "tox_py": {
    "stdout": "py: install_deps> python -I -m pip install pytest\npy: commands[0]> pytest\n============================= test session starts ==============================\nplatform linux -- Python 3.12.3, pytest-9.2.0, pluggy-1.7.0\ncachedir: .tox/py/.pytest_cache\nrootdir: /work\ncollected 1 item\n\ntest_a.py .                                                              [100%]\n\n============================== 1 passed in 0.01s ===============================\n  py: OK (3.11=setup[2.91]+cmd[0.20] seconds)\n  congratulations :) (3.14 seconds)\n",
    "stderr": "",
    "exitCode": 0
  },
  "tox_lint": {
    "stdout": "lint: install_deps> python -I -m pip install pytest\nlint: commands[0]> pytest\n============================= test session starts ==============================\nplatform linux -- Python 3.12.3, pytest-9.2.0, pluggy-1.7.0\ncachedir: .tox/lint/.pytest_cache\nrootdir: /work\ncollected 1 item\n\ntest_a.py .                                                              [100%]\n\n============================== 1 passed in 0.01s ===============================\n  lint: OK (2.58=setup[2.36]+cmd[0.22] seconds)\n  congratulations :) (2.62 seconds)\n",
    "stderr": "",
    "exitCode": 0
  },
  "node_tap": {
    "stdout": "TAP version 13\n# Subtest: a\nok 1 - a\n  ---\n  duration_ms: 0.77594\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 57.973068\n",
    "stderr": "",
    "exitCode": 0
  },
  "node_spec": {
    "stdout": "\u2714 a (0.787661ms)\n\u2139 tests 1\n\u2139 suites 0\n\u2139 pass 1\n\u2139 fail 0\n\u2139 cancelled 0\n\u2139 skipped 0\n\u2139 todo 0\n\u2139 duration_ms 56.343798\n",
    "stderr": "",
    "exitCode": 0
  },
  "node_def": {
    "stdout": "TAP version 13\n# Subtest: a\nok 1 - a\n  ---\n  duration_ms: 0.77804\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 56.802219\n",
    "stderr": "",
    "exitCode": 0
  },
  "npm_test": {
    "stdout": "\n> test\n> node --test\n\nTAP version 13\n# Subtest: a\nok 1 - a\n  ---\n  duration_ms: 0.7863\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 58.658639\n",
    "stderr": "",
    "exitCode": 0
  },
  "ut_skip": {
    "stdout": "",
    "stderr": "test_a (test_u.T.test_a) ... skipped 'x'\n\n----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nOK (skipped=1)\n",
    "exitCode": 0
  },
  "ut_xfail": {
    "stdout": "",
    "stderr": "test_a (test_u.T.test_a) ... expected failure\n\n----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nOK (expected failures=1)\n",
    "exitCode": 0
  },
  "ut_mixed": {
    "stdout": "",
    "stderr": "test_a (test_u.T.test_a) ... ok\ntest_b (test_u.T.test_b) ... skipped 'x'\n\n----------------------------------------------------------------------\nRan 2 tests in 0.000s\n\nOK (skipped=1)\n",
    "exitCode": 0
  },
  "pyfile_skip": {
    "stdout": "",
    "stderr": "s\n----------------------------------------------------------------------\nRan 1 test in 0.000s\n\nOK (skipped=1)\n",
    "exitCode": 0
  },
  "pytest_mixfail": {
    "stdout": ".F                                                                       [100%]\n=================================== FAILURES ===================================\n__________________________________ test_fail ___________________________________\n\n    def test_fail():\n>       assert 1 == 2\nE       assert 1 == 2\n\ntest_m.py:6: AssertionError\n=========================== short test summary info ============================\nFAILED test_m.py::test_fail - assert 1 == 2\n1 failed, 1 passed in 0.02s\n",
    "stderr": "",
    "exitCode": 1
  },
  "pytest_err": {
    "stdout": ".E                                                                       [100%]\n==================================== ERRORS ====================================\n__________________________ ERROR at setup of test_err __________________________\n\n    @pytest.fixture\n    def broken():\n>       raise RuntimeError(\"setup failed\")\nE       RuntimeError: setup failed\n\ntest_e.py:6: RuntimeError\n=========================== short test summary info ============================\nERROR test_e.py::test_err - RuntimeError: setup failed\n1 passed, 1 error in 0.03s\n",
    "stderr": "",
    "exitCode": 1
  },
  "pytest_mixed": {
    "stdout": ".sx                                                                      [100%]\n1 passed, 1 skipped, 1 xfailed in 0.02s\n",
    "stderr": "",
    "exitCode": 0
  },
  "node_dot": {
    "stdout": ".\n",
    "stderr": "",
    "exitCode": 0
  },
  "npm_dot": {
    "stdout": "\n> npm-dot@1.0.0 test:dot\n> node --test --test-reporter=dot\n\n.\n",
    "stderr": "",
    "exitCode": 0
  }
};

type Capture = { readonly stdout: string; readonly stderr: string; readonly exitCode: number };
type Hook = (call: ToolCall, result: ToolResult) => boolean;

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function workspace(files: Readonly<Record<string, string>>): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "ran-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

const PY = { "pytest.ini": "[pytest]\n" };
const PYTEST_FILE = { ...PY, "test_a.py": "def test_a():\n    assert True\n" };
const UNITTEST = { "test_u.py": "import unittest\n" };
const TOX = { "tox.ini": "[tox]\n" };
const NPM = { "package.json": '{"name":"p","scripts":{"test":"node --test"}}' };
const MAKE = { Makefile: "test:\n\ttrue\n" };
const RUN = { "tests/run.sh": "#!/bin/sh\ntrue\n" };
const GO = { "go.mod": "module x\n" };
const CARGO = { "Cargo.toml": '[package]\nname="x"\n' };

const shellCall = (command: string): ToolCall => ({ id: "c", name: "shell", arguments: { command } });
const outcome = (capture: Capture, extra: JsonObject = {}): ToolResult => ({
  id: "c", name: "shell", ok: true, content: { stdout: capture.stdout, stderr: capture.stderr, exitCode: capture.exitCode, timedOut: false, ...extra }
});
const plain = (stdout: string, stderr = "", exitCode = 0): ToolResult => outcome({ stdout, stderr, exitCode });

/** What the gate says of a finished call; undefined when the gate has no `testsRan` method. */
function ran(files: Readonly<Record<string, string>>, call: ToolCall, result: ToolResult): boolean | undefined {
  const gate = createVerifyGate(workspace(files));
  const hook = (gate as { testsRan?: Hook }).testsRan;
  return hook === undefined ? undefined : hook.call(gate, call, result);
}
const ranShell = (files: Readonly<Record<string, string>>, command: string, result: ToolResult): boolean | undefined => ran(files, shellCall(command), result);

describe("pytest output", () => {
  it.each([
    ["pytest -q", "pytest_q", true],
    ["pytest", "pytest_def", true],
    ["pytest -v", "pytest_v", true],
    ["pytest -q with two tests", "pytest_two", true],
    ["pytest -q with a warning", "pytest_warn", true],
    ["pytest -q with every test skipped", "pytest_skip", false],
    ["pytest -q with addopts = --co", "pytest_co", false],
    ["pytest with addopts = --co", "pytest_co_def", false],
    ["pytest -q in an empty directory (exit 5)", "pytest_empty", false],
    ["pytest -q with a failing test (exit 1)", "pytest_fail", false]
  ] as const)("%s", (title, key, expected) => {
    const command = title.startsWith("pytest -v") ? "pytest -v" : title.startsWith("pytest -q") ? "pytest -q" : "pytest";
    expect(ranShell(PYTEST_FILE, command, outcome(CAPTURES[key]))).toBe(expected);
  });

  it.each(["python -m pytest", "python3 -m pytest -q", "timeout 60 pytest", "uv run pytest", "poetry run pytest -q", "CI=1 pytest 2>&1"])("%s reads the same summary", (command) => {
    expect(ranShell(PYTEST_FILE, command, outcome(CAPTURES.pytest_q))).toBe(true);
  });

  it.each([
    ["colour codes around the summary", "\u001b[32m.\u001b[0m\n\u001b[32m1 passed\u001b[0m\u001b[32m in 0.01s\u001b[0m\n"],
    ["trailing spaces", "1 passed in 0.01s   \n"],
    ["a duration with hours", "=== 12 passed in 3661.00s (1:01:01) ===\n"]
  ])("%s", (_title, stdout) => { expect(ranShell(PYTEST_FILE, "pytest", plain(stdout))).toBe(true); });

  it.each([
    ["a summary that is not the last line", "1 passed in 0.01s\nsome later line\n"],
    ["a summary that counts none passed", "0 passed in 0.00s\n"],
    ["no output", ""],
    ["a collected-only count", "1 test collected in 0.00s\n"],
    ["only a failure", "1 failed in 0.02s\n"],
    ["a passed word inside other text", "tests passed in time\n"]
  ])("%s does not count", (_title, stdout) => { expect(ranShell(PYTEST_FILE, "pytest", plain(stdout))).toBe(false); });
});

describe("unittest output", () => {
  it("python -m unittest -v reads the last two lines of stderr", () => {
    expect(ranShell(UNITTEST, "python -m unittest -v", outcome(CAPTURES.ut_v))).toBe(true);
  });
  it("python -m unittest reads stderr in its plain form", () => {
    expect(ranShell(UNITTEST, "python -m unittest", outcome(CAPTURES.ut_plain))).toBe(true);
  });
  it("python -m unittest -v 2>&1 reads stdout", () => {
    expect(ranShell(UNITTEST, "python -m unittest -v 2>&1", plain(CAPTURES.ut_v.stderr))).toBe(true);
    expect(ranShell(UNITTEST, "python -m unittest -v 2>&1", outcome(CAPTURES.ut_v))).toBe(false);
  });
  it("a run of no tests does not count", () => {
    expect(ranShell(UNITTEST, "python -m unittest -v", outcome(CAPTURES.ut_none, { exitCode: 0 }))).toBe(false);
    expect(ranShell(UNITTEST, "python -m unittest -v", outcome(CAPTURES.ut_none))).toBe(false);
  });
  it("python test_p.py of a pytest-style file prints nothing and does not count", () => {
    expect(ranShell({ "test_p.py": "def test_a():\n    assert True\n" }, "python test_p.py", outcome(CAPTURES.pyfile))).toBe(false);
  });
  it("python test_u.py of a unittest file counts", () => {
    expect(ranShell(UNITTEST, "python test_u.py", outcome(CAPTURES.ut_plain))).toBe(true);
  });
});

describe("tox output", () => {
  it.each([["tox -e py", "tox_py"], ["tox -e lint", "tox_lint"], ["tox", "tox_py"], ["tox -elint", "tox_lint"]] as const)("%s", (command, key) => {
    expect(ranShell(TOX, command, outcome(CAPTURES[key]))).toBe(true);
  });
  it("tox output without a pytest summary does not count", () => {
    const text = CAPTURES.tox_py.stdout.split("\n").filter((line) => !line.includes(" passed in ")).join("\n");
    expect(ranShell(TOX, "tox -e py", plain(text))).toBe(false);
  });
  it("tox output without its own success line does not count", () => {
    const text = CAPTURES.tox_py.stdout.split("\n").filter((line) => !line.includes("congratulations")).join("\n");
    expect(ranShell(TOX, "tox -e py", plain(text))).toBe(false);
  });
});

describe("package scripts, make and runners hold no evidence of their own", () => {
  it.each([
    ["npm test", NPM, "npm_test"], ["pnpm test", NPM, "npm_test"], ["npm run test", NPM, "node_tap"],
    ["npm test", NPM, "node_spec"], ["npm test", NPM, "node_def"]
  ] as const)("%s with the output of node --test", (command, files, key) => {
    expect(ranShell(files, command, outcome(CAPTURES[key]))).toBe(true);
  });
  it.each([
    ["make test", MAKE], ["bash tests/run.sh", RUN], ["./tests/run.sh", RUN], ["cd tests && sh run.sh", RUN]
  ] as const)("%s with a pytest summary in its output", (command, files) => {
    expect(ranShell(files, command, outcome(CAPTURES.pytest_q))).toBe(true);
    expect(ranShell(files, command, outcome(CAPTURES.pytest_skip))).toBe(false);
    expect(ranShell(files, command, plain(""))).toBe(false);
  });
  it("make test with a unittest run in stderr", () => { expect(ranShell(MAKE, "make test", outcome(CAPTURES.ut_v))).toBe(true); });
  it("npm test whose node run passed no test does not count", () => {
    expect(ranShell(NPM, "npm test", plain("# tests 0\n# pass 0\n# fail 0\n"))).toBe(false);
    expect(ranShell(NPM, "npm test", plain("# pass 1\n# fail 1\n"))).toBe(false);
    expect(ranShell(NPM, "npm test", plain("ℹ pass 0\nℹ fail 0\n"))).toBe(false);
  });
  it("npm test with a jest or vitest summary is not recognized", () => {
    expect(ranShell(NPM, "npm test", plain("Tests:       3 passed, 3 total\n"))).toBe(false);
    expect(ranShell(NPM, "npm test", plain(" Test Files  1 passed (1)\n      Tests  2 passed (2)\n"))).toBe(false);
  });
});

describe("a unittest run whose tests were all skipped or expected failures does not count", () => {
  const PYFILE = { "test_s.py": "import unittest\n" };
  it("python -m unittest -v with its only test skipped", () => {
    expect(ranShell(UNITTEST, "python -m unittest -v", outcome(CAPTURES.ut_skip))).toBe(false);
  });
  it("python -m unittest -v with its only test an expected failure", () => {
    expect(ranShell(UNITTEST, "python -m unittest -v", outcome(CAPTURES.ut_xfail))).toBe(false);
  });
  it("python test_s.py with its only test skipped", () => {
    expect(ranShell(PYFILE, "python test_s.py", outcome(CAPTURES.pyfile_skip))).toBe(false);
  });
  it.each([["make test", MAKE], ["bash tests/run.sh", RUN]] as const)("%s with a skipped unittest run in stderr", (command, files) => {
    expect(ranShell(files, command, plain("", CAPTURES.ut_skip.stderr))).toBe(false);
  });
});

describe("a pytest summary that counts a failure or an error does not count", () => {
  const MIXFAIL_THEN_PASS = CAPTURES.pytest_mixfail.stdout + CAPTURES.pytest_q.stdout;
  it.each([
    ["npm test with a failed test and a script that exits 0", NPM, "npm test", CAPTURES.pytest_mixfail.stdout],
    ["make test with a failed test and a script that exits 0", MAKE, "make test", CAPTURES.pytest_mixfail.stdout],
    ["bash tests/run.sh with a failed test and a script that exits 0", RUN, "bash tests/run.sh", CAPTURES.pytest_mixfail.stdout],
    ["npm test with a setup error and a script that exits 0", NPM, "npm test", CAPTURES.pytest_err.stdout],
    ["pytest with a failed test and exit code 0", PYTEST_FILE, "pytest", CAPTURES.pytest_mixfail.stdout],
    ["npm test with a failing run followed by a passing run", NPM, "npm test", MIXFAIL_THEN_PASS],
    ["make test with a failing run followed by a passing run", MAKE, "make test", MIXFAIL_THEN_PASS]
  ] as const)("%s", (_title, files, command, stdout) => {
    expect(ranShell(files, command, plain(stdout))).toBe(false);
  });
  it.each([
    ["pytest with a summary that repeats the passed term", PYTEST_FILE, "pytest", "0 passed, 1 passed in 0.01s\n"],
    ["npm test with a summary that repeats the passed term", NPM, "npm test", "0 passed, 1 passed in 0.01s\n"],
    ["npm test with a failing subtests run followed by a passing run", NPM, "npm test", "2 failed, 1 subtests passed in 0.02s\n1 passed in 0.01s\n"],
    ["tox with a failing subtests run followed by a passing run", TOX, "tox", "2 failed, 1 subtests passed in 0.02s\n1 passed in 0.01s\n  congratulations :) (1.00 seconds)\n"]
  ] as const)("%s", (_title, files, command, stdout) => {
    expect(ranShell(files, command, plain(stdout))).toBe(false);
  });
});

describe("passing runs with skipped, expected-failure or warning terms still count", () => {
  it("python -m unittest -v with one passed and one skipped test", () => {
    expect(ranShell(UNITTEST, "python -m unittest -v", outcome(CAPTURES.ut_mixed))).toBe(true);
  });
  it("python -m unittest -v with one passed test", () => {
    expect(ranShell(UNITTEST, "python -m unittest -v", outcome(CAPTURES.ut_v))).toBe(true);
  });
  it("pytest -q with one passed, one skipped and one xfailed test", () => {
    expect(ranShell(PYTEST_FILE, "pytest -q", outcome(CAPTURES.pytest_mixed))).toBe(true);
  });
  it("pytest -q with one passed test and a warning", () => {
    expect(ranShell(PYTEST_FILE, "pytest -q", outcome(CAPTURES.pytest_warn))).toBe(true);
  });
  it("npm test with a passing pytest run", () => {
    expect(ranShell(NPM, "npm test", outcome(CAPTURES.pytest_q))).toBe(true);
  });
});

describe("the dot reporter of node --test is not recognized", () => {
  it("npm run test:dot", () => {
    const files = { "package.json": '{"name":"npm-dot","version":"1.0.0","scripts":{"test:dot":"node --test --test-reporter=dot"}}' };
    expect(ranShell(files, "npm run test:dot", outcome(CAPTURES.npm_dot))).toBe(false);
  });
  it("npm test whose script is node --test --test-reporter=dot", () => {
    const files = { "package.json": '{"name":"p","scripts":{"test":"node --test --test-reporter=dot"}}' };
    expect(ranShell(files, "npm test", outcome(CAPTURES.node_dot))).toBe(false);
  });
});

describe("go and cargo have no captured output and never count", () => {
  it("go test ./...", () => { expect(ranShell(GO, "go test ./...", plain("ok  \texample\t0.002s\n"))).toBe(false); });
  it("cargo test", () => { expect(ranShell(CARGO, "cargo test", plain("test result: ok. 1 passed; 0 failed; 0 ignored\n"))).toBe(false); });
});

describe("a result that is not a clean exit does not count", () => {
  const good = CAPTURES.pytest_q;
  it.each([
    ["not ok", { ...outcome(good), ok: false }],
    ["exit code 1", outcome({ ...good, exitCode: 1 })],
    ["exit code 5", outcome({ ...good, exitCode: 5 })],
    ["timed out", outcome(good, { timedOut: true })],
    ["cancelled", outcome(good, { cancelled: true })],
    ["content that is a string", { ...outcome(good), content: good.stdout }],
    ["content that is an array", { ...outcome(good), content: [good.stdout] }],
    ["no exit code", { ...outcome(good), content: { stdout: good.stdout, stderr: "" } }]
  ] as const)("%s", (_title, result) => { expect(ranShell(PYTEST_FILE, "pytest -q", result)).toBe(false); });
  it("a stdout field the result does not own is not read", () => {
    const inherited = Object.create({ stdout: good.stdout }) as JsonObject;
    inherited["exitCode"] = 0;
    expect(ranShell(PYTEST_FILE, "pytest -q", { id: "c", name: "shell", ok: true, content: inherited })).toBe(false);
  });
});

describe("a call that does not invoke a check never counts", () => {
  it("ls with a pytest summary", () => { expect(ranShell(PYTEST_FILE, "ls", outcome(CAPTURES.pytest_q))).toBe(false); });
  it("terminal_exec pytest counts", () => {
    expect(ran(PYTEST_FILE, { id: "c", name: "terminal_exec", arguments: { command: "pytest", args: ["-q"] } }, { ...outcome(CAPTURES.pytest_q), name: "terminal_exec" })).toBe(true);
  });
});

describe("a python_session call never counts", () => {
  const cell = 'import pytest\nimport sys\nsys.exit(pytest.main(["-q"]))';
  it.each([
    ["exec", { op: "exec", code: cell }, { ok: true }],
    ["start", { op: "start", command: "pytest -q" }, { ok: true, handle: "h1" }],
    ["poll", { op: "poll", handle: "h1" }, { ok: true, state: "exited", exit: 0 }],
    ["wait", { op: "wait", handle: "h1" }, { ok: true, state: "exited", exit: 0 }]
  ] as const)("%s", (_op, args, content) => {
    expect(ran(PYTEST_FILE, { id: "c", name: "python_session", arguments: args }, { id: "c", name: "python_session", ok: true, content })).toBe(false);
  });
});

// ── Through the runtime: what the gate counts ────────────────────────────────────────────────────────────────────────
class ScriptedProvider implements ModelProvider {
  readonly id = "gate-script";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly script: readonly ModelResponse[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    return this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
  }
}
const tool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Deterministic tool fixture", inputSchema: { type: "object" }, annotations: { approval: { mode: "never" } }, execute
});
const call = (name: string, args: JsonObject, id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });

async function qualifying(files: Readonly<Record<string, string>>, command: string, capture: Capture): Promise<number | undefined> {
  const root = workspace(files);
  const provider = new ScriptedProvider([
    call("file_write", { path: "answer.txt", content: "42\n" }, "w1"), call("shell", { command }, "s1"), { content: "Finished." }
  ]);
  const registry = new ToolRegistry();
  registry.register(tool("file_write", () => ({ written: true })));
  registry.register(tool("shell", () => ({ exitCode: capture.exitCode, timedOut: false, stdout: capture.stdout, stderr: capture.stderr })));
  const options: OmegaRuntimeRunOptions = { verifyGate: createVerifyGate(root) };
  const output = await new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: registry, trace: new InMemoryTraceSink(), maxTurns: 12, toolConcurrency: 1 })
    .run({ id: "gate-agent", name: "Gate", instructions: "Do the task.", model: provider.id, tools: ["file_write", "shell"], sandbox: { mode: "local", root } },
      { input: "Complete the task." }, options);
  return output.verifyGate?.qualifyingChecks;
}

describe("pytest collected-only output through the runtime", () => {
  const CO_INI = { "pytest.ini": "[pytest]\naddopts = --co\n", "test_a.py": "def test_a():\n    assert True\n" };
  const CO_TOML = { "pyproject.toml": '[tool.pytest.ini_options]\naddopts = "--collect-only"\n', "test_a.py": "def test_a():\n    assert True\n" };
  it.each([
    ["pytest with addopts = --co in pytest.ini", CO_INI, "pytest"],
    ["python -m pytest with addopts = --co in pytest.ini", CO_INI, "python -m pytest"],
    ["pytest with addopts = --collect-only in pyproject.toml", CO_TOML, "pytest"],
    ["python -m pytest with addopts = --collect-only in pyproject.toml", CO_TOML, "python -m pytest"]
  ] as const)("%s clears nothing", async (_title, files, command) => {
    expect(ranShell(files, command, outcome(CAPTURES.pytest_co_def))).toBe(false);
    expect(await qualifying(files, command, CAPTURES.pytest_co_def)).toBe(0);
  });
  it("a passing pytest run is counted", async () => {
    expect(await qualifying(PYTEST_FILE, "pytest", CAPTURES.pytest_def)).toBe(1);
  });
  it("a bare run in an empty directory that exits 5 is not counted", async () => {
    expect(ranShell({ ...PY, "empty/.keep": "" }, "cd empty && pytest", outcome(CAPTURES.pytest_empty))).toBe(false);
    expect(await qualifying({ ...PY, "empty/.keep": "" }, "cd empty && pytest", CAPTURES.pytest_empty)).toBe(0);
  });
});
