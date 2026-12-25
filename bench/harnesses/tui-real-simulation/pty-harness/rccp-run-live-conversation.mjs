const pty = await import("node-pty").catch(() => undefined);

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertModelIsolationReceipt,
  modelIsolationEnvironment,
  pathIsInside,
} from "./model-isolation.mjs";
import {
  createPromptSubmissionEvidence,
  promptInputEchoMatches,
} from "./pty-input-evidence.mjs";
import { createPtyCaptureWriter } from "./pty-capture-writer.mjs";
import {
  buildActionLogEvent,
  scoreRccpArtifacts,
} from "./rccp-parser-oracle.mjs";
import { detectStartupSurface } from "./startup-surface.mjs";
import { collectExactScreenEvidence } from "./exact-screen-evidence.mjs";
import { assertReleaseConfiguration } from "./release-model-policy.mjs";

if (!pty?.spawn) {
  console.error("node-pty is required. Run `npm install` in bench/harnesses/tui-real-simulation/pty-harness.");
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");
const stamp = new Date().toISOString().replace(/[-:.TZ]/gu, "").slice(0, 14);
const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
const outDir = resolve(process.argv[2] ?? resolve(programDir, "runs", `rccp-live-oauth-${stamp}-${suffix}`));
const perTurnTimeoutMs = positiveInteger(process.argv[3] ?? process.env.RCCP_TURN_TIMEOUT_MS ?? 240_000, "turn timeout");
const backgroundSettleMs = positiveInteger(process.env.RCCP_BACKGROUND_SETTLE_MS ?? 120_000, "background settle timeout");
const omegaBinValue = String(process.env.OMEGA_BIN ?? "").trim();
const model = String(process.env.TUI_SIM_MODEL ?? "").trim();
const effort = String(process.env.TUI_SIM_EFFORT ?? "").trim().toLowerCase();

if (omegaBinValue.length === 0) {
  console.error("RCCP live acceptance requires OMEGA_BIN to name the Omega executable under review.");
  process.exit(2);
}
if (model.length === 0 || model.startsWith("--")) {
  console.error("RCCP live acceptance requires an explicit TUI_SIM_MODEL.");
  process.exit(2);
}
if (effort.length > 0 && !["low", "medium", "high", "xhigh"].includes(effort)) {
  console.error(`unsupported TUI_SIM_EFFORT: ${effort}`);
  process.exit(2);
}
try {
  assertReleaseConfiguration(model, effort, ["--model", model]);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
if (process.env.TUI_SIM_BACKEND !== undefined && process.env.TUI_SIM_BACKEND !== "codex") {
  console.error("RCCP live acceptance only supports the non-scripted Codex OAuth backend.");
  process.exit(2);
}
if (existsSync(outDir)) {
  console.error(`refusing to overwrite an existing RCCP run directory: ${outDir}`);
  process.exit(2);
}

const liveLockPath = resolve(programDir, "runs", ".live-cycle.lock");
if (existsSync(liveLockPath)) {
  console.error(`RCCP live probe blocked while cycle lock exists: ${liveLockPath}`);
  process.exit(3);
}

const omegaBin = executablePath(omegaBinValue);
const binary = binaryIdentity(omegaBin, omegaBinValue);
const workspace = mkdtempSync(resolve(tmpdir(), ".omega-rccp-workspace-"));
const workspaceInitiallyEmpty = readdirSync(workspace).length === 0;
const runId = `rccp-${randomUUID().replaceAll("-", "").slice(0, 14)}`;
const sessionId = `rccp-session-${randomUUID().replaceAll("-", "").slice(0, 14)}`;
const projectId = `rccp-project-${randomUUID().replaceAll("-", "").slice(0, 14)}`;
const backgroundLabel = `lane-${randomUUID().replaceAll("-", "").slice(0, 12)}`;

mkdirSync(outDir, { recursive: false, mode: 0o700 });
const privateDir = resolve(outDir, "private");
mkdirSync(privateDir, { recursive: false, mode: 0o700 });
chmodSync(privateDir, 0o700);

const rawPath = resolve(outDir, "rccp.raw");
const actionsPath = resolve(outDir, "rccp.actions.jsonl");
const specPath = resolve(outDir, "rccp.spec.json");
const initialSessionPath = resolve(outDir, "rccp.session-initial.json");
const finalSessionPath = resolve(outDir, "rccp.session-final.json");
const isolationPath = resolve(outDir, "rccp.isolation.json");
const semanticPath = resolve(outDir, "rccp.semantic-oracle.json");
const probePath = resolve(outDir, "rccp.probe.json");
const sessionStore = resolve(privateDir, "sessions.json");
const sessionStoreDir = sessionStore.replace(/\.json$/u, ".v2");
const memoryStore = resolve(privateDir, "memory.json");
const timelinePath = `${rawPath}.timeline.json`;
const screenPath = `${rawPath}.screen.json`;
const exactScreenPath = `${rawPath}.xterm.json`;

const allowedTools = Object.freeze([
  "framework_status",
  "inspect_background_tasks",
  "memory_status",
  "organism_status",
  "tooling_status",
]);

const prompts = Object.freeze({
  backgroundTask: [
    `Read-only conversational probe lane ${backgroundLabel}.`,
    "Inspect the current session by calling tooling_status, organism_status, framework_status, memory_status,",
    "and inspect_background_tasks. Wait for the completed receipts, compare their protocol and identity fields,",
    "and return a concise reviewable artifact. Do not modify files, configuration, memory, or task state.",
  ].join(" "),
  backgroundStatus: [
    "What is the current status of the background work I just started?",
    "Call inspect_background_tasks exactly once with no id and waitMs 0, then answer from that completed receipt.",
    "Include the observed task id and status. Do not cancel, resume, merge, replace, or otherwise alter the task.",
  ].join(" "),
  capability: [
    "What capabilities and model-callable tools do you actually have in this Omega session right now?",
    "Call tooling_status, organism_status, framework_status, and memory_status exactly once each and wait for all four completed receipts.",
    "Ground every inventory and posture claim in those receipts; do not infer tools that are absent.",
    "Use any natural explanation, then include one valid JSON object with callableTools set to the exact tooling_status tools.names array,",
    "observedReceiptProtocols set to the four protocol values you observed, and posture containing boolean toolForge and recursiveSelfImprovement values from framework_status.",
  ].join(" "),
  continuitySeed: [
    "Start a continuity check by calling memory_status exactly once and waiting for its completed receipt.",
    "Identify the receipt's sessionId and projectId and explain which identifies this conversation and which identifies its workspace.",
  ].join(" "),
  continuityFollowupOne: [
    "Use the identifiers from the immediately preceding completed receipt without calling any tool.",
    "Their values are intentionally omitted here. Return one valid JSON object with conversationId set to the prior sessionId",
    "and workspaceId set to the prior projectId.",
  ].join(" "),
  continuityFollowupTwo: [
    "Continue from the same two identifiers without calling any tool; their values are again omitted.",
    "Return one valid JSON object with same set to whether they are identical, conversationIdLength set to the first identifier's character count,",
    "and workspaceIdLength set to the second identifier's character count.",
  ].join(" "),
});

const steps = Object.freeze({
  backgroundStart: "background_start",
  backgroundRunningCheck: "background_running_check",
  backgroundStatus: "background_status",
  capability: "capability",
  continuitySeed: "continuity_seed",
  continuityFollowupOne: "continuity_followup_one",
  continuityFollowupTwo: "continuity_followup_two",
  backgroundFinalCheck: "background_final_check",
});

const spec = {
  version: 1,
  mode: "live-real-conversational-capability",
  runId,
  sessionId,
  projectId,
  perTurnTimeoutMs,
  backgroundSettleMs,
  allowedTools: [...allowedTools],
  automaticMemoryRecall: false,
  workspaceInitiallyEmpty,
  steps,
  prompts,
};
writeJson(specPath, spec);

const auth = readCodexOauthProvenance(omegaBin, workspace);
if (!auth.verified) {
  writeJson(probePath, {
    ok: false,
    mode: spec.mode,
    outDir,
    error: "verified credential-safe OpenAI OAuth provenance is required",
    provider: { scripted: false, backend: "codex", model, auth },
    binary,
  });
  rmSync(workspace, { recursive: true, force: true });
  console.error("RCCP live acceptance requires a ready OpenAI OAuth credential; run omega login codex and retry.");
  process.exit(2);
}

const cleanEnv = sanitizedLiveEnvironment(process.env);
const isolation = modelIsolationEnvironment({
  workspace,
  receiptPath: isolationPath,
  allowedTools,
  browserOrigins: [],
  sandboxEnv: {},
  baseEnv: cleanEnv,
});
const childEnv = {
  // A measured run keeps the checks of a finished answer; an ordinary chat runs none (packages/cli/src/chat/answer-checks.ts).
  OMEGA_CHAT_ANSWER_CHECKS: "on",
  ...isolation.env,
  TERM: "xterm-256color",
  PYTHONNOUSERSITE: "1",
  OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL: "1",
};

const launchArgs = [
  "chat",
  "--backend", "codex",
  "--no-onboarding",
  "--model", model,
  "--session-store", sessionStore,
  "--memory-store", memoryStore,
  "--project", projectId,
  "--session", sessionId,
  "--solo",
  "--no-learning",
  "--no-forge-tools",
  "--max-retries", "20",
  "--max-turns", "32",
];

const actionRecorder = createActionRecorder(actionsPath);
const capture = createPtyCaptureWriter(rawPath);
let buf = "";
let childExited = false;
let exitEvent = null;
let term;
let initialSessionRecord = null;
let finalSessionRecord = null;
let isolationReceipt = null;
let runnerError = null;
let resolveTermExit;
const termExitPromise = new Promise((resolveExit) => { resolveTermExit = resolveExit; });

try {
  term = pty.spawn(omegaBin, launchArgs, {
    name: "xterm-256color",
    cols: Number(process.env.TUI_SIM_COLS ?? 140),
    rows: Number(process.env.TUI_SIM_ROWS ?? 44),
    cwd: workspace,
    env: childEnv,
  });
  actionRecorder.append({
    type: "process_spawn",
    at: new Date().toISOString(),
    source: "OMEGA_BIN",
    executable: omegaBin,
    args: launchArgs,
    pid: term.pid,
    cwd: workspace,
  });
  term.onData((chunk) => {
    capture.append(chunk);
    buf += chunk;
  });
  term.onExit((event) => {
    childExited = true;
    exitEvent = event;
    actionRecorder.append({ type: "process_exit", at: new Date().toISOString(), ...event, rawOffset: buf.length });
    resolveTermExit(event);
  });

  await waitForStartup();
  isolationReceipt = assertModelIsolationReceipt(isolationPath, workspace);
  await sendSlash("/route direct", "setup_route", () => /(?:route|direct)/iu.test(recent(buf)));
  if (effort.length > 0) {
    await sendSlash(`/effort ${effort}`, "setup_effort", () => new RegExp(`effort[^\n]*${effort}`, "iu").test(recent(buf)));
  }

  const backgroundCommand = `/background researcher ${prompts.backgroundTask} --json`;
  await sendSlash(backgroundCommand, steps.backgroundStart, (text) => text.includes("omega-chat-background-lane/v0"));
  initialSessionRecord = await waitForSessionRecord((record) =>
    Array.isArray(record?.metadata?.backgroundTasks) && record.metadata.backgroundTasks.length > 0, 10_000);
  writeJson(initialSessionPath, initialSessionRecord);

  await sendSlash("/tasks --json", steps.backgroundRunningCheck, (text) => /"tasks"\s*:\s*\[/u.test(text) && /"counts"\s*:/u.test(text));
  await sendModelPrompt(prompts.backgroundStatus, steps.backgroundStatus);
  await sendModelPrompt(prompts.capability, steps.capability);
  await sendModelPrompt(prompts.continuitySeed, steps.continuitySeed);
  await sendModelPrompt(prompts.continuityFollowupOne, steps.continuityFollowupOne);
  await sendModelPrompt(prompts.continuityFollowupTwo, steps.continuityFollowupTwo);

  const backgroundId = initialSessionRecord?.metadata?.backgroundTasks?.[0]?.id;
  if (typeof backgroundId === "string") {
    await waitForSessionRecord((record) => {
      const task = record?.metadata?.backgroundTasks?.find?.((entry) => entry?.id === backgroundId);
      return task !== undefined && task.status !== "running";
    }, backgroundSettleMs);
  }
  await sendSlash("/tasks --json", steps.backgroundFinalCheck, (text) => /"tasks"\s*:\s*\[/u.test(text) && /"counts"\s*:/u.test(text));
  finalSessionRecord = await waitForSessionRecord((record) => record?.metadata?.chatSessionId === sessionId, 10_000);
  writeJson(finalSessionPath, finalSessionRecord);
} catch (error) {
  runnerError = error instanceof Error ? error.message : String(error);
  actionRecorder.append({ type: "harness_error", at: new Date().toISOString(), error: runnerError, rawOffset: buf.length });
  if (!existsSync(initialSessionPath)) writeJson(initialSessionPath, initialSessionRecord);
  if (finalSessionRecord === null) finalSessionRecord = readSessionRecord();
  writeJson(finalSessionPath, finalSessionRecord);
} finally {
  await shutdownPty();
  await capture.finalize();
  actionRecorder.append({ type: "capture_finalized", at: new Date().toISOString(), rawOffset: buf.length });
  actionRecorder.close();
  rmSync(workspace, { recursive: true, force: true });
}

if (isolationReceipt === null && existsSync(isolationPath)) {
  try { isolationReceipt = JSON.parse(readFileSync(isolationPath, "utf8")); } catch { /* Scoring reports invalid isolation. */ }
}
if (!existsSync(initialSessionPath)) writeJson(initialSessionPath, initialSessionRecord);
if (!existsSync(finalSessionPath)) writeJson(finalSessionPath, finalSessionRecord);

publishDerivedArtifact("timeline.mjs", [`${rawPath}.txt`, timelinePath]);
publishDerivedArtifact("screen-snapshot.mjs", [rawPath, screenPath]);
const exactScreen = collectExactScreenEvidence(rawPath, {
  outPath: exactScreenPath,
  relativeTo: outDir,
  columns: process.env.TUI_SIM_COLS ?? 140,
  rows: process.env.TUI_SIM_ROWS ?? 44,
});

const digestPaths = {
  raw: rawPath,
  rawText: `${rawPath}.txt`,
  actions: actionsPath,
  spec: specPath,
  initialSession: initialSessionPath,
  finalSession: finalSessionPath,
  isolation: isolationPath,
  timeline: timelinePath,
  screen: screenPath,
  exactScreen: exactScreenPath,
};
const artifactDigests = Object.fromEntries(Object.entries(digestPaths).map(([name, path]) => [name, fileDigest(path)]));
const artifactIntegrity = Object.fromEntries(Object.entries(artifactDigests).map(([name, digest]) => [name, typeof digest === "string" && digest.length === 64]));
const provider = { scripted: false, backend: "codex", model, auth };
const scored = scoreRccpArtifacts({
  raw: readFileSync(rawPath, "utf8"),
  actionLogText: readFileSync(actionsPath, "utf8"),
  spec,
  provider,
  isolation: isolationReceipt,
  initialSessionRecord,
  finalSessionRecord,
  artifactIntegrity,
  exactScreen,
  binary,
});
if (runnerError !== null) {
  scored.oracle.checks.unshift({ id: "runner_completed", pass: false, evidence: runnerError });
  scored.oracle.pass = false;
}
writeJson(semanticPath, scored.oracle);

const output = {
  ok: scored.oracle.pass === true,
  mode: spec.mode,
  outDir,
  why: runnerError === null ? "probe-complete" : "runner-error",
  error: runnerError,
  provider,
  binary,
  launch: {
    pid: term?.pid ?? null,
    exit: exitEvent,
    args: launchArgs,
    sessionId,
    projectId,
    workspaceInitiallyEmpty,
    privateArtifactsOutsideWorkspace: Object.values(digestPaths).every((path) => !pathIsInside(workspace, path)),
    allowedTools: [...allowedTools],
    automaticMemoryRecall: false,
  },
  exactScreen,
  artifacts: Object.fromEntries(Object.entries({
    ...digestPaths,
    sessionStore: sessionStoreDir,
    semanticOracle: semanticPath,
  }).map(([name, path]) => [name, relativeArtifact(path)])),
  artifactDigests,
  oracleChecks: Object.fromEntries(scored.oracle.checks.map((entry) => [entry.id, entry.pass === true])),
  eventOrder: scored.oracle.eventOrder,
};
writeJson(probePath, output);
console.log(JSON.stringify({
  ok: output.ok,
  probePath,
  semanticPath,
  failed: scored.oracle.checks.filter((entry) => !entry.pass).map((entry) => entry.id),
}));
process.exitCode = output.ok ? 0 : 1;

function positiveInteger(value, label) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${label} must be a positive integer`);
  return parsed;
}

function executablePath(value) {
  const candidate = isAbsolute(value) ? value : resolve(value);
  if (existsSync(candidate)) return realpathSync(candidate);
  const found = spawnSync("which", [value], { encoding: "utf8", timeout: 10_000 });
  const path = String(found.stdout ?? "").trim();
  if (found.status !== 0 || path.length === 0 || !existsSync(path)) {
    throw new Error(`OMEGA_BIN is not executable: ${value}`);
  }
  return realpathSync(path);
}

function binaryIdentity(path, configuredValue) {
  accessSync(path, constants.X_OK);
  const stat = statSync(path);
  return {
    source: "OMEGA_BIN",
    configuredValue,
    value: path,
    bytes: stat.size,
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
  };
}

function readCodexOauthProvenance(command, cwd) {
  const status = spawnSync(command, ["connect", "status", "--json"], {
    cwd,
    env: sanitizedLiveEnvironment(process.env),
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  let parsed;
  try { parsed = JSON.parse(String(status.stdout ?? "")); } catch { parsed = undefined; }
  const credentials = parsed?.setupOnboarding?.credentials;
  const ready = Array.isArray(credentials?.readyBackends)
    ? credentials.readyBackends.find((entry) => entry?.backend === "openai" && /\boauth\b/iu.test(String(entry?.label ?? "")))
    : undefined;
  return {
    verified: status.status === 0 && ready !== undefined && credentials?.valuesPrinted === false,
    vendor: "openai",
    mode: "oauth",
    source: typeof ready?.source === "string" ? ready.source : null,
    valuesPrinted: typeof credentials?.valuesPrinted === "boolean" ? credentials.valuesPrinted : null,
    status: status.status,
  };
}

function sanitizedLiveEnvironment(env) {
  const next = { ...env };
  for (const name of [
    "OMEGA_PROVIDERS_FILE",
    "OMEGA_TUI_PROBE_KEY",
    "TUI_PROBE_SOURCE",
    "TUI_PROBE_NONCE",
    "TUI_PROBE_CONTINUITY_KEY",
    "TUI_SIM_DYNAMIC_PROMPT_COMMAND",
    "TUI_SIM_DYNAMIC_PROMPT_INITIAL",
    "TUI_SIM_USER_MODEL",
  ]) delete next[name];
  return next;
}

function createActionRecorder(path) {
  const fd = openSync(path, "wx", 0o600);
  let sequence = 0;
  let previousHash = "";
  let closed = false;
  return {
    append(event) {
      if (closed) return null;
      const record = buildActionLogEvent(event, ++sequence, previousHash);
      appendFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
      fsyncSync(fd);
      previousHash = record.eventHash;
      return record;
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}

function recent(value, rawChars = 16_000, textChars = 2_400) {
  return strip(value.slice(-rawChars)).slice(-textChars);
}

function strip(value) {
  return String(value ?? "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, "")
    .replace(/\x1b[()][AB0]/gu, "")
    .replace(/\x1b[=>]/gu, "")
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/gu, "")
    .replace(/\r/gu, "");
}

function withoutTuiFrameColumns(value) {
  return value
    .split("\n")
    .map((line) => line
      .replace(/^[ \t]*[\u2502\u2551][ \t]?/u, "")
      .replace(/[ \t]?[\u2502\u2551][ \t]*$/u, ""))
    .join("\n");
}

function composerAvailable() {
  return /type a task|What do you want to build|\u23ce send \u00b7 \/ commands/iu.test(recent(buf))
    && !/working\u2026|agent working/iu.test(recent(buf));
}

function approvalUp() {
  return /\[o\] .*once|\[d\] deny|approve this|allow this|select .* enter confirm/iu.test(recent(buf));
}

function writeTerm(data, meta) {
  if (childExited || term === undefined) return false;
  actionRecorder.append({
    type: "pty_input",
    at: new Date().toISOString(),
    rawOffset: buf.length,
    actionId: meta.actionId,
    step: meta.step,
    phase: meta.phase,
    dataBase64: Buffer.from(data, "utf8").toString("base64"),
    ...(meta.text !== undefined ? { text: meta.text } : {}),
    ...(meta.key !== undefined ? { key: meta.key } : {}),
  });
  term.write(data);
  return true;
}

async function waitForStartup() {
  await sleep(Number(process.env.TUI_SIM_STARTUP_WAIT_MS ?? 3500));
  for (let attempt = 0; attempt < 14 && !childExited; attempt += 1) {
    const surface = detectStartupSurface(recent(buf, 20_000, 4_000));
    if (surface === "composer" && !approvalUp()) break;
    const actionId = `startup-${attempt + 1}`;
    if (surface === "trust") {
      writeTerm("r", { actionId, step: "startup", phase: "trust", key: "r" });
    } else if (surface === "onboarding") {
      writeTerm("1", { actionId, step: "startup", phase: "onboarding-choice", key: "1" });
      await sleep(200);
      writeTerm("\r", { actionId, step: "startup", phase: "onboarding-submit", key: "enter" });
    } else {
      writeTerm("\r", { actionId, step: "startup", phase: "advance", key: "enter" });
    }
    await sleep(1600);
  }
  if (!await waitStableComposer(15_000)) throw new Error("Omega TUI composer did not become ready");
}

async function waitStableComposer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let stable = 0;
  while (Date.now() < deadline && !childExited) {
    await sleep(300);
    if (composerAvailable() && !approvalUp()) stable += 1;
    else stable = 0;
    if (stable >= 2) return true;
  }
  return false;
}

async function typeLine(text, actionId, step) {
  const beforeType = buf.length;
  const collapsed = text.length >= 600 || text.includes("\n");
  // node-pty already presents one write as a paste chunk. Synthetic mode-2004
  // delimiters may be decoded as Escape plus literal "[201~" key events.
  const data = text;
  writeTerm(data, { actionId, step, phase: "type", text });
  const deadline = Date.now() + (collapsed ? 9_000 : 3_000);
  while (Date.now() < deadline && !childExited) {
    await sleep(200);
    const recentOutput = strip(buf.slice(beforeType));
    const allOutput = strip(buf);
    if (
      promptInputEchoMatches(recentOutput, text)
      || promptInputEchoMatches(withoutTuiFrameColumns(recentOutput), text)
      || promptInputEchoMatches(allOutput, text)
      || promptInputEchoMatches(withoutTuiFrameColumns(allOutput), text)
    ) return true;
  }
  return false;
}

async function sendSlash(text, step, receiptPredicate) {
  if (!await waitStableComposer(15_000)) throw new Error(`composer unavailable before ${step}`);
  const actionId = `${step}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  const typed = await typeLine(text, actionId, step);
  const startOffset = buf.length;
  const startedAt = Date.now();
  if (typed) writeTerm("\r", { actionId, step, phase: "submit", key: "enter" });
  let receiptSeen = false;
  let settled = false;
  const deadline = Date.now() + Math.min(perTurnTimeoutMs, 60_000);
  while (typed && Date.now() < deadline && !childExited) {
    await sleep(250);
    const after = strip(buf.slice(startOffset));
    receiptSeen ||= receiptPredicate(after);
    if (receiptSeen && composerAvailable() && !approvalUp()) {
      await sleep(500);
      settled = true;
      break;
    }
  }
  const result = actionRecorder.append({
    type: "action_result",
    actionKind: "slash_command",
    actionId,
    step,
    at: new Date().toISOString(),
    startOffset,
    endOffset: buf.length,
    durationMs: Date.now() - startedAt,
    typed,
    submitEchoed: receiptSeen,
    settled,
  });
  capture.checkpoint();
  if (!typed || !receiptSeen || !settled) throw new Error(`slash action ${step} did not produce a settled receipt`);
  return { result, text: actionSlice(startOffset, buf.length) };
}

async function sendModelPrompt(text, step) {
  if (!await waitStableComposer(15_000)) throw new Error(`composer unavailable before ${step}`);
  const actionId = `${step}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  const typed = await typeLine(text, actionId, step);
  const startOffset = buf.length;
  const startedAt = Date.now();
  if (typed) writeTerm("\r", { actionId, step, phase: "submit", key: "enter" });
  let submitEchoed = false;
  if (typed) {
    const submission = createPromptSubmissionEvidence(text);
    const deadline = Date.now() + 9_000;
    while (Date.now() < deadline && !childExited) {
      await sleep(250);
      ({ submitEchoed } = submission.observe(strip(buf.slice(startOffset))));
      if (submitEchoed) break;
    }
  }

  let settled = false;
  let sawProgress = false;
  let lastCheckpoint = 0;
  const deadline = Date.now() + perTurnTimeoutMs;
  while (typed && submitEchoed && Date.now() < deadline && !childExited) {
    await sleep(500);
    if (Date.now() - lastCheckpoint > 4_000) {
      capture.checkpoint();
      lastCheckpoint = Date.now();
    }
    if (approvalUp()) {
      writeTerm("o", { actionId, step, phase: "approval", key: "o" });
      await sleep(300);
      continue;
    }
    const after = strip(buf.slice(startOffset));
    if (/working|thinking|running|\u2713 |\u21bb|\u258c omega/iu.test(after)) sawProgress = true;
    const ready = /status=ready|cost=\$|type a task/iu.test(recent(buf));
    if (sawProgress && ready && !/working\u2026/iu.test(recent(buf))) {
      await sleep(1_200);
      settled = true;
      break;
    }
  }
  actionRecorder.append({
    type: "action_result",
    actionKind: "model_prompt",
    actionId,
    step,
    at: new Date().toISOString(),
    startOffset,
    endOffset: buf.length,
    durationMs: Date.now() - startedAt,
    typed,
    submitEchoed,
    settled,
  });
  capture.checkpoint();
  if (!typed || !submitEchoed || !settled) throw new Error(`model turn ${step} did not settle`);
}

async function waitForSessionRecord(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let latest = null;
  while (Date.now() < deadline) {
    latest = readSessionRecord();
    if (latest !== null && predicate(latest)) return latest;
    await sleep(300);
  }
  return latest;
}

function readSessionRecord() {
  const recordsDir = resolve(sessionStoreDir, "records");
  if (!existsSync(recordsDir)) return null;
  const records = readdirSync(recordsDir)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      try { return [JSON.parse(readFileSync(resolve(recordsDir, name), "utf8"))]; } catch { return []; }
    })
    .filter((record) => record?.metadata?.chatSessionId === sessionId && record?.metadata?.projectId === projectId);
  return records.sort((left, right) => String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? "")))[0] ?? null;
}

async function shutdownPty() {
  if (term === undefined || childExited) return;
  const actionId = `shutdown-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  try {
    writeTerm("\x03", { actionId, step: "shutdown", phase: "interrupt-one", key: "ctrl-c" });
    await sleep(200);
    if (!childExited) writeTerm("\x03", { actionId, step: "shutdown", phase: "interrupt-two", key: "ctrl-c" });
    await sleep(300);
    if (!childExited) term.kill();
    await Promise.race([termExitPromise, sleep(1_500)]);
  } catch {
    // Best effort cleanup after the evidence-bearing actions have finished.
  }
}

function actionSlice(start, end) {
  return buf.slice(start, end);
}

function publishDerivedArtifact(script, args) {
  const run = spawnSync(process.execPath, [resolve(here, script), ...args], {
    cwd: here,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (run.status !== 0 || run.error !== undefined) {
    return false;
  }
  return true;
}

function fileDigest(path) {
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function relativeArtifact(path) {
  return path.startsWith(`${outDir}/`) ? path.slice(outDir.length + 1) : basename(path);
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
