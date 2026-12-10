import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSwarmBoard } from "./swarm-board.js";
import { runAttempts, type AttemptFactory } from "./run-attempts.js";

const board = (graderPaths: readonly string[] = ["/srv/grader"]) =>
  createSwarmBoard(1, graderPaths, () => 0, () => "running").view(0);
const post = (text: string, graderPaths?: readonly string[]) => board(graderPaths).post("partial_result", text);

describe("swarm board grader filter", () => {
  it.each([
    ["bold markup", "see **/tests/test_outputs.py**"],
    ["italic underscore markup", "see _/tests/test_outputs.py_"],
    ["italic asterisk markup", "see */solution/solve.sh*"],
    ["heading markup", "#/tests/test_outputs.py"],
    ["strikethrough markup", "see ~~/tests/test_outputs.py~~"],
    ["a bare grader root in markup", "look in _/tests_"],
    ["a configured root in bold markup", "read **/srv/grader/check.py**"],
    ["a configured root in italic markup", "read _/srv/grader_"],
    ["an attached option prefix", "pytest -I/tests/test_outputs.py"],
    ["an at-sign prefix", "load @/tests/test_outputs.py"],
    ["an at-sign prefix on a configured root", "load @/srv/grader/check.py"],
    ["a zero-width space inside the root", "see /te\u200Bsts/test_outputs.py"],
    ["a zero-width joiner after the slash", "see /\u200Dtests/test_outputs.py"],
    ["a word joiner inside a configured root", "see /srv/gra\u2060der/check.py"],
    ["a division slash", "see \u2215tests\u2215test_outputs.py"],
    ["a fraction slash", "see \u2044solution\u2044solve.sh"],
    ["a big solidus", "see \u29F8tests/test_outputs.py"],
    ["a percent-encoded division slash", "see %E2%88%95tests%E2%88%95test_outputs.py"]
  ])("refuses a grader path hidden by %s", (_, text) => {
    expect(post(text)).toBe(false);
  });

  it.each([
    ["fullwidth slashes", "see \uFF0Ftests\uFF0Ftest_outputs.py"],
    ["percent-encoded slashes", "see %2Ftests%2Ftest_outputs.py"],
    ["backslashes", "see \\tests\\test_outputs.py"],
    ["a file URL", "open file:///tests/test_outputs.py"],
    ["a doubled leading slash", "see //tests/test_outputs.py"],
    ["dot segments", "see /x/../tests/test_outputs.py"],
    ["JSON-escaped slashes", "{\"path\":\"\\/tests\\/test_outputs.py\"}"],
    ["a byte order mark before the root", "see \uFEFF/solution/solve.sh"],
    ["a configured root", "see /srv/grader/check.py"]
  ])("keeps refusing a grader path written with %s", (_, text) => {
    expect(post(text)).toBe(false);
  });

  it.each([
    "edit src/tests_helper.ts before the build",
    "the /testsuite folder holds fixtures",
    "run pytest on /project/tests/unit.py",
    "run pytest on project/tests/unit.py",
    "the ./tests folder in the copy has unit tests",
    "the solution needs a retry around the flaky network call",
    "see **src/tests/unit.py** for the fixture",
    "the /srv/graders-cache directory is a mirror",
    "pass -Isrc/include to the compiler",
    "email me@example.com about the tests",
    "plain prose: tests pass after the fix; the solution compiles."
  ])("accepts an ordinary post: %s", (text) => {
    expect(post(text)).toBe(true);
  });
});

describe("swarm board configured grader roots", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });
  const workspace = () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-board-"));
    dirs.push(dir);
    writeFileSync(join(dir, "draft"), "original");
    return dir;
  };

  it("refuses a markup-wrapped reference to a root passed through runAttempts graderPaths", async () => {
    const custom = join(workspace(), "private-checks");
    const accepted: boolean[] = [];
    const factory: AttemptFactory = ({ swarm, index, signal }) => ({ async runTask(input) {
      if (swarm && index === 0) {
        accepted.push(swarm.post("partial_result", `read **${custom}/check.py**`));
        accepted.push(swarm.post("partial_result", `load @${custom}/check.py`));
        accepted.push(swarm.post("partial_result", "the build passes"));
      }
      return { taskId: input.taskId, status: signal.aborted ? "canceled" : "completed", output: `copy ${index}`,
        turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 };
    } });
    await runAttempts(factory, { taskId: "draft", goal: "Revise the draft", workdir: workspace() }, {
      attempts: 2, budgetUsd: 1, budgetMs: 4000, graderPaths: [custom], swarm: true,
      critic: async () => ({ pass: false, failures: ["incomplete"] }),
      priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } });
    expect(accepted).toEqual([false, false, true]);
  });
});
