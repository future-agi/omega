/**
 * run-2 lane worker for the 200-task TUI release-gate corpus.
 *
 * WHY THIS FILE EXISTS. `corpus-release-200.json` introduced two contracts the
 * harness had never seen: the `tui-pty-conversation/v1` runtime (an interaction
 * DSL: send / type / key / paste / waitForText / waitForIdle / waitForExit) and
 * the `tui-screen-assert/v1` evaluator. Nothing in `batch-drive.mjs`,
 * `run-convo.mjs` or `campaign-task-runner.mjs` knows either name — verified by
 * `grep -rn "tui-pty-conversation\|tui-screen-assert"` over the whole repo,
 * which hits only the corpus and its builder. So the run lane had no runner.
 *
 * This file is that runner, written to the letter of the spec block in
 * `curate-release-200.mjs` ("stated so the runner lane needs no interpretation").
 * It is a NEW, uniquely named file on purpose: three product-hardening lanes and
 * three sibling run workers are live in this tree, and editing a shared harness
 * file mid-campaign is the exact failure this program has already paid for.
 *
 * CONTRACT. It is the external worker for `omega bench tui-corpus run`: one
 * `omega-tui-campaign-task/v1` envelope on stdin, one JSON result as the final
 * non-empty stdout line. Everything before that line is a log.
 *
 * DISPATCH.
 *   tui-pty-conversation/v1 -> drive the REAL TUI through node-pty here.
 *   anything else           -> hand to `campaign-task-runner.mjs`'s exported
 *                              entry point, which owns the benchmark pipeline
 *                              (its CLI wrapper is broken — see the delegate).
 *
 * FORK NOTE (xsurface lane, 2026-08-19). This is `run2-corpus-worker.mjs` with FOUR changes and no
 * others: lane id, provider defaults, run/pin roots, and the provider-deviation stanza below. It is a
 * fork rather than an edit because that file's own header says editing a shared harness file while
 * sibling lanes are live is the failure this program has already paid for.
 *
 * NO PROVIDER DEVIATION — and that is the change. run2's header (kept in git, not here) recorded that
 * `omega chat --backend vertex` answered `unknown custom provider: vertex`, so it substituted
 * OpenRouter and stamped `vertexUnreachable: true` into every evidence file. THAT IS NOW STALE:
 * BLOCKER 1 shipped `--backend vertex` as a local built-in (`chat/vertex-backend.ts`, reusing
 * `@omega/core`'s `createVertexGeminiStreamingProvider`). Re-probed against THIS dist build by
 * `xsurface/vertex-smoke.mjs`: the composer came up on `gemini-3.5-flash`, `17*23` answered `391`, and
 * `/cost` metered `session: 15351 tok in - 3 out`. So this worker runs the backend the brief actually
 * names, and every row says so.
 */

import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createPtyActionRecorder, inspectPtyActionLog } from "../pty-action-log.mjs";
import { createPtyCaptureWriter } from "../pty-capture-writer.mjs";
import { iterateExactPtyCapture } from "../pty-capture-parser.mjs";
import { createLiveScreen } from "../live-screen.mjs";
import { resolveOmegaLaunch } from "../omega-bin.mjs";
import {
  approvalUpText,
  composerAvailableText,
  onboardUpText,
  trustUpText,
} from "../startup-screen-predicates.mjs";
import {
  createXtermScreenSession,
  snapshotXtermScreenSession,
  writeXtermScreenSession,
} from "../xterm-screen.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LANE = "xsurface-tui";
const COLUMNS = 100;
const ROWS = 40;
/** Ceiling on retries of an infra-ungraded task before it is banked as ungraded. */
const MAX_UNGRADED_EXECUTIONS = 3;
const OMEGA_STATE_FILES = ["connect.json", "openrouter.key", "config.json", "models-dev.json"];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------------------
// tui-screen-normalization/v1 — the four steps, applied to screen and token
// alike, exactly as `curate-release-200.mjs` specifies them.
// ---------------------------------------------------------------------------

/** Step 1: drop CR, strip ANSI CSI / OSC / charset-select. Same regex set as run-convo.mjs. */
function stripTerminalSequences(value) {
  return String(value ?? "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\x1b[()][AB0]/g, "")
    .replace(/\x1b[=>]/g, "")
    .replace(/\x1b\][0-9];[^\x07]*\x07/g, "")
    .replace(/\r/g, "");
}

/** Step 2: strip one leading and one trailing box-frame column per line. */
function withoutFrameColumns(value) {
  return String(value ?? "")
    .split("\n")
    .map((line) => line.replace(/^[ \t]*[│║][ \t]?/u, "").replace(/[ \t]?[│║][ \t]*$/u, ""))
    .join("\n");
}

/** Steps 1-4. Comparison downstream is plain substring containment. */
export function normalizeScreenText(value) {
  return withoutFrameColumns(stripTerminalSequences(value)).replace(/\s+/gu, " ").toLowerCase();
}

/**
 * Grade one `tui-screen-assert/v1` record.
 *
 * Order is the spec's order, and an incomplete action log is UNGRADED (infra),
 * never FAIL — reporting an infra miss as a product defect is how a run lane
 * manufactures a fake bug.
 */
export function gradeScreenAssert(evaluator, screenText, actionLog) {
  const normalized = normalizeScreenText(screenText);
  const required = Array.isArray(evaluator?.actionLogRequires) ? evaluator.actionLogRequires : [];
  const present = {
    process_spawn: actionLog?.requiredEvents?.processSpawned === true,
    pty_input: actionLog?.requiredEvents?.inputRecorded === true,
    capture_finalized: actionLog?.requiredEvents?.captureFinalized === true,
  };
  const missingEvents = required.filter((event) => present[event] !== true);
  if (missingEvents.length > 0) {
    return { verdict: "ungraded", reason: "action-log-incomplete", missingEvents, checks: null };
  }

  const includesAll = (Array.isArray(evaluator?.screenIncludesAll) ? evaluator.screenIncludesAll : []).map((token) => ({
    token,
    hit: normalized.includes(normalizeScreenText(token)),
  }));
  const includesAny = (Array.isArray(evaluator?.screenIncludesAny) ? evaluator.screenIncludesAny : []).map((group) => {
    const tokens = Array.isArray(group) ? group : [group];
    return { tokens, hit: tokens.some((token) => normalized.includes(normalizeScreenText(token))) };
  });
  const excludes = (Array.isArray(evaluator?.screenExcludes) ? evaluator.screenExcludes : []).map((token) => ({
    token,
    hit: normalized.includes(normalizeScreenText(token)),
  }));

  const missingAll = includesAll.filter((entry) => !entry.hit).map((entry) => entry.token);
  const missingAny = includesAny.filter((entry) => !entry.hit).map((entry) => entry.tokens);
  const forbidden = excludes.filter((entry) => entry.hit).map((entry) => entry.token);
  const pass = missingAll.length === 0 && missingAny.length === 0 && forbidden.length === 0;
  return {
    verdict: pass ? "pass" : "fail",
    reason: pass ? "assertions-hold" : "assertion-miss",
    missingEvents: [],
    checks: { missingIncludesAll: missingAll, unsatisfiedIncludesAny: missingAny, forbiddenPresent: forbidden },
  };
}

// ---------------------------------------------------------------------------
// The interaction DSL.
// ---------------------------------------------------------------------------

/**
 * Key names the corpus uses -> the bytes a real terminal sends.
 *
 * `shift-enter` is `\x1b\r`: `packages/cli/src/chat/tui/terminal-input.ts:88`
 * decodes exactly that chunk as the composer's newline (its comment names it as
 * the common macOS Alt/Shift+Enter encoding). The CSI-u form is not used here
 * because Ink strips the lead ESC and the composer then sees literal text.
 */
const KEY_BYTES = Object.freeze({
  enter: "\r",
  "shift-enter": "\x1b\r",
  "ctrl-c": "\x03",
  escape: "\x1b",
  down: "\x1b[B",
  up: "\x1b[A",
  tab: "\t",
  t: "t",
  r: "r",
  y: "y",
  n: "n",
});

function keyBytes(name) {
  const key = String(name ?? "").trim().toLowerCase();
  if (KEY_BYTES[key] !== undefined) return KEY_BYTES[key];
  if (key.length === 1) return key;
  throw new Error(`unsupported key in corpus interaction: ${name}`);
}

/**
 * The slash menu is holding the keyboard.
 *
 * MEASURED, not assumed. The first smoke of `tui-slash-002-auth` typed `/auth`,
 * sent one Enter, and finished with the composer still showing a command and the
 * footer `⏎ run command · keep typing args · @ files · esc dismiss` — the Enter
 * was consumed by the menu as a COMPLETION (it also rewrote `/auth` to its
 * canonical `/login`, `packages/cli/src/chat/tui/slash.ts:231`), so the command
 * was never submitted and `waitForIdle` burned the whole task budget.
 *
 * A human types the command and presses Enter again. Without modelling that, every
 * slash record in the corpus would report a fabricated product failure.
 */
const slashMenuHoldsEnterText = (s) =>
  /run command · keep typing|keep typing args|keep typing values|esc dismiss/i.test(s);

// ---------------------------------------------------------------------------
// Run environment.
// ---------------------------------------------------------------------------

function ensureNodePtyHelperExecutable() {
  if (process.platform !== "darwin") return;
  const helper = resolve(HERE, "node_modules", "node-pty", "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
  if (!existsSync(helper)) return;
  try {
    accessSync(helper, constants.X_OK);
  } catch {
    try {
      chmodSync(helper, 0o755);
    } catch {
      // node-pty surfaces the real spawn error if this cannot be repaired.
    }
  }
}

/**
 * A PRIVATE `OMEGA_HOME` per task, seeded with the machine's provider
 * credential.
 *
 * Two reasons it must be private. The trust-ceremony records live in
 * `$OMEGA_HOME/directory-trust` as one machine-global, rewritten-whole,
 * hash-chained log, so four concurrent workers against the real `~/.omega`
 * silently drop each other's entries (this is why `run-convo.mjs` holds
 * OMEGA_HOME_LOCK). And three records in this corpus REQUIRE an untrusted
 * directory, which a shared home cannot provide twice.
 *
 * The seed is required because a bare fresh home has no credential and the CLI
 * then falls back to the keyless echo provider — every live-turn assertion would
 * fail for a reason that has nothing to do with the TUI.
 */
function seedOmegaHome(homePath) {
  mkdirSync(homePath, { recursive: true, mode: 0o700 });
  const source = resolve(homedir(), ".omega");
  const copied = [];
  for (const file of OMEGA_STATE_FILES) {
    const from = resolve(source, file);
    if (!existsSync(from)) continue;
    copyFileSync(from, resolve(homePath, file));
    copied.push(file);
  }
  return copied;
}

/**
 * The build this attempt actually measured, hashed AT LAUNCH.
 *
 * MEASURED, not precautionary: at 19:44 during this very campaign a sibling
 * hardening lane ran the CLI build (which begins by deleting `dist/`), and a
 * delegated task caught the window with
 * `Error: Cannot find module .../packages/cli/dist/index.js`. Rows produced
 * before and after that rebuild describe DIFFERENT products. A pin file written
 * once cannot say which; a digest taken per attempt can, so every row carries
 * the build it graded and no pass rate can silently span two binaries.
 */
function liveBuildDigest() {
  const path = resolve(HERE, "..", "..", "..", "..", "..", "packages", "cli", "dist", "index.js");
  try {
    const bytes = readFileSync(path);
    return { path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
  } catch (error) {
    return { path, error: error instanceof Error ? error.message : String(error) };
  }
}

function providerSettings(env) {
  return {
    backend: String(env.XS_TUI_BACKEND ?? "vertex"),
    model: String(env.XS_TUI_MODEL ?? "gemini-3.5-flash"),
    modelEnvVar: String(env.XS_TUI_MODEL_ENV ?? "OMEGA_AGENT_LOOP_MODEL"),
  };
}

// ---------------------------------------------------------------------------
// The PTY driver.
// ---------------------------------------------------------------------------

async function runTuiTask(envelope, options) {
  const pty = await import("node-pty");
  ensureNodePtyHelperExecutable();

  const task = envelope.task;
  const initial = task.initialState ?? {};
  const runDir = options.runDir;
  const workspace = resolve(runDir, "workspace");
  const homePath = resolve(runDir, "home");
  const rawPath = resolve(runDir, "capture.raw");
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const seededHomeFiles = seedOmegaHome(homePath);

  const provider = providerSettings(process.env);
  const buildAtLaunch = liveBuildDigest();
  const omegaLaunch = resolveOmegaLaunch();
  const launchArgs = [
    ...omegaLaunch.argsPrefix,
    "chat",
    "--backend",
    provider.backend,
    ...(Array.isArray(initial.launchArgs) ? initial.launchArgs.map(String) : []),
  ];

  const childEnv = {
    // A measured run keeps the checks of a finished answer; an ordinary chat runs none (packages/cli/src/chat/answer-checks.ts).
    OMEGA_CHAT_ANSWER_CHECKS: "on",
    ...process.env,
    TERM: "xterm-256color",
    OMEGA_HOME: homePath,
    [provider.modelEnvVar]: provider.model,
    PYTHONNOUSERSITE: "1",
  };
  delete childEnv.PYTHONPATH;
  for (const [key, value] of Object.entries(initial.env ?? {})) childEnv[key] = String(value);

  const capture = createPtyCaptureWriter(rawPath);
  const actions = createPtyActionRecorder(`${rawPath}.actions.jsonl`);
  const liveScreen = createLiveScreen({ columns: COLUMNS, rows: ROWS });

  let rawBytes = 0;
  let plainBuffer = "";
  let childExited = false;
  let exitEvent;
  const timeline = [];

  const term = pty.spawn(omegaLaunch.executable, launchArgs, {
    name: "xterm-256color",
    cols: COLUMNS,
    rows: ROWS,
    cwd: workspace,
    env: childEnv,
  });
  actions.append({
    type: "process_spawn",
    at: new Date().toISOString(),
    rawByteOffset: 0,
    executable: omegaLaunch.executable,
    launcher: omegaLaunch.launcher,
    args: launchArgs,
    cwd: workspace,
    pid: term.pid,
    columns: COLUMNS,
    rows: ROWS,
  });

  term.onData((chunk) => {
    capture.append(chunk);
    rawBytes += Buffer.byteLength(chunk, "utf8");
    liveScreen.write(chunk);
    plainBuffer += stripTerminalSequences(chunk);
    if (plainBuffer.length > 2_000_000) plainBuffer = plainBuffer.slice(-1_000_000);
  });
  term.onExit((event) => {
    childExited = true;
    exitEvent = { exitCode: event.exitCode, signal: event.signal };
    actions.append({
      type: "process_exit",
      at: new Date().toISOString(),
      rawByteOffset: rawBytes,
      exitCode: event.exitCode,
      signal: event.signal,
    });
  });

  function write(data, meta) {
    if (childExited) return false;
    const bytes = Buffer.from(data, "utf8");
    actions.append({
      type: "pty_input",
      at: new Date().toISOString(),
      rawByteOffset: rawBytes,
      dataBase64: bytes.toString("base64"),
      byteLength: bytes.length,
      ...meta,
    });
    term.write(data);
    return true;
  }

  const screen = () => liveScreen.text();
  const normalizedSoFar = () => normalizeScreenText(plainBuffer);
  const deadline = Date.now() + Number(task.timeout ?? 120_000);
  const remaining = () => Math.max(0, deadline - Date.now());
  /**
   * A wait may not eat the whole task budget.
   *
   * The first smoke lost every later interaction to one `waitForIdle` that sat
   * against an overlay until the record's 90s timeout. Leaving a share of the
   * budget for the remaining steps is what keeps a stuck wait from converting a
   * multi-step record into a single-step one.
   */
  const waitBudget = (ceiling) => Math.min(remaining(), ceiling, Math.max(20_000, Math.floor(remaining() * 0.7)));

  async function waitUntil(predicate, budgetMs, label) {
    const stop = Date.now() + Math.min(budgetMs, remaining());
    while (Date.now() < stop) {
      if (childExited) return { ok: predicate(), why: "child-exited", label };
      if (predicate()) return { ok: true, why: "satisfied", label };
      await sleep(200);
    }
    return { ok: predicate(), why: predicate() ? "satisfied" : "timeout", label };
  }

  /** Idle == composer painted and not working, held stable so a repaint cannot fake it. */
  async function waitForIdle(budgetMs) {
    const stop = Date.now() + Math.min(budgetMs, remaining());
    let stableSince;
    while (Date.now() < stop) {
      if (childExited) return { ok: false, why: "child-exited" };
      if (composerAvailableText(screen())) {
        stableSince ??= Date.now();
        if (Date.now() - stableSince >= 1_500) return { ok: true, why: "idle" };
      } else {
        stableSince = undefined;
      }
      await sleep(200);
    }
    return { ok: false, why: "timeout" };
  }

  // First paint: the TUI must own the terminal before any gesture is delivered.
  // A dialog counts as painted — three records in this corpus deliberately
  // answer the trust ceremony themselves.
  const firstPaint = await waitUntil(
    () => {
      const text = screen();
      return (
        composerAvailableText(text) || trustUpText(text) || onboardUpText(text) || approvalUpText(text) || text.trim().length > 0
      );
    },
    Math.min(60_000, remaining()),
    "first-paint",
  );
  timeline.push({ step: "first-paint", ...firstPaint });

  const interactions = Array.isArray(initial.interactions) ? initial.interactions : [];
  for (const [index, interaction] of interactions.entries()) {
    if (remaining() <= 0) {
      timeline.push({ step: index, kind: "budget-exhausted" });
      break;
    }
    if (childExited && interaction.waitForExit !== true) {
      timeline.push({ step: index, kind: "child-already-exited" });
      break;
    }
    try {
      if (typeof interaction.send === "string") {
        const ready = await waitUntil(() => composerAvailableText(screen()), Math.min(90_000, remaining()), "composer");
        write(interaction.send, { step: index, phase: "send" });
        await sleep(250);
        // A record that supplies its OWN submit gesture must not be submitted
        // twice. `tui-composer-multiline-submits-whole` is
        // `send | shift-enter | send | enter`: auto-submitting each `send`
        // turned one two-line prompt into two separate turns and graded the
        // wrong screen. One record corpus-wide matches this shape, checked, so
        // the rule is narrow by construction rather than by hope.
        const next = interactions[index + 1];
        const recordSubmitsItself =
          next !== undefined && typeof next.key === "string" && ["enter", "shift-enter"].includes(next.key.toLowerCase());
        let enters = 0;
        if (recordSubmitsItself) {
          timeline.push({ step: index, kind: "send", chars: interaction.send.length, composerReady: ready.ok, enters, submitDeferredToRecord: true });
          await sleep(300);
          continue;
        }
        // Enter once; if the slash menu ate it as a completion, Enter again —
        // bounded, because an unbounded re-press would cancel a pending consent
        // confirmation (`consent-gesture.ts`: every other key backs it out).
        for (let attempt = 0; attempt < 3; attempt += 1) {
          write("\r", { step: index, phase: "submit", key: "enter", attempt });
          enters += 1;
          await sleep(900);
          if (!slashMenuHoldsEnterText(screen())) break;
        }
        timeline.push({ step: index, kind: "send", chars: interaction.send.length, composerReady: ready.ok, enters });
        await sleep(400);
      } else if (typeof interaction.type === "string") {
        const ready = await waitUntil(() => composerAvailableText(screen()), Math.min(60_000, remaining()), "composer");
        write(interaction.type, { step: index, phase: "type" });
        timeline.push({ step: index, kind: "type", chars: interaction.type.length, composerReady: ready.ok });
        await sleep(1_200);
      } else if (typeof interaction.paste === "string") {
        const ready = await waitUntil(() => composerAvailableText(screen()), Math.min(60_000, remaining()), "composer");
        // Raw chunk, never synthetic mode-2004 delimiters: the TUI key parser
        // reads a trailing \x1b[201~ as Escape plus literal text (prompt-writer.mjs).
        write(interaction.paste, { step: index, phase: "paste", mode: "raw" });
        timeline.push({ step: index, kind: "paste", chars: interaction.paste.length, composerReady: ready.ok });
        await sleep(1_500);
      } else if (typeof interaction.key === "string") {
        write(keyBytes(interaction.key), { step: index, phase: "key", key: interaction.key });
        timeline.push({ step: index, kind: "key", key: interaction.key });
        await sleep(600);
      } else if (interaction.waitForText !== undefined) {
        const wanted = normalizeScreenText(String(interaction.waitForText));
        const seen = await waitUntil(
          () => normalizedSoFar().includes(wanted) || normalizeScreenText(screen()).includes(wanted),
          waitBudget(120_000),
          `waitForText:${interaction.waitForText}`,
        );
        timeline.push({ step: index, kind: "waitForText", text: interaction.waitForText, ...seen });
      } else if (interaction.waitForIdle === true) {
        const idle = await waitForIdle(waitBudget(180_000));
        timeline.push({ step: index, kind: "waitForIdle", ...idle });
      } else if (interaction.waitForExit === true) {
        const gone = await waitUntil(() => childExited, waitBudget(60_000), "waitForExit");
        timeline.push({ step: index, kind: "waitForExit", ...gone });
      } else {
        timeline.push({ step: index, kind: "unknown-interaction", keys: Object.keys(interaction) });
      }
    } catch (error) {
      timeline.push({ step: index, kind: "interaction-error", message: error instanceof Error ? error.message : String(error) });
    }
  }

  // A record with no declared interaction still asserts on the launch screen;
  // give it a settle window rather than finalizing an empty capture.
  if (interactions.length === 0) {
    await sleep(Math.min(12_000, remaining()));
  } else {
    await sleep(Math.min(1_500, remaining()));
    // A TRAILING `send` carries no `waitForIdle` in this corpus, yet its
    // assertion is about the ANSWER (`tui-society-simple-question-stays-solo`
    // asserts "paris"). Finalizing straight after the keystroke would grade a
    // screen the model had not written to yet and file a fabricated failure.
    // Waiting only when the composer is BUSY keeps the interrupt records —
    // whose whole point is to act mid-turn — untouched, because they end at an
    // idle composer already.
    if (!childExited && !composerAvailableText(screen()) && remaining() > 0) {
      const settled = await waitForIdle(remaining());
      timeline.push({ step: "final-settle", kind: "waitForIdle", ...settled });
    }
  }

  if (!childExited) {
    write("\x03", { phase: "shutdown", key: "ctrl-c" });
    await sleep(250);
    if (!childExited) write("\x03", { phase: "shutdown", key: "ctrl-c" });
    await sleep(250);
    if (!childExited) {
      actions.append({ type: "process_kill", at: new Date().toISOString(), rawByteOffset: rawBytes });
      try {
        term.kill();
      } catch {
        // The finalized capture still records every input attempted.
      }
    }
    await sleep(400);
  }

  await liveScreen.drain();
  capture.checkpoint();
  const finalizedCapture = await capture.finalize();
  const actionReceipt = actions.finalize(finalizedCapture);
  const actionLog = inspectPtyActionLog(`${rawPath}.actions.jsonl`);

  // The assertion scope is the FULL RETAINED BUFFER (scrollback + final
  // viewport), not the last frame: /clear, the interrupt pair and the spend
  // excludes all name text written before the final paint.
  const retained = await reconstructRetainedBuffer(rawPath);

  const grade = gradeScreenAssert(task.evaluator, retained.text, actionLog);

  return {
    grade,
    evidence: {
      lane: LANE,
      protocol: "omega-tui-release200-run-evidence/v1",
      taskId: task.id,
      family: task.family,
      axis: task.axis,
      runtime: task.runtime,
      materialTaskSha256: envelope.claim.materialTaskSha256,
      attemptExecutions: envelope.claim.attempts?.executions ?? null,
      startedAt: options.startedAt,
      finishedAt: new Date().toISOString(),
      provider: {
        requestedByBrief: "vertex:gemini-3.5-flash",
        vertexUnreachable: false,
        vertexProbe:
          "xsurface/vertex-smoke.mjs against this dist build: composer up, `391` answered, /cost reported " +
          "`session: 15351 tok in - 3 out` on gemini-3.5-flash. run2-corpus-worker.mjs's `unknown custom " +
          "provider: vertex` header is STALE (BLOCKER 1 shipped since).",
        credentialEnv: "GOOGLE_APPLICATION_CREDENTIALS",
        backend: provider.backend,
        model: provider.model,
        modelEnvVar: provider.modelEnvVar,
        mock: false,
      },
      build: { pin: options.buildPin, atLaunch: buildAtLaunch, atFinish: liveBuildDigest() },
      launch: { executable: omegaLaunch.executable, args: launchArgs, cwd: workspace, columns: COLUMNS, rows: ROWS },
      home: { path: homePath, seeded: seededHomeFiles },
      taskEnvOverrides: Object.keys(initial.env ?? {}),
      exit: exitEvent ?? null,
      timeline,
      capture: {
        raw: rawPath,
        rawBytes: finalizedCapture.rawBytes,
        rawSha256: finalizedCapture.rawSha256,
        segmentCount: finalizedCapture.segmentCount,
      },
      actionLog: {
        ok: actionLog.ok,
        eventCount: actionLog.eventCount,
        requiredEvents: actionLog.requiredEvents,
        sha256: actionReceipt.sha256,
      },
      retainedBuffer: {
        lineCount: retained.lineCount,
        normalizedLength: normalizeScreenText(retained.text).length,
        sha256: createHash("sha256").update(retained.text).digest("hex"),
      },
      evaluator: task.evaluator,
      verdict: grade.verdict,
      reason: grade.reason,
      checks: grade.checks,
      missingActionEvents: grade.missingEvents,
      // Bounded, so the failing screen is readable straight from the ledger's
      // retained evidence without re-opening the capture.
      normalizedScreenTail: normalizeScreenText(retained.text).slice(-6_000),
    },
  };
}

/** Replay the capture through the same headless xterm the evidence pipeline uses, keep EVERY line. */
async function reconstructRetainedBuffer(rawPath) {
  const session = createXtermScreenSession({ columns: COLUMNS, rows: ROWS });
  try {
    const decoder = new (await import("node:string_decoder")).StringDecoder("utf8");
    for (const chunk of iterateExactPtyCapture(rawPath)) {
      await writeXtermScreenSession(session, decoder.write(chunk));
    }
    await writeXtermScreenSession(session, decoder.end());
    await writeXtermScreenSession(session, "");
    const active = session.terminal.buffer.active;
    const lines = [];
    for (let index = 0; index < active.length; index += 1) {
      lines.push(active.getLine(index)?.translateToString(true) ?? "");
    }
    // The final viewport is already inside `active` (0..length), so this IS
    // scrollback + viewport, which is the declared assertion scope.
    return { text: lines.join("\n"), lineCount: active.length };
  } finally {
    session.terminal.dispose();
  }
}

// ---------------------------------------------------------------------------
// Delegation for every non-TUI runtime.
// ---------------------------------------------------------------------------

/**
 * Delegate a non-TUI record to the harness's benchmark pipeline.
 *
 * It calls `runCampaignTaskEnvelope` DIRECTLY instead of spawning
 * `campaign-task-runner.mjs`, because that file's CLI entry point is broken:
 * `campaignTaskRunnerCli` parses the envelope with `parseCampaignTaskEnvelope`
 * (which returns `{campaign, claim, task}` and DROPS `protocol`) and then hands
 * the parsed object to `runCampaignTaskEnvelope`, which parses it a second time
 * and rejects it. Every CLI invocation therefore exits 2 with
 * `unsupported campaign task protocol` — reproduced here, and the reason this
 * lane's first benchmark task banked as `blocked_setup`. The exported function
 * takes the RAW envelope and parses exactly once, so calling it is not a
 * workaround around a product defect, only around a shared harness file this
 * lane must not edit while three sibling workers are executing it.
 */
async function delegateToCampaignTaskRunner(envelope) {
  const executions = Number(envelope.claim?.attempts?.executions ?? 1);
  try {
    const module = await import("../campaign-task-runner.mjs");
    const result = await module.runCampaignTaskEnvelope(envelope, {});
    if (result?.status === "executed" && !(result.evidence && /^[a-f0-9]{64}$/u.test(String(result.evidence.sha256)))) {
      return { status: "blocked_setup", reason: "delegated-executed-result-carried-no-evidence", details: { lane: LANE } };
    }
    // A deferral has no attempt cap in the coordinator, and a benchmark heavy
    // costs 5-15 minutes per try. Left uncapped, one task re-offers itself on
    // every sweep invocation and the shard can never finish — the retry
    // livelock this program has already paid for once. After the cap the
    // underlying reason is banked verbatim as a BLOCK, which is an honest
    // outcome; it is never converted into a pass.
    if (result?.status === "deferred" && executions >= MAX_UNGRADED_EXECUTIONS) {
      return {
        status: "blocked_setup",
        reason: `delegated-deferred-cap:${String(result.reason ?? "unknown").slice(0, 80)}`,
        details: { lane: LANE, executions, deferredDetails: result.details ?? null },
      };
    }
    return result;
  } catch (error) {
    return {
      status: "blocked_setup",
      reason: "delegated-runner-threw",
      details: { lane: LANE, message: String(error instanceof Error ? error.message : error).slice(0, 500) },
    };
  }
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

function readBuildPin() {
  const path = resolve(HERE, "..", "..", "..", "..", "..", ".omega", "bench", "cross-surface", "tui-run", "build-pin.json");
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

async function readEnvelope() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  if (chunks.length === 0) throw new Error("worker envelope is empty");
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function main() {
  const envelope = await readEnvelope();
  const task = envelope.task ?? {};
  const runRoot = resolve(
    process.env.XS_RUN_ROOT ?? resolve(HERE, "..", "..", "..", "..", "..", ".omega", "bench", "cross-surface", "tui-run", "attempts"),
  );
  const executions = Number(envelope.claim?.attempts?.executions ?? 1);
  const runDir = resolve(runRoot, String(task.id ?? envelope.claim?.materialTaskSha256 ?? "unknown"), `attempt-${executions}`);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });

  if (task.runtime !== "tui-pty-conversation/v1") {
    const delegated = await delegateToCampaignTaskRunner(envelope);
    process.stdout.write(`${JSON.stringify(delegated)}\n`);
    return;
  }

  const startedAt = new Date().toISOString();
  const buildPin = readBuildPin();
  let outcome;
  try {
    outcome = await runTuiTask(envelope, { runDir, startedAt, buildPin });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A driver crash is not a product verdict. Defer so the coordinator can
    // re-offer it, but bank it after the cap so a broken task cannot livelock
    // the shard the way an uncapped retry loop already has once.
    if (executions >= MAX_UNGRADED_EXECUTIONS) {
      const evidencePath = resolve(runDir, "evidence.json");
      const body = `${JSON.stringify({ lane: LANE, taskId: task.id, verdict: "ungraded", reason: "driver-error", message }, null, 2)}\n`;
      writeFileSync(evidencePath, body, { mode: 0o600 });
      process.stdout.write(
        `${JSON.stringify({
          status: "executed",
          reason: "ungraded-driver-error",
          evidence: { path: evidencePath, sha256: createHash("sha256").update(body).digest("hex"), metadata: { lane: LANE, verdict: "ungraded" } },
          details: { lane: LANE, message: message.slice(0, 400) },
        })}\n`,
      );
      return;
    }
    process.stdout.write(
      `${JSON.stringify({ status: "deferred", reason: "driver-error", retryAfterMs: 5_000, details: { lane: LANE, message: message.slice(0, 400) } })}\n`,
    );
    return;
  }

  const { grade, evidence } = outcome;
  if (grade.verdict === "ungraded" && executions < MAX_UNGRADED_EXECUTIONS) {
    process.stdout.write(
      `${JSON.stringify({
        status: "deferred",
        reason: `ungraded-${grade.reason}`,
        retryAfterMs: 5_000,
        details: { lane: LANE, missingEvents: grade.missingEvents },
      })}\n`,
    );
    return;
  }

  const evidencePath = resolve(runDir, "evidence.json");
  const body = `${JSON.stringify(evidence, null, 2)}\n`;
  writeFileSync(evidencePath, body, { mode: 0o600 });
  process.stdout.write(
    `${JSON.stringify({
      status: "executed",
      reason: `${grade.verdict}:${grade.reason}`,
      evidence: {
        path: evidencePath,
        sha256: createHash("sha256").update(body).digest("hex"),
        metadata: {
          lane: LANE,
          taskId: task.id,
          family: task.family,
          verdict: grade.verdict,
          backend: evidence.provider.backend,
          model: evidence.provider.model,
          vertexUnreachable: false,
        },
      },
      details: { lane: LANE, verdict: grade.verdict, checks: grade.checks },
    })}\n`,
  );
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.stdout.write(
      `${JSON.stringify({ status: "deferred", reason: "worker-error", retryAfterMs: 10_000, details: { lane: LANE } })}\n`,
    );
  }
}
