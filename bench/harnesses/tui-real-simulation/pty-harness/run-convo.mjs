import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  configuredNoProgressStallMs,
  createTerminalProgressWatch,
  updateTerminalProgressWatch,
} from "./progress-watch.mjs";
import {
  CORE_MODEL_TOOLS,
  assertModelIsolationReceipt,
  defaultIsolationReceiptPath,
  isolationReceiptWaitMs,
  modelIsolationEnvironment,
  parseIsolationListEnv,
} from "./model-isolation.mjs";
import {
  performStartupHandshake,
  resolveStartupHandshakePolicy,
  startupOverheadBudgetMs,
} from "./startup-handshake.mjs";
import {
  budgetExpiryDisposition,
  resolveTurnBudgetPolicy,
  turnBudgetPhase,
  OUTER_BOUND_SAFETY_MS,
  TURN_OUTER_BOUND_ENV,
} from "./turn-budget.mjs";
import { durableFinalAssistantAnswer } from "./exact-final-answer.mjs";
import {
  classifyDynamicPromptFailure,
  parseDynamicPromptCommand,
  runDynamicPromptCommand,
  selectAssistantOutput,
  terminalAssistantFailure,
} from "./dynamic-followup.mjs";
import {
  createPromptSubmissionEvidence,
  promptInputAttemptModes,
  promptInputEchoMatches,
} from "./pty-input-evidence.mjs";
import { createPtyCaptureWriter } from "./pty-capture-writer.mjs";
import {
  actionDataDigest,
  createPtyActionRecorder,
} from "./pty-action-log.mjs";
import { CAMPAIGN_ID_ENV, requireCampaignId } from "./campaign-integrity.mjs";
import { resolveOmegaLaunch } from "./omega-bin.mjs";
import { classifyChildExit } from "./agent-launch-preflight.mjs";
import { createPromptWriter, expectsCollapsedPaste, usesSystemClipboard } from "./prompt-writer.mjs";
import {
  acquireHostLock,
  withHostLock,
  CLIPBOARD_LOCK,
  OMEGA_HOME_LOCK,
} from "./host-exclusive-lock.mjs";
import {
  approvalUpText,
  blockingDialogText,
  composerAvailableText,
  composerReadyText,
  consentConfirmPendingText,
  onboardUpText,
  startupBusyText,
  trustUpText,
} from "./startup-screen-predicates.mjs";
import { createLiveScreen } from "./live-screen.mjs";
import { assertCappedTaskHasSingleSubmission } from "./task-tool-cap.mjs";

assertCappedTaskHasSingleSubmission({ env: process.env, runner: "run-convo.mjs" });
const pty = await import("node-pty").catch(() => undefined);

if (!pty?.spawn) {
  console.error("node-pty is required. Run `npm install` in bench/harnesses/tui-real-simulation/pty-harness.");
  process.exit(2);
}

const promptsPath = process.argv[2];
if (!promptsPath) {
  console.error("usage: node run-convo.mjs <promptsJsonPath> <timeoutPerTurnMs> <outPath> [extraArg...]");
  process.exit(2);
}

const prompts = JSON.parse(readFileSync(promptsPath, "utf8"));
const perTurnMs = Number(process.argv[3] ?? 120000);
const outPath = process.argv[4] ?? "/tmp/omega-convo.raw";
const extra = process.argv.slice(5);
const campaignId = String(process.env[CAMPAIGN_ID_ENV] ?? "").trim().length > 0
  ? requireCampaignId(process.env[CAMPAIGN_ID_ENV], CAMPAIGN_ID_ENV)
  : undefined;
const workspace = process.env.PTY_WS ?? process.cwd();
const omegaLaunch = resolveOmegaLaunch();
const backend = process.env.TUI_SIM_BACKEND ?? "anthropic";
const here = dirname(fileURLToPath(import.meta.url));
const benchmarkAcceptance = process.env.TUI_SIM_BENCHMARK_ACCEPTANCE === "1";
const dynamicPromptCommand = parseDynamicPromptCommand(process.env.TUI_SIM_DYNAMIC_PROMPT_COMMAND);
const dynamicInitialPrompt = process.env.TUI_SIM_DYNAMIC_PROMPT_INITIAL === "1";
const dynamicMaxTurns = Number(process.env.TUI_SIM_DYNAMIC_PROMPT_MAX_TURNS ?? 32);
const isolation = benchmarkAcceptance
  ? modelIsolationEnvironment({
      workspace,
      receiptPath: defaultIsolationReceiptPath(outPath),
      allowedTools: parseIsolationListEnv(process.env, "TUI_SIM_ALLOWED_TOOLS", CORE_MODEL_TOOLS),
      browserOrigins: parseIsolationListEnv(process.env, "TUI_SIM_ALLOWED_BROWSER_ORIGINS"),
      sandboxEnv: JSON.parse(process.env.TUI_SIM_SANDBOX_ENV ?? "{}"),
    })
  : null;

function ensureNodePtyHelperExecutable() {
  if (process.platform !== "darwin") return;
  const helper = resolve(here, "node_modules", "node-pty", "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
  if (!existsSync(helper)) return;
  try {
    accessSync(helper, constants.X_OK);
  } catch {
    try {
      chmodSync(helper, 0o755);
    } catch {
      // If chmod fails, node-pty will surface the real spawn error below.
    }
  }
}

ensureNodePtyHelperExecutable();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const strip = (s) => s
  .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
  .replace(/\x1b[()][AB0]/g, "")
  .replace(/\x1b[=>]/g, "")
  .replace(/\x1b\][0-9];[^\x07]*\x07/g, "")
  .replace(/\r/g, "");
const recent = (buf) => strip(buf.slice(-12000)).slice(-1800);
function withoutTuiFrameColumns(text) {
  return text
    .split("\n")
    .map((line) => line
      .replace(/^[ \t]*[\u2502\u2551][ \t]?/u, "")
      .replace(/[ \t]?[\u2502\u2551][ \t]*$/u, ""))
    .join("\n");
}
function promptEchoed(buf, text) {
  const output = strip(buf);
  return promptInputEchoMatches(output, text)
    || promptInputEchoMatches(withoutTuiFrameColumns(output), text);
}
async function waitForPromptEcho(startLen, text, budgetMs) {
  const deadline = Date.now() + budgetMs;
  do {
    const typedScreen = buf.slice(startLen);
    if (promptEchoed(typedScreen, text)) {
      return true;
    }
    await sleep(300);
  } while (Date.now() < deadline);
  return false;
}
let clipboardRestore;
function copyPromptToClipboard(text) {
  if (process.platform !== "darwin") return false;
  const prior = spawnSync("pbpaste", [], { encoding: "utf8" });
  const next = spawnSync("pbcopy", [], { input: text, encoding: "utf8" });
  if (next.error !== undefined || next.status !== 0) {
    actionRecorder.append({
      type: "clipboard_write_failed",
      at: new Date().toISOString(),
      rawByteOffset: rawOutputBytes,
      status: next.status,
      errorCode: next.error?.code,
    });
    return false;
  }
  if (clipboardRestore === undefined && prior.error === undefined && prior.status === 0) {
    clipboardRestore = prior.stdout ?? "";
  }
  actionRecorder.append({
    type: "clipboard_write",
    at: new Date().toISOString(),
    rawByteOffset: rawOutputBytes,
    ...actionDataDigest(text),
  });
  return true;
}
async function restoreClipboard() {
  if (clipboardRestore === undefined || process.platform !== "darwin") return;
  // Under the same lock as the paste: a restore is a `pbcopy` like any other,
  // and an unlocked one overwrites the prompt a CONCURRENT task just staged.
  const { value: restored } = await withHostLock(CLIPBOARD_LOCK, () =>
    spawnSync("pbcopy", [], { input: clipboardRestore, encoding: "utf8" }));
  actionRecorder.append({
    type: "clipboard_restore",
    at: new Date().toISOString(),
    rawByteOffset: rawOutputBytes,
    ok: restored.error === undefined && restored.status === 0,
  });
  clipboardRestore = undefined;
}
const writePrompt = createPromptWriter({ writeTerm, copyPromptToClipboard });

/**
 * Deliver a prompt and wait for the composer to echo it.
 *
 * Identical in purpose to `run-task.mjs`'s: the clipboard is one machine-wide
 * slot, and `pbcopy` plus the Ctrl-V that consumes it are separate events, so
 * the critical section spans from before the copy to after the echo proves the
 * paste landed. Typed deliveries take no lock.
 */
async function deliverPromptAndAwaitEcho(text, mode, meta, beforeLength, echoBudgetMs) {
  const deliver = async () => {
    await writePrompt(text, mode, meta);
    return waitForPromptEcho(beforeLength, text, echoBudgetMs);
  };
  if (!usesSystemClipboard(text, mode)) return deliver();
  const { value, contended } = await withHostLock(CLIPBOARD_LOCK, deliver);
  if (contended) {
    actionRecorder.append({
      type: "clipboard_lock_contended",
      at: new Date().toISOString(),
      rawByteOffset: rawOutputBytes,
      ...meta,
    });
  }
  return value;
}
function setupCommands() {
  const raw = process.env.TUI_SIM_SETUP_COMMANDS ?? (process.env.TUI_SIM_EFFORT ? `/effort ${process.env.TUI_SIM_EFFORT}` : "");
  if (raw.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String).filter((line) => line.trim().length > 0);
  } catch {
    // Fall back to newline/semicolon separated commands.
  }
  return raw.split(/\n|;/).map((line) => line.trim()).filter((line) => line.length > 0);
}
function childEnv() {
  const env = { ...(isolation?.env ?? process.env), TERM: "xterm-256color" };
  // A measured run keeps the checks of a finished answer; an ordinary chat runs none (packages/cli/src/chat/answer-checks.ts).
  env.OMEGA_CHAT_ANSWER_CHECKS ??= "on";
  env.PYTHONNOUSERSITE = process.env.PYTHONNOUSERSITE ?? "1";
  if (process.env.TUI_SIM_KEEP_PYTHONPATH !== "1") {
    delete env.PYTHONPATH;
  }
  delete env.TUI_SIM_DYNAMIC_PROMPT_COMMAND;
  delete env.TUI_SIM_DYNAMIC_PROMPT_INITIAL;
  delete env.TUI_SIM_DYNAMIC_PROMPT_MAX_TURNS;
  delete env.TUI_SIM_USER_MODEL;
  delete env.TUI_SIM_USER_MAX_STEPS;
  delete env.TUI_SIM_USER_EFFORT;
  return env;
}
// Screen predicates over the RECOGNISED SCREEN TEXT, so the startup handshake
// acts on exactly the screen it inspected. Same shape as run-task.mjs — the two
// drivers implement one policy and must not drift apart again.
const sessionId = (process.env.TUI_SIM_SESSION_ID ?? "").trim();
const sessionWorkspace = (process.env.TUI_SIM_SESSION_WORKSPACE ?? "").trim() || workspace;
/**
 * The durable assistant answer this driver's grader reads. Used ONLY to decide
 * whether a budget-expired turn actually delivered something: a conversational
 * turn is "delivered" when the durable transcript GREW during it, never merely
 * because an earlier turn had answered.
 */
function durableAnswerNow() {
  if (sessionId.length === 0) return "";
  return durableFinalAssistantAnswer({ workspace: sessionWorkspace, sessionId });
}

// Screen predicates read the CURRENT VIEWPORT, never the byte tail. `recent(buf)` is scrollback: it
// routinely holds a live composer and a stale `working…` frame at the same time, which pinned
// `composerAvailable` false forever and aborted idle-and-ready runs as `composer-never-stable`.
// See `live-screen.mjs`.
const screenNow = () => liveScreen.text();
const composerReady = () => composerReadyText(screenNow());
const composerAvailable = () => composerAvailableText(screenNow());
const trustUp = () => trustUpText(screenNow());
const onboardUp = () => onboardUpText(screenNow());
const approvalUp = () => approvalUpText(screenNow());

const launchArgs = [...omegaLaunch.argsPrefix, "chat", "--backend", backend, "--no-onboarding", ...extra];
const actionRecorder = createPtyActionRecorder(`${outPath}.actions.jsonl`, { campaignId });
const capture = createPtyCaptureWriter(outPath);
const spawnedAt = Date.now();
// Same geometry as the PTY, so the emulator's viewport IS the terminal's viewport.
const liveScreen = createLiveScreen({
  columns: Number(process.env.TUI_SIM_COLS ?? 100),
  rows: Number(process.env.TUI_SIM_ROWS ?? 40),
});
// Held from spawn until the startup handshake returns. `--trust-directory
// trusted` appends to `~/.omega/directory-trust/decisions.json` during startup —
// one machine-global hash-chained log, rewritten whole — and two concurrent
// startups read the same tail, so the loser's entry is dropped and its task then
// sits at the trust overlay until it times out. See run-task.mjs.
// The deadline after which a waiter stops believing the holder and breaks the
// claim is DERIVED from the same policy that bounds this window, not picked. A
// legitimate startup cannot exceed first-paint + dialog + isolation-receipt
// waits, so anything holding past that is hung — and a round number would either
// hand the lock over while a slow startup was still using it, or stall a waiter
// past its own task budget waiting on a corpse.
const omegaHomeLock = await acquireHostLock(OMEGA_HOME_LOCK, {
  deadlineMs: startupOverheadBudgetMs(
    resolveStartupHandshakePolicy(process.env),
    isolationReceiptWaitMs(process.env),
  ),
});
const term = pty.spawn(omegaLaunch.executable, launchArgs, {
  name: "xterm-256color",
  cols: Number(process.env.TUI_SIM_COLS ?? 100),
  rows: Number(process.env.TUI_SIM_ROWS ?? 40),
  cwd: workspace,
  env: childEnv(),
});
actionRecorder.append({
  type: "process_spawn",
  at: new Date().toISOString(),
  rawByteOffset: 0,
  executable: omegaLaunch.executable,
  launcher: omegaLaunch.launcher,
  args: launchArgs,
  cwd: workspace,
  pid: term.pid,
  columns: Number(process.env.TUI_SIM_COLS ?? 100),
  rows: Number(process.env.TUI_SIM_ROWS ?? 40),
});

const markers = [];
const dynamicEvents = [];
let aborted = false;
let done = false;
let finishing = false;
let childExited = false;
let lastCaptureAt = 0;
function writeCapture() {
  capture.checkpoint();
  actionRecorder.append({ type: "capture_checkpoint", at: new Date().toISOString(), rawByteOffset: rawOutputBytes });
  writeFileSync(`${outPath}.markers.json`, JSON.stringify(markers, null, 2));
  lastCaptureAt = Date.now();
}
function writeCapturePeriodically() {
  if (Date.now() - lastCaptureAt > 5000) writeCapture();
}

// The live buffer is only ever read as a TAIL (`recent()` takes the last 12 000
// characters). Retaining an entire multi-turn conversation in memory bought
// nothing and, on a host running the operator's containers, is exactly the kind
// of unbounded growth that must not exist. Trimmed BETWEEN turns only, so no
// in-flight offset (`beforeRawLen`, `progressRawLen`) is ever invalidated.
const MAX_LIVE_BUFFER_CHARS = 256 * 1024;
const MAX_PROGRESS_BUFFER_CHARS = 512 * 1024;
let buf = "";
let rawOutputBytes = 0;
function writeTerm(data, meta = {}) {
  if (done || childExited) return false;
  const bytes = Buffer.from(data, "utf8");
  actionRecorder.append({
    type: "pty_input",
    at: new Date().toISOString(),
    rawByteOffset: rawOutputBytes,
    dataBase64: bytes.toString("base64"),
    byteLength: bytes.length,
    ...meta,
  });
  term.write(data);
  return true;
}
term.onData((chunk) => {
  capture.append(chunk);
  rawOutputBytes += Buffer.byteLength(chunk, "utf8");
  buf += chunk;
  liveScreen.write(chunk);
  writeCapturePeriodically();
});
term.onExit((event) => {
  childExited = true;
  actionRecorder.append({
    type: "process_exit",
    at: new Date().toISOString(),
    rawByteOffset: rawOutputBytes,
    exitCode: event.exitCode,
    signal: event.signal,
  });
  setTimeout(() => {
    if (done || finishing) return;
    aborted = true;
    // Same split as run-task.mjs: a child that dies before ANY prompt reached the agent is an
    // ABSENT attempt, not a failed turn. In a conversation the question is whether any earlier turn
    // was ever submitted, which the markers already record.
    const promptTyped = markers.some((marker) => marker?.submitEchoed === true);
    const exit = classifyChildExit({ promptTyped, screenText: buf });
    markers.push({
      turn: markers.length,
      typed: false,
      settled: false,
      submitEchoed: false,
      why: exit.why,
      exitCode: event.exitCode,
      signal: event.signal,
      ...(exit.runtimeLoadFailure === true ? { runtimeLoadFailure: true } : {}),
      ...(exit.startupDiagnostic !== undefined ? { startupDiagnostic: exit.startupDiagnostic } : {}),
      at: buf.length,
    });
    void dump(exit.why).then(() => process.exit(0));
  }, 250);
});

// ── HARD DEADLINE ───────────────────────────────────────────────────────────────────────────────
// The supervisor CANNOT be relied on to kill this process, so it must be able to kill itself.
//
// `batch-drive` runs us with `spawnSync(..., { timeout })`, and that timeout signals the DIRECT
// child only. Our own grandchild — the `omega` CLI under the PTY — survives holding the inherited
// stdout pipe, and `spawnSync` then blocks reading that pipe waiting for an EOF that never arrives.
// `spawnSync` returns no handle, so it cannot kill a process group even in principle.
//
// Measured 2026-08-21: a task with a 230 s budget and a 471,600 ms (7.9 min) outer bound slept for
// 99 MINUTES at 0.0% CPU. `batch-drive` declares the bound to us so we "never plan a turn past it"
// — its comment says "one authority for when does this die, not two guesses" — but planning is not
// enforcement, and the named authority's mechanism does not work. So neither side enforced it.
//
// Recovery was to kill the CLI's process GROUP by hand, which released this process in seconds.
// That is what this timer does, on its own, before anyone has to notice.
const outerBoundMs = Number(process.env[TURN_OUTER_BOUND_ENV] ?? 0);
if (Number.isFinite(outerBoundMs) && outerBoundMs > 0) {
  // Fire slightly BEFORE the supervisor's own timer so a verdict is still written: a self-kill that
  // reports why beats being SIGKILLed with the capture and the JSON verdict lost.
  const fireAtMs = Math.max(1_000, outerBoundMs - OUTER_BOUND_SAFETY_MS);
  const watchdog = setTimeout(() => {
    actionRecorder.append({
      type: "outer_bound_exceeded",
      at: new Date().toISOString(),
      outerBoundMs,
      firedAfterMs: fireAtMs,
    });
    // Kill the GROUP. Killing `term.pid` alone leaves exactly the grandchild that caused the hang.
    try {
      process.kill(-term.pid, "SIGKILL");
    } catch {
      try { term.kill(); } catch { /* already gone */ }
    }
    void dump("outer-bound-exceeded").then(() => process.exit(0));
  }, fireAtMs);
  // Never hold the event loop open on the watchdog's account.
  watchdog.unref?.();
}

let finishPromise;
function dump(why) {
  if (finishPromise !== undefined) return finishPromise;
  done = true;
  finishPromise = (async () => {
    actionRecorder.append({
      type: "finish_requested",
      at: new Date().toISOString(),
      rawByteOffset: rawOutputBytes,
      why,
      aborted,
    });
    writeCapture();
    // Never carry the home lock into shutdown; every other task would wait it out.
    omegaHomeLock.release();
    await restoreClipboard();
    const finalizedCapture = await capture.finalize();
    const actions = actionRecorder.finalize(finalizedCapture);
    console.log(JSON.stringify({
      ok: !aborted && markers.every((m) => m.typed && m.settled),
      turns: markers,
      dynamicEvents,
      why,
      out: outPath,
      ...(campaignId === undefined ? {} : { campaignId }),
      capture: {
        format: finalizedCapture.format,
        manifest: finalizedCapture.manifestPath,
        exactBytes: finalizedCapture.rawBytes,
        sha256: finalizedCapture.rawSha256,
        segmentCount: finalizedCapture.segmentCount,
        referencedCompressedBytes: finalizedCapture.referencedCompressedBytes,
        uniqueCompressedBytes: finalizedCapture.uniqueCompressedBytes,
        uniqueBlobCount: finalizedCapture.uniqueBlobCount,
      },
      actions,
    }));
  })();
  return finishPromise;
}

async function shutdownPty() {
  if (childExited) return;
  finishing = true;
  try {
    writeTerm("\x03", { step: "shutdown", phase: "interrupt-one", key: "ctrl-c" });
    await sleep(150);
    if (!childExited) writeTerm("\x03", { step: "shutdown", phase: "interrupt-two", key: "ctrl-c" });
    await sleep(150);
    if (!childExited) {
      actionRecorder.append({ type: "process_kill", at: new Date().toISOString(), rawByteOffset: rawOutputBytes });
      term.kill();
    }
    await sleep(250);
  } catch {
    // Final evidence records the inputs attempted before process cleanup failed.
  }
}

// A SILENT HANG this driver used to be capable of. The loop below had no
// deadline: it waited forever for a composer that satisfied every predicate at
// once. Any screen that keeps a matching fragment in the recognised tail — a
// stale dialog, an approval that is never dismissed, or tool output containing
// the literal `[r]` / `[t]` that `trustUp` matches — parks the driver until the
// batch runner's outer spawn timeout SIGKILLs it, destroying the capture AND the
// JSON verdict and turning a finishable attempt into a runner crash.
// A bounded wait that reports WHY it gave up is always better than a hang: the
// same rule turn-budget.mjs applies to the turn, applied to the composer.
export const COMPOSER_STABLE_WAIT_ENV = "TUI_SIM_COMPOSER_STABLE_WAIT_MS";
export const DEFAULT_COMPOSER_STABLE_WAIT_MS = 60_000;

function composerStableWaitMs() {
  const raw = process.env[COMPOSER_STABLE_WAIT_ENV];
  const value = Number(raw);
  if (raw === undefined || String(raw).trim().length === 0 || !Number.isFinite(value)) {
    return DEFAULT_COMPOSER_STABLE_WAIT_MS;
  }
  return Math.max(0, value);
}

async function waitStableComposer() {
  let stable = 0;
  const budgetMs = composerStableWaitMs();
  const deadline = Date.now() + budgetMs;
  while (!aborted && stable < 2) {
    if (childExited) return false;
    if (Date.now() >= deadline) {
      actionRecorder.append({
        type: "composer_never_stable",
        at: new Date().toISOString(),
        rawByteOffset: rawOutputBytes,
        budgetMs,
      });
      markers.push({
        turn: markers.length,
        typed: false,
        settled: false,
        submitEchoed: false,
        why: "composer-never-stable",
        budgetMs,
        at: buf.length,
      });
      writeCapture();
      aborted = true;
      return false;
    }
    await sleep(600);
    if (composerAvailable(buf) && !trustUp(buf) && !onboardUp(buf) && !approvalUp(buf)) stable++;
    else stable = 0;
  }
  return !aborted;
}

async function sendSetupCommand(command) {
  if (!await waitStableComposer()) return;
  await sleep(300);
  const beforeSetupLen = buf.length;
  writeTerm(command, { step: "setup", phase: "type" });
  await sleep(900);
  if (!promptEchoed(buf.slice(beforeSetupLen), command) && !promptEchoed(buf, command)) {
    markers.push({ turn: -1, typed: false, settled: false, submitEchoed: false, why: "setup-command-never-echoed", setupCommand: command, at: buf.length });
    writeCapture();
    aborted = true;
    return;
  }
  if (command.startsWith("/")) {
    writeTerm("\x1b", { step: "setup", phase: "dismiss-completion", key: "escape" });
    await sleep(120);
  }
  writeTerm("\r", { step: "setup", phase: "submit", key: "enter" });
  await sleep(1400);
}

async function sendTurn(text, idx) {
  if (!await waitStableComposer()) return;
  await sleep(300);
  let typed = false;
  const longPaste = text.includes("\n") || expectsCollapsedPaste(text);
  const preferredPasteMode = process.env.TUI_SIM_PASTE_MODE ?? "clipboard";
  const pasteModes = promptInputAttemptModes(text, preferredPasteMode);
  const maxTypeAttempts = pasteModes.length;
  let inputMode = longPaste ? pasteModes[0] : "typing";
  let inputAttempts = 0;
  for (let attempt = 0; attempt < maxTypeAttempts && !typed; attempt++) {
    inputAttempts = attempt + 1;
    inputMode = longPaste ? pasteModes[attempt] : "typing";
    const beforeTypeLen = buf.length;
    const echoBudgetMs = longPaste
      ? Number(process.env.TUI_SIM_LONG_PASTE_ECHO_WAIT_MS ?? 8000)
      : Number(process.env.TUI_SIM_PROMPT_ECHO_WAIT_MS ?? 1200);
    if (await deliverPromptAndAwaitEcho(
      text,
      pasteModes[attempt],
      { step: "prompt", turn: idx, attempt: attempt + 1 },
      beforeTypeLen,
      echoBudgetMs,
    )) {
      typed = true;
      break;
    }
    if (!composerAvailable(buf)) break;
    writeTerm("\x1b", { step: "prompt", phase: "retry-clear", key: "escape", turn: idx, attempt: attempt + 1 });
    await sleep(400);
  }
  if (!typed) {
    // An overlay still owning the keyboard means the composer never saw the
    // prompt: a startup failure before any model call, not the agent's. Same
    // rule as run-task, from the same predicate, so the two cannot diverge.
    const blockedBy = blockingDialogText(screenNow());
    markers.push({
      turn: idx,
      typed: false,
      settled: false,
      submitEchoed: false,
      why: blockedBy !== undefined ? "startup-dialog-blocked" : "prompt-never-echoed",
      ...(blockedBy !== undefined ? { blockedBy } : {}),
      inputMode,
      inputAttempts,
      at: buf.length,
    });
    writeCapture();
    aborted = true;
    return;
  }
  const beforeRawLen = buf.length;
  await sleep(300);
  writeTerm("\r", { step: "prompt", phase: "submit", key: "enter", turn: idx });
  let submitEchoed = false;
  const submissionEvidence = createPromptSubmissionEvidence(text);
  const submitEchoAttempts = text.includes("\n") || expectsCollapsedPaste(text)
    ? Number(process.env.TUI_SIM_LONG_PASTE_SUBMIT_ECHO_ATTEMPTS ?? 27)
    : Number(process.env.TUI_SIM_PROMPT_SUBMIT_ECHO_ATTEMPTS ?? 10);
  for (let i = 0; i < submitEchoAttempts; i++) {
    await sleep(300);
    const submittedScreen = buf.slice(beforeRawLen);
    ({ submitEchoed } = submissionEvidence.observe(strip(submittedScreen)));
    if (submitEchoed) break;
  }
  if (!submitEchoed) {
    markers.push({
      turn: idx,
      typed,
      settled: false,
      submitEchoed: false,
      why: submissionEvidence.failureReason(),
      inputMode,
      inputAttempts,
      at: buf.length,
    });
    writeCapture();
    aborted = true;
    return;
  }
  const start = Date.now();
  let sawBusy = false;
  let settled = false;
  const noProgressStallMs = configuredNoProgressStallMs(perTurnMs);
  let progressRawLen = beforeRawLen;
  let strippedAfterSubmit = strip(buf.slice(beforeRawLen));
  const progressWatch = createTerminalProgressWatch(buf.slice(beforeRawLen));
  // The SAME per-turn budget policy the single-prompt driver uses: the deadline
  // slides while the terminal is still painting new content, and expiry is
  // classified rather than being an unconditional `settled=false`. This driver's
  // flat `Date.now() - start < perTurnMs` was the last place in the harness
  // where a working turn and a dead turn were cut at the same instant.
  const budgetPolicy = resolveTurnBudgetPolicy(perTurnMs, process.env);
  let budgetExpiry = { reason: "budget-exhausted" };
  const answerBeforeTurn = durableAnswerNow();
  for (;;) {
    const budget = turnBudgetPhase({
      policy: budgetPolicy,
      startedAt: start,
      now: Date.now(),
      lastMeaningfulAt: progressWatch.lastMeaningfulAt,
      // A conversational turn has a simulated user waiting on it; nudging the
      // composer here would race that user's next prompt, so this driver uses
      // the budget only to decide WHEN to stop, never to inject text.
      finalizeIssued: true,
    });
    if (budget.phase === "expired") {
      budgetExpiry = budget;
      break;
    }
    await sleep(1000);
    if (approvalUp(buf)) {
      // Same gesture the single-turn runner uses, for the same reason: bare letters stopped being
      // decisions (consent-gesture.ts), so the overlay opens on its safe option and "once" costs a
      // deliberate move plus Enter. Three left presses reach index 0 from the widest option list;
      // a press at 0 is a no-op and an arrow carries ESC, so it never counts as typing.
      for (let press = 0; press < 3; press += 1) {
        writeTerm("\u001b[D", { step: "approval", phase: "approve-once", key: "leftArrow", turn: idx });
      }
      writeTerm("\r", { step: "approval", phase: "approve-once", key: "enter", turn: idx });
      await sleep(300);
      continue;
    }
    if (buf.length > progressRawLen) {
      const rawIncrement = buf.slice(progressRawLen);
      strippedAfterSubmit += strip(rawIncrement);
      progressRawLen = buf.length;
      updateTerminalProgressWatch(progressWatch, rawIncrement);
      // A long turn against a repainting TUI produces megabytes of frames. The
      // busy/assistant probes only ever read the tail, so keeping the whole
      // history is pure memory growth on a host that must not run out.
      if (strippedAfterSubmit.length > MAX_PROGRESS_BUFFER_CHARS) {
        strippedAfterSubmit = strippedAfterSubmit.slice(-(MAX_PROGRESS_BUFFER_CHARS / 2));
      }
    }
    const after = strippedAfterSubmit;
    const tail = recent(buf);
    if (/working|thinking|Explored|✓ |plan |running/i.test(after)) sawBusy = true;
    const assistantAppeared = /▌ omega|Echo:/i.test(after);
    const readyAgain = /status=ready|cost=\$|type a task/i.test(tail);
    if (noProgressStallMs > 0 && sawBusy && Date.now() - progressWatch.lastMeaningfulAt >= noProgressStallMs) {
      markers.push({
        turn: idx,
        typed,
        settled: false,
        submitEchoed,
        why: "no-meaningful-progress",
        inputMode,
        inputAttempts,
        stallMs: noProgressStallMs,
        lastMeaningfulAgeMs: Date.now() - progressWatch.lastMeaningfulAt,
        at: buf.length,
      });
      writeCapture();
      aborted = true;
      return;
    }
    if ((sawBusy || assistantAppeared) && readyAgain && !/working…/.test(tail)) {
      await sleep(1500);
      settled = true;
      break;
    }
  }
  // Budget expiry is a fact about the harness clock; whether the TURN produced a
  // result is a fact about the agent, and the honest evidence is the durable
  // transcript growing during this turn. Without that growth nothing changes:
  // settled stays false and the turn reports `timeout`.
  const expiry = settled
    ? undefined
    : budgetExpiryDisposition({
        answer: (() => {
          const after = durableAnswerNow();
          return after.trim().length > 0 && after !== answerBeforeTurn ? after : "";
        })(),
        reason: budgetExpiry.reason,
      });
  markers.push({
    turn: idx,
    typed,
    settled: settled || expiry?.settled === true,
    submitEchoed,
    inputMode,
    inputAttempts,
    ...(expiry !== undefined
      ? { why: expiry.why, answerDelivered: expiry.answerDelivered, budgetReason: expiry.budgetReason }
      : {}),
    at: buf.length,
  });
  writeCapture();
  if (buf.length > MAX_LIVE_BUFFER_CHARS) buf = buf.slice(-(MAX_LIVE_BUFFER_CHARS / 2));
}

// Bounded, because this runs BETWEEN EVERY TURN of a conversation and parses a
// capture that grows all run long. An unbounded spawnSync here is a silent hang:
// the driver waits forever, the batch runner's outer timer eventually SIGKILLs
// it, and the capture and JSON verdict for a conversation that may already have
// completed a dozen clean turns are both lost.
const TIMELINE_EXTRACT_TIMEOUT_MS = Number(process.env.TUI_SIM_TIMELINE_TIMEOUT_MS ?? 120_000);

function currentTimeline() {
  writeCapture();
  const run = spawnSync(process.execPath, [resolve(here, "timeline.mjs"), outPath], {
    cwd: here,
    env: process.env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: TIMELINE_EXTRACT_TIMEOUT_MS > 0 ? TIMELINE_EXTRACT_TIMEOUT_MS : undefined,
  });
  if (run.status !== 0 || run.error !== undefined) {
    const detail = run.error?.message ?? String(run.stderr || run.stdout || "").trim().slice(-2000);
    throw new Error(`could not extract the completed TUI answer: ${detail || `exit ${run.status}`}`);
  }
  return JSON.parse(run.stdout);
}

function selectNewAssistantOutput(previousTimeline, timeline, turn) {
  const previousTexts = new Set((previousTimeline?.events ?? [])
    .filter((event) => event?.kind === "assistant_output" && typeof event.text === "string")
    .map((event) => event.text.trim()));
  const newEvents = (timeline?.events ?? []).filter((event) =>
    event?.kind !== "assistant_output"
    || typeof event.text !== "string"
    || !previousTexts.has(event.text.trim())
  );
  return selectAssistantOutput({ ...timeline, events: newEvents }, turn);
}

function generateDynamicPrompt(input) {
  if (dynamicPromptCommand === null) throw new Error("dynamic prompt command is not configured");
  return runDynamicPromptCommand({
    ...dynamicPromptCommand,
    input,
    cwd: here,
    env: process.env,
  });
}

function recordDynamicFailure(turn, error) {
  const detail = error instanceof Error ? error.message : String(error);
  // The detail is free text carrying model output, so it stays in the private
  // capture only. The CLASS is a closed vocabulary and survives the public
  // projection, which is the difference between a diagnosable non-terminal
  // attempt and "dynamic-prompt-failed" with no further information.
  const failureClass = classifyDynamicPromptFailure(error);
  const attempts = Number.isFinite(Number(error?.attempts)) ? Number(error.attempts) : undefined;
  dynamicEvents.push({ turn, ok: false, error: detail, failureClass, attempts });
  markers.push({
    turn,
    typed: false,
    settled: false,
    submitEchoed: false,
    why: "dynamic-prompt-failed",
    failureClass,
    ...(attempts !== undefined ? { attempts } : {}),
    error: detail,
    at: buf.length,
  });
  aborted = true;
  writeCapture();
}

// The SAME startup handshake the single-prompt driver uses. This driver
// previously carried its own copy of the fixed-iteration loop, which is how one
// tau2-telecom attempt spent 12 keystrokes on a terminal that had painted
// nothing and was then recorded as `isolation-not-activated`.
const startupPolicy = resolveStartupHandshakePolicy(process.env);
const startupResult = await performStartupHandshake({
  policy: startupPolicy,
  spawnedAt,
  producedBytes: () => rawOutputBytes,
  screen: () => screenNow(),
  isComposerReady: (screen) => composerReadyText(screen),
  isTrustUp: (screen) => trustUpText(screen),
  isOnboardUp: (screen) => onboardUpText(screen),
  isBusy: (screen) => startupBusyText(screen),
  isConsentConfirmPending: (screen) => consentConfirmPendingText(screen),
  send: (data, meta) => writeTerm(data, meta),
  sleep,
  stopped: () => done || childExited,
  record: (event) => actionRecorder.append({
    ...event,
    at: new Date().toISOString(),
    rawByteOffset: rawOutputBytes,
  }),
});
// Startup is over: the trust ceremony has been answered and `~/.omega` is no
// longer being written. The model call after this point runs fully concurrently.
omegaHomeLock.release();

if (!startupResult.painted) {
  markers.push({
    turn: -1,
    typed: false,
    settled: false,
    submitEchoed: false,
    why: "startup-never-painted",
    firstPaintBudgetMs: startupPolicy.firstPaintWaitMs,
    firstPaintWaitedMs: startupResult.firstPaintMs,
    at: buf.length,
  });
  aborted = true;
  await shutdownPty();
  await dump("startup-never-painted");
  process.exit(0);
}

// The receipt is a durable artifact written once the sandbox preflight
// completes, so wait for it on its OWN deadline rather than inheriting whatever
// the startup handshake left. Identical to run-task.mjs; the assertion below is
// unchanged and still authoritative.
if (isolation !== null && !existsSync(isolation.receiptPath)) {
  const receiptWaitMs = isolationReceiptWaitMs(process.env);
  const receiptDeadline = Date.now() + receiptWaitMs;
  const waitStartedAt = Date.now();
  while (!aborted && !childExited && !existsSync(isolation.receiptPath) && Date.now() < receiptDeadline) {
    await sleep(500);
  }
  actionRecorder.append({
    type: "isolation_receipt_wait",
    at: new Date().toISOString(),
    rawByteOffset: rawOutputBytes,
    budgetMs: receiptWaitMs,
    waitedMs: Date.now() - waitStartedAt,
    appeared: existsSync(isolation.receiptPath),
  });
}

try {
  if (isolation !== null) assertModelIsolationReceipt(isolation.receiptPath, workspace);
} catch (error) {
  markers.push({
    turn: -1,
    typed: false,
    settled: false,
    submitEchoed: false,
    why: "isolation-not-activated",
    isolationError: error instanceof Error ? error.message : String(error),
    at: buf.length,
  });
  aborted = true;
  await shutdownPty();
  await dump("isolation-not-activated");
  process.exit(0);
}

for (const command of setupCommands()) {
  await sendSetupCommand(command);
  if (aborted) break;
}

if (!aborted && dynamicPromptCommand !== null && dynamicInitialPrompt) {
  try {
    const receipt = generateDynamicPrompt({ initial: true });
    dynamicEvents.push({ turn: 0, ok: true, done: receipt.done, reason: receipt.reason, userToolCalls: receipt.userToolCalls, provider: receipt.provider });
    if (receipt.done) throw new Error(`dynamic user ended before the first prompt (${receipt.reason ?? "done"})`);
    prompts.splice(0, prompts.length, receipt.prompt);
  } catch (error) {
    recordDynamicFailure(0, error);
  }
}

let previousDynamicTimeline = { events: [] };
for (let i = 0; i < prompts.length; i++) {
  if (aborted) break;
  await sendTurn(String(prompts[i] ?? ""), i);
  if (aborted) break;
  if (dynamicPromptCommand === null) continue;
  if (i + 1 >= dynamicMaxTurns) {
    recordDynamicFailure(i + 1, new Error(`dynamic conversation exceeded ${dynamicMaxTurns} user turns`));
    break;
  }
  try {
    const timeline = currentTimeline();
    const assistantOutput = selectNewAssistantOutput(previousDynamicTimeline, timeline, i + 1);
    previousDynamicTimeline = timeline;
    if (assistantOutput === undefined) throw new Error(`no completed assistant output was captured for turn ${i + 1}`);
    const terminalFailure = terminalAssistantFailure(assistantOutput);
    if (terminalFailure !== undefined) {
      dynamicEvents.push({
        turn: i + 1,
        ok: true,
        done: true,
        reason: terminalFailure,
        provider: "tui",
      });
      break;
    }
    const receipt = generateDynamicPrompt({ turn: i + 1, assistantOutput });
    dynamicEvents.push({
      turn: i + 1,
      ok: true,
      done: receipt.done,
      reason: receipt.reason,
      userToolCalls: receipt.userToolCalls,
      provider: receipt.provider,
    });
    if (receipt.done) break;
    prompts.push(receipt.prompt);
  } catch (error) {
    recordDynamicFailure(i + 1, error);
    break;
  }
}

await shutdownPty();
await dump("done");
process.exit(0);
