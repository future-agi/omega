#!/usr/bin/env node
// A deterministic stand-in for the Omega chat TUI, used ONLY by
// run-task-budget.test.mjs to drive the per-turn budget machinery end to end
// through a real PTY.
//
// It exists because the defect being regression-tested is a TIMING defect in the
// runner's turn loop: what the harness does when the wall clock runs out while
// the agent is still producing output. That cannot be exercised by a pure unit
// test of a policy function, and it must never be exercised by a live model run
// (non-deterministic, costs provider budget, and cannot be made to reproduce a
// specific expiry).
//
// It emits only the terminal markers the real TUI emits and the runner keys on:
// a composer line, an echo of typed input, a `▌ you` submission receipt, busy
// tool cards, and (optionally) a `status=ready` settle. It writes the SAME
// durable chat-session record shape the real TUI writes, because the fix under
// test reads exactly that artifact.
//
// Knobs (FAKE_TUI_* so the runner's child-env scrub of TUI_SIM_SESSION_* cannot
// strip them):
//   FAKE_TUI_SESSION_WORKSPACE / FAKE_TUI_SESSION_ID  where to write the record
//   FAKE_TUI_ANSWER                                   the durable answer text
//   FAKE_TUI_ANSWER_AFTER_MS                          write it N ms after submit
//   FAKE_TUI_SETTLE_ON_TURN                           settle on the Nth prompt
//   FAKE_TUI_PROGRESS_TICKS                           stop painting after N ticks
//   FAKE_TUI_SUBMIT_LOG                               append each submitted line here
//   FAKE_TUI_MUTE_ECHO_CHARS                          after the first submit, swallow
//                                                     the composer echo of the next N
//                                                     typed chars (models a landed echo
//                                                     the runner missed during churn)
//   FAKE_TUI_STRICT_WITNESS_MODE                      valid (default), missing, malformed,
//                                                     mismatched, or over-limit
//   FAKE_TUI_MUTATE_SCHEDULER_ON_SHUTDOWN              write the scheduler store on Ctrl-C
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const sessionWorkspace = process.env.FAKE_TUI_SESSION_WORKSPACE ?? "";
const sessionId = process.env.FAKE_TUI_SESSION_ID ?? "";
const answerText = process.env.FAKE_TUI_ANSWER ?? "Exact Answer: 42";
const answerAfterMs = Number(process.env.FAKE_TUI_ANSWER_AFTER_MS ?? 0);
const settleOnTurn = Number(process.env.FAKE_TUI_SETTLE_ON_TURN ?? 0);
const progressTicks = Number(process.env.FAKE_TUI_PROGRESS_TICKS ?? Number.POSITIVE_INFINITY);
const submitLogPath = process.env.FAKE_TUI_SUBMIT_LOG ?? "";
const strictWitnessPath = process.env.TUI_SIM_STRICT_TASK_TOOL_CAP_WITNESS_PATH ?? "";
const strictWitnessMode = process.env.FAKE_TUI_STRICT_WITNESS_MODE ?? "valid";
const mutateSchedulerOnShutdown = process.env.FAKE_TUI_MUTATE_SCHEDULER_ON_SHUTDOWN === "1";
// Chars whose composer echo is swallowed once the first turn is running — the
// runner's echo wait then times out although the text DID land in the draft,
// which is exactly how a mistyped nudge becomes composer residue.
let muteEchoCharsLeft = Number(process.env.FAKE_TUI_MUTE_ECHO_CHARS ?? 0);

const out = (text) => process.stdout.write(text);
const READY = "│ › type a task, or /help                                   status=ready\r\n";

function writeDurableAnswer() {
  if (sessionWorkspace.length === 0 || sessionId.length === 0) return;
  const records = resolve(sessionWorkspace, ".omega", "chat-sessions.v2", "records");
  mkdirSync(records, { recursive: true });
  writeFileSync(
    resolve(records, "durable_run_fake.json"),
    JSON.stringify({
      id: "durable_run_fake",
      updatedAt: new Date().toISOString(),
      metadata: {
        chatSessionId: sessionId,
        transcript: [
          { role: "user", content: "task" },
          { role: "assistant", content: answerText },
        ],
      },
    }),
  );
}

function writeStrictTaskToolCapWitness() {
  if (strictWitnessPath.length === 0 || strictWitnessMode === "missing") return;
  if (strictWitnessMode === "malformed") {
    writeFileSync(strictWitnessPath, "not-json\n", { mode: 0o600, flag: "wx" });
    return;
  }
  const configuredLimit = Number(process.env.OMEGA_MAX_TOOL_CALLS_PER_TURN);
  const limit = strictWitnessMode === "mismatched" ? configuredLimit + 1 : configuredLimit;
  const admitted = strictWitnessMode === "over-limit" ? configuredLimit + 1 : 0;
  writeFileSync(strictWitnessPath, `${JSON.stringify({
    protocol: "omega-strict-task-tool-cap/v1",
    limit,
    admitted,
    remaining: strictWitnessMode === "over-limit" ? 0 : limit,
    deniedResultCount: 0,
  })}\n`, { mode: 0o600, flag: "wx" });
}

let turn = 0;
let ticks = 0;
let timer;
let schedulerMutatedOnShutdown = false;

function mutateSchedulerStoreOnShutdown() {
  if (!mutateSchedulerOnShutdown || schedulerMutatedOnShutdown || sessionWorkspace.length === 0) return;
  schedulerMutatedOnShutdown = true;
  const omegaDir = resolve(sessionWorkspace, ".omega");
  mkdirSync(omegaDir, { recursive: true });
  writeFileSync(resolve(omegaDir, "scheduled-tasks.json"), JSON.stringify([{ status: "fired" }]));
}

function stopWorking() {
  if (timer !== undefined) clearInterval(timer);
  timer = undefined;
}

function startWorking() {
  ticks = 0;
  stopWorking();
  timer = setInterval(() => {
    ticks += 1;
    if (ticks > progressTicks) {
      // Deliberate stall: keep the process alive but paint nothing NEW, which is
      // what a hung agent looks like to the progress watch.
      return;
    }
    out(`  ✓ Browser: open https://example.invalid/step-${ticks} · done (0.${ticks % 10}s)\r\n`);
  }, 200);
}

function onSubmit(line) {
  turn += 1;
  if (submitLogPath.length > 0) appendFileSync(submitLogPath, `${line}\n`);
  out(`▌ you\r\n  ${line}\r\n`);
  if (line.trim() === "/stop") {
    stopWorking();
    out("  ⊘ interrupted\r\n");
    out(READY);
    return;
  }
  if (settleOnTurn > 0 && turn >= settleOnTurn) {
    stopWorking();
    writeDurableAnswer();
    writeStrictTaskToolCapWitness();
    out(`▌ omega\r\n  ${answerText}\r\n`);
    out(READY);
    return;
  }
  // Flush the composer line out of the runner's 1800-char tail window so a
  // still-working turn is never mistaken for a settled one.
  for (let i = 0; i < 40; i += 1) {
    out(`  ⠙ Browser: snapshot https://example.invalid/warmup-${i} · running\r\n`);
  }
  if (answerAfterMs > 0) setTimeout(writeDurableAnswer, answerAfterMs);
  startWorking();
}

let pending = "";
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  for (const ch of text) {
    if (ch === "\x03") {
      stopWorking();
      mutateSchedulerStoreOnShutdown();
      process.exit(0);
    }
    if (ch === "\x1b") continue;
    // Ctrl-U — the real composer's kill-line: the draft (cursor at end) is
    // cleared. The runner's nudge path relies on this to purge a mistyped
    // nudge before retrying; the fake must honour it or the purge is
    // unobservable. No echo: the real composer answers with a repaint of the
    // (now empty) composer row, which this fake does not render at all.
    if (ch === "\x15") {
      pending = "";
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      const line = pending;
      pending = "";
      if (line.trim().length > 0) onSubmit(line);
      continue;
    }
    pending += ch;
    // A landed echo the runner never saw: the text accumulates in the draft
    // but nothing paints — exactly how a mistyped nudge becomes composer
    // residue during live tool-card churn.
    if (turn >= 1 && muteEchoCharsLeft > 0) {
      muteEchoCharsLeft -= 1;
      continue;
    }
    out(ch); // composer echo
  }
});

out("╭──────────────────────────────────────────────────────────────────────────╮\r\n");
out(READY);
