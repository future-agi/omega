import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  configuredNoProgressStallMs,
  createTerminalProgressWatch,
  updateTerminalProgressWatch,
} from "./progress-watch.mjs";
import {
  createPtyCaptureWriter,
  createTerminalTextStripper,
  stripTerminalText,
} from "./pty-capture-writer.mjs";
import { createLiveScreen } from "./live-screen.mjs";
import {
  CORE_MODEL_TOOLS,
  assertModelIsolationReceipt,
  defaultIsolationReceiptPath,
  isolationReceiptWaitMs,
  modelIsolationEnvironment,
  parseIsolationListEnv,
} from "./model-isolation.mjs";
import {
  createPromptSubmissionEvidence,
  promptInputAttemptModes,
  promptInputEchoMatches,
} from "./pty-input-evidence.mjs";
import { resolveOmegaLaunch } from "./omega-bin.mjs";
import { classifyChildExit } from "./agent-launch-preflight.mjs";
import {
  actionDataDigest,
  createPtyActionRecorder,
} from "./pty-action-log.mjs";
import { CAMPAIGN_ID_ENV, requireCampaignId } from "./campaign-integrity.mjs";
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
  turnIdleAgainText,
} from "./startup-screen-predicates.mjs";
import {
  answerIsEmpty,
  continuationPrompt,
  evaluateContinuation,
  resolveContinuationConfig,
} from "./continuation.mjs";
import { durableFinalAssistantAnswer } from "./exact-final-answer.mjs";
import {
  budgetExpiryDisposition,
  finalizePrompt,
  resolveTurnBudgetPolicy,
  turnBudgetPhase,
  OUTER_BOUND_SAFETY_MS,
  TURN_OUTER_BOUND_ENV,
} from "./turn-budget.mjs";
import {
  performStartupHandshake,
  resolveStartupHandshakePolicy,
  startupOverheadBudgetMs,
} from "./startup-handshake.mjs";
import {
  assertCappedTaskHasSingleSubmission,
  assertStrictTaskWorkspaceHasNoActiveSchedules,
  createStrictTaskRuntimeScheduleGuard,
} from "./task-tool-cap.mjs";

export const STRICT_TASK_TOOL_CAP_WITNESS_ENV = "TUI_SIM_STRICT_TASK_TOOL_CAP_WITNESS_PATH";
export const STRICT_TASK_TOOL_CAP_WITNESS_PROTOCOL = "omega-strict-task-tool-cap/v1";
const STRICT_TASK_TOOL_CAP_WITNESS_MAX_BYTES = 4096;

function outsideWorkspace(workspaceRoot, target) {
  const workspace = realpathSync(workspaceRoot);
  const targetParent = realpathSync(dirname(target));
  const resolvedTarget = resolve(targetParent, basename(target));
  const fromWorkspace = relative(workspace, resolvedTarget);
  return fromWorkspace !== "" && (fromWorkspace === ".." || fromWorkspace.startsWith(`..${sep}`) || isAbsolute(fromWorkspace));
}

function privateControlDirectory(stat) {
  return stat.isDirectory() &&
    !stat.isSymbolicLink() &&
    (stat.mode & 0o777) === 0o700 &&
    (typeof process.getuid !== "function" || stat.uid === process.getuid());
}

function controlDirectoryMatches(control) {
  try {
    const current = lstatSync(control.rootPath);
    return privateControlDirectory(current) &&
      current.dev === control.rootDev &&
      current.ino === control.rootIno &&
      realpathSync(control.rootPath) === control.rootPath;
  } catch {
    return false;
  }
}

export function createStrictTaskToolCapControl(outPath, workspaceRoot) {
  try {
    const evidenceParent = realpathSync(dirname(resolve(outPath)));
    const prospectiveTarget = resolve(evidenceParent, ".omega-strict-task-tool-cap-control");
    if (!outsideWorkspace(workspaceRoot, prospectiveTarget)) throw new Error("inside-workspace");
    const rootPath = mkdtempSync(resolve(evidenceParent, ".omega-strict-task-tool-cap-"));
    chmodSync(rootPath, 0o700);
    const root = lstatSync(rootPath);
    if (!privateControlDirectory(root) || realpathSync(rootPath) !== rootPath) throw new Error("unsafe-control-root");
    const witnessPath = resolve(rootPath, "witness.json");
    if (existsSync(witnessPath)) throw new Error("preexisting-target");
    return Object.freeze({
      rootPath,
      witnessPath,
      rootDev: root.dev,
      rootIno: root.ino,
    });
  } catch {
    throw new Error("A strict task tool-cap witness requires a fresh private control directory outside the model workspace.");
  }
}

function witnessFailure(reason) {
  return Object.freeze({ ok: false, reason });
}

export function validateStrictTaskToolCapWitness({ witnessPath, expectedLimit, control }) {
  if (
    control === undefined ||
    control.witnessPath !== witnessPath ||
    dirname(witnessPath) !== control.rootPath ||
    basename(witnessPath) !== "witness.json" ||
    !controlDirectoryMatches(control)
  ) {
    return witnessFailure("strict-task-tool-cap-witness-invalid");
  }
  let initial;
  try {
    initial = lstatSync(witnessPath);
  } catch (error) {
    return witnessFailure(error?.code === "ENOENT"
      ? "strict-task-tool-cap-witness-missing"
      : "strict-task-tool-cap-witness-invalid");
  }
  if (
    initial.isSymbolicLink() ||
    !initial.isFile() ||
    initial.nlink !== 1 ||
    (initial.mode & 0o777) !== 0o600 ||
    (typeof process.getuid === "function" && initial.uid !== process.getuid()) ||
    !Number.isSafeInteger(initial.size) ||
    initial.size < 1 ||
    initial.size > STRICT_TASK_TOOL_CAP_WITNESS_MAX_BYTES
  ) {
    return witnessFailure("strict-task-tool-cap-witness-invalid");
  }

  let descriptor;
  let raw;
  let opened;
  try {
    const flags = constants.O_RDONLY |
      (Number.isInteger(constants.O_NOFOLLOW) ? constants.O_NOFOLLOW : 0) |
      (Number.isInteger(constants.O_NONBLOCK) ? constants.O_NONBLOCK : 0) |
      (Number.isInteger(constants.O_CLOEXEC) ? constants.O_CLOEXEC : 0);
    descriptor = openSync(witnessPath, flags);
    opened = fstatSync(descriptor);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      (opened.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" && opened.uid !== process.getuid()) ||
      opened.dev !== initial.dev ||
      opened.ino !== initial.ino ||
      opened.size !== initial.size
    ) {
      return witnessFailure("strict-task-tool-cap-witness-invalid");
    }
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const final = fstatSync(descriptor);
    if (
      offset !== opened.size ||
      final.dev !== opened.dev ||
      final.ino !== opened.ino ||
      final.size !== opened.size ||
      final.mtimeMs !== opened.mtimeMs ||
      final.ctimeMs !== opened.ctimeMs
    ) {
      return witnessFailure("strict-task-tool-cap-witness-invalid");
    }
    raw = bytes.subarray(0, offset).toString("utf8");
  } catch {
    return witnessFailure("strict-task-tool-cap-witness-invalid");
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* best-effort descriptor cleanup */ }
    }
  }
  try {
    const finalTarget = lstatSync(witnessPath);
    if (
      opened === undefined ||
      !controlDirectoryMatches(control) ||
      finalTarget.isSymbolicLink() ||
      !finalTarget.isFile() ||
      finalTarget.nlink !== 1 ||
      (finalTarget.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" && finalTarget.uid !== process.getuid()) ||
      finalTarget.dev !== opened.dev ||
      finalTarget.ino !== opened.ino ||
      finalTarget.size !== opened.size ||
      finalTarget.mtimeMs !== opened.mtimeMs ||
      finalTarget.ctimeMs !== opened.ctimeMs
    ) {
      return witnessFailure("strict-task-tool-cap-witness-invalid");
    }
  } catch {
    return witnessFailure("strict-task-tool-cap-witness-invalid");
  }

  let witness;
  try {
    witness = JSON.parse(raw);
  } catch {
    return witnessFailure("strict-task-tool-cap-witness-invalid");
  }
  const fields = witness !== null && typeof witness === "object" && !Array.isArray(witness)
    ? Object.keys(witness).sort()
    : [];
  if (
    fields.join(",") !== "admitted,deniedResultCount,limit,protocol,remaining" ||
    witness.protocol !== STRICT_TASK_TOOL_CAP_WITNESS_PROTOCOL ||
    ![witness.limit, witness.admitted, witness.remaining, witness.deniedResultCount]
      .every((value) => Number.isSafeInteger(value) && value >= 0)
  ) {
    return witnessFailure("strict-task-tool-cap-witness-invalid");
  }
  const canonical = `${JSON.stringify({
    protocol: witness.protocol,
    limit: witness.limit,
    admitted: witness.admitted,
    remaining: witness.remaining,
    deniedResultCount: witness.deniedResultCount,
  })}\n`;
  if (raw !== canonical) {
    return witnessFailure("strict-task-tool-cap-witness-invalid");
  }
  if (witness.limit !== expectedLimit) {
    return witnessFailure("strict-task-tool-cap-witness-mismatched");
  }
  if (witness.admitted > witness.limit) {
    return witnessFailure("strict-task-tool-cap-witness-over-limit");
  }
  if (witness.admitted + witness.remaining !== witness.limit) {
    return witnessFailure("strict-task-tool-cap-witness-mismatched");
  }
  return Object.freeze({ ok: true, witness: Object.freeze({ ...witness }) });
}

export function captureEvidenceReceipt(finalizedCapture) {
  return {
    format: finalizedCapture.format,
    manifest: finalizedCapture.manifestPath,
    exactBytes: finalizedCapture.rawBytes,
    sha256: finalizedCapture.rawSha256,
    segmentCount: finalizedCapture.segmentCount,
    referencedCompressedBytes: finalizedCapture.referencedCompressedBytes,
    uniqueCompressedBytes: finalizedCapture.uniqueCompressedBytes,
    uniqueBlobCount: finalizedCapture.uniqueBlobCount,
  };
}

const isMain = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
const pty = await import("node-pty").catch(() => undefined);

if (!pty?.spawn) {
  console.error("node-pty is required. Run `npm install` in bench/harnesses/tui-real-simulation/pty-harness.");
  process.exit(2);
}

const prompt = process.argv[2] ?? "";
const timeoutMs = Number(process.argv[3] ?? 120000);
const outPath = process.argv[4] ?? "/tmp/omega-task.raw";
const extra = process.argv.slice(5);
const workspace = process.env.PTY_WS ?? process.cwd();
assertCappedTaskHasSingleSubmission({ env: process.env });
assertStrictTaskWorkspaceHasNoActiveSchedules({ env: process.env, workspaceRoot: workspace });
const strictTaskToolCapEnabled = String(process.env.TUI_SIM_STRICT_TASK_TOOL_CAP ?? "").trim() === "1";
const strictTaskToolCapLimit = strictTaskToolCapEnabled
  ? Number.parseInt(String(process.env.OMEGA_MAX_TOOL_CALLS_PER_TURN), 10)
  : undefined;
const strictTaskToolCapControl = strictTaskToolCapEnabled
  ? createStrictTaskToolCapControl(outPath, workspace)
  : undefined;
const strictTaskToolCapWitness = strictTaskToolCapControl?.witnessPath;
const strictTaskRuntimeScheduleGuard = createStrictTaskRuntimeScheduleGuard({
  env: process.env,
  workspaceRoot: workspace,
});
const omegaLaunch = resolveOmegaLaunch();
const backend = process.env.TUI_SIM_BACKEND ?? "anthropic";
const here = dirname(fileURLToPath(import.meta.url));
const benchmarkAcceptance = process.env.TUI_SIM_BENCHMARK_ACCEPTANCE === "1";
const campaignId = String(process.env[CAMPAIGN_ID_ENV] ?? "").trim().length > 0
  ? requireCampaignId(process.env[CAMPAIGN_ID_ENV], CAMPAIGN_ID_ENV)
  : undefined;
// Bounded harness-side continuation policy. When a turn settles with an EMPTY
// final answer and the deliverable is not yet complete, auto-issue a GENERIC
// nudge up to N times WITHIN the same per-task wall-clock budget. The emptiness
// signal reads the SAME durable session-store answer batch-drive grades, so the
// continuation decision is consistent with the final grade.
const continuationConfig = resolveContinuationConfig(process.env);
const continuationSessionId = (process.env.TUI_SIM_SESSION_ID ?? "").trim();
const continuationWorkspace = (process.env.TUI_SIM_SESSION_WORKSPACE ?? "").trim() || workspace;
let continuationsUsed = 0;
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
const strip = stripTerminalText;
// REMOVED: `recent(buf)` — the 1800-char scrollback tail every screen predicate here used to
// read. It is not a screen. A redrawing TUI keeps several repaints inside that window at once,
// so a predicate over it answers about frames that are no longer displayed: `working…` from
// before the answer (the turn then never settles), or an approval overlay that has already
// closed (the driver then sends Down+Enter into a LIVE COMPOSER and submits the operator's
// prompt as a consent gesture). Every predicate now reads `liveScreen.text()`, the emulator
// viewport — which is what run-convo.mjs has done since it hit the same defect. If you find
// yourself re-adding a byte-tail helper, the thing you actually want is `liveScreen.text()`.
function promptEchoed(buf, text) {
  return promptInputEchoMatches(strip(buf), text);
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
  // Under the same lock as the paste. A restore is a `pbcopy` like any other,
  // so an unlocked one would overwrite the prompt a CONCURRENT task had just
  // staged and is about to Ctrl-V.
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
 * The clipboard deliveries are the whole reason this is one function: `pbcopy`
 * and the Ctrl-V that consumes it are two separate events, and the TUI reads
 * the clipboard when it processes the byte — so the critical section runs from
 * before the copy to after the echo proves the paste landed. Typed deliveries
 * take no lock; nothing outside this process can observe them.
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
  if (strictTaskToolCapWitness !== undefined) {
    env[STRICT_TASK_TOOL_CAP_WITNESS_ENV] = strictTaskToolCapWitness;
  } else {
    delete env[STRICT_TASK_TOOL_CAP_WITNESS_ENV];
  }
  env.PYTHONNOUSERSITE = process.env.PYTHONNOUSERSITE ?? "1";
  if (process.env.TUI_SIM_KEEP_PYTHONPATH !== "1") {
    delete env.PYTHONPATH;
  }
  // A measured run keeps the checks of a finished answer; an ordinary chat runs none (packages/cli/src/chat/answer-checks.ts).
  env.OMEGA_CHAT_ANSWER_CHECKS ??= "on";
  // Harness-only continuation controls must not leak into the model process.
  delete env.TUI_SIM_MAX_CONTINUATIONS;
  delete env.TUI_SIM_CONTINUATIONS;
  delete env.TUI_SIM_SESSION_ID;
  delete env.TUI_SIM_SESSION_WORKSPACE;
  return env;
}

const args = [...omegaLaunch.argsPrefix, "chat", "--backend", backend, "--no-onboarding", ...extra];
const actionRecorder = createPtyActionRecorder(`${outPath}.actions.jsonl`, { campaignId });
const spawnedAt = Date.now();
// Held from spawn until the startup handshake returns, and released there.
//
// `--trust-directory trusted` answers the first-run ceremony during startup by
// appending to `~/.omega/directory-trust/decisions.json` — one machine-global
// hash-chained log, rewritten whole. The write is atomic, so the chain never
// corrupts; what two concurrent startups lose is an ENTRY, because both read the
// same tail and the last rename wins. The task whose entry vanished then sits at
// the trust overlay until it times out and reports `prompt-never-echoed`, which
// reads as the model refusing to answer. Serializing startup is the price of
// that not happening.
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
const term = pty.spawn(omegaLaunch.executable, args, {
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
  args,
  cwd: workspace,
  pid: term.pid,
  columns: Number(process.env.TUI_SIM_COLS ?? 100),
  rows: Number(process.env.TUI_SIM_ROWS ?? 40),
});

const capture = createPtyCaptureWriter(outPath);
// Same geometry as the PTY, so the emulator's viewport IS the terminal's viewport.
//
// `recent(buf)` is SCROLLBACK, not a screen. A redrawing TUI paints `working…`, then paints the
// answer, then paints the idle footer -- and all three frames are still in the byte tail. Once the
// stream goes quiet the 1800-char window FREEZES with the stale `working…` in it, so the settle
// condition below could never become true and every turn burned its full wall clock. Verified on
// `tenk-preflight2/codex.raw`: the tail says `working…` present + ready present; the viewport says
// `working…` absent + ready present. run-convo.mjs already fixed exactly this and its comment says
// "See live-screen.mjs" -- this driver never got the same treatment.
const liveScreen = createLiveScreen({
  columns: Number(process.env.TUI_SIM_COLS ?? 100),
  rows: Number(process.env.TUI_SIM_ROWS ?? 40),
});
const MAX_LIVE_BUFFER_CHARS = 256 * 1024;
const MAX_PROGRESS_BUFFER_CHARS = 512 * 1024;
let buf = "";
let boundLiveBuffer = false;
let progressStripper;
let pendingProgressText = "";
let pendingProgressRaw = "";
let rawOutputBytes = 0;
// Screen predicates live in `startup-screen-predicates.mjs` — shared with `run-convo.mjs`, because
// the two copies drifted and the drift decided whether a keystroke hit a modal or the composer.
const composerReady = () => composerReadyText(liveScreen.text());
const composerAvailable = () => composerAvailableText(liveScreen.text());
const trustUp = () => trustUpText(liveScreen.text());
const onboardUp = () => onboardUpText(liveScreen.text());
const approvalUp = () => approvalUpText(liveScreen.text());

let done = false;
let childExited = false;
let finishPromise;
let typed = false;
let submitEchoed = false;
let strictTaskRuntimeWatchdog;
let turnStartedAt;
function writeTerm(data, meta = {}, allowFinishing = false) {
  if ((done && !allowFinishing) || childExited) return false;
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
function finish(why, typed, settled, extra = {}) {
  if (finishPromise !== undefined) return finishPromise;
  // Every provider-attempt result needs a comparable wall-clock measure, not only timeout paths.
  // Capture it when finalization is requested so shutdown/capture cleanup does not inflate the
  // model turn. Startup-only failures intentionally have no turn clock because no prompt ran.
  if (turnStartedAt !== undefined && !Number.isSafeInteger(extra.elapsedMs)) {
    extra = { ...extra, elapsedMs: Math.max(0, Date.now() - turnStartedAt) };
  }
  const strictTaskRuntimeCheck = strictTaskRuntimeScheduleGuard.check();
  if (!strictTaskRuntimeCheck.ok) {
    why = "strict-task-cap-runtime-violation";
    settled = false;
    extra = {
      ...extra,
      strictTaskCapRuntimeInvariant: false,
      runtimeViolation: strictTaskRuntimeCheck.reason,
    };
  }
  done = true;
  finishPromise = (async () => {
    actionRecorder.append({
      type: "finish_requested",
      at: new Date().toISOString(),
      rawByteOffset: rawOutputBytes,
      why,
      typed,
      settled,
      ...extra,
    });
    capture.checkpoint();
    actionRecorder.append({ type: "capture_checkpoint", at: new Date().toISOString(), rawByteOffset: rawOutputBytes });
    // A runner that finishes before the handshake released the home lock must
    // not carry it into shutdown; every other task would wait out its deadline.
    omegaHomeLock.release();
    await restoreClipboard();
    try {
      writeTerm("\x03", { step: "shutdown", phase: "interrupt-one", key: "ctrl-c" }, true);
      await sleep(150);
      writeTerm("\x03", { step: "shutdown", phase: "interrupt-two", key: "ctrl-c" }, true);
      await sleep(150);
      actionRecorder.append({ type: "process_kill", at: new Date().toISOString(), rawByteOffset: rawOutputBytes });
      term.kill();
    } catch {
      // Best effort cleanup.
    }
    await sleep(250);
    const finalizedCapture = await capture.finalize();
    if (strictTaskToolCapWitness !== undefined) {
      const validation = validateStrictTaskToolCapWitness({
        witnessPath: strictTaskToolCapWitness,
        expectedLimit: strictTaskToolCapLimit,
        control: strictTaskToolCapControl,
      });
      actionRecorder.append({
        type: "strict_task_tool_cap_witness_validated",
        at: new Date().toISOString(),
        rawByteOffset: rawOutputBytes,
        ok: validation.ok,
        ...(validation.ok ? validation.witness : { reason: validation.reason }),
      });
      if (validation.ok) {
        extra = {
          ...extra,
          strictTaskToolCapWitness: validation.witness,
          ...(extra.strictTaskCapRuntimeInvariant === undefined
            ? { strictTaskCapRuntimeInvariant: true }
            : {}),
        };
      } else {
        why = "strict-task-cap-runtime-violation";
        settled = false;
        extra = {
          ...extra,
          strictTaskCapRuntimeInvariant: false,
          strictTaskToolCapWitnessViolation: validation.reason,
          ...(extra.runtimeViolation === undefined ? { runtimeViolation: validation.reason } : {}),
        };
      }
    }
    if (strictTaskRuntimeScheduleGuard.enabled) {
      const finalStrictTaskRuntimeCheck = strictTaskRuntimeScheduleGuard.check();
      actionRecorder.append({
        type: "strict_task_cap_runtime_final_check",
        at: new Date().toISOString(),
        rawByteOffset: rawOutputBytes,
        ok: finalStrictTaskRuntimeCheck.ok,
        ...(!finalStrictTaskRuntimeCheck.ok ? { reason: finalStrictTaskRuntimeCheck.reason } : {}),
      });
      if (!finalStrictTaskRuntimeCheck.ok) {
        why = "strict-task-cap-runtime-violation";
        settled = false;
        extra = {
          ...extra,
          strictTaskCapRuntimeInvariant: false,
          runtimeViolation: finalStrictTaskRuntimeCheck.reason,
        };
      }
    }
    if (strictTaskRuntimeWatchdog !== undefined) {
      clearInterval(strictTaskRuntimeWatchdog);
      strictTaskRuntimeWatchdog = undefined;
    }
    const actions = actionRecorder.finalize(finalizedCapture);
    console.log(JSON.stringify({
      ok: typed && settled,
      typed,
      settled,
      why,
      out: outPath,
      ...(campaignId === undefined ? {} : { campaignId }),
      ...extra,
      capture: captureEvidenceReceipt(finalizedCapture),
      actions,
    }));
    process.exit(0);
  })();
  return finishPromise;
}
if (strictTaskRuntimeScheduleGuard.enabled) {
  actionRecorder.append({
    type: "strict_task_cap_runtime_guard_armed",
    at: new Date().toISOString(),
    rawByteOffset: rawOutputBytes,
  });
  strictTaskRuntimeWatchdog = setInterval(() => {
    const check = strictTaskRuntimeScheduleGuard.check();
    if (check.ok) return;
    void finish("strict-task-cap-runtime-violation", typed, false, {
      submitEchoed,
      strictTaskCapRuntimeInvariant: false,
      runtimeViolation: check.reason,
    });
  }, 250);
  strictTaskRuntimeWatchdog.unref?.();
}
term.onData((chunk) => {
  capture.append(chunk);
  liveScreen.write(chunk);
  rawOutputBytes += Buffer.byteLength(chunk, "utf8");
  buf += chunk;
  if (progressStripper !== undefined) {
    pendingProgressText += progressStripper.write(chunk);
    pendingProgressRaw += chunk;
  }
  if (boundLiveBuffer && buf.length > MAX_LIVE_BUFFER_CHARS) {
    buf = buf.slice(-(MAX_LIVE_BUFFER_CHARS / 2));
  }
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
    // A child that dies BEFORE the prompt was submitted is not a failed turn — nothing was ever
    // asked of the model — and calling both cases `child-exited` is how 23 live attempts hid a CLI
    // that could not load. The split is structural; the diagnostic is evidence attached to it.
    const exit = classifyChildExit({ promptTyped: typed, screenText: buf });
    void finish(exit.why, typed, false, {
      submitEchoed,
      exitCode: event.exitCode,
      signal: event.signal,
      ...(exit.runtimeLoadFailure === true ? { runtimeLoadFailure: true } : {}),
      ...(exit.startupDiagnostic !== undefined ? { startupDiagnostic: exit.startupDiagnostic } : {}),
    });
  }, 250);
});

// ── HARD DEADLINE ───────────────────────────────────────────────────────────────────────────────
// Same guard as run-convo.mjs, and this driver needed it MORE: run-convo at least received
// `TUI_SIM_TURN_OUTER_BOUND_MS` and used it to cap turn planning. run-task did not read the outer
// bound at all, so nothing in this process knew when the supervisor expected it to be dead.
//
// `batch-drive` spawns us with `spawnSync(..., { timeout })`. That timeout signals the DIRECT child
// only; our grandchild (the `omega` CLI under the PTY) survives holding the inherited stdout pipe,
// and `spawnSync` blocks on an EOF that never comes. Measured on the sibling driver 2026-08-21: a
// 230 s task with a 7.9 min bound slept 99 MINUTES at 0.0% CPU, and only a manual process-GROUP
// kill released it.
//
// A supervisor that cannot reliably kill must not be the only thing that can.
const outerBoundMs = Number(process.env[TURN_OUTER_BOUND_ENV] ?? 0);
if (Number.isFinite(outerBoundMs) && outerBoundMs > 0) {
  // Fire before the supervisor's own timer so a verdict still reaches disk. Being SIGKILLed loses
  // the capture AND the JSON verdict, turning a diagnosable hang into a bare runner crash.
  const fireAtMs = Math.max(1_000, outerBoundMs - OUTER_BOUND_SAFETY_MS);
  const watchdog = setTimeout(() => {
    actionRecorder.append({
      type: "outer_bound_exceeded",
      at: new Date().toISOString(),
      rawByteOffset: rawOutputBytes,
      outerBoundMs,
      firedAfterMs: fireAtMs,
    });
    // The GROUP, not the pid: killing the child alone leaves the grandchild that caused the hang.
    try {
      process.kill(-term.pid, "SIGKILL");
    } catch {
      try { term.kill(); } catch { /* already gone */ }
    }
    void finish("outer-bound-exceeded", typed, false, { submitEchoed, outerBoundMs });
  }, fireAtMs);
  watchdog.unref?.();
}

// Startup is a HANDSHAKE, not a fixed number of blind keystrokes: nothing is
// typed until the child has painted, and the dialog phase is bounded by a
// deadline measured from first paint. See startup-handshake.mjs for the three
// live attempts this replaces, where 10-12 keystrokes were written into a
// terminal that had emitted nothing and one of them was submitted as the task.
const startupPolicy = resolveStartupHandshakePolicy(process.env);
const startupResult = await performStartupHandshake({
  policy: startupPolicy,
  spawnedAt,
  producedBytes: () => rawOutputBytes,
  screen: () => liveScreen.text(),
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
// longer being written. Everything expensive — the model call — happens after
// this point and runs fully concurrently.
omegaHomeLock.release();

// "The TUI never started" and "the TUI started and skipped its sandbox" are
// different facts. Only the second is a security signal, and reporting the first
// as the second is why three live attempts blamed the isolation gate for a slow
// boot. The gate below is unchanged and still runs on every painted startup.
if (!startupResult.painted && !done && !childExited) {
  await finish("startup-never-painted", false, false, {
    firstPaintBudgetMs: startupPolicy.firstPaintWaitMs,
    firstPaintWaitedMs: startupResult.firstPaintMs,
  });
}

// The receipt is a durable artifact, so wait for it on its OWN deadline instead
// of inheriting whatever was left of the startup composer loop's fixed budget.
// A TUI still painting `⠏ starting` under host contention is a slow machine, not
// a missing sandbox. The assertion below is unchanged and still authoritative.
if (isolation !== null && !existsSync(isolation.receiptPath)) {
  const receiptWaitMs = isolationReceiptWaitMs(process.env);
  const receiptDeadline = Date.now() + receiptWaitMs;
  const waitStartedAt = Date.now();
  while (!done && !childExited && !existsSync(isolation.receiptPath) && Date.now() < receiptDeadline) {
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
  await finish("isolation-not-activated", false, false, {
    isolationError: error instanceof Error ? error.message : String(error),
  });
}

if (prompt.length === 0) {
  await sleep(800);
  await finish("startup-only", false, false);
}

let stable = 0;
for (let i = 0; i < 20 && stable < 2; i++) {
  await sleep(600);
  if (composerReady() && !trustUp() && !onboardUp() && !approvalUp()) stable++;
  else stable = 0;
}
await sleep(400);

for (const command of setupCommands()) {
  const beforeSetupLen = buf.length;
  writeTerm(command, { step: "setup", phase: "type" });
  await sleep(900);
  if (!promptEchoed(buf.slice(beforeSetupLen), command) && !promptEchoed(buf, command)) {
    await finish("setup-command-never-echoed", false, false, { setupCommand: command });
  }
  if (command.startsWith("/")) {
    writeTerm("\x1b", { step: "setup", phase: "dismiss-completion", key: "escape" });
    await sleep(120);
  }
  writeTerm("\r", { step: "setup", phase: "submit", key: "enter" });
  await sleep(1400);
  waitStableAfterSetup:
  for (let i = 0; i < 10; i++) {
    if (composerReady() && !trustUp() && !onboardUp() && !approvalUp()) break waitStableAfterSetup;
    await sleep(300);
  }
}

const longPaste = prompt.includes("\n") || expectsCollapsedPaste(prompt);
const preferredPasteMode = process.env.TUI_SIM_PASTE_MODE ?? "clipboard";
const pasteModes = promptInputAttemptModes(prompt, preferredPasteMode);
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
    prompt,
    pasteModes[attempt],
    { step: "prompt", attempt: attempt + 1 },
    beforeTypeLen,
    echoBudgetMs,
  )) {
    typed = true;
    break;
  }
  if (!composerAvailable()) break;
  writeTerm("\x1b", { step: "prompt", phase: "retry-clear", key: "escape", attempt: attempt + 1 });
  await sleep(400);
}

if (!typed) {
  // Name the fact, not the symptom. An overlay still owning the keyboard means
  // the composer never saw the prompt, so this is a startup failure BEFORE any
  // model call — not the agent declining to answer. See `blockingDialogText`.
  const blockedBy = blockingDialogText(liveScreen.text());
  if (blockedBy !== undefined) {
    await finish("startup-dialog-blocked", false, false, { blockedBy, inputMode, inputAttempts });
  }
  await finish("prompt-never-echoed", false, false, { inputMode, inputAttempts });
}

await sleep(300);
const beforeSubmitLen = buf.length;
writeTerm("\r", { step: "prompt", phase: "submit", key: "enter" });

const submissionEvidence = createPromptSubmissionEvidence(prompt);
const submitEchoAttempts = prompt.includes("\n") || expectsCollapsedPaste(prompt)
  ? Number(process.env.TUI_SIM_LONG_PASTE_SUBMIT_ECHO_ATTEMPTS ?? 27)
  : Number(process.env.TUI_SIM_PROMPT_SUBMIT_ECHO_ATTEMPTS ?? 10);
for (let i = 0; i < submitEchoAttempts; i++) {
  await sleep(300);
  const submittedScreen = buf.slice(beforeSubmitLen);
  ({ submitEchoed } = submissionEvidence.observe(strip(submittedScreen)));
  if (submitEchoed) break;
}
if (!submitEchoed) {
  await finish(submissionEvidence.failureReason(), true, false, { submitEchoed: false, inputMode, inputAttempts });
}

// Type + submit a GENERIC nudge into the live composer, in the same
// process/session so the agent keeps its full context. Returns true when the
// nudge was accepted (echoed + submitted). `text` must come from a fixed
// no-argument constant (continuationPrompt/finalizePrompt) so it is
// structurally incapable of carrying task-specific content.
//
// Every attempt starts by purging the composer draft with Ctrl-U. A nudge
// whose echo never confirmed (the composer is repainted by live tool cards
// while the turn runs, so a landed echo can be missed) left its typed text in
// the box, and the next injection concatenated onto it — measured on a live
// GAIA run: a "/stop" that never echoed stayed in the composer, the retry
// typed a second "/stop" onto it, and Enter produced "No command /stop/stop —
// did you mean /stop" — nothing interrupted, nothing sent to the model, the
// finalization lost. Ctrl-U kills the draft line (the cursor sits at the end
// after a type), is a no-op on an empty composer, and — unlike Esc — never
// interrupts a running turn, so it is the one clear that is safe in every
// composer state, busy or idle, and independent of how the next text is
// delivered (typed, clipboard or bracketed paste all land in the same draft).
const purgeComposerDraft = (step, phase, attempt) => {
  writeTerm("\x15", { step, phase, key: "ctrl-u", attempt });
};
async function submitNudgePrompt(text, step, options = {}) {
  const modes = promptInputAttemptModes(text, process.env.TUI_SIM_PASTE_MODE ?? "clipboard");
  let accepted = false;
  for (let attempt = 0; attempt < modes.length && !accepted; attempt++) {
    purgeComposerDraft(step, "pre-clear", attempt + 1);
    await sleep(150);
    const beforeType = buf.length;
    const budget = Number(options.echoWaitMs ?? process.env.TUI_SIM_PROMPT_ECHO_WAIT_MS ?? 1200);
    if (await deliverPromptAndAwaitEcho(
      text,
      modes[attempt],
      { step, phase: "type", attempt: attempt + 1 },
      beforeType,
      budget,
    )) {
      accepted = true;
      break;
    }
    // Purge the residue of THIS failed attempt before anything else can build
    // on it — the busy path used to just break, leaving the mistyped text in
    // the composer for the next nudge to concatenate onto.
    purgeComposerDraft(step, "retry-clear", attempt + 1);
    if (!composerAvailable()) break;
    writeTerm("\x1b", { step, phase: "retry-clear", key: "escape", attempt: attempt + 1 });
    await sleep(400);
  }
  if (!accepted) return false;
  await sleep(300);
  const beforeSubmit = buf.length;
  writeTerm("\r", { step, phase: "submit", key: "enter" });
  const evidence = createPromptSubmissionEvidence(text);
  const attempts = Number(process.env.TUI_SIM_PROMPT_SUBMIT_ECHO_ATTEMPTS ?? 10);
  let submitted = false;
  for (let i = 0; i < attempts; i++) {
    await sleep(300);
    ({ submitEchoed: submitted } = evidence.observe(strip(buf.slice(beforeSubmit))));
    if (submitted) break;
  }
  return submitted;
}

function submitContinuationPrompt() {
  return submitNudgePrompt(continuationPrompt(), "continuation");
}

/** The durable final answer batch-drive will grade — the only honest evidence
 *  that this attempt produced a result. Empty string when no session identity
 *  was supplied (behaviour then matches the pre-budget-policy driver exactly). */
function durableAnswerNow() {
  if (continuationSessionId.length === 0) return "";
  return durableFinalAssistantAnswer({ workspace: continuationWorkspace, sessionId: continuationSessionId });
}

/**
 * Budget is nearly gone and no answer exists yet. Interrupt the in-flight turn
 * with the TUI's own documented barge-in command and ask for a best final
 * answer, so an out-of-clock attempt yields a gradeable result instead of a
 * kill. `/stop` is the product's supported interrupt (chat-command.ts: "Ctrl-C,
 * /stop, or /cancel to interrupt"), and the following prompt is folded with a
 * barge-in frame carrying the interrupted turn's context — the same design codex
 * CLI and Claude Code use for mid-turn steering, and the same "ask for the final
 * answer when the step budget runs out" contract as smolagents'
 * provide_final_answer.
 */
async function requestFinalAnswer() {
  // The composer is being repainted by live tool cards while the turn runs, so
  // the echo of an interrupt needs a longer window than a prompt typed at an
  // idle composer. Measured: webvoyager-google-map-33 lost its finalization to
  // a 1200 ms echo budget while the screen was churning.
  const echoWaitMs = Number(process.env.TUI_SIM_FINALIZE_ECHO_WAIT_MS ?? 5000);
  const stopped = await submitNudgePrompt("/stop", "finalize-interrupt", { echoWaitMs });
  if (!stopped) return false;
  // The interrupt has to land before the composer will accept the next turn.
  const settleBudgetMs = Number(process.env.TUI_SIM_FINALIZE_INTERRUPT_WAIT_MS ?? 6000);
  const settleDeadline = Date.now() + settleBudgetMs;
  while (Date.now() < settleDeadline) {
    await sleep(500);
    if (composerAvailable()) break;
  }
  return submitNudgePrompt(finalizePrompt(), "finalize", { echoWaitMs });
}

const start = Date.now();
turnStartedAt = start;
let sawBusy = false;
let assistantAppeared = false;
let failureAppeared = false;
let lastCaptureAt = 0;
const noProgressStallMs = configuredNoProgressStallMs(timeoutMs);
progressStripper = createTerminalTextStripper();
let strippedAfterSubmit = progressStripper.write(buf.slice(beforeSubmitLen));
if (strippedAfterSubmit.length > MAX_PROGRESS_BUFFER_CHARS) {
  strippedAfterSubmit = strippedAfterSubmit.slice(-MAX_PROGRESS_BUFFER_CHARS);
}
let progressWatch = createTerminalProgressWatch(buf.slice(beforeSubmitLen));
// The per-turn budget is a POLICY, not a bare wall clock: it slides forward
// while the terminal is still painting new content (bounded by a hard ceiling),
// reserves a window at the end to ask for a final answer, and treats expiry
// after a delivered answer as terminal. See turn-budget.mjs for the defect this
// replaces.
const budgetPolicy = resolveTurnBudgetPolicy(timeoutMs, process.env);
let finalizeIssued = false;
// WHEN the nudge landed, so the answer it asked for gets a bounded window of its
// own instead of being cut at the deadline that triggered the ask.
let finalizeIssuedAt;
let finalizeAttempts = 0;
const MAX_FINALIZE_ATTEMPTS = 3;
let budgetExpiry = { reason: "budget-exhausted" };
boundLiveBuffer = true;
if (buf.length > MAX_LIVE_BUFFER_CHARS) buf = buf.slice(-(MAX_LIVE_BUFFER_CHARS / 2));
while (!done) {
  const budget = turnBudgetPhase({
    policy: budgetPolicy,
    startedAt: start,
    now: Date.now(),
    lastMeaningfulAt: progressWatch.lastMeaningfulAt,
    finalizeIssued,
    finalizeIssuedAt,
  });
  if (budget.phase === "expired") {
    budgetExpiry = budget;
    break;
  }
  if (budget.phase === "finalize") {
    finalizeAttempts += 1;
    const answerSoFar = durableAnswerNow();
    const needsAnswer = continuationSessionId.length > 0 && answerIsEmpty(answerSoFar);
    actionRecorder.append({
      type: "turn_finalize_window",
      at: new Date().toISOString(),
      rawByteOffset: rawOutputBytes,
      needsAnswer,
      attempt: finalizeAttempts,
      deadlineAt: budget.deadlineAt,
      elapsedMs: Date.now() - start,
    });
    if (!needsAnswer) {
      // An answer already exists: nothing to ask for, and the window must not
      // reopen every second for the rest of the budget.
      finalizeIssued = true;
      continue;
    }
    const issued = await requestFinalAnswer();
    actionRecorder.append({
      type: "turn_finalize_requested",
      at: new Date().toISOString(),
      rawByteOffset: rawOutputBytes,
      issued,
      attempt: finalizeAttempts,
    });
    if (issued) {
      finalizeIssued = true;
      finalizeIssuedAt = Date.now();
      sawBusy = false;
      assistantAppeared = false;
      failureAppeared = false;
      strippedAfterSubmit = "";
      pendingProgressText = "";
      pendingProgressRaw = "";
      progressStripper = createTerminalTextStripper();
      progressWatch = createTerminalProgressWatch(buf.slice(-MAX_PROGRESS_BUFFER_CHARS));
      continue;
    }
    // The composer was busy or an approval was up. Allow a small, BOUNDED number
    // of retries — the window is worth reopening once the composer frees up —
    // then stop trying, so a failed finalization can never spin and eat the very
    // reserve it exists to protect.
    if (finalizeAttempts >= MAX_FINALIZE_ATTEMPTS) finalizeIssued = true;
    await sleep(1000);
    continue;
  }
  await sleep(1000);
  if (done) break;
  if (Date.now() - lastCaptureAt > 5000) {
    capture.checkpoint();
    actionRecorder.append({ type: "capture_checkpoint", at: new Date().toISOString(), rawByteOffset: rawOutputBytes });
    lastCaptureAt = Date.now();
  }
  if (pendingProgressText.length > 0) {
    strippedAfterSubmit += pendingProgressText;
    pendingProgressText = "";
    updateTerminalProgressWatch(progressWatch, pendingProgressRaw);
    pendingProgressRaw = "";
    if (strippedAfterSubmit.length > MAX_PROGRESS_BUFFER_CHARS) {
      strippedAfterSubmit = strippedAfterSubmit.slice(-(MAX_PROGRESS_BUFFER_CHARS / 2));
    }
  }
  const afterSubmit = strippedAfterSubmit;
  if (approvalUp()) {
    // Answer the approval the way a PERSON now has to. `writeTerm("o")` used to work because bare
    // letters decided; `consent-gesture.ts` made them inert on purpose — a letter is the user
    // talking, and a sentence containing an "o" must never be able to run a shell command. So the
    // driver navigates and commits, exactly like the operator it stands in for.
    //
    // BLOCKER 4 fix (2026-08-18): this used to press LEFT three times on the belief the overlay
    // opens on its safe option with "once" first and "deny" last (`once · session · always · deny`).
    // That is not the shipped order. `ApprovalOverlay.tsx`'s `APPROVAL_PERMISSION_RANK` renders LEAST
    // permissive first — `deny · once · session · always` — and opens ON `deny` (rank 0,
    // `approvalDefaultIndex`/`safeDefaultIndex`). Both LEFT and UP move the highlight BACKWARD
    // (`consent-gesture.ts`'s `isNavigationKey` branch), so pressing LEFT from index 0 clamps at 0 —
    // three presses were three no-ops, and every unattended approval this driver hit landed on `deny`
    // instead of running the command the task expected. Verified against the shipped layout: one
    // press of DOWN (or RIGHT — they are equivalent, both `delta: +1`) from the opening index reaches
    // `once`, the least-permissive GRANT — run this one time, no session or durable approval created.
    // That holds for every option list this overlay renders (the full 4-option menu, the
    // allowPermanent:false 3-option menu, and the 2-option browser-login menu all rank `deny` at 0 and
    // the next-least-permissive option at 1) — unless a request's `allowedDecisions` excludes "once"
    // while including something else, in which case this still reaches whichever option sits one step
    // from `deny`, not necessarily "once". An arrow key carries ESC so it can never be mistaken for
    // typing, which matters because typing at the prompt arms a barrier Enter cannot cross (rule 2,
    // `consent-gesture.ts`).
    writeTerm("\u001b[B", { step: "approval", phase: "approve-once", key: "downArrow" });
    writeTerm("\r", { step: "approval", phase: "approve-once", key: "enter" });
    await sleep(300);
    continue;
  }
  if (/working|thinking|Explored|✓ |plan |running|↻/.test(afterSubmit)) sawBusy = true;
  if (/▌ omega|Echo:/i.test(afterSubmit)) assistantAppeared = true;
  if (/Message failed:|provider rejected|couldn't reach|fetch failed|recovery failed/i.test(afterSubmit)) {
    failureAppeared = true;
  }
  // CURRENT state -> viewport. (`sawBusy`/`assistantAppeared`/`failureAppeared` above are HISTORY
  // -- "did this ever appear" -- and must keep reading `afterSubmit`, or they would un-happen on
  // the next repaint and settle could never fire.)
  const screen = liveScreen.text();
  const readyAgain = turnIdleAgainText(screen);
  if (noProgressStallMs > 0 && sawBusy && Date.now() - progressWatch.lastMeaningfulAt >= noProgressStallMs) {
    await finish("no-meaningful-progress", true, false, {
      submitEchoed,
      inputMode,
      inputAttempts,
      stallMs: noProgressStallMs,
      lastMeaningfulAgeMs: Date.now() - progressWatch.lastMeaningfulAt,
    });
  }
  if ((sawBusy || assistantAppeared || failureAppeared) && readyAgain) {
    await sleep(1600);
    // Turn settled. If the model finished WITHOUT a written answer and the task
    // is not yet gradeable-complete, auto-issue a bounded generic continuation
    // within the SAME per-task wall-clock budget. The emptiness signal reads the
    // durable session-store answer (the same source batch-drive grades); when no
    // session identity was provided the answer is treated as present so behavior
    // is identical to the pre-continuation driver.
    const durableAnswer = continuationSessionId.length > 0
      ? durableFinalAssistantAnswer({ workspace: continuationWorkspace, sessionId: continuationSessionId })
      : undefined;
    const answerEmpty = continuationSessionId.length > 0 ? answerIsEmpty(durableAnswer) : false;
    const remainingBudgetMs = timeoutMs <= 0 ? undefined : timeoutMs - (Date.now() - start);
    const decision = evaluateContinuation({
      config: continuationConfig,
      continuationsUsed,
      // The oracle is graded post-process by batch-drive; the driver knows only
      // whether a written answer exists. AND-ing with answerEmpty guarantees a
      // real answer never triggers a continuation.
      oracleComplete: undefined,
      answerEmpty,
      remainingBudgetMs,
    });
    if (decision.continue) {
      actionRecorder.append({
        type: "continuation_issued",
        at: new Date().toISOString(),
        rawByteOffset: rawOutputBytes,
        continuationsUsed,
        maxContinuations: continuationConfig.max,
        answerEmpty,
      });
      const submitted = await submitContinuationPrompt();
      if (submitted) {
        continuationsUsed += 1;
        sawBusy = false;
        assistantAppeared = false;
        failureAppeared = false;
        strippedAfterSubmit = "";
        pendingProgressText = "";
        pendingProgressRaw = "";
        progressStripper = createTerminalTextStripper();
        progressWatch = createTerminalProgressWatch(buf.slice(-MAX_PROGRESS_BUFFER_CHARS));
        continue;
      }
    }
    await finish("turn-settled", true, true, {
      submitEchoed,
      inputMode,
      inputAttempts,
      continuationsUsed,
      continuationReason: decision.reason,
    });
  }
}

// Budget expiry is a fact about the HARNESS clock. Whether the ATTEMPT is
// terminal is a fact about the agent, and the only honest evidence is the
// durable final answer — the same artifact batch-drive grades. An agent that
// answered and then kept verifying its own answer produced a gradeable result;
// reporting it as "never reached a terminal state" drops it from the numerator
// AND the denominator. With no answer, nothing changes: settled=false, timeout.
const expiry = budgetExpiryDisposition({
  answer: durableAnswerNow(),
  reason: budgetExpiry.reason,
  finalizeIssued,
});
await finish(expiry.why, true, expiry.settled, {
  submitEchoed,
  inputMode,
  inputAttempts,
  continuationsUsed,
  budgetReason: expiry.budgetReason,
  answerDelivered: expiry.answerDelivered,
  finalizeIssued: expiry.finalizeIssued,
  elapsedMs: Date.now() - start,
});
}
