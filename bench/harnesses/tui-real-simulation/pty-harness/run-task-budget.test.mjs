// End-to-end PTY regression for the per-turn budget machinery in run-task.mjs.
//
// The defects under test are TIMING defects — what the runner does when the wall
// clock runs out while output is still arriving — so they are driven through a
// real PTY against a deterministic fake TUI (fake-tui-budget.mjs) rather than a
// live model. A live re-run cannot be made to reproduce a specific expiry, and
// the campaign's own evidence shows why that matters: browsecomp-26 timed out on
// one attempt and settled naturally on the next.
//
// Covered:
//   1. budget expiry AFTER a durable answer  -> terminal, graded
//   2. budget expiry with NO answer          -> unchanged: settled=false, timeout
//   3. forced finalization                   -> out-of-clock turn yields an answer
//   4. progress extension + hard ceiling     -> a working run outlives nominal,
//                                               and is still stopped

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { durableFinalAssistantAnswer } from "./exact-final-answer.mjs";
import {
  createStrictTaskToolCapControl,
  validateStrictTaskToolCapWitness,
} from "./run-task.mjs";
import { FINALIZE_PROMPT } from "./turn-budget.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(here, "run-task.mjs");
const FAKE_TUI = resolve(here, "fake-tui-budget.mjs");
const SESSION_ID = "fake-budget-session";
const ANSWER = "Exact Answer: Abdisalam Ibrahim";
const STRICT_TASK_TOOL_CAP_FIXTURE = "163";

const ptyAvailable = (() => {
  const probe = spawnSync(process.execPath, ["-e", "import('node-pty').then(m=>process.exit(m.spawn?0:1),()=>process.exit(1))"], {
    cwd: here,
    encoding: "utf8",
  });
  return probe.status === 0;
})();

function runTask(fixture, { timeoutMs, fakeEnv = {}, budgetEnv = {} }) {
  const outPath = resolve(fixture, "..", "evidence", "session.raw");
  mkdirSync(dirname(outPath), { recursive: true });
  const run = spawnSync(process.execPath, [RUNNER, "find the answer", String(timeoutMs), outPath], {
    cwd: here,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120_000,
    env: {
      ...process.env,
      OMEGA_BIN: FAKE_TUI,
      PTY_WS: fixture,
      TUI_SIM_BACKEND: "fake",
      TUI_SIM_PASTE_MODE: "type",
      TUI_SIM_SESSION_ID: SESSION_ID,
      TUI_SIM_SESSION_WORKSPACE: fixture,
      TUI_SIM_MAX_CONTINUATIONS: "0",
      FAKE_TUI_SESSION_ID: SESSION_ID,
      FAKE_TUI_SESSION_WORKSPACE: fixture,
      FAKE_TUI_ANSWER: ANSWER,
      ...budgetEnv,
      ...fakeEnv,
    },
  });
  const stdout = String(run.stdout ?? "").trim();
  const line = stdout.split("\n").filter(Boolean).pop() ?? "{}";
  let verdict;
  try {
    verdict = JSON.parse(line);
  } catch {
    assert.fail(`runner produced no JSON verdict.\nstdout:\n${stdout}\nstderr:\n${run.stderr}`);
  }
  const actionsPath = `${outPath}.actions.jsonl`;
  const actions = existsSync(actionsPath)
    ? readFileSync(actionsPath, "utf8").split("\n").filter(Boolean).map((entry) => JSON.parse(entry))
    : [];
  return { verdict, actions, run };
}

function withFixture(name, body) {
  const root = mkdtempSync(resolve(tmpdir(), `${name}-`));
  const fixture = resolve(root, "workspace");
  mkdirSync(fixture);
  try {
    return body(fixture);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("strict witness controls are fresh, private, bound, and never reuse a prior target", () => {
  withFixture("run-task-strict-witness-control", (fixture) => {
    const evidence = resolve(fixture, "..", "evidence");
    mkdirSync(evidence);
    const outPath = resolve(evidence, "session.raw");
    const first = createStrictTaskToolCapControl(outPath, fixture);
    assert.equal(lstatSync(first.rootPath).mode & 0o777, 0o700);
    assert.equal(existsSync(first.witnessPath), false);
    writeFileSync(first.witnessPath, "preserve-this-stale-target\n", { mode: 0o600, flag: "wx" });

    const second = createStrictTaskToolCapControl(outPath, fixture);
    assert.notEqual(second.rootPath, first.rootPath);
    assert.equal(readFileSync(first.witnessPath, "utf8"), "preserve-this-stale-target\n");
    assert.equal(existsSync(second.witnessPath), false);
    assert.deepEqual(validateStrictTaskToolCapWitness({
      witnessPath: second.witnessPath,
      expectedLimit: 1,
      control: second,
    }), {
      ok: false,
      reason: "strict-task-tool-cap-witness-missing",
    });

    const noncanonical = createStrictTaskToolCapControl(outPath, fixture);
    writeFileSync(noncanonical.witnessPath, `${JSON.stringify({
      protocol: "omega-strict-task-tool-cap/v1",
      limit: 1,
      admitted: 1,
      remaining: 0,
      deniedResultCount: 0,
    })}\n\n`, { mode: 0o600, flag: "wx" });
    assert.deepEqual(validateStrictTaskToolCapWitness({
      witnessPath: noncanonical.witnessPath,
      expectedLimit: 1,
      control: noncanonical,
    }), {
      ok: false,
      reason: "strict-task-tool-cap-witness-invalid",
    });

    for (const mode of [0o400, 0o700]) {
      const wrongMode = createStrictTaskToolCapControl(outPath, fixture);
      writeFileSync(wrongMode.witnessPath, `${JSON.stringify({
        protocol: "omega-strict-task-tool-cap/v1",
        limit: 1,
        admitted: 1,
        remaining: 0,
        deniedResultCount: 0,
      })}\n`, { mode: 0o600, flag: "wx" });
      chmodSync(wrongMode.witnessPath, mode);
      assert.deepEqual(validateStrictTaskToolCapWitness({
        witnessPath: wrongMode.witnessPath,
        expectedLimit: 1,
        control: wrongMode,
      }), {
        ok: false,
        reason: "strict-task-tool-cap-witness-invalid",
      });
    }

    if (process.platform !== "win32") {
      const external = resolve(evidence, "external-do-not-read.json");
      writeFileSync(external, "private sentinel that is not a witness\n", { mode: 0o600 });
      symlinkSync(external, second.witnessPath);
      assert.deepEqual(validateStrictTaskToolCapWitness({
        witnessPath: second.witnessPath,
        expectedLimit: 1,
        control: second,
      }), {
        ok: false,
        reason: "strict-task-tool-cap-witness-invalid",
      });
    }
  });
});

test("an invalid strict task-cap topology fails before the PTY child can spawn", () => {
  withFixture("run-task-strict-cap-preflight", (fixture) => {
    const outPath = resolve(fixture, "must-not-exist.raw");
    const run = spawnSync(process.execPath, [RUNNER, "find the answer", "5000", outPath], {
      cwd: here,
      encoding: "utf8",
      env: {
        ...process.env,
        OMEGA_BIN: resolve(fixture, "missing-tui-binary"),
        TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
        OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE,
        OMEGA_TOOL_REPETITION_GUARD: "enforce",
        TUI_SIM_MAX_CONTINUATIONS: "0",
        TUI_SIM_CONTINUATIONS: "1",
        TUI_SIM_TURN_FINALIZE: "0",
      },
    });
    assert.notEqual(run.status, 0);
    assert.match(String(run.stderr), /harness resubmissions cannot reset the task cap/u);
    assert.equal(existsSync(outPath), false);
  });
});

test("an active persisted schedule fails strict preflight before the PTY child can spawn", () => {
  withFixture("run-task-strict-schedule-preflight", (fixture) => {
    const outPath = resolve(fixture, "must-not-exist.raw");
    mkdirSync(resolve(fixture, ".omega"), { recursive: true });
    writeFileSync(resolve(fixture, ".omega", "scheduled-tasks.json"), JSON.stringify([{
      id: "scheduled-extra-turn",
      prompt: "must never run",
      trigger: { kind: "once", at: 1 },
      status: "pending",
      createdAt: 1,
      fireCount: 0,
    }]));
    const run = spawnSync(process.execPath, [RUNNER, "find the answer", "5000", outPath], {
      cwd: here,
      encoding: "utf8",
      env: {
        ...process.env,
        OMEGA_BIN: resolve(fixture, "missing-tui-binary"),
        PTY_WS: fixture,
        TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
        OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE,
        OMEGA_TOOL_REPETITION_GUARD: "enforce",
        TUI_SIM_MAX_CONTINUATIONS: "0",
        TUI_SIM_CONTINUATIONS: "0",
        TUI_SIM_TURN_FINALIZE: "0",
      },
    });
    assert.notEqual(run.status, 0);
    assert.match(String(run.stderr), /active persisted schedule/u);
    assert.equal(existsSync(outPath), false);
  });
});

test("a valid strict task cap submits exactly one model prompt", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("run-task-strict-cap-single-submit", (fixture) => {
    const submitLog = resolve(fixture, "strict-submits.log");
    const { verdict, actions, run } = runTask(fixture, {
      timeoutMs: 5_000,
      budgetEnv: {
        TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
        OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE,
        OMEGA_TOOL_REPETITION_GUARD: "enforce",
        TUI_SIM_MAX_CONTINUATIONS: "0",
        TUI_SIM_CONTINUATIONS: "0",
        TUI_SIM_TURN_FINALIZE: "0",
        TUI_SIM_SETUP_COMMANDS: "[]",
      },
      fakeEnv: {
        FAKE_TUI_ANSWER_AFTER_MS: "500",
        FAKE_TUI_SETTLE_ON_TURN: "1",
        FAKE_TUI_SUBMIT_LOG: submitLog,
      },
    });
    assert.equal(run.status, 0);
    assert.deepEqual(readFileSync(submitLog, "utf8").split("\n").filter(Boolean), ["find the answer"]);
    assert.equal(actions.some((entry) => entry.type === "continuation_issued"), false);
    assert.equal(actions.some((entry) => entry.type === "turn_finalize_requested"), false);
    assert.deepEqual(verdict.strictTaskToolCapWitness, {
      protocol: "omega-strict-task-tool-cap/v1",
      limit: Number(STRICT_TASK_TOOL_CAP_FIXTURE),
      admitted: 0,
      remaining: Number(STRICT_TASK_TOOL_CAP_FIXTURE),
      deniedResultCount: 0,
    });
    assert.equal(verdict.strictTaskCapRuntimeInvariant, true);
    assert.equal(Number.isSafeInteger(verdict.elapsedMs), true, "every completed provider turn must report wall time");
    assert.ok(verdict.elapsedMs >= 0);
    assert.equal(actions.some((entry) => (
      entry.type === "strict_task_tool_cap_witness_validated" && entry.ok === true
    )), true);
    const evidenceDir = resolve(fixture, "..", "evidence");
    const controlRoots = readdirSync(evidenceDir).filter((entry) => (
      entry.startsWith(".omega-strict-task-tool-cap-")
    ));
    assert.equal(controlRoots.length, 1);
    const controlRoot = resolve(evidenceDir, controlRoots[0]);
    assert.equal(lstatSync(controlRoot).mode & 0o777, 0o700);
    assert.equal(lstatSync(resolve(controlRoot, "witness.json")).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(verdict).includes(controlRoot), false);
    assert.equal(JSON.stringify(actions).includes(controlRoot), false);
  });
});

test("a strict run fails closed on every invalid tool-cap witness class", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  const cases = [
    ["missing", "strict-task-tool-cap-witness-missing"],
    ["malformed", "strict-task-tool-cap-witness-invalid"],
    ["mismatched", "strict-task-tool-cap-witness-mismatched"],
    ["over-limit", "strict-task-tool-cap-witness-over-limit"],
  ];
  for (const [mode, reason] of cases) {
    withFixture(`run-task-strict-witness-${mode}`, (fixture) => {
      const { verdict, actions, run } = runTask(fixture, {
        timeoutMs: 5_000,
        budgetEnv: {
          TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
          OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE,
          OMEGA_TOOL_REPETITION_GUARD: "enforce",
          TUI_SIM_MAX_CONTINUATIONS: "0",
          TUI_SIM_CONTINUATIONS: "0",
          TUI_SIM_TURN_FINALIZE: "0",
        },
        fakeEnv: {
          FAKE_TUI_SETTLE_ON_TURN: "1",
          FAKE_TUI_STRICT_WITNESS_MODE: mode,
        },
      });
      assert.equal(run.status, 0);
      assert.equal(verdict.ok, false);
      assert.equal(verdict.settled, false);
      assert.equal(verdict.why, "strict-task-cap-runtime-violation");
      assert.equal(verdict.runtimeViolation, reason);
      assert.equal(verdict.strictTaskToolCapWitnessViolation, reason);
      assert.equal("strictTaskToolCapWitness" in verdict, false);
      assert.equal(actions.some((entry) => (
        entry.type === "strict_task_tool_cap_witness_validated" &&
        entry.ok === false &&
        entry.reason === reason
      )), true);
    });
  }
});

test("a scheduler-store mutation invalidates a live strict-cap run", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("run-task-strict-cap-runtime", (fixture) => {
    const mutatingTui = resolve(fixture, "mutating-fake-tui.mjs");
    writeFileSync(mutatingTui, `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
await import(${JSON.stringify(pathToFileURL(FAKE_TUI).href)});
setTimeout(() => {
  const dir = resolve(process.env.FAKE_TUI_SESSION_WORKSPACE, ".omega");
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "scheduled-tasks.json"), JSON.stringify([{ status: "fired" }]));
}, 400);
`);
    chmodSync(mutatingTui, 0o755);
    const { verdict, actions, run } = runTask(fixture, {
      timeoutMs: 5_000,
      budgetEnv: {
        TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
        OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE,
        OMEGA_TOOL_REPETITION_GUARD: "enforce",
        TUI_SIM_MAX_CONTINUATIONS: "0",
        TUI_SIM_CONTINUATIONS: "0",
        TUI_SIM_TURN_FINALIZE: "0",
      },
      fakeEnv: { OMEGA_BIN: mutatingTui },
    });
    assert.equal(run.status, 0);
    assert.equal(verdict.why, "strict-task-cap-runtime-violation");
    assert.equal(verdict.settled, false);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.runtimeViolation, "scheduler-store-mutated");
    assert.equal(actions.some((entry) => entry.type === "strict_task_cap_runtime_guard_armed"), true);
  });
});

test("a scheduler mutation during child shutdown invalidates final strict publication", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("run-task-strict-cap-shutdown-mutation", (fixture) => {
    const { verdict, actions, run } = runTask(fixture, {
      timeoutMs: 5_000,
      budgetEnv: {
        TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
        OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE,
        OMEGA_TOOL_REPETITION_GUARD: "enforce",
        TUI_SIM_MAX_CONTINUATIONS: "0",
        TUI_SIM_CONTINUATIONS: "0",
        TUI_SIM_TURN_FINALIZE: "0",
      },
      fakeEnv: {
        FAKE_TUI_SETTLE_ON_TURN: "1",
        FAKE_TUI_MUTATE_SCHEDULER_ON_SHUTDOWN: "1",
      },
    });
    assert.equal(run.status, 0);
    assert.equal(verdict.why, "strict-task-cap-runtime-violation");
    assert.equal(verdict.settled, false);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.strictTaskCapRuntimeInvariant, false);
    assert.equal(verdict.runtimeViolation, "scheduler-store-mutated");
    assert.equal(actions.some((entry) => (
      entry.type === "strict_task_cap_runtime_final_check" && entry.ok === false
    )), true);
  });
});

test("budget expiry AFTER a delivered answer is terminal, not a silent drop", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("run-task-budget-delivered", (fixture) => {
    const { verdict } = runTask(fixture, {
      timeoutMs: 8_000,
      budgetEnv: {
        TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "1.25",
        TUI_SIM_TURN_BUDGET_PROGRESS_GRACE_MS: "1000",
        TUI_SIM_TURN_FINALIZE: "0",
      },
      // The agent writes its final answer at 2s and then keeps browsing forever:
      // exactly the browsecomp-26 / webvoyager-google-map-33 shape.
      fakeEnv: { FAKE_TUI_ANSWER_AFTER_MS: "2000" },
    });
    assert.equal(verdict.why, "budget-exhausted-after-answer");
    assert.equal(verdict.settled, true);
    assert.equal(verdict.answerDelivered, true);
    assert.equal(verdict.typed, true);
    assert.equal(verdict.ok, true);
  });
});

test("budget expiry with NO answer stays settled=false / timeout", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("run-task-budget-empty", (fixture) => {
    const { verdict } = runTask(fixture, {
      timeoutMs: 8_000,
      budgetEnv: {
        TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "1.25",
        TUI_SIM_TURN_BUDGET_PROGRESS_GRACE_MS: "1000",
        TUI_SIM_TURN_FINALIZE: "0",
      },
    });
    assert.equal(verdict.why, "timeout");
    assert.equal(verdict.settled, false);
    assert.equal(verdict.answerDelivered, false);
    assert.equal(verdict.ok, false);
  });
});

test("an out-of-clock turn is asked for a final answer instead of being killed", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("run-task-budget-finalize", (fixture) => {
    const { verdict, actions } = runTask(fixture, {
      timeoutMs: 12_000,
      budgetEnv: {
        TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "1.5",
        TUI_SIM_TURN_BUDGET_PROGRESS_GRACE_MS: "1000",
        TUI_SIM_TURN_FINALIZE_RESERVE_MS: "3000",
        TUI_SIM_FINALIZE_INTERRUPT_WAIT_MS: "3000",
      },
      // The fake never answers on its own; it answers on the SECOND submitted
      // prompt, i.e. only if the harness asks for one.
      fakeEnv: { FAKE_TUI_SETTLE_ON_TURN: "3" },
    });
    const window = actions.find((entry) => entry.type === "turn_finalize_window");
    const requested = actions.find((entry) => entry.type === "turn_finalize_requested");
    assert.ok(window !== undefined, "the finalize window must open before the deadline");
    assert.equal(window.needsAnswer, true);
    assert.ok(requested !== undefined, "the finalize nudge must be attempted");
    assert.equal(requested.issued, true);
    // The point of the fix: a turn that ran out of clock ends TERMINAL with a
    // delivered answer, instead of being shot with nothing to grade. Whether the
    // last millisecond is attributed to the composer settling or to the budget
    // expiring after the answer landed is immaterial — both are terminal.
    assert.equal(verdict.settled, true);
    assert.equal(
      durableFinalAssistantAnswer({ workspace: fixture, sessionId: SESSION_ID }),
      ANSWER,
      "the forced finalization must have produced a durable answer",
    );
    // The nudge is issued exactly once even though the loop keeps spinning.
    assert.equal(actions.filter((entry) => entry.type === "turn_finalize_requested").length, 1);
  });
});

test("a nudge whose echo was lost must not poison the retry's composer", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  // REGRESSION, measured on a live GAIA run (0a3cd321, 2026-08-23): the
  // finalize-interrupt "/stop" typed into a busy composer landed but its echo
  // was never confirmed (live tool-card churn), and the busy path simply broke
  // out — leaving "/stop" in the draft. The next finalize attempt typed a
  // second "/stop" onto it and Enter ran "No command /stop/stop — did you
  // mean /stop": nothing interrupted, nothing sent to the model, and the
  // finalization was lost to a timeout with answerDelivered:false. The runner
  // now purges the draft with Ctrl-U before every nudge attempt and after
  // every failed echo, so a lost echo can never concatenate into the retry.
  withFixture("run-task-budget-purge", (fixture) => {
    const submitLog = resolve(fixture, "submits.log");
    const { verdict, actions } = runTask(fixture, {
      timeoutMs: 12_000,
      budgetEnv: {
        TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "1.5",
        TUI_SIM_TURN_BUDGET_PROGRESS_GRACE_MS: "1000",
        TUI_SIM_TURN_FINALIZE_RESERVE_MS: "3000",
        TUI_SIM_FINALIZE_INTERRUPT_WAIT_MS: "3000",
        TUI_SIM_FINALIZE_ECHO_WAIT_MS: "800",
      },
      fakeEnv: {
        // The first nudge's five chars ("/stop") land with NO echo, forcing the
        // first finalize attempt to fail exactly the way the live run did.
        FAKE_TUI_MUTE_ECHO_CHARS: "5",
        FAKE_TUI_SUBMIT_LOG: submitLog,
        FAKE_TUI_SETTLE_ON_TURN: "3",
      },
    });
    const requests = actions.filter((entry) => entry.type === "turn_finalize_requested");
    assert.ok(requests.length >= 2, "the lost-echo attempt must be retried by the next finalize window");
    assert.equal(requests[0].issued, false, "the muted echo fails the first attempt");
    assert.equal(requests.at(-1).issued, true, "a clean retry lands after the purge");
    const submits = readFileSync(submitLog, "utf8").split("\n").filter(Boolean);
    assert.ok(
      !submits.some((line) => line.includes("/stop/stop")),
      `composer residue must never concatenate into a retry: ${JSON.stringify(submits)}`,
    );
    assert.ok(submits.includes("/stop"), "the interrupt itself is submitted exactly, unpolluted");
    assert.equal(submits.at(-1), FINALIZE_PROMPT, "the finalize banner is submitted as its own clean turn");
    assert.equal(
      durableFinalAssistantAnswer({ workspace: fixture, sessionId: SESSION_ID }),
      ANSWER,
      "the retried finalization still produces the durable answer",
    );
    assert.equal(verdict.settled, true);
  });
});

test("the deadline extends while work is visible, and the ceiling still stops it", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("run-task-budget-ceiling", (fixture) => {
    const started = Date.now();
    const { verdict } = runTask(fixture, {
      timeoutMs: 6_000,
      budgetEnv: {
        TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "2",
        TUI_SIM_TURN_BUDGET_PROGRESS_GRACE_MS: "3000",
        TUI_SIM_TURN_FINALIZE: "0",
      },
    });
    const elapsedMs = Date.now() - started;
    assert.equal(verdict.why, "timeout");
    assert.equal(verdict.budgetReason, "hard-ceiling");
    // A run painting new content every 200ms must outlive the nominal 6s budget…
    assert.ok(Number(verdict.elapsedMs) > 6_000, `expected >6000ms of turn, got ${verdict.elapsedMs}`);
    // …and must still be stopped at the 12s ceiling rather than running forever.
    assert.ok(Number(verdict.elapsedMs) < 13_500, `expected the ceiling to stop it, got ${verdict.elapsedMs}`);
    assert.ok(elapsedMs < 60_000);
  });
});

test("a stalled run past nominal is cut promptly rather than burning the ceiling", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("run-task-budget-stall", (fixture) => {
    const { verdict } = runTask(fixture, {
      timeoutMs: 6_000,
      budgetEnv: {
        TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "3",
        TUI_SIM_TURN_BUDGET_PROGRESS_GRACE_MS: "1500",
        TUI_SIM_TURN_FINALIZE: "0",
      },
      // Paints for ~1s, then goes quiet: the old flat clock would still have
      // waited the whole budget out.
      fakeEnv: { FAKE_TUI_PROGRESS_TICKS: "5" },
    });
    assert.equal(verdict.why, "timeout");
    assert.equal(verdict.budgetReason, "budget-exhausted");
    assert.ok(Number(verdict.elapsedMs) < 10_000, `expected an early cut, got ${verdict.elapsedMs}`);
  });
});
