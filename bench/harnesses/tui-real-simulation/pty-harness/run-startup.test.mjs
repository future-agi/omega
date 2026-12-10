// End-to-end PTY regression for the startup handshake in BOTH drivers.
//
// The defect is a startup timing defect, so it is driven through a real PTY
// against a deterministic fake TUI whose first paint is delayed
// (fake-tui-startup.mjs), not through a live model: a 22-second first paint
// cannot be reproduced on demand against a provider.
//
// The live evidence being regressed (corpus-10k, 94 captures with action logs):
//   bfcl-live_simple-48    child emitted 26 bytes TOTAL — 12 echoes of our own
//                          `\r` plus `^C`. Recorded as isolation-not-activated.
//   bfcl-live_multiple-210 first paint at 21.9 s; 10 blind `\r`, then `r` at the
//                          trust dialog, then a `\r` that submitted "r" as the
//                          task prompt. Recorded as isolation-not-activated.
//   tau2-telecom-034c244c  same shape through run-convo.mjs.
//
// Covered:
//   1. slow first paint       -> zero pre-paint keystrokes, run still completes
//   2. never paints           -> `startup-never-painted`, not an isolation blame
//   3. slow paint + trust     -> the trust key is not replayed as a prompt
//   4. run-convo parity       -> the second driver behaves identically

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DEFAULT_TRUST_DECISION, trustGestureKeys } from "./startup-handshake.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const RUN_TASK = resolve(here, "run-task.mjs");
const RUN_CONVO = resolve(here, "run-convo.mjs");
const FAKE_TUI = resolve(here, "fake-tui-startup.mjs");
const SESSION_ID = "fake-startup-session";
const ANSWER = "Exact Answer: Abdisalam Ibrahim";

const ptyAvailable = (() => {
  const probe = spawnSync(process.execPath, ["-e", "import('node-pty').then(m=>process.exit(m.spawn?0:1),()=>process.exit(1))"], {
    cwd: here,
    encoding: "utf8",
  });
  return probe.status === 0;
})();

function runDriver(runner, fixture, { timeoutMs = 20_000, fakeEnv = {}, env = {} } = {}) {
  const outPath = resolve(fixture, "session.raw");
  const earlyInputPath = resolve(fixture, "early-input.json");
  const args = runner === RUN_CONVO
    ? (() => {
        const promptsPath = resolve(fixture, "prompts.json");
        writeFileSync(promptsPath, JSON.stringify(["find the answer"]));
        return [runner, promptsPath, String(timeoutMs), outPath];
      })()
    : [runner, "find the answer", String(timeoutMs), outPath];
  const run = spawnSync(process.execPath, args, {
    cwd: here,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 180_000,
    env: {
      ...process.env,
      OMEGA_BIN: FAKE_TUI,
      PTY_WS: fixture,
      TUI_SIM_BACKEND: "fake",
      TUI_SIM_PASTE_MODE: "type",
      TUI_SIM_SESSION_ID: SESSION_ID,
      TUI_SIM_SESSION_WORKSPACE: fixture,
      TUI_SIM_MAX_CONTINUATIONS: "0",
      TUI_SIM_TURN_FINALIZE: "0",
      FAKE_TUI_SESSION_ID: SESSION_ID,
      FAKE_TUI_SESSION_WORKSPACE: fixture,
      FAKE_TUI_ANSWER: ANSWER,
      FAKE_TUI_EARLY_INPUT_PATH: earlyInputPath,
      ...env,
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
  const earlyInput = existsSync(earlyInputPath) ? JSON.parse(readFileSync(earlyInputPath, "utf8")) : { byteLength: 0 };
  return { verdict, actions, earlyInput, run, outPath };
}

function withFixture(name, body) {
  const fixture = mkdtempSync(resolve(tmpdir(), `${name}-`));
  try {
    return body(fixture);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

/** Every keystroke the driver sent, in order, as text. */
function keystrokes(actions) {
  return actions
    .filter((entry) => entry.type === "pty_input")
    .map((entry) => Buffer.from(entry.dataBase64, "base64").toString("utf8"));
}

test("a slow first paint is waited for, and nothing is typed into the dead terminal", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("startup-slow-paint", (fixture) => {
    const { verdict, actions, earlyInput } = runDriver(RUN_TASK, fixture, {
      timeoutMs: 20_000,
      fakeEnv: { FAKE_TUI_FIRST_PAINT_MS: "8000" },
    });
    assert.equal(earlyInput.byteLength, 0, "the driver typed into a terminal that had not painted");
    const paint = actions.find((entry) => entry.type === "startup_first_paint");
    assert.ok(paint !== undefined, "the first-paint wait must be recorded");
    assert.equal(paint.painted, true);
    assert.ok(paint.waitedMs >= 7_000, `expected to have waited for the paint, waited ${paint.waitedMs}`);
    const handshake = actions.find((entry) => entry.type === "startup_handshake");
    assert.equal(handshake.reason, "ready");
    assert.equal(handshake.blindAdvances, 0);
    // …and the run still reached a normal terminal state afterwards.
    assert.equal(verdict.why, "turn-settled");
    assert.equal(verdict.settled, true);
  });
});

test("a child that never paints is reported as startup-never-painted", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("startup-never-paints", (fixture) => {
    const { verdict, actions, earlyInput } = runDriver(RUN_TASK, fixture, {
      timeoutMs: 20_000,
      fakeEnv: { FAKE_TUI_NEVER_PAINTS: "1" },
      env: { TUI_SIM_STARTUP_FIRST_PAINT_WAIT_MS: "5000" },
    });
    assert.equal(verdict.why, "startup-never-painted");
    assert.equal(verdict.settled, false);
    assert.equal(earlyInput.byteLength, 0, "a silent child must receive nothing at all");
    // Not one startup keystroke: the old loop sent twelve.
    const startupKeys = actions.filter((entry) => entry.type === "pty_input" && entry.step === "startup");
    assert.equal(startupKeys.length, 0);
    assert.equal(actions.find((entry) => entry.type === "startup_first_paint")?.painted, false);
  });
});

test("regression: the trust prompt is answered once, with a gesture, and never replayed as a prompt", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("startup-trust-replay", (fixture) => {
    const { verdict, actions, earlyInput } = runDriver(RUN_TASK, fixture, {
      timeoutMs: 25_000,
      fakeEnv: { FAKE_TUI_FIRST_PAINT_MS: "6000", FAKE_TUI_TRUST_GATE: "1" },
    });
    assert.equal(earlyInput.byteLength, 0);
    const startupKeys = keystrokes(actions.filter((entry) => entry.step === "startup"));
    // Exactly ONE trust answer, and no blind enter behind it — that pair is what
    // submitted "r" to the model on bfcl-live_multiple-210.
    assert.deepEqual(startupKeys, trustGestureKeys(DEFAULT_TRUST_DECISION).map((key) => key.data));
    // goal10k, 2026-07-28: a bare letter at this prompt is TYPING. It cannot
    // decide, and it arms a barrier that stops Enter deciding either — which is
    // how 8/8 attempts sat at the overlay until their budget expired.
    assert.ok(
      startupKeys.every((data) => !/^[a-z]$/i.test(data)),
      `a bare letter reached a consent prompt: ${JSON.stringify(startupKeys)}`,
    );
    assert.equal(verdict.settled, true);
    assert.ok(!String(verdict.answerPreview ?? "").startsWith("r"), "the trust key must not become the task");
  });
});

test("run-convo.mjs performs the identical handshake", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("startup-convo-parity", (fixture) => {
    const { verdict, actions, earlyInput } = runDriver(RUN_CONVO, fixture, {
      timeoutMs: 20_000,
      fakeEnv: { FAKE_TUI_FIRST_PAINT_MS: "8000", FAKE_TUI_TRUST_GATE: "1" },
    });
    assert.equal(earlyInput.byteLength, 0, "the conversational driver typed into a dead terminal");
    const paint = actions.find((entry) => entry.type === "startup_first_paint");
    assert.equal(paint?.painted, true);
    assert.ok(paint.waitedMs >= 7_000, `expected to have waited for the paint, waited ${paint.waitedMs}`);
    assert.deepEqual(
      keystrokes(actions.filter((entry) => entry.step === "startup")),
      trustGestureKeys(DEFAULT_TRUST_DECISION).map((key) => key.data),
    );
    assert.equal(verdict.ok, true);
    assert.equal(verdict.turns[0].settled, true);
  });
});

test("run-convo.mjs cannot hang forever waiting for a composer that never stabilises", { skip: !ptyAvailable && "node-pty unavailable" }, () => {
  withFixture("startup-convo-nohang", (fixture) => {
    const started = Date.now();
    // The TUI paints once and then never produces a composer at all. The old
    // driver's `waitStableComposer` had no deadline and parked here until the
    // batch runner's outer spawn timeout SIGKILLed it, losing capture AND
    // verdict. It must now give up with a nameable reason and still emit both.
    const { verdict, actions } = runDriver(RUN_CONVO, fixture, {
      timeoutMs: 20_000,
      fakeEnv: { FAKE_TUI_FIRST_PAINT_MS: "1000", FAKE_TUI_TRUST_GATE: "1", FAKE_TUI_TRUST_NEVER_CLEARS: "1" },
      env: { TUI_SIM_COMPOSER_STABLE_WAIT_MS: "8000", TUI_SIM_STARTUP_DIALOG_BUDGET_MS: "6000" },
    });
    const elapsedMs = Date.now() - started;
    assert.equal(verdict.why, "done");
    assert.equal(verdict.ok, false);
    assert.equal(verdict.turns.at(-1).why, "composer-never-stable");
    assert.ok(actions.some((entry) => entry.type === "composer_never_stable"));
    assert.ok(elapsedMs < 90_000, `expected a bounded give-up, took ${elapsedMs}ms`);
  });
});
