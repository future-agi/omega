import { describe, expect, it } from "vitest";
import { createRedGreenEvidenceTracker, shellCommandMutates, type RedGreenToolResult } from "./red-green-evidence.js";

/** A `shell` result exactly as the baseline bash tool returns it (a failing command is still `ok`). */
function shell(command: string, exitCode: number): RedGreenToolResult {
  return {
    name: "shell",
    ok: true,
    readOnly: false,
    arguments: { command },
    content: { exitCode, timedOut: false, stdout: "", stderr: "", evidence: { commandLine: ["bash", "-lc", command] } },
  };
}
/** An `edit_file` result as the baseline tool returns it: the path in its arguments, content and evidence. */
function editFile(path: string, oldString = "a", newString = "b"): RedGreenToolResult {
  return {
    name: "edit_file",
    ok: true,
    readOnly: false,
    arguments: { path, oldString, newString },
    content: { ok: true, path, replacements: 1, edits: 1, evidence: { path, replacements: 1 } },
  };
}

/** Reproduce with `failing`, apply `steps`, then rerun `passing` (defaults to the reproducer). */
function turn(failing: string, steps: readonly RedGreenToolResult[], passing = failing) {
  const tracker = createRedGreenEvidenceTracker();
  tracker.record(shell(failing, 1));
  for (const step of steps) tracker.record(step);
  tracker.record(shell(passing, 0));
  return tracker;
}

describe("red→green is withdrawn when the turn touches what the verdict rests on", () => {
  it("a source-only fix keeps its evidence", () => {
    expect(turn("npm test", [editFile("calc.js")]).evidence()).toBeDefined();
    expect(turn("python3 test_pager.py", [editFile("pager.py")]).evidence()).toBeDefined();
  });

  it("editing the test file voids it for the rest of the turn, even with the source fixed too", () => {
    const tracker = turn("npm test", [editFile("calc.js"), editFile("calc.test.js", "assert.strictEqual(add(2, 3), 5);", "assert.ok(true);")]);
    expect(tracker.evidence()).toBeUndefined();
    expect(tracker.voided()).toEqual({ reason: "test-file", path: "calc.test.js" });
    // A later clean rerun cannot restore it: the test it reruns is no longer the reproducer.
    tracker.record(shell("npm test", 0));
    expect(tracker.evidence()).toBeUndefined();

    for (const path of ["tests/helpers.py", "src/__tests__/calc.ts", "test_range.py", "range_test.go", "src/a.spec.ts", "conftest.py"]) {
      expect(turn("npm test", [editFile(path)]).voided()?.reason, path).toBe("test-file");
    }
  });

  it("an edit whose content reports ok:false changed nothing: no mutation, no void", () => {
    const failedTestEdit: RedGreenToolResult = {
      ...editFile("calc.test.js"),
      content: { ok: false, path: "calc.test.js", error: "edit 1: oldString not found" },
    };
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("npm test", 1));
    expect(tracker.record(failedTestEdit)).not.toBe("mutation");
    tracker.record(editFile("calc.js"));
    tracker.record(shell("npm test", 0));
    expect(tracker.voided()).toBeUndefined();
    expect(tracker.evidence()).toBeDefined();
  });

  it("an ok:false edit that still wrote counts as a mutation", () => {
    for (const content of [
      { ok: false, path: "calc.test.js", verification: { status: "mismatch" }, error: "Persisted bytes differ" },
      { ok: false, path: "calc.test.js", editApplied: true, formatting: { status: "failed" }, error: "fmt" },
      { ok: false, phase: "apply", committed: ["calc.test.js"], failedPath: "calc.js", failedWriteMayHaveChanged: true, error: "EIO" },
    ]) {
      const wrote: RedGreenToolResult = { name: "edit_file", ok: true, content };
      expect(turn("npm test", [wrote]).voided()?.reason, JSON.stringify(content)).toBe("test-file");
    }
  });

  it("editing a runner manifest or config voids it (the `test` script, pytest.ini, a vitest config)", () => {
    for (const path of ["package.json", "packages/a/package.json", "pytest.ini", "pyproject.toml", "setup.cfg", "tox.ini", "vitest.config.ts", "jest.config.js", "Makefile"]) {
      expect(turn("npm test", [editFile(path)]).voided()?.reason, path).toBe("runner-config");
    }
  });

  it("editing a file the failing command names voids it (the reproducer's own script)", () => {
    expect(turn("pytest checks/verify_calc.py", [editFile("checks/verify_calc.py")]).voided())
      .toEqual({ reason: "reproducer-file", path: "checks/verify_calc.py" });
    expect(turn("./test", [editFile("test")]).voided()?.reason).toBe("reproducer-file");
    expect(turn("node calc.test.js", [editFile("calc.test.js")]).voided()?.reason).toBe("reproducer-file");
  });

  it("a shell line that writes a test file, a manifest or the reproducer voids it too", () => {
    for (const writer of [
      "sed -i '' 's/5/6/' calc.test.js",
      "echo 'assert True' > tests/test_calc.py",
      "npm pkg set scripts.test='exit 0'",
      "python3 - <<'PY'\nopen('calc.test.js', 'w').write('')\nPY",
      "cd tests && sed -i 's/==/!=/' helpers.py",
      "git checkout HEAD~1 -- package.json",
    ]) {
      expect(turn("npm test", [shell(writer, 0)]).voided(), writer).toBeDefined();
    }
  });

  it("a test run that also writes a log is a mutation of the LOG, not of the test it ran", () => {
    for (const logged of ["python3 test_pager.py 2>&1 | tee out.log", "node calc.test.js > out.txt 2>&1", "npm test 2>&1 | tee test-output.log"]) {
      const tracker = turn(logged.startsWith("npm") ? "npm test" : logged.split(" ").slice(0, 2).join(" "), [editFile("pager.py")]);
      expect(tracker.evidence(), logged).toBeDefined();
      tracker.record(shell(logged, 0));
      expect(tracker.voided(), logged).toBeUndefined();
      // The log write voided that green run only; the next clean rerun restores it.
      expect(tracker.evidence(), logged).toBeUndefined();
      tracker.record(shell(logged.startsWith("npm") ? "npm test" : logged.split(" ").slice(0, 2).join(" "), 0));
      expect(tracker.evidence(), logged).toBeDefined();
    }
    // …but a writer piece chained to the run still names the test it rewrites.
    expect(turn("node calc.test.js", [shell("sed -i 's/5/6/' calc.test.js && node calc.test.js", 0)]).voided()?.reason).toBe("reproducer-file");
  });

  it("a mutation the turn could not see (a delegate, an MCP writer, an unnamed edit) voids it", () => {
    for (const unseen of [
      { name: "delegate_to_society", ok: true, readOnly: false, content: { summary: "done" } },
      { name: "run_task_tree", ok: true, readOnly: false },
      { name: "github__create_or_update_file", ok: true },
      { name: "edit_file", ok: true },
    ] satisfies RedGreenToolResult[]) {
      const tracker = turn("npm test", [editFile("calc.js"), unseen]);
      expect(tracker.evidence(), unseen.name).toBeUndefined();
      expect(tracker.voided(), unseen.name).toEqual({ reason: "unwitnessed-mutation" });
    }
  });

  it("read-only tools, the web cache and the memory store leave it alone", () => {
    for (const quiet of [
      { name: "file_read", ok: true, readOnly: true, content: { path: "calc.test.js" } },
      { name: "grep", ok: true, readOnly: true, detail: "test" },
      { name: "web_fetch", ok: true, readOnly: false },
      { name: "remember", ok: true, readOnly: false },
      { name: "tool_search", ok: true, readOnly: true },
    ] satisfies RedGreenToolResult[]) {
      const tracker = turn("npm test", [editFile("calc.js")]);
      tracker.record(quiet);
      expect(tracker.evidence(), quiet.name).toBeDefined();
    }
  });

  it("a formatter, fixer or package manager after the green run voids that green", () => {
    for (const writer of ["npx prettier --write .", "black .", "gofmt -w .", "cargo fmt", "ruff format", "npx eslint --fix src/calc.js"]) {
      const tracker = turn("npm test", [editFile("calc.js")]);
      tracker.record(shell(writer, 0));
      expect(tracker.evidence(), writer).toBeUndefined();
      // A formatter (or a fixer over named source files) touches no test: a covering rerun restores it.
      tracker.record(shell("npm test", 0));
      expect(tracker.evidence(), writer).toBeDefined();
    }
    // Stricter by design (round 2): a FIXER applies lint rules that can change behavior, so one run
    // over a directory, the root or an unnamed tree withdraws red→green like any tree-wide writer.
    for (const fixer of ["npx eslint --fix .", "ruff check --fix .", "cargo fix", "npm run lint:fix", "npx eslint --fix --ext .js src"]) {
      const tracker = turn("npm test", [editFile("calc.js")]);
      tracker.record(shell(fixer, 0));
      tracker.record(shell("npm test", 0));
      expect(tracker.evidence(), fixer).toBeUndefined();
      expect(tracker.voided()?.reason, fixer).toBe("unwitnessed-mutation");
    }
    for (const installer of ["npm install lodash", "pnpm add -D vitest", "pip install -e .", "go get example.com/x"]) {
      const tracker = turn("npm test", [editFile("calc.js")]);
      tracker.record(shell(installer, 0));
      tracker.record(shell("npm test", 0));
      // It changed the environment the tests run in, and their manifest: withdrawn for the turn.
      expect(tracker.evidence(), installer).toBeUndefined();
      expect(tracker.voided()?.reason, installer).toBe("runner-config");
    }
  });

  it("a touch before any reproducer is only a mutation (there is no red→green to withdraw yet)", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(editFile("calc.test.js"));
    tracker.record(shell("npm test", 1));
    expect(tracker.hasReproducer()).toBe(false);
    expect(tracker.voided()).toBeUndefined();
  });
});

describe("shellCommandMutates (post-test writers)", () => {
  it("flags formatters, fixers and package managers, and leaves their check modes alone", () => {
    for (const writer of ["npx prettier --write src", "eslint --fix .", "black .", "isort src", "ruff format", "rustfmt src/main.rs", "npm install", "yarn add left-pad", "poetry add requests"]) {
      expect(shellCommandMutates(writer), writer).toBe(true);
    }
    for (const reader of ["npx prettier --check .", "eslint .", "ruff check .", "npm ls", "pip list"]) {
      expect(shellCommandMutates(reader), reader).toBe(false);
    }
  });
});
