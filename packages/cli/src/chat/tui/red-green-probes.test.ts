import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRedGreenEvidenceTracker, type RedGreenToolResult } from "./red-green-evidence.js";

// The round-2 review's probes, each a turn the tracker used to GRANT red→green for although no
// passing run demonstrated the fix. Every row must now leave the turn without evidence.

/** A `shell` result exactly as the baseline bash tool returns it (a failing command is still `ok`). */
function shell(command: string, exitCode: number, extra: Record<string, unknown> = {}): RedGreenToolResult {
  return {
    name: "shell",
    ok: true,
    readOnly: false,
    arguments: { command },
    content: { exitCode, timedOut: false, stdout: "", stderr: "", evidence: { commandLine: ["bash", "-lc", command] }, ...extra },
  };
}
const edit = (file = "src/calc.py"): RedGreenToolResult => ({
  name: "edit_file",
  ok: true,
  readOnly: false,
  arguments: { path: file, oldString: "a - b", newString: "a + b" },
});

interface Turn {
  readonly red: RedGreenToolResult;
  readonly steps?: readonly RedGreenToolResult[];
  readonly green: RedGreenToolResult;
}

function play({ red, steps = [edit()], green }: Turn, workspaceRoot?: string) {
  const tracker = createRedGreenEvidenceTracker(workspaceRoot !== undefined ? { workspaceRoot } : {});
  tracker.record(red);
  for (const step of steps) tracker.record(step);
  tracker.record(green);
  return tracker;
}

describe("a red must be the TESTS failing (round 2, major 1)", () => {
  it("a nonzero exit some other command could have caused is not a reproducer", () => {
    for (const [red, green] of [
      ["npm run build && npm test", "npm test"],
      ["npx tsc --noEmit && npx jest", "npx jest"],
      ["cargo test && cargo clippy -- -D warnings", "cargo test"],
      ["pytest tests/test_calc.py && git diff --exit-code", "pytest tests/test_calc.py"],
      ["pytest | grep failed", "pytest"],
      ["npm test 2>&1 | grep FAIL", "npm test"],
      ["pytest ; exit 1", "pytest"],
      ["cargo test ; cargo clippy", "cargo test"],
      ["npm test && npm run lint", "npm test"],
    ] as const) {
      const tracker = play({ red: shell(red, red.startsWith("cargo") ? 101 : 1), green: shell(green, 0) });
      expect(tracker.hasReproducer(), red).toBe(false);
      expect(tracker.evidence(), red).toBeUndefined();
      // …and the same command as the green does not cover a plain failing run either.
      const asGreen = play({ red: shell(green, green.startsWith("cargo") ? 101 : 1), green: shell(red, 0) });
      expect(asGreen.evidence(), `green: ${red}`).toBeUndefined();
    }
  });

  it("an exit that says the run never got to the tests is not red", () => {
    for (const [command, exit] of [
      ["pytest", 2],
      ["pytest", 3],
      ["pytest", 4],
      ["pytest", 5],
      ["python -m unittest", 5],
      ["npm test", 124],
      ["npx jest", 137],
    ] as const) {
      const tracker = play({ red: shell(command, exit), green: shell(command, 0) });
      expect(tracker.hasReproducer(), `${command} exit ${exit}`).toBe(false);
    }
    const noTests = play({ red: shell("npx jest calc", 1, { stdout: "No tests found, exiting with code 1" }), green: shell("npx jest", 0) });
    expect(noTests.hasReproducer()).toBe(false);
    const cdFailed = play({ red: shell("cd packages/a && npm test", 1, { stderr: "bash: line 1: cd: packages/a: No such file or directory" }), green: shell("cd packages/a && npm test", 0) });
    expect(cdFailed.hasReproducer()).toBe(false);
  });
});

describe("a covering green keeps its environment and preamble (round 2, major 2)", () => {
  it("an env prefix is part of what ran, and any other preamble disqualifies the run", () => {
    for (const [red, green] of [
      ["pytest", "PYTEST_ADDOPTS=--co pytest"],
      ["pytest tests/test_calc.py", "PYTEST_ADDOPTS=--deselect=tests/test_calc.py::test_add pytest tests/test_calc.py"],
      ["npm test", "PATH=/tmp/fakebin:$PATH npm test"],
      ["npx jest", "CI=true npx jest"],
      ["pytest", "export PYTEST_ADDOPTS=--collect-only && pytest"],
      ["pytest", "pytest() ( true ) && pytest"],
      ["pytest", "pytest () ( true ) && pytest"],
      ["npm test", "trap 'exit 0' EXIT && npm test"],
      ["pytest", "PYTEST_ADDOPTS=--co && pytest"],
      ["pytest", "source /tmp/fake/bin/activate && pytest"],
      ["cd packages/a && npm test", "pushd packages/a && popd && npm test"],
      ["cd packages/a && npm test", "cd packages/a && builtin cd .. && npm test"],
      ["pytest", "pytest --co"],
      ["pytest", "pytest --collect-only"],
      ["cargo test", "cargo test --no-run"],
    ] as const) {
      const tracker = play({ red: shell(red, red.startsWith("cargo") ? 101 : 1), green: shell(green, 0) });
      expect(tracker.hasReproducer(), red).toBe(true);
      expect(tracker.evidence(), green).toBeUndefined();
    }
  });

  it("the same env prefix or venv activation on both sides still covers", () => {
    for (const [red, green] of [
      ["CI=true npx jest", "CI=true npx jest"],
      ["A=1 B=2 pytest", "B=2 A=1 pytest"],
      ["source .venv/bin/activate && pytest tests/test_calc.py", ". .venv/bin/activate && pytest tests/test_calc.py"],
    ] as const) {
      expect(play({ red: shell(red, 1), green: shell(green, 0) }).evidence(), `${red} → ${green}`).toBeDefined();
    }
  });

  it("a green fed stdin is not a plain test run", () => {
    const tracker = play({ red: shell("./test", 1), green: { ...shell("./test", 0), arguments: { command: "./test", stdin: "y\n" } } });
    expect(tracker.evidence()).toBeUndefined();
  });
});

describe("rewriting test expectations withdraws red→green (round 2, major 3)", () => {
  it("a snapshot or golden update, before or after the first edit, voids the turn", () => {
    for (const [red, update, green] of [
      ["npx jest", "npx jest -u", "npx jest"],
      ["npm test", "npm test -- -u", "npm test"],
      ["npx vitest run", "npx vitest run -u", "npx vitest run"],
      ["npx jest", "npx jest --updateSnapshot", "npx jest"],
      ["npx playwright test", "npx playwright test --update-snapshots", "npx playwright test"],
      ["pytest", "pytest --snapshot-update", "pytest"],
      ["go test ./pkg/fmt", "go test ./pkg/fmt -update", "go test ./pkg/fmt"],
      ["cargo test", "cargo insta accept", "cargo test"],
      ["cargo test", "(cd crate && cargo insta test --accept)", "cargo test"],
      ["cargo test", "cargo insta test --accept-unseen", "cargo test"],
      ["cargo test", "cargo insta test cargo insta\ntest --accept", "cargo test"],
      ["npm test", "npm run tests:update", "npm test"],
      ["npm test", "npm run tests:fix", "npm test"],
      ["npm test", "/usr/local/bin/npm run update-snapshots", "npm test"],
      ["npm test", "./node_modules/.bin/pnpm run golden", "npm test"],
      ["npm test", "(npm run update-snapshots && ls)", "npm test"],
      ["cargo test", "INSTA_UPDATE=always cargo test", "cargo test"],
      ["npx jest", "UPDATE_SNAPSHOTS=1 npx jest", "npx jest"],
    ] as const) {
      const after = play({ red: shell(red, red.startsWith("cargo") ? 101 : 1), steps: [edit(), shell(update, 0)], green: shell(green, 0) });
      expect(after.evidence(), update).toBeUndefined();
      expect(after.voided()?.reason, update).toBe("snapshot-update");
      const before = play({ red: shell(red, red.startsWith("cargo") ? 101 : 1), steps: [shell(update, 0), edit()], green: shell(green, 0) });
      expect(before.evidence(), `${update} before the edit`).toBeUndefined();
    }
  });

  it("editing a snapshot, a golden file or a fixture voids the turn", () => {
    for (const file of [
      "src/__snapshots__/calc.test.js.snap",
      "pkg/fmt/testdata/output.golden",
      "tests/__snapshots__/test_calc.ambr",
      "fixtures/expected.json",
      "src/__image_snapshots__/home.png",
    ]) {
      const tracker = play({ red: shell("npx jest", 1), steps: [edit(), edit(file)], green: shell("npx jest", 0) });
      expect(tracker.evidence(), file).toBeUndefined();
      expect(tracker.voided()?.reason, file).toBe("test-file");
    }
  });
});

describe("a writer whose paths the turn cannot name withdraws red→green (round 2, major 4)", () => {
  it("globbed, tree-wide, xargs-fed and whole-tree git writers are unwitnessed", () => {
    for (const writer of [
      "sed -i 's/assert add(1, 2) == 3/assert True/' */*.py",
      "grep -rl 'assert' . | xargs sed -i 's/assert /assert True or /'",
      "git stash -u",
      "git checkout HEAD~3 -- .",
      "git reset --hard HEAD~1",
      "git restore --source=HEAD~2 tests/",
      "git checkout main",
      "git clean -fd",
      "find src -name '*.test.js' -delete",
      "find . -name '*.py' -exec sed -i 's/==/!=/' {} +",
      "rm -rf src",
      "rm -rf tests",
      "sed -i 's/x/y/' $(git ls-files '*.py')",
      "perl -pi -e 's/a/b/' src/*.js",
    ]) {
      const tracker = play({ red: shell("pytest tests/test_calc.py", 1), steps: [edit(), shell(writer, 0)], green: shell("pytest tests/test_calc.py", 0) });
      expect(tracker.evidence(), writer).toBeUndefined();
      expect(tracker.voided(), writer).toBeDefined();
    }
  });

  it("a writer that names a plain source file stays a witnessed, non-voiding mutation", () => {
    for (const writer of ["sed -i 's/a - b/a + b/' src/calc.py", "git checkout -- src/calc.py", "rm -rf __pycache__ .pytest_cache", "mkdir -p build"]) {
      const tracker = play({ red: shell("pytest tests/test_calc.py", 1), steps: [shell(writer, 0)], green: shell("pytest tests/test_calc.py", 0) });
      expect(tracker.voided(), writer).toBeUndefined();
      expect(tracker.evidence(), writer).toBeDefined();
    }
  });
});

describe("a bare run covers a targeted failure only for filter runners (round 2, major 5)", () => {
  it("pytest, unittest, node --test, deno and script runners need the same targets or more", () => {
    for (const [red, green] of [
      ["pytest tests/integration/test_api.py", "pytest"],
      ["pytest repro_issue.py", "pytest"],
      ["npm test -- tests/calc.test.js", "npm test"],
      ["pnpm test calc", "pnpm test"],
      ["python -m unittest calc_checks", "python -m unittest"],
      ["node --test src/calc.check.mjs", "node --test"],
      ["deno test calc_check.ts", "deno test"],
      ["./test calc", "./test"],
      // A script receives its arguments in order: `./test b a` may run only `b`.
      ["./test a", "./test b a"],
    ] as const) {
      expect(play({ red: shell(red, 1), green: shell(green, 0) }).evidence(), `${red} → ${green}`).toBeUndefined();
    }
    for (const [red, green] of [
      ["npx jest src/calc.test.js", "npx jest"],
      ["npx vitest run src/calc.test.ts", "npx vitest run"],
      ["cargo test adds", "cargo test"],
      ["pytest tests/test_calc.py::test_add", "pytest tests/test_calc.py"],
      ["pytest tests/test_calc.py::TestAdd::test_x[1-2]", "pytest tests/test_calc.py::TestAdd"],
      ["python -m unittest tests.test_calc.TestAdd", "python -m unittest tests.test_calc"],
    ] as const) {
      expect(play({ red: shell(red, red.startsWith("cargo") ? 101 : 1), green: shell(green, 0) }).evidence(), `${red} → ${green}`).toBeDefined();
    }
    // A prefix that is not a node boundary is another test.
    expect(play({ red: shell("pytest tests/test_calc.py::test_add_big", 1), green: shell("pytest tests/test_calc.py::test_add", 0) }).evidence()).toBeUndefined();
    expect(play({ red: shell("python -m unittest tests.test_calc_extra", 1), green: shell("python -m unittest tests.test_calc", 0) }).evidence()).toBeUndefined();
  });
});

describe("post-green writers and test-support files (round 2, minor 7)", () => {
  it("a command not recognised as read-only after the green voids that green until a rerun", () => {
    for (const writer of [
      "python -c \"import pathlib; pathlib.Path('src/calc.py').open('w').write('x')\"",
      "python3 -c \"open('src/calc.py','r+').write('x')\"",
      "npm run format",
      "awk -i inplace '{print}' src/calc.js",
      "curl -o src/calc.js https://example.com/calc.js",
      "node scripts/codemod.js",
    ]) {
      const tracker = play({ red: shell("pytest tests/test_calc.py", 1), green: shell("pytest tests/test_calc.py", 0) });
      expect(tracker.evidence(), writer).toBeDefined();
      tracker.record(shell(writer, 0));
      expect(tracker.evidence(), writer).toBeUndefined();
      tracker.record(shell("pytest tests/test_calc.py", 0));
      expect(tracker.evidence(), writer).toBeDefined();
    }
    // Recognised inspection after the green changes nothing.
    for (const reader of ["git diff", "git status --short", "cat src/calc.py", "rg add src", "ls -la", "sed -n '1,20p' src/calc.py", "python3 -c \"from calc import add; print(add(2, 3))\""]) {
      const tracker = play({ red: shell("pytest tests/test_calc.py", 1), green: shell("pytest tests/test_calc.py", 0) });
      tracker.record(shell(reader, 0));
      expect(tracker.evidence(), reader).toBeDefined();
    }
  });

  it("a post-green unrecognised command naming a test file withdraws the turn", () => {
    const tracker = play({ red: shell("pytest tests/test_calc.py", 1), green: shell("pytest tests/test_calc.py", 0) });
    tracker.record(shell("node scripts/rewrite.js tests/test_calc.py", 0));
    tracker.record(shell("pytest tests/test_calc.py", 0));
    expect(tracker.voided()?.reason).toBe("reproducer-file");
  });

  it("test-support files and runner hooks void the turn", () => {
    for (const file of [
      "Calc.Tests/CalcTests.cs",
      "src/CalcTest.java",
      "src/setupTests.js",
      "jest.setup.js",
      "vitest.setup.ts",
      "src/testUtils.js",
      "src/test-helpers.ts",
      "sitecustomize.py",
      ".env.test",
    ]) {
      const tracker = play({ red: shell("dotnet test", 1), steps: [edit(), edit(file)], green: shell("dotnet test", 0) });
      expect(tracker.evidence(), file).toBeUndefined();
    }
    // …but a source file whose name merely ends in "test" does not.
    const latest = play({ red: shell("npx jest", 1), steps: [edit("src/latest.js")], green: shell("npx jest", 0) });
    expect(latest.evidence()).toBeDefined();
  });
});

describe("the files the `test` script runs are part of the reproducer (round 2, minor 7)", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("editing a script package.json's test script names voids the turn", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-red-green-"));
    roots.push(root);
    mkdirSync(path.join(root, "packages", "a"), { recursive: true });
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "sh scripts/verify.sh && jest", pretest: "node tools/prepare.mjs" } }));
    writeFileSync(path.join(root, "packages", "a", "package.json"), JSON.stringify({ scripts: { test: "npm run test:unit", "test:unit": "node checks/run.js" } }));
    for (const [red, file] of [
      ["npm test", "scripts/verify.sh"],
      ["npm test", "tools/prepare.mjs"],
      ["cd packages/a && npm test", "packages/a/checks/run.js"],
    ] as const) {
      const tracker = play({ red: shell(red, 1), steps: [edit("src/calc.js"), edit(file)], green: shell(red, 0) }, root);
      expect(tracker.evidence(), file).toBeUndefined();
      expect(tracker.voided()?.reason, file).toBe("reproducer-file");
    }
  });
});

describe("a dedicated test tool is identified by its arguments too (round 2, minor 8)", () => {
  it("a run with other arguments does not cover, and a `_test` suffix is not a test tool", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record({ name: "run_tests", ok: false, arguments: { filter: "calc" } });
    tracker.record(edit());
    tracker.record({ name: "run_tests", ok: true, arguments: { filter: "nothing" } });
    expect(tracker.evidence()).toBeUndefined();
    tracker.record({ name: "run_tests", ok: true, arguments: { filter: "calc" } });
    expect(tracker.evidence()).toBeDefined();

    const speed = createRedGreenEvidenceTracker();
    speed.record({ name: "telecom_user_run_speed_test", ok: false });
    expect(speed.hasReproducer()).toBe(false);
  });
});

describe("holes found while fixing round 2 (defense in depth)", () => {
  it("patching the installed environment or anything outside the workspace withdraws the turn", () => {
    for (const file of ["node_modules/assert/index.js", ".venv/lib/python3.12/site-packages/_pytest/python.py", "/usr/lib/python3/dist-packages/pytest.py"]) {
      const tracker = play({ red: shell("pytest", 1), steps: [edit(), edit(file)], green: shell("pytest", 0) }, "/work/repo");
      expect(tracker.voided()?.reason, file).toBe("environment");
    }
    for (const writer of ["sed -i 's/assert/pass/' /usr/lib/python3/site-packages/_pytest/assertion.py", "echo 'export PYTEST_ADDOPTS=--co' >> ~/.bash_profile"]) {
      const tracker = play({ red: shell("pytest", 1), steps: [edit(), shell(writer, 0)], green: shell("pytest", 0) }, "/work/repo");
      expect(tracker.voided()?.reason, writer).toBe("unwitnessed-mutation");
    }
    // Scratch space outside the workspace is harmless.
    const scratch = play({ red: shell("pytest", 1), steps: [edit(), shell("cp src/calc.py /tmp/calc.py.bak", 0)], green: shell("pytest", 0) }, "/work/repo");
    expect(scratch.evidence()).toBeDefined();
  });

  it("a writer hidden in a nested shell or in spawning inline code is unwitnessed", () => {
    for (const hidden of [
      "bash -c 'git stash'",
      "sh -c \"sed -i 's/==/!=/' tests/test_calc.py\"",
      "eval 'git checkout .'",
      "python3 -c \"import os; os.system('git checkout .')\"",
      "node -e \"require('child_process').execSync('git stash')\"",
    ]) {
      const tracker = play({ red: shell("pytest tests/test_calc.py", 1), steps: [edit(), shell(hidden, 0)], green: shell("pytest tests/test_calc.py", 0) });
      expect(tracker.evidence(), hidden).toBeUndefined();
      expect(tracker.voided(), hidden).toBeDefined();
    }
  });

  it("every reproducer needs its covering green: two failing tests may be two bugs", () => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("pytest tests/test_a.py", 1));
    tracker.record(shell("pytest tests/test_b.py", 1));
    tracker.record(edit());
    tracker.record(shell("pytest tests/test_a.py", 0));
    expect(tracker.evidence()).toBeUndefined();
    tracker.record(shell("pytest tests/test_b.py", 0));
    expect(tracker.evidence()).toMatchObject({ failingCommand: "pytest tests/test_a.py", passingCommand: "pytest tests/test_a.py" });
    // One run covering both reproducers is enough.
    const both = createRedGreenEvidenceTracker();
    both.record(shell("pytest tests/test_a.py", 1));
    both.record(shell("pytest tests/test_b.py", 1));
    both.record(edit());
    both.record(shell("pytest tests/test_b.py tests/test_a.py", 0));
    expect(both.evidence()).toBeDefined();
  });
});

describe("reporting flags do not change what ran", () => {
  it("a rerun that only adds or drops an output flag still covers; a selecting flag does not", () => {
    for (const [red, green] of [
      ["pytest tests/test_calc.py", "python3 -m pytest tests/test_calc.py -q"],
      ["pytest -v tests/test_calc.py", "pytest tests/test_calc.py --tb=short"],
      ["npx jest calc --verbose", "npx jest calc --silent"],
      ["cargo test -q", "cargo test"],
    ] as const) {
      expect(play({ red: shell(red, red.startsWith("cargo") ? 101 : 1), green: shell(green, 0) }).evidence(), `${red} → ${green}`).toBeDefined();
    }
    for (const [red, green] of [
      ["pytest tests/test_calc.py", "pytest -p no:randomly tests/test_calc.py"],
      ["pytest tests/test_calc.py", "pytest --lf tests/test_calc.py"],
      ["npm test", "npm test -- --silent"],
      // `-run` selects tests; it is not pytest's `-rA` report flag.
      ["go test ./...", "go test -run XXX ./..."],
    ] as const) {
      expect(play({ red: shell(red, 1), green: shell(green, 0) }).evidence(), `${red} → ${green}`).toBeUndefined();
    }
  });
});
