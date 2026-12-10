// Tests "Benchmark your agent": the result the page prints and what the model was shown on the way,
// each step on its own (the workspace tool, the parrot's floor, the files a run leaves), the gate's
// exit code when the agent does not beat the floor, and the CLI variation on the echo model.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { myAgent, parrot, bench } from "./bench.ts";
import { main } from "./check.ts";
import { SMOKE_REPLIES } from "./replies.ts";

const REPO = fileURLToPath(new URL("../../../../../../", import.meta.url));
const BENCH_FILE = fileURLToPath(new URL("./bench.ts", import.meta.url));
const PRELOAD = fileURLToPath(new URL("../../../../_shared/preload.ts", import.meta.url));
// The tsx loader from this checkout, so a child process in a scratch directory can run bench.ts.
const TSX = import.meta.resolve("tsx");
const HARNESS_CLI = join(REPO, "packages/agent-harness/dist/cli.js");

export const PRINTED = [
  "parrot: 3/7 passed  executed-cat answer-pong answer-json",
  "my-agent: 5/7 passed  executed-cat answer-pong answer-json read-file math-direct",
  "pass rate 71.4%, floor 42.9%",
  "95% interval 35.9% to 91.8%",
  "cost known: false",
  "failed write-file: gave_up_early (answered in 1 turn(s) with zero tool use)",
  "failed multi-step-sum: wrong_answer (sum.txt was never created)",
  "report: .omega/bench/my-agent/report.md"
];

interface Run {
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: cwd, TMPDIR: tmpdir(), NODE_NO_WARNINGS: "1", ...env }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (exit) => resolveRun({ exit, stdout, stderr }));
  });
}

test("check that it works: 5/7 above a 3/7 floor, and two failures that need a written file", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), PRINTED.map((line) => [line]));
  assert.equal(result.beatsFloor, true);
  assert.equal(requests.length, SMOKE_REPLIES.length, "the parrot calls no model");
  assert.equal(requests.length, 9, "the agent makes 9 model calls over 7 tasks");
  for (const request of requests) {
    assert.equal(request.view.model, "gpt-4o-mini");
    assert.deepEqual(request.view.tools, ["read_file"]);
    assert.equal(request.view.system.includes("Read files with read_file."), true);
  }
  // read-file: the answer the model gave came after it was shown the file the agent seeded.
  assert.deepEqual(requests[4]!.view.toolResults.map((r) => JSON.parse(r.output).contents), ["The code is MAGIC-73."]);
  // multi-step-sum: both numbers reached the model in one turn, and nothing wrote sum.txt.
  assert.deepEqual(requests[8]!.view.toolResults.map((r) => JSON.parse(r.output).contents), ["7", "35"]);
  const sum = result.mine.run.attempts.find((attempt) => attempt.taskId === "multi-step-sum")!;
  assert.deepEqual([sum.result.turns, sum.result.toolCalls, sum.result.toolsUsed], [2, 2, ["read_file"]]);
  assert.equal(sum.score.reason, "sum.txt was never created");
});

test("step 1: the agent seeds its workspace, and its tool cannot read outside it", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-howto-bench-step1-"));
  try {
    const workdir = join(root, "work");
    writeFileSync(join(root, "secret.txt"), "not for the model");
    mkdirSync(workdir);
    const fixture = {
      exchanges: [
        replyExchange(MODELS.openai, {
          id: "01",
          toolCalls: [{ id: "call_1", name: "read_file", arguments: { path: "../secret.txt" } }]
        }),
        replyExchange(MODELS.openai, { id: "02", text: "I cannot read that file." }, {
          toolResultIncludes: ["../secret.txt is outside the task workspace"]
        })
      ]
    };
    const { result, requests } = await withReplay(fixture, () =>
      myAgent({
        taskId: "peek",
        goal: "Read ../secret.txt.",
        workdir,
        seedFiles: [{ path: "notes.txt", contents: "seeded" }]
      })
    );
    assert.equal(readFileSync(join(workdir, "notes.txt"), "utf8"), "seeded", "the agent wrote the seed file");
    assert.deepEqual([result.status, result.toolCalls, result.toolFailures], ["completed", 1, 1]);
    assert.equal(requests[1]!.view.toolResults.some((r) => r.output.includes("not for the model")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("step 2: the parrot passes only the tasks whose goal already holds the expected answer", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-howto-bench-step2-"));
  try {
    const { run, failures } = await bench("parrot", parrot, root);
    const passed = run.attempts.filter((attempt) => attempt.score.pass);
    assert.deepEqual(passed.map((a) => a.taskId), ["executed-cat", "answer-pong", "answer-json"]);
    for (const attempt of passed) {
      const expected = String((attempt.score.details as { expected: string }).expected);
      assert.ok(attempt.goal.includes(expected), `${attempt.taskId}: the goal holds "${expected}"`);
    }
    assert.deepEqual(failures.categories.map((c) => [c.category, c.count]), [["gave_up_early", 4]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("step 3: a run leaves its attempts, its run record and the three report files", async (t) => {
  t.mock.method(console, "log", () => {});
  await main(async (dir) => {
    const out = join(dir, ".omega/bench/my-agent");
    for (const file of ["attempts.jsonl", "run.json", "scorecard.json", "failure-patterns.json", "report.md"]) {
      assert.ok(existsSync(join(out, file)), `${file} is written`);
    }
    assert.equal(readFileSync(join(out, "attempts.jsonl"), "utf8").trim().split("\n").length, 7);
    const { rollup } = JSON.parse(readFileSync(join(out, "scorecard.json"), "utf8")) as {
      rollup: { passRate: number; passed: number; trials: number; totalCostUsd: number | null };
    };
    assert.deepEqual([rollup.passed, rollup.trials, rollup.totalCostUsd], [5, 7, null]);
    const report = readFileSync(join(out, "report.md"), "utf8");
    assert.match(report, /^\| gave_up_early \| 1 \| 50% \|/m);
    assert.match(report, /^\| wrong_answer \| 1 \| 50% \| .* \| multi-step-sum: sum\.txt was never created \|$/m);
    assert.match(report, /^> Cost: not reported/m);
    // Each attempt had its own workspace, seeded by the agent.
    assert.equal(readFileSync(join(out, "work/read-file-t0/data.txt"), "utf8"), "The code is MAGIC-73.");
  });
});

test("step 4: run directly, the file exits 1 when the agent does not beat the floor", async () => {
  // No replay here and no network: every model call fails, so the agent passes nothing.
  const cwd = mkdtempSync(join(tmpdir(), "omega-howto-bench-gate-"));
  try {
    const gate = await run(["--import", TSX, "--import", PRELOAD, BENCH_FILE], cwd);
    assert.equal(gate.exit, 1, gate.stderr);
    assert.match(gate.stdout, /^parrot: 3\/7 passed/m);
    assert.match(gate.stdout, /^my-agent: 0\/7 passed/m);
    // A throw inside the agent becomes a failed attempt, classed as a crash.
    assert.match(gate.stdout, /^failed read-file: agent_crash \(agent threw: /m);
    assert.ok(existsSync(join(cwd, ".omega/bench/my-agent/report.md")), "the report defaults to .omega/bench");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("variation: the benchmark agent's CLI exits 0 at the floor, so the gate reads the scorecard", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "omega-howto-bench-cli-"));
  try {
    const bench = await run([HARNESS_CLI, "bench", "run", "smoke", "--model", "echo", "--out", ".omega/bench/cli"], cwd);
    assert.equal(bench.exit, 0, bench.stderr);
    assert.match(bench.stdout, /^smoke: 3\/7 passed · report at /m);
    const gate = await run(["-e", `const { rollup } = require("./.omega/bench/cli/scorecard.json");
  process.exit(rollup.passRate > 3 / 7 ? 0 : 1)`], cwd);
    assert.equal(gate.exit, 1, "echo scores exactly the parrot's 3/7");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
