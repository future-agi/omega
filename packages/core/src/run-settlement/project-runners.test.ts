import { describe, expect, it } from "vitest";
import { discoverProjectRunners, isProjectTest, readRunnerReport } from "./index.js";

describe("project test discovery", () => {
  it("keeps application commands out of the test inventory", () => {
    expect(["commands/test.py", "src/contest.py", "tools/test.js", "tests/conftest.py"].filter(isProjectTest)).toEqual([]);
    const paths = ["tests/a.py", "lib/test/foo.js", "test_a.py", "a_test.py", "lib/a.test.ts", "a.spec.js"];
    expect(paths.filter(isProjectTest)).toEqual(paths);
    expect(discoverProjectRunners(["commands/test.py"], () => true)).toEqual([]);
  });

  it.each([
    ["poetry.lock", "poetry"], ["uv.lock", "uv"], ["environment.yml", "conda"],
    ["pyproject.toml", "python3"], ["setup.cfg", "venv/bin/python"],
  ])("selects the interpreter for %s", (file, command) => {
    const files = ["test_api.py", file];
    expect(discoverProjectRunners(files, found => found === command)[0]?.command).toBe(command);
    expect(discoverProjectRunners(files, () => true)[0]?.command).toBe(".venv/bin/python");
  });

  it("finds each suite in a mixed project", () => {
    const runners = discoverProjectRunners(["a.test.js", "go.mod", "client_test.go", "Cargo.toml"], () => false);
    expect(runners.map(r => r.command)).toEqual(["node", "go", "cargo"]);
  });

  it("requires complete, distinct runner results", () => {
    const report = (errors: string[], failed: string[]) => "OMEGA_RESULTS " + JSON.stringify({ passed: ["x"], failed, errors });
    expect(readRunnerReport("pytest", report([], ["y"]), 1, ".")).toMatchObject({ testsExecuted: 2, inconclusive: false, failed: ["y"] });
    expect(readRunnerReport("pytest", report(["setup"], ["y"]), 1, ".").inconclusive).toBe(true);
    expect(readRunnerReport("pytest", report([], ["x"]), 1, ".").inconclusive).toBe(true);
    expect(readRunnerReport("pytest", "SyntaxError", 2, ".")).toMatchObject({ testsExecuted: 0, inconclusive: true });
    expect(readRunnerReport("go", '{"Action":"fail","Package":"a","Test":"TestX"}', 1, ".").failed).toEqual(["a::TestX"]);
    expect(readRunnerReport("cargo", "test a::b ... ok\ntest result: ok.", 0, ".").passed).toEqual(["a::b"]);
    expect(readRunnerReport("jest", JSON.stringify({ testResults: [
      { name: "/work/foo.test.js", assertionResults: [{ status: "passed", fullName: "default" }, { status: "pending" }] },
    ] }), 0, "/work").passed).toEqual(["foo.test.js::default"]);
  });
});

it("runs the Node test file itself and rejects module startup failures", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "runner-"));
  const [runner] = discoverProjectRunners(["value.test.js"], () => false);
  async function run(source: string) {
    await writeFile(join(root, "value.test.js"), source);
    const result = spawnSync(process.execPath, runner!.args, { cwd: root, encoding: "utf8", timeout: 5_000 });
    return readRunnerReport("node", result.stdout, result.status ?? -1, root);
  }
  try {
    const sample = "require('node:test')('value', () => require('node:assert').ok(false))";
    expect(await run(sample)).toMatchObject({ failed: ["value.test.js::value"], testsExecuted: 1, inconclusive: false });
    expect(await run(sample.replace("false", "true"))).toMatchObject({ passed: ["value.test.js::value"], testsExecuted: 1, inconclusive: false });
    expect(await run("throw new Error('setup')")).toMatchObject({ testsExecuted: 0, inconclusive: true });
    expect(await run("")).toMatchObject({ testsExecuted: 0, inconclusive: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
