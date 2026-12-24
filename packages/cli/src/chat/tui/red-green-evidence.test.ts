import { describe, expect, it } from "vitest";
import {
  createRedGreenEvidenceTracker,
  formatRedGreenCompletionReceipt,
  shellCommandMutates,
  type RedGreenToolResult,
} from "./red-green-evidence.js";

/** A `shell` result exactly as the baseline bash tool returns it (a failing command is still `ok`). */
function shell(command: string, exitCode: number, extra: Record<string, unknown> = {}): RedGreenToolResult {
  return {
    name: "shell",
    ok: true,
    content: { exitCode, timedOut: false, stdout: "", stderr: "", evidence: { commandLine: ["bash", "-lc", command] }, ...extra },
  };
}
const edit = (path = "calc.js"): RedGreenToolResult => ({ name: "edit_file", ok: true, arguments: { path } });

describe("red→green evidence", () => {
  it("holds when the same test command fails before the first edit and passes after the last", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record({ name: "file_read", ok: true, detail: "calc.test.js" });
    tracker.record(shell("npm test", 1));
    expect(tracker.hasReproducer()).toBe(true);
    expect(tracker.evidence()).toBeUndefined();
    tracker.record(edit());
    expect(tracker.evidence()).toBeUndefined();
    tracker.record(shell("npm test", 0));
    expect(tracker.evidence()).toEqual({ kind: "red-green", failingCommand: "npm test", passingCommand: "npm test" });
    // Read-only inspection after the green run changes nothing.
    tracker.record(shell("git diff -- calc.js", 0));
    expect(tracker.evidence()).toBeDefined();
  });

  it("gives no evidence for a pass-only turn (no reproducer failed first)", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(edit());
    tracker.record(shell("npm test", 0));
    expect(tracker.hasReproducer()).toBe(false);
    expect(tracker.evidence()).toBeUndefined();
  });

  it("gives no evidence for a fail-only turn (the test never passes after the edit)", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("npm test", 1));
    tracker.record(edit());
    tracker.record(shell("npm test", 1));
    expect(tracker.hasReproducer()).toBe(true);
    expect(tracker.evidence()).toBeUndefined();
  });

  it("an edit after the last passing run invalidates the evidence until the test passes again", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("python3 test_pager.py", 1));
    tracker.record(edit("pager.py"));
    tracker.record(shell("python3 test_pager.py", 0));
    expect(tracker.evidence()).toBeDefined();
    tracker.record(edit("pager.py"));
    expect(tracker.evidence()).toBeUndefined();
    tracker.record(shell("python3 test_pager.py", 0));
    expect(tracker.evidence()).toMatchObject({ failingCommand: "python3 test_pager.py" });
    // A shell line that writes a file is a mutation too.
    tracker.record(shell("sed -i 's/a/b/' pager.py", 0));
    expect(tracker.evidence()).toBeUndefined();
  });

  it("a later failing rerun of the same test voids an earlier green", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("npm test", 1));
    tracker.record(edit());
    tracker.record(shell("npm test", 0));
    tracker.record(shell("npm run test", 1));
    expect(tracker.evidence()).toBeUndefined();
  });

  it("a failure AFTER the first edit is not a reproducer (the agent may have caused it)", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(edit());
    tracker.record(shell("npm test", 1));
    tracker.record(edit());
    tracker.record(shell("npm test", 0));
    expect(tracker.hasReproducer()).toBe(false);
    expect(tracker.evidence()).toBeUndefined();
  });

  it("accepts an equivalent invocation, or the whole suite of a runner whose targets filter its discovery", () => {
    // Same directory, same runner: `python3 -m pytest … 2>&1` and `pytest …` are one run.
    const equivalent = createRedGreenEvidenceTracker();
    equivalent.record(shell("cd /repo && python3 -m pytest tests/test_range.py 2>&1", 1));
    equivalent.record(edit("range.py"));
    equivalent.record(shell("cd /repo && pytest tests/test_range.py", 0));
    expect(equivalent.evidence()).toBeDefined();

    const wholeSuite = createRedGreenEvidenceTracker();
    wholeSuite.record(shell("npx jest src/range.test.js", 1));
    wholeSuite.record(edit("range.js"));
    wholeSuite.record(shell("npx jest", 0));
    expect(wholeSuite.evidence()).toBeDefined();

    // Stricter by design (round 2): a bare pytest need not collect what a named target collects
    // (`testpaths`, `python_files`), so it covers no targeted pytest run.
    const barePytest = createRedGreenEvidenceTracker();
    barePytest.record(shell("pytest tests/test_range.py::test_edge", 1));
    barePytest.record(edit("range.py"));
    barePytest.record(shell("pytest", 0));
    expect(barePytest.evidence()).toBeUndefined();

    // A narrower or different test passing says nothing about the reproducer.
    const narrower = createRedGreenEvidenceTracker();
    narrower.record(shell("pytest", 1));
    narrower.record(edit("range.py"));
    narrower.record(shell("pytest tests/test_other.py", 0));
    expect(narrower.evidence()).toBeUndefined();

    const flagged = createRedGreenEvidenceTracker();
    flagged.record(shell("pytest -k edge tests/test_range.py", 1));
    flagged.record(edit("range.py"));
    flagged.record(shell("pytest", 0));
    expect(flagged.evidence()).toBeUndefined();
  });

  it("never lets a NARROWER passing run cover a broader failing one", () => {
    for (const [failing, passing] of [
      ["pytest tests/a.py tests/b.py", "pytest tests/a.py"],
      ["go test ./pkg/a ./pkg/b", "go test ./pkg/a"],
      ["node --test a.test.js b.test.js", "node --test a.test.js"],
      ["npx vitest run src/a.test.ts src/b.test.ts", "npx vitest run src/a.test.ts"],
      // A bare `go test` is the current package only, not the targets it was given.
      ["go test ./pkg/a", "go test"],
      // With a flag present a positional token may be its value: `-k b -m a` is another selection.
      ["pytest -k a -m b", "pytest -k b -m a"],
      // Stricter by design (round 2): a `test` script may pin its own targets (`jest src/`).
      ["npm test -- calc.test.js", "npm test"],
    ]) {
      const tracker = createRedGreenEvidenceTracker();
      tracker.record(shell(failing!, 1));
      tracker.record(edit());
      tracker.record(shell(passing!, 0));
      expect(tracker.evidence(), `${failing} → ${passing}`).toBeUndefined();
    }
    // A superset of the failing targets, or the bare run of a filtering runner, does cover it.
    for (const [failing, passing] of [
      ["pytest tests/a.py", "pytest tests/b.py tests/a.py"],
      ["npx vitest run src/a.test.ts", "vitest run"],
      ["go test -v -race", "go test -race -v"],
      ["pytest tests/x.py -v -x", "pytest tests/x.py -x -v"],
      ["pytest --maxfail=1 tests/x.py", "pytest tests/x.py --maxfail=1"],
    ]) {
      const tracker = createRedGreenEvidenceTracker();
      tracker.record(shell(failing!, 1));
      tracker.record(edit());
      tracker.record(shell(passing!, 0));
      expect(tracker.evidence(), `${failing} → ${passing}`).toBeDefined();
    }
  });

  it("keeps the working directory as part of the run: a `cd` or `cwd` elsewhere is another suite", () => {
    const monorepo = createRedGreenEvidenceTracker();
    monorepo.record(shell("cd packages/a && npm test", 1));
    monorepo.record(edit("packages/a/src/calc.js"));
    monorepo.record(shell("npm test", 0));
    expect(monorepo.evidence()).toBeUndefined();
    monorepo.record(shell("cd packages/a && npm test", 0));
    expect(monorepo.evidence()).toMatchObject({ failingCommand: "cd packages/a && npm test" });

    const cwdArgument = createRedGreenEvidenceTracker();
    cwdArgument.record({ ...shell("npm test", 1), arguments: { command: "npm test", cwd: "packages/a" } });
    cwdArgument.record(edit("packages/a/src/calc.js"));
    cwdArgument.record(shell("npm test", 0));
    expect(cwdArgument.evidence()).toBeUndefined();
    // …and the `cwd` argument and a `cd` into the same directory are the same run.
    cwdArgument.record(shell("cd ./packages/a/ && npm test", 0));
    expect(cwdArgument.evidence()).toBeDefined();

    // With the workspace root known, `cd <root>` is the root.
    const rooted = createRedGreenEvidenceTracker({ workspaceRoot: "/work/repo" });
    rooted.record(shell("cd /work/repo && npm test", 1));
    rooted.record(edit());
    rooted.record(shell("npm test", 0));
    expect(rooted.evidence()).toBeDefined();

    const windows = createRedGreenEvidenceTracker({ workspaceRoot: "C:\\work\\repo" });
    windows.record({ ...shell("npm test", 1), arguments: { command: "npm test", cwd: "C:\\work\\repo\\packages\\a" } });
    windows.record(edit("packages/a/src/calc.js"));
    windows.record(shell("cd 'C:\\work\\repo\\packages\\a' && npm test", 0));
    expect(windows.evidence()).toBeDefined();

    const posix = createRedGreenEvidenceTracker({ workspaceRoot: "/srv/app" });
    posix.record(shell("cd /srv/App && npm test", 1));
    posix.record(edit());
    posix.record(shell("cd /srv/app && npm test", 0));
    expect(posix.evidence()).toBeUndefined();
  });

  it("reads a bare `test` word as a test run only when it is the segment's own command", () => {
    for (const [failing, passing] of [
      ["ls test", "ls test"],
      ["grep -r test src", "grep -r test src"],
      ["cd test && node x.js", "cd test && node x.js"],
      ["test", "test"],
    ]) {
      const tracker = createRedGreenEvidenceTracker();
      tracker.record(shell(failing!, 1));
      tracker.record(shell("mkdir -p test", 0));
      tracker.record(shell(passing!, 0));
      expect(tracker.hasReproducer(), failing).toBe(false);
      expect(tracker.evidence(), failing).toBeUndefined();
    }
    for (const script of ["./test", "bin/test", "./bin/test"]) {
      const tracker = createRedGreenEvidenceTracker();
      tracker.record(shell(script, 1));
      tracker.record(edit());
      tracker.record(shell(script, 0));
      expect(tracker.evidence(), script).toMatchObject({ failingCommand: script });
    }
  });

  it("counts a chained run only when every piece is a test run or a `cd`", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("node calc.test.js", 1));
    tracker.record(edit());
    tracker.record(shell("node calc.test.js && node util.test.js", 0));
    expect(tracker.evidence()).toMatchObject({ failingCommand: "node calc.test.js", passingCommand: "node calc.test.js && node util.test.js" });

    // Stricter by design (round 2): any other piece makes the run inconclusive, even a reader.
    const chained = createRedGreenEvidenceTracker();
    chained.record(shell("node calc.test.js", 1));
    chained.record(edit());
    expect(chained.record(shell("node calc.test.js && printf '\\n--- diff ---\\n' && git diff HEAD", 0))).toBe("inconclusive");
    expect(chained.evidence()).toBeUndefined();
  });

  it("never reads a green from a command whose exit status can mask a failure", () => {
    for (const masked of ["npm test | tail -20", "npm test; echo done", "npm test || true", "npm test &"]) {
      const tracker = createRedGreenEvidenceTracker();
      tracker.record(shell("npm test", 1));
      tracker.record(edit());
      tracker.record(shell(masked, 0));
      expect(tracker.evidence(), masked).toBeUndefined();
    }
  });

  it("does not treat a missing command, a timeout, a denied call or the `test` builtin as red", () => {
    const notRed: RedGreenToolResult[] = [
      shell("npm test", 127),
      shell("pytest", 1, { timedOut: true }),
      { name: "shell", ok: false, detail: "npm test" },
      shell("test -f calc.js", 1),
      { name: "grep", ok: true, detail: "test" },
    ];
    for (const result of notRed) {
      const tracker = createRedGreenEvidenceTracker();
      tracker.record(result);
      expect(tracker.hasReproducer(), JSON.stringify(result)).toBe(false);
    }
  });

  it("recognises a dedicated test tool by its own outcome", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record({ name: "run_tests", ok: false, content: null });
    tracker.record(edit());
    tracker.record({ name: "run_tests", ok: true, content: { passed: 3 } });
    expect(tracker.evidence()).toMatchObject({ failingCommand: "run_tests", passingCommand: "run_tests" });
  });
});

describe("shellCommandMutates", () => {
  it("flags plain file writers and leaves inspection alone", () => {
    for (const writer of [
      "sed -i '' 's/a - b/a + b/' calc.js",
      "perl -pi -e 's/x/y/' a.py",
      "echo x > calc.js",
      "cat >> notes.txt <<'EOF'\nhello\nEOF",
      "npm test | tee out.log",
      "git checkout -- calc.js",
      "rm -f calc.js",
      "python3 - <<'PY'\nopen('pager.py', 'w').write('x')\nPY",
      "node -e \"require('fs').writeFileSync('a.js', '')\"",
    ]) {
      expect(shellCommandMutates(writer), writer).toBe(true);
    }
    for (const reader of [
      "git diff HEAD -- calc.js",
      "npm test 2>&1",
      "npm test >/dev/null 2>&1",
      "sed -n '1,20p' calc.js",
      "python3 - <<'PY'\nassert f(3) > 2\nPY",
      "node -e \"console.log([1].map((x) => x > 0))\"",
    ]) {
      expect(shellCommandMutates(reader), reader).toBe(false);
    }
  });
});

describe("formatRedGreenCompletionReceipt", () => {
  it("names the reproducer once when it is the same command, and redacts model-written commands", () => {
    expect(formatRedGreenCompletionReceipt({ kind: "red-green", failingCommand: "npm test", passingCommand: "npm test" }))
      .toBe("Completion audit satisfied by red→green evidence: `npm test` failed before the first edit and passes after the last; the completion gates and the critic were skipped, and the skeptic reviewed the diff once and accepted it, with no repair round.");
    const receipt = formatRedGreenCompletionReceipt({
      kind: "red-green",
      failingCommand: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789 pytest tests/test_x.py",
      passingCommand: "pytest",
    });
    expect(receipt).toContain("and `pytest` passes after the last");
    expect(receipt).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz0123456789");
  });
});

describe("red→green precision (round 3)", () => {
  it("a pass of the reproducer before any edit cancels it: a flaky red witnesses nothing", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("npm test", 1));
    tracker.record(shell("npm test", 0));
    expect(tracker.hasReproducer()).toBe(false);
    tracker.record(edit());
    tracker.record(shell("npm test", 0));
    expect(tracker.evidence()).toBeUndefined();
    expect(tracker.reproducer()).toBeUndefined();
  });

  it("a pass of ANOTHER test before the edit leaves the reproducer alone", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("pytest tests/test_a.py", 1));
    tracker.record(shell("pytest tests/test_b.py", 0));
    tracker.record(edit("calc.py"));
    tracker.record(shell("pytest tests/test_a.py", 0));
    expect(tracker.evidence()).toEqual({ kind: "red-green", failingCommand: "pytest tests/test_a.py", passingCommand: "pytest tests/test_a.py" });
  });

  it("a later failing run of the same runner voids the green, whatever it targets", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("pytest tests/test_a.py::test_edge", 1));
    tracker.record(edit("calc.py"));
    tracker.record(shell("pytest tests/test_a.py::test_edge", 0));
    expect(tracker.evidence()).toBeDefined();
    // The full suite fails after the targeted green: the explicit-mode suite does not "cover" the
    // node id, but it is the newer fact about the same runner.
    tracker.record(shell("pytest", 1));
    expect(tracker.evidence()).toBeUndefined();
    tracker.record(shell("pytest tests/test_a.py::test_edge", 0));
    expect(tracker.evidence()).toBeDefined();
    // Another runner failing says nothing about this reproducer.
    tracker.record(shell("go test ./...", 1));
    expect(tracker.evidence()).toBeDefined();
  });

  it("`-v` is --version, not --verbose, for jest, vitest and node", () => {
    for (const [red, green] of [
      ["jest", "jest -v"],
      ["npx vitest run", "npx vitest run -v"],
      ["node --test", "node --test -v"],
      ["node calc.test.js", "node -v calc.test.js"],
    ] as const) {
      const tracker = createRedGreenEvidenceTracker();
      tracker.record(shell(red, 1));
      tracker.record(edit());
      expect(tracker.record(shell(green, 0)), green).not.toBe("passed");
      expect(tracker.evidence(), green).toBeUndefined();
    }
    // pytest's -v is still output-only.
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("pytest tests/test_a.py", 1));
    tracker.record(edit("calc.py"));
    tracker.record(shell("pytest -v tests/test_a.py", 0));
    expect(tracker.evidence()).toBeDefined();
  });

  it("a runner that never started is no red", () => {
    for (const [command, stderr] of [
      ["python3 -m pytest tests/test_a.py", "/usr/bin/python3: No module named pytest"],
      ["npm test", "npm error Missing script: \"test\""],
      ["npx jest", "Error: Cannot find module '/repo/node_modules/jest/bin/jest.js'"],
    ] as const) {
      const tracker = createRedGreenEvidenceTracker();
      expect(tracker.record(shell(command, 1, { stderr })), command).toBe("inconclusive");
      expect(tracker.hasReproducer(), command).toBe(false);
    }
    // A test that fails on a missing module OF THE CODE is still a genuine red.
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("pytest tests/test_a.py", 1, { stdout: "E   ModuleNotFoundError: No module named 'calc'" }));
    expect(tracker.hasReproducer()).toBe(true);
  });

  it("quoted flags are flags: a quoted `-k` never becomes a target", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("pytest tests/test_a.py -k edge", 1));
    tracker.record(edit("calc.py"));
    // `'-k' 'other'` is the flag -k with another value, not two targets the green ran more of.
    tracker.record(shell("pytest tests/test_a.py '-k' 'other'", 0));
    expect(tracker.evidence()).toBeUndefined();
    tracker.record(shell("pytest tests/test_a.py '-k' 'edge'", 0));
    expect(tracker.evidence()).toBeDefined();
  });

  it("records the reproducer for the skeptic even after red→green is withdrawn, with the reason", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("./test", 1));
    tracker.record(edit("calc.js"));
    tracker.record(edit("calc.test.js"));
    tracker.record(shell("./test", 0));
    expect(tracker.evidence()).toBeUndefined();
    expect(tracker.reproducer()).toEqual({
      failingCommand: "./test",
      passingCommand: "./test",
      withdrawn: "the turn edited a test, snapshot or fixture file (calc.test.js)",
    });
    expect(tracker.touchedPaths()).toEqual(["calc.js", "calc.test.js"]);
  });
});
