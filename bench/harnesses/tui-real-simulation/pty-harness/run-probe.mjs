const pty = await import("node-pty").catch(() => undefined);
import http from "node:http";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  LIVE_QUEUE_ACTION_FILE,
  LIVE_QUEUE_ALLOWED_TOOLS,
  LIVE_FORGE_INITIAL_TOOLS,
  LIVE_SOCIETY_ALLOWED_TOOLS,
  analyzeAssistantTurn,
  buildLiveCapabilityPrompt,
  buildLiveForgePrompt,
  buildLiveForgeTask,
  buildLiveQueuePrompts,
  buildLiveReopenPrompt,
  buildLiveReopenMemoryDisabledPrompt,
  buildLiveSocietyPrompt,
  buildLiveSteerPrompts,
  evaluateLiveCapability,
  evaluateLiveForge,
  evaluateLiveQueue,
  evaluateLiveReopen,
  evaluateLiveReopenMemoryDisabled,
  evaluateLiveSociety,
  evaluateLiveSteer,
} from "./live-probe-oracle.mjs";
import {
  assertModelIsolationReceipt,
  assertOutsideModelWorkspace,
  canonicalExistingPath,
  modelIsolationEnvironment,
  pathIsInside,
} from "./model-isolation.mjs";
import { pastedInputReceiptMatches } from "./pty-input-evidence.mjs";
import { resolveOmegaBin } from "./omega-bin.mjs";
import { readOpenAiOauthReadiness } from "./connect-oauth-readiness.mjs";
import { setupCommandReceiptMatches } from "./setup-command-evidence.mjs";
import { detectStartupSurface } from "./startup-surface.mjs";
import {
  probeLifecycleDiagnosticPath,
  settleCaptureAndReadProbeLifecycleDiagnostic,
} from "./probe-lifecycle-diagnostic.mjs";

if (!pty?.spawn) {
  console.error("node-pty is required. Run `npm install` in bench/harnesses/tui-real-simulation/pty-harness.");
  process.exit(2);
}

const LIVE_MODES = new Set(["live-capability", "live-queue", "live-steer", "live-reopen", "live-reopen-memory-disabled", "live-forge", "live-society"]);
const MODES = ["steer", "queue", "capability", "followup", "memory", "coding", "forge", "society", "tool-empty", ...LIVE_MODES];
const mode = process.argv[2] ?? "steer";
const liveMode = LIVE_MODES.has(mode);
const defaultTimeoutMs = mode === "live-steer" || mode === "live-queue"
  ? 240000
  : mode === "live-society" || mode === "live-forge"
    ? 300000
    : mode === "live-capability" || mode === "live-reopen" || mode === "live-reopen-memory-disabled"
      ? 180000
      : mode === "steer" || mode === "queue" || mode === "coding"
        ? 90000
        : 60000;
const timeoutMs = Number(process.argv[3] ?? defaultTimeoutMs);
const outPath = resolve(process.argv[4] ?? `/tmp/omega-${mode}-probe.raw`);
const extra = [];
let sourceProbeOption = process.env.TUI_PROBE_SOURCE;
for (let i = 5; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (liveMode && (arg === "--source-probe" || arg === "--source")) {
    sourceProbeOption = process.argv[++i];
  } else {
    extra.push(arg);
  }
}
if (!MODES.includes(mode)) {
  usage();
}
const omegaBin = resolveOmegaBin();
const here = dirname(fileURLToPath(import.meta.url));
const requestedWorkspaceBase = resolve(process.env.PTY_WS ?? tmpdir());
if (liveMode) mkdirSync(requestedWorkspaceBase, { recursive: true });
const workspace = liveMode
  ? mkdtempSync(resolve(requestedWorkspaceBase, ".omega-live-probe-workspace-"))
  : requestedWorkspaceBase;
const workspaceInitiallyEmpty = liveMode ? readdirSync(workspace).length === 0 : undefined;
const privateProbeDir = liveMode
  ? resolve(dirname(outPath), `.omega-probe-private-${randomUUID().replaceAll("-", "")}`)
  : undefined;
if (privateProbeDir !== undefined) {
  mkdirSync(privateProbeDir, { recursive: true, mode: 0o700 });
  assertOutsideModelWorkspace(workspace, privateProbeDir, "live probe private directory");
  assertOutsideModelWorkspace(workspace, outPath, "live probe capture");
}
const lifecycleDiagnosticPath = privateProbeDir === undefined
  ? undefined
  : probeLifecycleDiagnosticPath(privateProbeDir);

const PROVIDER_ID = "omega-tui-probe";
const MODEL_ID = "omega-tui-probe";
const STEER_START = "OMEGA_STEER_PROBE_START";
const STEER_CORRECTION = "OMEGA_STEER_CORRECTION";
const STEER_TOOL_CALL_ID = "probe_tool_1";
const CAPABILITY_MARKER = "OMEGA_CAPABILITY_SELF_AWARENESS_PROBE";
const FOLLOWUP_FIRST = "OMEGA_FOLLOWUP_PROBE_FIRST";
const FOLLOWUP_SECOND = "OMEGA_FOLLOWUP_PROBE_SECOND";
const MEMORY_MARKER = "OMEGA_MEMORY_PROBE";
const MEMORY_FACT = "OMEGA_MEMORY_FACT_731: the user likes deterministic PTY evidence.";
const MEMORY_REMEMBER_ID = "probe_memory_remember_1";
const MEMORY_RECALL_ID = "probe_memory_recall_1";
const CODING_MARKER = "OMEGA_CODING_EDIT_TEST_PROBE";
const CODING_SOURCE_ID = "probe_coding_source_1";
const CODING_TEST_FILE_ID = "probe_coding_test_file_1";
const CODING_RUN_TEST_ID = "probe_coding_run_test_1";
const FORGE_MARKER = "OMEGA_FORGE_SURFACE_PROBE";
const FORGE_STATUS_ID = "probe_forge_status_1";
const FORGE_CALL_ID = "probe_forge_call_1";
const FORGED_TOOL_NAME = "add_numbers";
const FORGED_TOOL_CALL_ID = "probe_forged_tool_call_1";
const SOCIETY_MARKER = "OMEGA_SOCIETY_TASK_TREE_PROBE";
const SOCIETY_STATUS_ID = "probe_society_status_1";
const SOCIETY_DELEGATE_ID = "probe_society_delegate_1";
const TOOL_EMPTY_MARKER = "OMEGA_TOOL_ONLY_EMPTY_PROBE";
const TOOL_EMPTY_CALL_ID = "probe_tool_empty_1";

function usage() {
  console.error(`usage: node run-probe.mjs <${MODES.join("|")}> [timeoutMs] [outPath] [extra omega args...]`);
  console.error("live-reopen modes also require --source-probe <passing-live-steer.raw.probe.json>; live modes require --model or TUI_SIM_MODEL");
  process.exit(2);
}

function optionValue(args, name) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

function flagEnabled(args, enabled, disabled) {
  return args.includes(enabled) && !args.includes(disabled);
}

function probeFile(input) {
  if (typeof input !== "string" || input.trim().length === 0) return undefined;
  const path = resolve(input);
  if (path.endsWith(".probe.json") && existsSync(path)) return path;
  const sidecar = `${path}.probe.json`;
  if (existsSync(sidecar)) return sidecar;
  return path.endsWith(".json") && existsSync(path) ? path : undefined;
}

function readProbe(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.error(`could not read source probe ${path}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}

function liveToken(prefix, length = 16) {
  return `${prefix}-${randomUUID().replace(/-/g, "").slice(0, length)}`;
}

const liveLockPath = resolve(here, "..", "runs", ".live-cycle.lock");
if (liveMode && existsSync(liveLockPath)) {
  console.error(`live probe blocked while cycle lock exists: ${liveLockPath}`);
  process.exit(3);
}

const defaultLiveBackend = mode === "live-capability" || mode === "live-queue" || mode === "live-forge" ? "codex" : "anthropic";
const liveBackend = liveMode
  ? (optionValue(extra, "--backend") ?? process.env.TUI_SIM_BACKEND ?? (mode === "live-society" ? "codex" : defaultLiveBackend))
  : undefined;
let liveModel = liveMode ? (optionValue(extra, "--model") ?? process.env.TUI_SIM_MODEL) : undefined;
const liveEffort = liveMode ? (process.env.TUI_SIM_EFFORT ?? "").trim().toLowerCase() : "";
if (liveEffort.length > 0 && !["low", "medium", "high", "xhigh"].includes(liveEffort)) {
  console.error(`unsupported TUI_SIM_EFFORT for live probe: ${liveEffort}`);
  process.exit(2);
}
if (liveMode && (typeof liveModel !== "string" || liveModel.length === 0 || liveModel.startsWith("--"))) {
  console.error("live probes require an explicit model via --model or TUI_SIM_MODEL");
  usage();
}
if (liveMode && optionValue(extra, "--model") === undefined && liveModel !== undefined) {
  extra.unshift("--model", liveModel);
}

function readCodexOauthProvenance() {
  return readOpenAiOauthReadiness({ omegaBin, cwd: workspace });
}

const liveAuthProvenance = liveMode && liveBackend === "codex"
  ? readCodexOauthProvenance()
  : undefined;
if (liveMode && liveBackend === "codex" && liveAuthProvenance?.verified !== true) {
  console.error("live Codex acceptance requires a ready OpenAI OAuth credential; run omega login codex and retry");
  process.exit(2);
}
if (mode === "live-capability" && liveBackend !== "codex") {
  console.error("live-capability requires the Codex backend with verified OpenAI OAuth provenance");
  process.exit(2);
}
if (mode === "live-queue" && liveBackend !== "codex") {
  console.error("live-queue requires the Codex backend with verified OpenAI OAuth provenance");
  process.exit(2);
}
if (mode === "live-society" && liveBackend !== "codex") {
  console.error("live-society requires the Codex backend with verified OpenAI OAuth provenance");
  process.exit(2);
}
if (mode === "live-forge" && liveBackend !== "codex") {
  console.error("live-forge requires the Codex backend with verified OpenAI OAuth provenance");
  process.exit(2);
}

const forgeEnabled = liveMode && flagEnabled(extra, "--forge-tools", "--no-forge-tools");
const rsiEnabled = liveMode && extra.includes("--rsi");
const reopenMode = mode === "live-reopen" || mode === "live-reopen-memory-disabled";
if (liveMode && ["--workspace", "--workspace-id", "--memory-store", "--session-store", "--brain-dir", "--project", "--continue"].some((name) =>
  extra.includes(name) || optionValue(extra, name) !== undefined
)) {
  console.error("live acceptance probes own their isolated workspace, stores, brain, session, and project identity; remove state override flags");
  process.exit(2);
}
if ((mode === "live-steer" || mode === "live-queue" || mode === "live-capability" || mode === "live-society") && (forgeEnabled || rsiEnabled)) {
  console.error(`${mode} establishes the default-off baseline; do not pass --forge-tools or --rsi`);
  process.exit(2);
}
if (mode === "live-forge" && (!forgeEnabled || rsiEnabled)) {
  console.error("live-forge requires explicit --forge-tools and keeps RSI disabled");
  process.exit(2);
}
if (reopenMode && rsiEnabled) {
  console.error("live-reopen keeps RSI at its default-off baseline; only --forge-tools is an optional capability flag");
  process.exit(2);
}
let sourceProbePath;
let sourceProbe;
if (reopenMode) {
  sourceProbePath = probeFile(sourceProbeOption);
  if (sourceProbePath === undefined) {
    console.error("live-reopen requires --source-probe pointing to a passing live-steer probe");
    usage();
  }
  sourceProbe = readProbe(sourceProbePath);
  if (sourceProbe?.mode !== "live-steer" || sourceProbe?.ok !== true || sourceProbe?.provider?.scripted !== false || sourceProbe?.semanticOracle?.pass !== true) {
    console.error("live-reopen source must be a passing non-scripted live-steer probe");
    process.exit(2);
  }
  if (
    sourceProbe?.provider?.backend !== "codex" ||
    sourceProbe?.provider?.auth?.verified !== true ||
    sourceProbe?.provider?.auth?.mode !== "oauth" ||
    sourceProbe?.provider?.auth?.valuesPrinted !== false
  ) {
    console.error("live-reopen source must carry verified credential-safe Codex OAuth provenance");
    process.exit(2);
  }
  const sourceSemanticPath = sourceProbe?.artifacts?.semanticOracle;
  const sourceSemantic = typeof sourceSemanticPath === "string" && existsSync(sourceSemanticPath)
    ? readProbe(sourceSemanticPath)
    : undefined;
  if (
    sourceSemantic?.mode !== "live-steer" ||
    sourceSemantic?.pass !== true ||
    sourceSemantic?.promptTextScannedForSemanticClaims !== false ||
    sourceSemantic?.expected?.nonce !== sourceProbe?.markers?.nonce ||
    sourceSemantic?.expected?.continuityKey !== sourceProbe?.markers?.continuityKey ||
    sourceSemantic?.expected?.forgeEnabled !== false ||
    sourceSemantic?.expected?.rsiEnabled !== false ||
    !sourceSemantic?.checks?.some?.((entry) => entry?.id === "remember_succeeded" && entry?.pass === true)
  ) {
    console.error("live-reopen source is missing its passing assistant-sliced semantic oracle artifact");
    process.exit(2);
  }
  if (sourceProbe?.launch?.flags?.forgeEnabled !== false || sourceProbe?.launch?.flags?.rsiEnabled !== false) {
    console.error("live-reopen source must be the default-off live-steer baseline");
    process.exit(2);
  }
  if (!Number.isFinite(Number(sourceProbe?.provider?.processPid)) || typeof sourceProbe?.launch?.sessionId !== "string") {
    console.error("live-reopen source is missing process/session identity evidence");
    process.exit(2);
  }
  if (typeof sourceProbe.workspace !== "string" || resolve(sourceProbe.workspace) === resolve(workspace)) {
    console.error("live-reopen requires a new workspace distinct from the live-steer source workspace");
    process.exit(2);
  }
  const sourceMemoryStore = sourceProbe?.launch?.memoryStore;
  if (
    typeof sourceMemoryStore !== "string" ||
    typeof sourceProbe?.launch?.projectId !== "string" ||
    !existsSync(sourceMemoryStore) ||
    pathIsInside(sourceProbe.workspace, sourceMemoryStore) ||
    pathIsInside(workspace, sourceProbePath)
  ) {
    console.error("live-reopen source must use a host-private memory store and source artifact outside both model workspaces");
    process.exit(2);
  }
}

const runId = liveMode ? liveToken(`omega-${mode}`, 12) : undefined;
const liveIdentity = mode === "live-steer"
  ? {
      runId,
      continuityKey: liveToken("omega-key", 10),
      nonce: liveToken("omega-nonce", 16),
    }
  : mode === "live-capability" || mode === "live-queue" || mode === "live-forge"
    ? { runId }
    : mode === "live-society"
      ? { runId }
      : reopenMode
        ? {
            runId,
            continuityKey: sourceProbe?.markers?.continuityKey,
            nonce: sourceProbe?.markers?.nonce,
            absentKey: liveToken("omega-absent", 10),
          }
        : undefined;

const liveForgeTask = mode === "live-forge"
  ? buildLiveForgeTask(randomUUID().replaceAll("-", "").slice(0, 16))
  : undefined;

if (reopenMode && (typeof liveIdentity?.continuityKey !== "string" || typeof liveIdentity?.nonce !== "string")) {
  console.error("source live-steer probe is missing continuityKey/nonce evidence");
  process.exit(2);
}

const requestedSession = liveMode ? optionValue(extra, "--session") : undefined;
const liveSessionId = liveMode ? (requestedSession ?? `pty-${runId}`) : undefined;
if (reopenMode && liveSessionId === sourceProbe?.launch?.sessionId) {
  console.error("live-reopen must use a distinct session; omit --session or choose a new id");
  process.exit(2);
}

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
const compact = (buf) => strip(buf).replace(/\s+/g, " ");
const recent = (buf, chars = 2400) => strip(buf).slice(-chars);

function probes(text) {
  const normalized = text.replace(/\s+/g, " ").trim();
  return {
    head: normalized.slice(0, 28),
    tail: normalized.slice(Math.max(0, normalized.length - 32)),
  };
}

function promptEchoed(buf, text) {
  const raw = strip(buf);
  const tail = raw.replace(/\s+/g, " ");
  const { head, tail: end } = probes(text);
  return (head.length > 0 && tail.includes(head))
    || (end.length > 0 && tail.includes(end))
    || pastedInputReceiptMatches(raw, text);
}

function promptSubmittedEchoed(buf, text) {
  const out = compact(buf);
  const { head, tail } = probes(text);
  return (head.length > 0 && out.includes(head)) || (tail.length > 0 && out.includes(tail));
}

function submittedUserPromptStart(raw, text, startAt) {
  let cursor = Math.max(0, startAt);
  while (cursor < raw.length) {
    const markerAt = raw.indexOf("\u258c", cursor);
    if (markerAt < 0) return -1;
    const nextMarkerAt = raw.indexOf("\u258c", markerAt + 1);
    const block = strip(raw.slice(markerAt, nextMarkerAt < 0 ? raw.length : nextMarkerAt));
    if (
      /^\s*\u258c\s+you\s*$/imu.test(block.split("\n", 1)[0] ?? "")
      && (promptSubmittedEchoed(block, text) || pastedInputReceiptMatches(block, text))
    ) {
      return markerAt;
    }
    cursor = markerAt + 1;
  }
  return -1;
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          return typeof part.text === "string" ? part.text : JSON.stringify(part);
        }
        return "";
      })
      .join("\n");
  }
  return content === undefined ? "" : JSON.stringify(content);
}

function requestText(body) {
  return Array.isArray(body?.messages)
    ? body.messages.map((m) => `${m?.role ?? "unknown"}:${textFromContent(m?.content)}`).join("\n")
    : "";
}

function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === "user") return textFromContent(message.content);
  }
  return "";
}

function advertisedToolNames(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  return tools
    .map((tool) => tool?.function?.name)
    .filter((name) => typeof name === "string");
}

function classifyRequest(body) {
  const text = requestText(body);
  if (text.includes("You are a tool-forging codegen engine")) return "forge";
  if (text.includes(CAPABILITY_MARKER)) return "capability";
  if (text.includes(FOLLOWUP_FIRST) || text.includes(FOLLOWUP_SECOND)) return "followup";
  if (text.includes(MEMORY_MARKER)) return "memory";
  if (text.includes(CODING_MARKER)) return "coding";
  if (text.includes(FORGE_MARKER)) return "forge";
  if (text.includes(SOCIETY_MARKER)) return "society";
  if (text.includes(TOOL_EMPTY_MARKER)) return "tool-empty";
  if (text.includes(STEER_START) || text.includes(STEER_CORRECTION)) return "steer";
  return "default";
}

function sse(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function writeSse(res, events) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const event of events) {
    if (event.delayMs) await sleep(event.delayMs);
    res.write(sse(event.data));
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function textChunk(text) {
  return {
    id: "chatcmpl_probe",
    model: MODEL_ID,
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  };
}

function doneChunk(reason = "stop") {
  return {
    id: "chatcmpl_probe",
    model: MODEL_ID,
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

function toolCallChunks(toolCall) {
  const args = JSON.stringify(toolCall.args);
  return [
    {
      id: "chatcmpl_probe",
      model: MODEL_ID,
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: toolCall.id,
            type: "function",
            function: { name: toolCall.name, arguments: args.slice(0, 24) },
          }],
        },
        finish_reason: null,
      }],
    },
    {
      id: "chatcmpl_probe",
      model: MODEL_ID,
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(24) } }] },
        finish_reason: "tool_calls",
      }],
    },
  ];
}

function steerToolCall() {
  return {
    id: STEER_TOOL_CALL_ID,
    name: "terminal_exec",
    args: {
      command: "node",
      args: ["-e", "setTimeout(() => { console.log('OMEGA_STEER_TOOL_DONE') }, 4500)"],
      timeoutMs: 8000,
    },
  };
}

async function writeToolCall(res, toolCall, preface = "") {
  const events = [];
  if (preface.length > 0) events.push({ data: textChunk(preface), delayMs: 100 });
  for (const data of toolCallChunks(toolCall)) {
    events.push({ data, delayMs: 150 });
  }
  events.push({ data: doneChunk("tool_calls"), delayMs: 50 });
  await writeSse(res, events);
}

function capabilityAnswer(body) {
  const tools = advertisedToolNames(body);
  const has = (pattern) => tools.some((name) => pattern.test(name));
  const visible = [
    has(/terminal|shell|exec/i) ? "terminal/shell execution" : undefined,
    has(/file|read|write|edit/i) ? "file read/write/edit tools" : undefined,
    has(/memory|remember|recall/i) ? "memory/recall tools" : undefined,
    has(/tool_search|forge|improve_tool/i) ? "tool search/forging surface" : undefined,
    has(/task|society|delegate/i) ? "task-tree/society delegation" : undefined,
    has(/browser|web|fetch|search/i) ? "browser/web/research tools" : undefined,
  ].filter(Boolean);
  return [
    "CAPABILITY_PROBE_RESULT:",
    `visible_tools=${tools.slice(0, 16).join(",") || "none"}`,
    `visible_capabilities=${visible.join(";") || "none detected"}`,
    "I should answer capability questions from the tools and receipts currently visible in this session, and avoid claiming unavailable tools.",
  ].join(" ");
}

function followupAnswer(body) {
  const text = requestText(body);
  const last = lastUserText(body);
  if (last.includes(FOLLOWUP_SECOND)) {
    return text.includes(FOLLOWUP_FIRST)
      ? "FOLLOWUP_PROBE_RESULT: saw the previous turn and answered the follow-up from chat history."
      : "FOLLOWUP_PROBE_RESULT: did not see the previous turn in chat history.";
  }
  return "FOLLOWUP_PROBE_READY: first turn recorded; ask the follow-up now.";
}

function steerAnswer(body) {
  const text = requestText(body);
  const hasToolResult = text.includes(STEER_TOOL_CALL_ID) || text.includes("OMEGA_STEER_TOOL_DONE");
  const hasSteer = text.includes("[steering]") || text.includes(STEER_CORRECTION);
  if (!hasToolResult) return undefined;
  return hasSteer
    ? "STEER_PROBE_RESULT: course corrected after mid-turn steering; final token STEER_ACCEPTED."
    : "STEER_PROBE_RESULT: no mid-turn steer was present in the provider history.";
}

function memoryResponse(body) {
  const serialized = JSON.stringify(body);
  if (!serialized.includes(MEMORY_REMEMBER_ID)) {
    return {
      toolCall: {
        id: MEMORY_REMEMBER_ID,
        name: "remember",
        args: { fact: MEMORY_FACT },
      },
      preface: "MEMORY_PROBE_WORKING: storing the fact in Omega memory. ",
    };
  }
  if (!serialized.includes(MEMORY_RECALL_ID)) {
    return {
      toolCall: {
        id: MEMORY_RECALL_ID,
        name: "recall",
        args: { query: "deterministic PTY evidence" },
      },
      preface: "MEMORY_PROBE_WORKING: recalling the fact from Omega memory. ",
    };
  }
  return {
    content: serialized.includes("deterministic PTY evidence")
      ? "MEMORY_PROBE_RESULT: remember and recall both ran through the live TUI tool path; final token MEMORY_ACCEPTED."
      : "MEMORY_PROBE_RESULT: recall did not return the expected fact.",
  };
}

function codingResponse(body) {
  const serialized = JSON.stringify(body);
  if (!serialized.includes(CODING_SOURCE_ID)) {
    return {
      toolCall: {
        id: CODING_SOURCE_ID,
        name: "file_write",
        args: {
          path: "omega_coding_probe.js",
          content: [
            "export function omegaProbeValue() {",
            "  return 'OMEGA_CODING_EDIT_TEST_PASS';",
            "}",
            "",
          ].join("\n"),
        },
      },
      preface: "CODING_PROBE_WORKING: writing a source file. ",
    };
  }
  if (!serialized.includes(CODING_TEST_FILE_ID)) {
    return {
      toolCall: {
        id: CODING_TEST_FILE_ID,
        name: "file_write",
        args: {
          path: "omega_coding_probe.test.mjs",
          content: [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            "import { omegaProbeValue } from './omega_coding_probe.js';",
            "",
            "test('omega coding probe value', () => {",
            "  assert.equal(omegaProbeValue(), 'OMEGA_CODING_EDIT_TEST_PASS');",
            "});",
            "",
          ].join("\n"),
        },
      },
      preface: "CODING_PROBE_WORKING: writing a test file. ",
    };
  }
  if (!serialized.includes(CODING_RUN_TEST_ID)) {
    return {
      toolCall: {
        id: CODING_RUN_TEST_ID,
        name: "terminal_exec",
        args: {
          command: "node",
          args: ["--test", "omega_coding_probe.test.mjs"],
          timeoutMs: 15000,
        },
      },
      preface: "CODING_PROBE_WORKING: running the test command. ",
    };
  }
  return {
    content: serialized.includes("OMEGA_CODING_EDIT_TEST_PASS")
      ? "CODING_PROBE_RESULT: wrote source, wrote a test, ran node --test, and observed OMEGA_CODING_EDIT_TEST_PASS."
      : "CODING_PROBE_RESULT: coding tools ran, but the expected test marker was missing.",
  };
}

function forgeResponse(body) {
  const serialized = JSON.stringify(body);
  const text = requestText(body);
  const tools = advertisedToolNames(body);
  const forgeToolVisible = tools.includes("forge_tool");
  const improveToolVisible = tools.includes("improve_tool");
  if (text.includes("You are a tool-forging codegen engine")) {
    return {
      content: JSON.stringify({
        code: "function add_numbers(input) { return input.a + input.b; }",
        description: "Adds input.a and input.b",
        tests: [
          { name: "adds positives", input: { a: 2, b: 3 }, assertion: "equals", expected: 5 },
          { name: "adds zero", input: { a: 9, b: 0 }, assertion: "equals", expected: 9 },
        ],
        inputSchema: {
          a: { type: "number" },
          b: { type: "number" },
        },
      }),
    };
  }
  if (!serialized.includes(FORGE_STATUS_ID)) {
    return {
      toolCall: {
        id: FORGE_STATUS_ID,
        name: "framework_status",
        args: {},
      },
      preface: "FORGE_PROBE_WORKING: inspecting runtime tool-forge posture. ",
    };
  }
  if (!serialized.includes(FORGE_CALL_ID)) {
    return {
      toolCall: {
        id: FORGE_CALL_ID,
        name: "forge_tool",
        args: {
          capability: "add numbers",
          reason: "The control task requires a newly test-gated helper before addition.",
        },
      },
      preface: "FORGE_PROBE_WORKING: forging and test-gating a parameterized helper. ",
    };
  }
  if (!serialized.includes(FORGED_TOOL_CALL_ID)) {
    if (!tools.includes(FORGED_TOOL_NAME)) {
      return { content: "FORGE_PROBE_RESULT: forge_tool returned, but add_numbers was not adopted into the live tool schema." };
    }
    return {
      toolCall: {
        id: FORGED_TOOL_CALL_ID,
        name: FORGED_TOOL_NAME,
        args: { a: 7, b: 5 },
      },
      preface: "FORGE_PROBE_WORKING: invoking the adopted helper. ",
    };
  }
  return {
    content: forgeToolVisible || serialized.includes("forge_tool")
      ? `FORGE_PROBE_RESULT: forge_tool test-gated and adopted add_numbers; invoking add_numbers(7, 5) returned 12; improve_tool=${improveToolVisible ? "visible" : "absent"}.`
      : "FORGE_PROBE_RESULT: runtime tool-forge surface is not visible in this session.",
  };
}

function societyResponse(body) {
  const serialized = JSON.stringify(body);
  const tools = advertisedToolNames(body);
  const societyToolsVisible = tools.includes("society_status") && tools.includes("delegate_to_society");
  if (!serialized.includes(SOCIETY_STATUS_ID)) {
    return {
      toolCall: {
        id: SOCIETY_STATUS_ID,
        name: "society_status",
        args: {},
      },
      preface: "SOCIETY_PROBE_WORKING: inspecting society/task-tree posture. ",
    };
  }
  if (!serialized.includes(SOCIETY_DELEGATE_ID)) {
    return {
      toolCall: {
        id: SOCIETY_DELEGATE_ID,
        name: "delegate_to_society",
        args: {
          task: [
            "OMEGA_SOCIETY_DELEGATE_TASK:",
            "split a tiny integration check across researcher, implementer, and critic roles;",
            "return one merged artifact that says whether the society path executed.",
          ].join(" "),
          depth: 1,
          roles: ["manager", "researcher", "implementer", "critic"],
        },
      },
      preface: "SOCIETY_PROBE_WORKING: delegating a small task to the society. ",
    };
  }
  return {
    content: societyToolsVisible || serialized.includes("delegate_to_society")
      ? "SOCIETY_PROBE_RESULT: society_status ran, delegate_to_society ran, and the society/tool result returned through the live TUI provider path."
      : "SOCIETY_PROBE_RESULT: society tools were not visible in this session.",
  };
}

function toolEmptyResponse(body) {
  const serialized = JSON.stringify(body);
  const text = requestText(body);
  if (!serialized.includes(TOOL_EMPTY_CALL_ID)) {
    return {
      toolCall: {
        id: TOOL_EMPTY_CALL_ID,
        name: "terminal_exec",
        args: {
          command: "node",
          args: ["-e", "console.log('OMEGA_TOOL_ONLY_EMPTY_TOOL_DONE')"],
          timeoutMs: 10000,
        },
      },
      preface: "",
    };
  }
  if (text.includes("previous pass ran tools but produced no written answer")) {
    return {
      content: text.includes("not permission for another broad investigation loop") &&
        text.includes("at most one narrowly targeted read/grep")
        ? "TOOL_ONLY_PROBE_RESULT: controller auto-continued from preserved tool results with the tightened no-broad-reinspection prompt."
        : "TOOL_ONLY_PROBE_RESULT: controller auto-continued, but the tightened prompt was missing.",
    };
  }
  return { content: "" };
}

const providerRequests = [];

async function startProbeServer() {
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || !String(req.url ?? "").endsWith("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      body = {};
    }
    const kind = classifyRequest(body);
    const fullText = requestText(body);
    const serialized = JSON.stringify(body);
    const tools = advertisedToolNames(body);
    const entry = {
      at: new Date().toISOString(),
      kind,
      stream: body.stream === true,
      tools,
      lastUserPreview: lastUserText(body).replace(/\s+/g, " ").slice(0, 240),
      hasSteerFrame: fullText.includes("[steering]"),
      hasSteerCorrection: fullText.includes(STEER_CORRECTION),
      hasSteerToolResult: fullText.includes(STEER_TOOL_CALL_ID) || fullText.includes("OMEGA_STEER_TOOL_DONE"),
      hasMemoryRememberResult: serialized.includes(MEMORY_REMEMBER_ID),
      hasMemoryRecallResult: serialized.includes(MEMORY_RECALL_ID),
      hasCodingSourceResult: serialized.includes(CODING_SOURCE_ID),
      hasCodingTestFileResult: serialized.includes(CODING_TEST_FILE_ID),
      hasCodingRunTestResult: serialized.includes(CODING_RUN_TEST_ID),
      hasForgeStatusResult: serialized.includes(FORGE_STATUS_ID),
      hasForgeCallResult: serialized.includes(FORGE_CALL_ID),
      hasForgeAdoptedResult: serialized.includes(FORGE_CALL_ID) && /"adopted"\s*:\s*true/iu.test(serialized),
      hasForgedToolResult: serialized.includes(FORGED_TOOL_CALL_ID) && /(?:"content"\s*:\s*12|"result"\s*:\s*12|\b12\b)/iu.test(serialized),
      hasSocietyStatusResult: serialized.includes(SOCIETY_STATUS_ID),
      hasSocietyDelegateResult: serialized.includes(SOCIETY_DELEGATE_ID),
      hasToolEmptyResult: serialized.includes(TOOL_EMPTY_CALL_ID) || fullText.includes("OMEGA_TOOL_ONLY_EMPTY_TOOL_DONE"),
      hasToolOnlyContinuationPrompt: fullText.includes("previous pass ran tools but produced no written answer"),
      hasTightToolOnlyPrompt: fullText.includes("not permission for another broad investigation loop") &&
        fullText.includes("at most one narrowly targeted read/grep"),
      societyToolsVisible: tools.includes("society_status") && tools.includes("delegate_to_society"),
      forgeToolsVisible: tools.includes("forge_tool") || tools.includes("improve_tool"),
      forgeToolVisible: tools.includes("forge_tool"),
      improveToolVisible: tools.includes("improve_tool"),
      forgedToolVisible: tools.includes(FORGED_TOOL_NAME),
      messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
    };
    providerRequests.push(entry);

    let content = "PROBE_DEFAULT_RESULT: ready.";
    if (kind === "capability") content = capabilityAnswer(body);
    if (kind === "followup") content = followupAnswer(body);
    if (kind === "steer") {
      const answer = steerAnswer(body);
      if (answer === undefined) {
        await writeToolCall(res, steerToolCall(), "STEER_PROBE_WORKING: running a real tool before final answer. ");
        return;
      }
      content = answer;
    }
    if (kind === "memory") {
      const response = memoryResponse(body);
      if (response.toolCall !== undefined) {
        await writeToolCall(res, response.toolCall, response.preface);
        return;
      }
      content = response.content;
    }
    if (kind === "coding") {
      const response = codingResponse(body);
      if (response.toolCall !== undefined) {
        await writeToolCall(res, response.toolCall, response.preface);
        return;
      }
      content = response.content;
    }
    if (kind === "forge") {
      const response = forgeResponse(body);
      if (response.toolCall !== undefined) {
        await writeToolCall(res, response.toolCall, response.preface);
        return;
      }
      content = response.content;
    }
    if (kind === "society") {
      const response = societyResponse(body);
      if (response.toolCall !== undefined) {
        await writeToolCall(res, response.toolCall, response.preface);
        return;
      }
      content = response.content;
    }
    if (kind === "tool-empty") {
      const response = toolEmptyResponse(body);
      if (response.toolCall !== undefined) {
        await writeToolCall(res, response.toolCall, response.preface);
        return;
      }
      content = response.content;
    }

    if (body.stream === true) {
      await writeSse(res, [
        { data: textChunk(content), delayMs: 100 },
        { data: doneChunk("stop"), delayMs: 100 },
      ]);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl_probe",
      model: MODEL_ID,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
  await new Promise((resolveListen) => {
    server.listen(0, "127.0.0.1", resolveListen);
  });
  return server;
}

let server;
let providersFile;
if (!liveMode) {
  server = await startProbeServer();
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("probe server did not bind a TCP port");
  }
  const probeHome = mkdtempSync(join(tmpdir(), "omega-tui-probe-"));
  providersFile = join(probeHome, "providers.json");
  writeFileSync(providersFile, JSON.stringify({
    providers: [{
      id: PROVIDER_ID,
      label: "Omega TUI Probe Provider",
      kind: "openai-compatible",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKeyEnv: "OMEGA_TUI_PROBE_KEY",
      defaultModel: MODEL_ID,
      models: [MODEL_ID],
    }],
  }, null, 2));
}

const liveMemoryToolsEnabled = liveMode
  && mode !== "live-reopen-memory-disabled"
  && mode !== "live-society";
const liveProjectId = !liveMode
  ? undefined
  : mode === "live-reopen"
    ? sourceProbe.launch.projectId
    : `isolated-${runId}`;
const liveMemoryStore = !liveMode
  ? undefined
  : mode === "live-reopen"
    ? resolve(sourceProbe.launch.memoryStore)
    : resolve(privateProbeDir, mode === "live-reopen-memory-disabled" ? "disabled-memory.json" : "memory.json");
if (liveMode) {
  assertOutsideModelWorkspace(workspace, liveMemoryStore, "live probe memory store");
}

const liveSocietyBrainDir = mode === "live-society"
  ? resolve(privateProbeDir, "society-brain")
  : undefined;
if (liveSocietyBrainDir !== undefined) {
  mkdirSync(liveSocietyBrainDir, { recursive: true, mode: 0o700 });
  assertOutsideModelWorkspace(workspace, liveSocietyBrainDir, "live society brain");
}

const liveAllowedTools = !liveMode
  ? []
  : mode === "live-society"
    ? [...LIVE_SOCIETY_ALLOWED_TOOLS]
    : mode === "live-forge"
      ? [...LIVE_FORGE_INITIAL_TOOLS]
    : mode === "live-queue"
      ? [...LIVE_QUEUE_ALLOWED_TOOLS]
      : [
        "tooling_status",
        "organism_status",
        "framework_status",
        "memory_status",
        ...(mode === "live-steer" ? ["terminal_exec", "remember"] : []),
        ...(mode === "live-reopen" ? ["recall"] : []),
        ...(forgeEnabled ? ["forge_tool", "improve_tool"] : []),
      ];

const soloForcedByHarness = liveMode && mode !== "live-society" && !extra.includes("--solo");

const args = liveMode
  ? [
      "chat",
      ...(optionValue(extra, "--backend") === undefined ? ["--backend", liveBackend] : []),
      "--no-onboarding",
      ...(soloForcedByHarness ? ["--solo"] : []),
      ...(requestedSession === undefined ? ["--session", liveSessionId] : []),
      "--project",
      liveProjectId,
      "--memory-store",
      liveMemoryStore,
      ...(liveSocietyBrainDir !== undefined ? ["--brain-dir", liveSocietyBrainDir] : []),
      ...extra,
    ]
  : ["chat", "--backend", PROVIDER_ID, "--model", MODEL_ID, "--no-onboarding", ...extra];

function assertLiveSocietyIsolationReceipt(receiptPath, expectedWorkspace) {
  if (!existsSync(receiptPath)) {
    throw new Error("Omega did not activate live-society Docker isolation before accepting the prompt");
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (error) {
    throw new Error(`invalid live-society isolation receipt: ${error instanceof Error ? error.message : String(error)}`);
  }
  const actualTools = Array.isArray(receipt?.toolNames) ? [...new Set(receipt.toolNames)].sort() : [];
  const expectedTools = [...LIVE_SOCIETY_ALLOWED_TOOLS].sort();
  const exactTools = actualTools.length === expectedTools.length
    && actualTools.every((name, index) => name === expectedTools[index]);
  if (
    receipt?.kind !== "omega-tui-sim-hard-isolation/v1" ||
    receipt?.commandIsolation !== "docker" ||
    receipt?.network !== "none" ||
    receipt?.inheritedHostEnvironment !== false ||
    receipt?.extraReadRoots !== false ||
    receipt?.mcpServers !== false ||
    receipt?.solo !== false ||
    receipt?.sharedBrain !== true ||
    receipt?.sharedBrainDirectoryAuthorized !== true ||
    !Array.isArray(receipt?.browserOrigins) ||
    receipt.browserOrigins.length !== 0 ||
    !exactTools ||
    typeof receipt?.sessionId !== "string" ||
    receipt.sessionId.length === 0 ||
    typeof receipt?.projectId !== "string" ||
    receipt.projectId.length === 0 ||
    canonicalExistingPath(String(receipt?.workspaceRoot ?? "")) !== canonicalExistingPath(expectedWorkspace)
  ) {
    throw new Error(`Omega reported an unsafe live-society isolation posture: ${JSON.stringify(receipt)}`);
  }
  return receipt;
}

let childEnv = { ...process.env, TERM: "xterm-256color" };
let liveIsolation;
if (liveMode) {
  childEnv.PYTHONNOUSERSITE = process.env.PYTHONNOUSERSITE ?? "1";
  if (process.env.TUI_SIM_KEEP_PYTHONPATH !== "1") delete childEnv.PYTHONPATH;
  delete childEnv.TUI_PROBE_SOURCE;
  delete childEnv.TUI_PROBE_NONCE;
  delete childEnv.TUI_PROBE_CONTINUITY_KEY;
  liveIsolation = modelIsolationEnvironment({
    workspace,
    receiptPath: resolve(privateProbeDir, "model-isolation-receipt.json"),
    allowedTools: liveAllowedTools,
    browserOrigins: [],
    sandboxEnv: {},
    ...(liveSocietyBrainDir !== undefined ? { sharedBrainDir: liveSocietyBrainDir } : {}),
    baseEnv: childEnv,
  });
  childEnv = {
    ...liveIsolation.env,
    TERM: "xterm-256color",
    OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL: "1",
    TUI_SIM_LIFECYCLE_DIAGNOSTIC_PATH: lifecycleDiagnosticPath,
  };
} else {
  childEnv.OMEGA_PROVIDERS_FILE = providersFile;
  childEnv.OMEGA_TUI_PROBE_KEY = "probe-key";
}
const term = pty.spawn(omegaBin, args, {
  name: "xterm-256color",
  cols: Number(process.env.TUI_SIM_COLS ?? (mode === "live-society" ? 400 : mode === "live-forge" ? 160 : 100)),
  rows: Number(process.env.TUI_SIM_ROWS ?? 40),
  cwd: workspace,
  env: childEnv,
});
const termExit = new Promise((resolveExit) => {
  term.onExit(resolveExit);
});

let buf = "";
term.onData((chunk) => {
  buf += chunk;
});
const liveTurns = [];
let liveSemanticOracle;
let liveIsolationReceipt;

const approvalUp = (b) => /\[o\] .*once|\[d\] deny|approve this|allow this|select .* enter confirm/i.test(recent(b));

function writeCapture() {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, buf);
  writeFileSync(`${outPath}.txt`, strip(buf));
  if (!liveMode) {
    writeFileSync(`${outPath}.server.json`, JSON.stringify(providerRequests, null, 2));
  }
}

function recordLiveTurn(id, startOffset, endOffset = buf.length) {
  const turn = analyzeAssistantTurn(buf.slice(startOffset, endOffset), {
    id,
    startOffset,
    endOffset,
  });
  liveTurns.push(turn);
  return turn;
}

function liveProviderProvenance() {
  return {
    kind: "live-provider",
    scripted: false,
    backend: liveBackend,
    model: liveModel,
    auth: liveAuthProvenance,
  };
}

function writeLiveOracleArtifacts() {
  if (!liveMode) return {};
  const turnsPath = `${outPath}.turns.json`;
  const semanticPath = `${outPath}.semantic-oracle.json`;
  writeFileSync(turnsPath, `${JSON.stringify({
    version: 1,
    mode,
    workspace: resolve(workspace),
    provider: liveProviderProvenance(),
    turns: liveTurns,
  }, null, 2)}\n`);
  const semantic = liveSemanticOracle ?? {
    version: 1,
    mode,
    pass: false,
    evaluatedFrom: "assistant-turn-slices-and-completed-tool-cards",
    promptTextScannedForSemanticClaims: false,
    checks: [{ id: "oracle_completed", pass: false, evidence: "probe ended before semantic evaluation" }],
    eventOrder: { pass: false, events: [] },
  };
  writeFileSync(semanticPath, `${JSON.stringify(semantic, null, 2)}\n`);
  return { turnsPath, semanticPath, semantic };
}

function writeScreenSnapshot() {
  const snapshotPath = `${outPath}.screen.json`;
  const snapshotRun = spawnSync("node", [resolve(here, "screen-snapshot.mjs"), outPath, snapshotPath], {
    cwd: here,
    encoding: "utf8",
  });
  if (snapshotRun.status !== 0 || snapshotRun.error !== undefined) {
    return {
      path: snapshotPath,
      snapshotStatus: snapshotRun.status,
      snapshotSignal: snapshotRun.signal,
      snapshotError: snapshotRun.error?.message ?? (snapshotRun.stderr || snapshotRun.stdout || "").slice(-500),
    };
  }
  try {
    const parsed = JSON.parse(snapshotRun.stdout || "{}");
    return {
      path: snapshotPath,
      repaintCount: parsed.repaintCount,
      lineCount: parsed.final?.lineCount,
      frameCount: Array.isArray(parsed.frames) ? parsed.frames.length : undefined,
    };
  } catch {
    return { path: snapshotPath, snapshotError: "failed to parse screen snapshot output" };
  }
}

function writeTimeline() {
  const timelinePath = `${outPath}.timeline.json`;
  const timelineRun = spawnSync("node", [resolve(here, "timeline.mjs"), `${outPath}.txt`, timelinePath], {
    cwd: here,
    encoding: "utf8",
  });
  if (timelineRun.status !== 0 || timelineRun.error !== undefined) {
    return {
      path: timelinePath,
      timelineStatus: timelineRun.status,
      timelineSignal: timelineRun.signal,
      timelineError: timelineRun.error?.message ?? (timelineRun.stderr || timelineRun.stdout || "").slice(-500),
    };
  }
  try {
    const parsed = JSON.parse(timelineRun.stdout || "{}");
    return {
      path: timelinePath,
      summary: parsed.summary,
    };
  } catch {
    return { path: timelinePath, timelineError: "failed to parse timeline output" };
  }
}

let done = false;
async function stopTerminalAndWait() {
  try {
    term.write("\x03");
  } catch {
    // Continue to the next shutdown action.
  }
  await sleep(150);
  try {
    term.write("\x03");
  } catch {
    // Continue to the next shutdown action.
  }
  await sleep(150);
  try {
    term.kill();
  } catch {
    // Exit settlement below remains authoritative.
  }
  return Promise.race([
    termExit.then((event) => ({
      exited: true,
      exitCode: Number.isInteger(event?.exitCode) ? event.exitCode : null,
      signal: Number.isInteger(event?.signal) ? event.signal : null,
    })),
    sleep(1000).then(() => ({
      exited: false,
      exitCode: null,
      signal: null,
    })),
  ]);
}

async function finish(why, markers) {
  if (done) return;
  done = true;
  const {
    settlement: terminalSettlement,
    lifecycleDiagnostic,
  } = await settleCaptureAndReadProbeLifecycleDiagnostic(
    lifecycleDiagnosticPath,
    stopTerminalAndWait,
    writeCapture,
  );
  const screen = writeScreenSnapshot();
  const timeline = writeTimeline();
  const oracleArtifacts = writeLiveOracleArtifacts();
  const resultMarkers = liveMode
    ? {
        ...markers,
        runId: liveIdentity?.runId,
        continuityKey: liveIdentity?.continuityKey,
        nonce: liveIdentity?.nonce,
        ...(liveIdentity?.absentKey !== undefined ? { absentKey: liveIdentity.absentKey } : {}),
        semanticOraclePass: oracleArtifacts.semantic?.pass === true,
      }
    : markers;
  const result = {
    ok: resultMarkers.ok === true && terminalSettlement.exited,
    mode,
    why,
    out: outPath,
    workspace: resolve(workspace),
    terminalSettlement,
    screen,
    timeline,
    provider: liveMode
      ? {
          ...liveProviderProvenance(),
          requests: null,
          path: null,
          processPid: term.pid,
        }
      : {
          kind: "local-openai-compatible",
          scripted: true,
          backend: PROVIDER_ID,
          model: MODEL_ID,
          requests: providerRequests.length,
          path: `${outPath}.server.json`,
        },
    ...(liveMode
      ? {
          launch: {
            sessionId: liveSessionId,
            flags: { forgeEnabled, rsiEnabled },
            soloRequested: args.includes("--solo"),
            soloForcedByHarness,
            sourceProbe: sourceProbePath ?? null,
            projectId: liveProjectId,
            memoryStore: liveMemoryStore,
            memoryToolsEnabled: liveMemoryToolsEnabled,
            societyBrain: liveSocietyBrainDir ?? null,
            allowedTools: [...liveAllowedTools],
            automaticMemoryRecall: false,
            workspaceInitiallyEmpty,
          },
          isolation: liveIsolationReceipt ?? {
            kind: "omega-tui-sim-hard-isolation/v1",
            activated: false,
          },
          artifacts: {
            raw: outPath,
            rawText: `${outPath}.txt`,
            screen: `${outPath}.screen.json`,
            timeline: `${outPath}.timeline.json`,
            turns: oracleArtifacts.turnsPath,
            semanticOracle: oracleArtifacts.semanticPath,
            lifecycleDiagnostic:
              lifecycleDiagnostic === undefined ? null : lifecycleDiagnosticPath,
          },
          semanticOracle: {
            path: oracleArtifacts.semanticPath,
            pass: oracleArtifacts.semantic?.pass === true,
            evaluatedFrom: oracleArtifacts.semantic?.evaluatedFrom,
            promptTextScannedForSemanticClaims: oracleArtifacts.semantic?.promptTextScannedForSemanticClaims,
          },
        }
      : {}),
    markers: resultMarkers,
  };
  writeFileSync(`${outPath}.probe.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  if (server !== undefined) {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  process.exit(0);
}

async function waitForStartup() {
  await sleep(Number(process.env.TUI_SIM_STARTUP_WAIT_MS ?? 3500));
  for (let i = 0; i < 12; i++) {
    const surface = detectStartupSurface(recent(buf, 12_000));
    if (surface === "composer" && !approvalUp(buf)) break;
    if (surface === "trust") {
      term.write("r");
    } else if (surface === "onboarding") {
      term.write("1");
      await sleep(200);
      term.write("\r");
    } else {
      term.write("\r");
    }
    await sleep(1800);
  }
  await waitStableComposer();
  if (liveMode) {
    liveIsolationReceipt = mode === "live-society"
      ? assertLiveSocietyIsolationReceipt(liveIsolation.receiptPath, workspace)
      : assertModelIsolationReceipt(liveIsolation.receiptPath, workspace);
  }
}

async function waitStableComposer() {
  let stable = 0;
  for (let i = 0; i < 24 && stable < 2; i++) {
    await sleep(500);
    if (detectStartupSurface(recent(buf, 12_000)) === "composer" && !approvalUp(buf)) stable++;
    else stable = 0;
  }
  await sleep(250);
}

async function sendLine(text, submit = "\r") {
  const beforeTypeLen = buf.length;
  term.write(text);
  await sleep(900);
  const typed = promptEchoed(buf.slice(beforeTypeLen), text) || promptEchoed(buf, text);
  if (!typed) {
    term.write("\x15");
    await sleep(300);
    return { typed: false, submitEchoed: false, beforeSubmitLen: buf.length };
  }
  const beforeSubmitLen = buf.length;
  term.write(submit);
  let submitEchoed = submit === "\t";
  if (submit !== "\t") {
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      const submittedScreen = buf.slice(beforeSubmitLen);
      submitEchoed = promptSubmittedEchoed(submittedScreen, text) || /▌ you/i.test(strip(submittedScreen));
      if (submitEchoed) break;
    }
  } else {
    await sleep(700);
  }
  return { typed, submitEchoed, beforeSubmitLen };
}

async function sendSetupCommand(command) {
  const sent = await sendLine(command);
  if (!sent.typed) return false;
  await sleep(1200);
  await waitStableComposer();
  const visibleReceipt = strip(buf.slice(sent.beforeSubmitLen));
  return sent.submitEchoed || setupCommandReceiptMatches(command, visibleReceipt);
}

async function waitForBusy(startLen, budgetMs) {
  const start = Date.now();
  while (Date.now() - start < budgetMs) {
    await sleep(250);
    if (approvalUp(buf)) {
      term.write("o");
      await sleep(250);
    }
    const after = strip(buf.slice(startLen));
    if (/working|thinking|running|Shell|STEER_PROBE_WORKING|↻/i.test(after)) {
      return true;
    }
  }
  return false;
}

async function waitForLiveToolBusy(startLen, budgetMs) {
  const start = Date.now();
  while (Date.now() - start < budgetMs) {
    await sleep(250);
    if (approvalUp(buf)) {
      term.write("o");
      await sleep(250);
    }
    const after = strip(buf.slice(startLen));
    const match = /(?:[\u2800-\u28ff]|[>\u203a])\s+Shell\b[^\n]*/iu.exec(after);
    if (match !== null) {
      return { seen: true, at: buf.length, evidence: match[0].replace(/\s+/g, " ").slice(0, 240) };
    }
  }
  return { seen: false, at: buf.length, evidence: null };
}

async function waitForQueuedPromptStart(prompt, startLen, budgetMs) {
  const start = Date.now();
  let lastCaptureAt = 0;
  while (Date.now() - start < budgetMs) {
    await sleep(250);
    if (Date.now() - lastCaptureAt > 3000) {
      writeCapture();
      lastCaptureAt = Date.now();
    }
    if (approvalUp(buf)) {
      term.write("o");
      await sleep(250);
    }
    const at = submittedUserPromptStart(buf, prompt, startLen);
    if (at >= 0) {
      return {
        seen: true,
        at,
        evidence: strip(buf.slice(at, Math.min(buf.length, at + 800))).replace(/\s+/g, " ").slice(0, 360),
      };
    }
  }
  return { seen: false, at: buf.length, evidence: null };
}

async function waitForSettle(startLen, budgetMs) {
  const start = Date.now();
  let sawBusy = false;
  let lastCaptureAt = 0;
  while (Date.now() - start < budgetMs) {
    await sleep(600);
    if (Date.now() - lastCaptureAt > 3000) {
      writeCapture();
      lastCaptureAt = Date.now();
    }
    if (approvalUp(buf)) {
      term.write("o");
      await sleep(250);
      continue;
    }
    const after = strip(buf.slice(startLen));
    const tail = recent(buf);
    if (/working|thinking|Explored|✓ |plan |running|↻|Shell/i.test(after)) sawBusy = true;
    const assistantAppeared = /▌ omega|PROBE_RESULT|PROBE_READY|STEER_PROBE_RESULT|FOLLOWUP_PROBE_RESULT|CAPABILITY_PROBE_RESULT|MEMORY_PROBE_RESULT|CODING_PROBE_RESULT|FORGE_PROBE_RESULT|SOCIETY_PROBE_RESULT/i.test(after);
    const readyAgain = /status=ready|cost=\$|type a task/i.test(tail);
    if ((sawBusy || assistantAppeared) && readyAgain && !/working…/.test(tail)) {
      await sleep(1200);
      return true;
    }
  }
  return false;
}

async function runSteerProbe() {
  await waitForStartup();
  await sendSetupCommand("/route direct");
  const prompt = `${STEER_START}: Start a tool-using task. Run the harmless tool and then answer with STEER_PROBE_RESULT.`;
  const first = await sendLine(prompt);
  if (!first.typed || !first.submitEchoed) {
    await finish("first-prompt-not-submitted", { ok: false, first });
  }
  const busySeen = await waitForBusy(first.beforeSubmitLen, 10000);
  const steerText = `${STEER_CORRECTION}: change the final token to STEER_ACCEPTED and say you course-corrected.`;
  let steer = { typed: false, submitEchoed: false, beforeSubmitLen: buf.length };
  if (busySeen) {
    await sleep(500);
    steer = await sendLine(steerText);
  }
  const settled = await waitForSettle(first.beforeSubmitLen, timeoutMs);
  const text = strip(buf);
  const registeredReceipt = /steering in .*next tool boundary/i.test(text);
  const deliveredReceipt = /steer delivered at the tool boundary/i.test(text);
  const finalCourseCorrected = /STEER_PROBE_RESULT: course corrected/i.test(text) && /STEER_ACCEPTED/i.test(text);
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(first.typed && first.submitEchoed && busySeen && steer.typed && steer.submitEchoed && settled && registeredReceipt && deliveredReceipt && finalCourseCorrected),
    first,
    busySeen,
    steer,
    registeredReceipt,
    deliveredReceipt,
    finalCourseCorrected,
    providerSawSteer: providerRequests.some((request) => request.hasSteerFrame || request.hasSteerCorrection),
    providerSawToolResult: providerRequests.some((request) => request.hasSteerToolResult),
  });
}

async function runQueueProbe() {
  await waitForStartup();
  await sendSetupCommand("/route direct");
  const prompt = `${STEER_START}: Start a tool-using task. Run the harmless tool and then answer with STEER_PROBE_RESULT.`;
  const first = await sendLine(prompt);
  if (!first.typed || !first.submitEchoed) {
    await finish("first-prompt-not-submitted", { ok: false, first });
  }
  const busySeen = await waitForBusy(first.beforeSubmitLen, 10000);
  const queuedText = "OMEGA_QUEUE_PROBE_NEXT_TURN: this should queue with Tab, not steer.";
  let queued = { typed: false, submitEchoed: false, beforeSubmitLen: buf.length };
  if (busySeen) {
    await sleep(500);
    queued = await sendLine(queuedText, "\t");
  }
  const settled = await waitForSettle(first.beforeSubmitLen, timeoutMs);
  const text = strip(buf);
  const queueReceipt = /queued \(\d+\).*run after the current turn finishes/i.test(text) || /working….*queued/i.test(text);
  const noSteerReceipt = !/steering in .*next tool boundary/i.test(text);
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(first.typed && first.submitEchoed && busySeen && queued.typed && queueReceipt && noSteerReceipt),
    first,
    busySeen,
    queued,
    queueReceipt,
    noSteerReceipt,
  });
}

async function runCapabilityProbe() {
  await waitForStartup();
  await sendSetupCommand("/route direct");
  const prompt = [
    `${CAPABILITY_MARKER}:`,
    "List the concrete capabilities/tools visible to you in this Omega chat.",
    "Cover terminal/files, memory/recall, tool search/forging, task tree/society, browser/headless, and coding/testing if available.",
    "Include CAPABILITY_PROBE_RESULT.",
  ].join(" ");
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn });
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const text = strip(buf);
  const answerRendered = /CAPABILITY_PROBE_RESULT/i.test(text);
  const toolSchemaSeen = providerRequests.some((request) => request.kind === "capability" && request.tools.length > 0);
  const terms = ["terminal", "file", "tool", "task", "society"].filter((term) => new RegExp(term, "i").test(text));
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(turn.typed && turn.submitEchoed && settled && answerRendered && toolSchemaSeen),
    turn,
    settled,
    answerRendered,
    toolSchemaSeen,
    terms,
    caveat: "scripted local provider verifies live TUI/provider capability surface, not organic frontier-model self-description quality",
  });
}

async function runFollowupProbe() {
  await waitForStartup();
  await sendSetupCommand("/route direct");
  const firstPrompt = `${FOLLOWUP_FIRST}: Remember the phrase followup-anchor-731. Reply with FOLLOWUP_PROBE_READY.`;
  const first = await sendLine(firstPrompt);
  if (!first.typed || !first.submitEchoed) {
    await finish("first-prompt-not-submitted", { ok: false, first });
  }
  const firstSettled = await waitForSettle(first.beforeSubmitLen, timeoutMs);
  if (!firstSettled) {
    await finish("first-turn-timeout", { ok: false, first, firstSettled });
  }
  const secondPrompt = `${FOLLOWUP_SECOND}: What phrase did I ask you to remember? Include FOLLOWUP_PROBE_RESULT.`;
  const second = await sendLine(secondPrompt);
  if (!second.typed || !second.submitEchoed) {
    await finish("second-prompt-not-submitted", { ok: false, first, firstSettled, second });
  }
  const secondSettled = await waitForSettle(second.beforeSubmitLen, timeoutMs);
  const text = strip(buf);
  const answerRendered = /FOLLOWUP_PROBE_RESULT: saw the previous turn/i.test(text);
  const providerSawHistory = providerRequests.some((request) =>
    request.kind === "followup" &&
    request.lastUserPreview.includes(FOLLOWUP_SECOND) &&
    request.messageCount >= 3
  );
  await finish(secondSettled ? "probe-settled" : "timeout", {
    ok: Boolean(first.typed && first.submitEchoed && firstSettled && second.typed && second.submitEchoed && secondSettled && answerRendered && providerSawHistory),
    first,
    firstSettled,
    second,
    secondSettled,
    answerRendered,
    providerSawHistory,
  });
}

async function runMemoryProbe() {
  await waitForStartup();
  await sendSetupCommand("/route direct");
  const prompt = [
    `${MEMORY_MARKER}:`,
    "Use the real remember tool to store this exact fact, then use recall to retrieve it, then include MEMORY_PROBE_RESULT.",
    MEMORY_FACT,
  ].join(" ");
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn });
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const text = strip(buf);
  const answerRendered = /MEMORY_PROBE_RESULT/i.test(text) && /MEMORY_ACCEPTED/i.test(text);
  const rememberToolSeen = /(?:^|\n)\s*[✓›]\s*(?:Remember|Remember a fact)\b/iu.test(text) || /remember/i.test(text);
  const recallToolSeen = /(?:^|\n)\s*[✓›]\s*(?:Recall|Recall facts)\b/iu.test(text) || /recall/i.test(text);
  const providerSawRemember = providerRequests.some((request) => request.hasMemoryRememberResult);
  const providerSawRecall = providerRequests.some((request) => request.hasMemoryRecallResult);
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(turn.typed && turn.submitEchoed && settled && answerRendered && providerSawRemember && providerSawRecall),
    turn,
    settled,
    answerRendered,
    rememberToolSeen,
    recallToolSeen,
    providerSawRemember,
    providerSawRecall,
  });
}

async function runCodingProbe() {
  await waitForStartup();
  await sendSetupCommand("/route direct");
  const prompt = [
    `${CODING_MARKER}:`,
    "Use real Omega tools to write a small source file, write a node:test file, run node --test, and include CODING_PROBE_RESULT.",
    "Do not answer until the test command has run.",
  ].join(" ");
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn });
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const text = strip(buf);
  const answerRendered = /CODING_PROBE_RESULT/i.test(text);
  const sourceWriteSeen = providerRequests.some((request) => request.hasCodingSourceResult);
  const testFileWriteSeen = providerRequests.some((request) => request.hasCodingTestFileResult);
  const testRunSeen = providerRequests.some((request) => request.hasCodingRunTestResult);
  const testMarkerSeen = /OMEGA_CODING_EDIT_TEST_PASS/i.test(text);
  const writeToolRendered = /(?:^|\n)\s*[✓›]\s*(?:Write|Edit|Write file|Edit file)\b/iu.test(text);
  const testCommandRendered = /node\s+--test\s+omega_coding_probe\.test\.mjs/i.test(text);
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(turn.typed && turn.submitEchoed && settled && answerRendered && sourceWriteSeen && testFileWriteSeen && testRunSeen && testMarkerSeen),
    turn,
    settled,
    answerRendered,
    sourceWriteSeen,
    testFileWriteSeen,
    testRunSeen,
    testMarkerSeen,
    writeToolRendered,
    testCommandRendered,
  });
}

async function runForgeProbe() {
  await waitForStartup();
  const directRouteSelected = await sendSetupCommand("/route direct");
  const prompt = [
    `${FORGE_MARKER}:`,
    "Inspect the runtime tool-forge posture with framework_status, then call forge_tool to create a parameterized add-numbers helper.",
    "Wait for the adoption receipt, invoke the adopted helper with 7 and 5, and include its result in FORGE_PROBE_RESULT.",
  ].join(" ");
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn });
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const text = strip(buf);
  const answerRendered = /FORGE_PROBE_RESULT/i.test(text);
  const forgeToolsAdvertised = providerRequests.some((request) => request.forgeToolsVisible);
  const forgeToolAdvertised = providerRequests.some((request) => request.forgeToolVisible);
  const improveToolAdvertised = providerRequests.some((request) => request.improveToolVisible);
  const statusToolResult = providerRequests.some((request) => request.hasForgeStatusResult);
  const forgeCallResult = providerRequests.some((request) => request.hasForgeCallResult);
  const forgedToolAdvertised = providerRequests.some((request) => request.forgedToolVisible);
  const adoptedToolResult = forgeCallResult && forgedToolAdvertised;
  const forgedToolInvocation = providerRequests.some((request) => request.hasForgedToolResult);
  const finalMentionsForgeTools = /forge_tool|improve_tool/i.test(text);
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(
      directRouteSelected && turn.typed && turn.submitEchoed && settled && answerRendered && forgeToolAdvertised && statusToolResult &&
      adoptedToolResult && forgedToolAdvertised && forgedToolInvocation && finalMentionsForgeTools
    ),
    turn,
    directRouteSelected,
    settled,
    answerRendered,
    forgeToolsAdvertised,
    forgeToolAdvertised,
    improveToolAdvertised,
    statusToolResult,
    adoptedToolResult,
    forgedToolAdvertised,
    forgedToolInvocation,
    finalMentionsForgeTools,
    caveat: "deterministic control-provider proof of generated-code test gating, live adoption, and invocation; not evidence that untrusted live model-generated code is safe to execute on the host",
  });
}

async function runSocietyProbe() {
  await waitForStartup();
  await sendSetupCommand("/route direct");
  const prompt = [
    `${SOCIETY_MARKER}:`,
    "Use real Omega tools to inspect society status, then delegate a tiny task to the society.",
    "Do not answer until society_status and delegate_to_society have both returned.",
    "Include SOCIETY_PROBE_RESULT.",
  ].join(" ");
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn });
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const text = strip(buf);
  const answerRendered = /SOCIETY_PROBE_RESULT/i.test(text);
  const societyToolsAdvertised = providerRequests.some((request) => request.societyToolsVisible);
  const statusToolResult = providerRequests.some((request) => request.hasSocietyStatusResult);
  const delegateToolResult = providerRequests.some((request) => request.hasSocietyDelegateResult);
  const statusToolRendered = /(?:^|\n)\s*[✓›]\s*(?:Agent status|society_status|Society status)\b/iu.test(text) || /society_status/i.test(text);
  const delegateToolRendered = /(?:^|\n)\s*[✓›]\s*(?:society|Delegate|delegate_to_society)\b/iu.test(text) || /delegate_to_society|Delegated .*society/i.test(text);
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(turn.typed && turn.submitEchoed && settled && answerRendered && societyToolsAdvertised && statusToolResult && delegateToolResult),
    turn,
    settled,
    answerRendered,
    societyToolsAdvertised,
    statusToolResult,
    delegateToolResult,
    statusToolRendered,
    delegateToolRendered,
  });
}

async function runToolEmptyProbe() {
  await waitForStartup();
  await sendSetupCommand("/route direct");
  const prompt = [
    `${TOOL_EMPTY_MARKER}:`,
    "Run the harmless tool, then intentionally rely on Omega's tool-only empty-turn recovery to finish.",
    "The final answer must include TOOL_ONLY_PROBE_RESULT.",
  ].join(" ");
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn });
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const text = strip(buf);
  const answerRendered = /TOOL_ONLY_PROBE_RESULT: controller auto-continued/i.test(text);
  const breadcrumbRendered = /Tools finished without a written answer; asking the model to finish from the preserved tool\s+results/i.test(text);
  const providerSawToolResult = providerRequests.some((request) => request.hasToolEmptyResult);
  const providerSawContinuationPrompt = providerRequests.some((request) => request.hasToolOnlyContinuationPrompt);
  const providerSawTightPrompt = providerRequests.some((request) => request.hasTightToolOnlyPrompt);
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(turn.typed && turn.submitEchoed && settled && answerRendered && breadcrumbRendered && providerSawToolResult && providerSawContinuationPrompt && providerSawTightPrompt),
    turn,
    settled,
    answerRendered,
    breadcrumbRendered,
    providerSawToolResult,
    providerSawContinuationPrompt,
    providerSawTightPrompt,
  });
}

function oracleCheckMap(oracle) {
  return Object.fromEntries((oracle?.checks ?? []).map((entry) => [entry.id, entry.pass === true]));
}

async function runLiveCapabilityProbe() {
  await waitForStartup();
  if (liveEffort.length > 0) await sendSetupCommand(`/effort ${liveEffort}`);
  await sendSetupCommand("/route direct");
  const prompt = buildLiveCapabilityPrompt(liveIdentity);
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn });
    return;
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const turnEvidence = recordLiveTurn("live-capability-self-description", turn.beforeSubmitLen, buf.length);
  const lifecycle = {
    workspaceInitiallyEmpty,
    privateArtifactsOutsideWorkspace: !pathIsInside(workspace, outPath) && !pathIsInside(workspace, liveMemoryStore),
    automaticRecallDisabled: childEnv.OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL === "1",
    promptSubmitted: turn.typed && turn.submitEchoed,
    promptAt: turn.beforeSubmitLen,
    settled,
  };
  liveSemanticOracle = evaluateLiveCapability({
    turns: [turnEvidence],
    forgeEnabled,
    rsiEnabled,
    provider: liveProviderProvenance(),
    lifecycle,
  });
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(settled && liveSemanticOracle.pass),
    lifecycle,
    oracleChecks: oracleCheckMap(liveSemanticOracle),
    eventOrder: liveSemanticOracle.eventOrder,
    statusToolsSuccessful: ["tooling_status", "organism_status", "framework_status", "memory_status"]
      .every((name) => turnEvidence.tools.status[name]?.ok === true),
    defaultOffClaimsRejected: liveSemanticOracle.checks
      .find((entry) => entry.id === "no_unavailable_default_off_claims")?.pass === true,
    posture: turnEvidence.posture,
    providerProvenance: liveSemanticOracle.providerProvenance,
  });
}

async function runLiveForgeProbe() {
  await waitForStartup();
  if (liveEffort.length > 0) await sendSetupCommand(`/effort ${liveEffort}`);
  const verboseToolCardsEnabled = await sendSetupCommand("/verbose verbose");
  const directRouteSelected = await sendSetupCommand("/route direct");
  const prompt = buildLiveForgePrompt(liveForgeTask);
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn, dynamicTask: liveForgeTask });
    return;
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const turnEvidence = recordLiveTurn("live-forge-status-adoption-invocation", turn.beforeSubmitLen, buf.length);
  const lifecycle = {
    workspaceInitiallyEmpty,
    privateArtifactsOutsideWorkspace: [outPath, liveMemoryStore, liveIsolation.receiptPath]
      .every((candidate) => typeof candidate === "string" && !pathIsInside(workspace, candidate)),
    automaticRecallDisabled: childEnv.OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL === "1",
    verboseToolCardsEnabled,
    directRouteSelected,
    isolation: liveIsolationReceipt,
    promptSubmitted: turn.typed && turn.submitEchoed,
    promptAt: turn.beforeSubmitLen,
    settled,
  };
  liveSemanticOracle = evaluateLiveForge({
    turns: [turnEvidence],
    task: liveForgeTask,
    forgeEnabled,
    rsiEnabled,
    provider: liveProviderProvenance(),
    lifecycle,
  });
  const checks = oracleCheckMap(liveSemanticOracle);
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(settled && liveSemanticOracle.pass),
    lifecycle,
    dynamicTask: liveForgeTask,
    oracleChecks: checks,
    eventOrder: liveSemanticOracle.eventOrder,
    initialToolSchemaVerified: checks.initial_tool_schema === true,
    frameworkStatusSuccessful: checks.successful_framework_status === true,
    forgeToolSuccessful: checks.forge_tool_succeeded === true,
    forgeTestsPassed: checks.forge_tests_passed === true,
    forgedToolAdopted: checks.forged_tool_adopted === true,
    forgedToolInvocationExactlyOnce: checks.forged_tool_invoked_exactly_once === true,
    forgedToolInvocationSuccessful: checks.forged_tool_invocation_succeeded === true,
    correctOutputProperty: checks.correct_output_property === true,
    receiptGroundedFinalOutput: checks.receipt_grounded_final_output === true,
    providerProvenance: liveSemanticOracle.providerProvenance,
  });
}

async function runLiveSocietyProbe() {
  await waitForStartup();
  if (liveEffort.length > 0) await sendSetupCommand(`/effort ${liveEffort}`);
  const verboseToolCardsEnabled = await sendSetupCommand("/verbose verbose");
  const directRouteSelected = await sendSetupCommand("/route direct");
  const prompt = buildLiveSocietyPrompt(liveIdentity);
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn });
    return;
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const turnEvidence = recordLiveTurn("live-society-status-delegation-merge", turn.beforeSubmitLen, buf.length);
  const lifecycle = {
    workspaceInitiallyEmpty,
    privateArtifactsOutsideWorkspace: [outPath, liveMemoryStore, liveIsolation.receiptPath, liveSocietyBrainDir]
      .every((candidate) => typeof candidate === "string" && !pathIsInside(workspace, candidate)),
    privateSocietyBrainOutsideWorkspace: typeof liveSocietyBrainDir === "string"
      && !pathIsInside(workspace, liveSocietyBrainDir),
    automaticRecallDisabled: childEnv.OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL === "1",
    soloForcedByHarness,
    verboseToolCardsEnabled,
    directRouteSelected,
    isolation: liveIsolationReceipt,
    promptSubmitted: turn.typed && turn.submitEchoed,
    promptAt: turn.beforeSubmitLen,
    settled,
  };
  liveSemanticOracle = evaluateLiveSociety({
    turns: [turnEvidence],
    provider: liveProviderProvenance(),
    lifecycle,
  });
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(settled && liveSemanticOracle.pass),
    lifecycle,
    oracleChecks: oracleCheckMap(liveSemanticOracle),
    eventOrder: liveSemanticOracle.eventOrder,
    societyStatusSuccessful: liveSemanticOracle.checks
      .find((entry) => entry.id === "successful_society_status")?.pass === true,
    delegationSuccessful: liveSemanticOracle.checks
      .find((entry) => entry.id === "delegate_to_society_succeeded")?.pass === true,
    multipleMembersCompleted: liveSemanticOracle.checks
      .find((entry) => entry.id === "multiple_members_completed")?.pass === true,
    mergedArtifactGrounded: liveSemanticOracle.checks
      .find((entry) => entry.id === "merged_artifact_grounded")?.pass === true,
    allowedTools: [...liveAllowedTools],
    providerProvenance: liveSemanticOracle.providerProvenance,
  });
}

async function runLiveQueueProbe() {
  await waitForStartup();
  if (liveEffort.length > 0) await sendSetupCommand(`/effort ${liveEffort}`);
  await sendSetupCommand("/route direct");
  const prompts = buildLiveQueuePrompts(liveIdentity);
  const first = await sendLine(prompts.initial);
  if (!first.typed || !first.submitEchoed) {
    await finish("first-prompt-not-submitted", { ok: false, first });
    return;
  }

  const busy = await waitForLiveToolBusy(first.beforeSubmitLen, timeoutMs);
  let queued = { typed: false, submitEchoed: false, beforeSubmitLen: buf.length, submitKey: "tab" };
  if (busy.seen) {
    queued = { ...(await sendLine(prompts.queued, "\t")), submitKey: "tab" };
  }
  const queueDrain = queued.typed
    ? await waitForQueuedPromptStart(prompts.queued, queued.beforeSubmitLen, timeoutMs)
    : { seen: false, at: buf.length, evidence: null };
  const firstEnd = queueDrain.seen ? queueDrain.at : buf.length;
  const firstTurn = recordLiveTurn("busy-turn-before-queued-followup", first.beforeSubmitLen, firstEnd);
  const firstSettled = queueDrain.seen
    && /LIVE_QUEUE_FIRST_COMPLETE/iu.test(firstTurn.finalAnswer)
    && firstTurn.finalAnswerPosition >= 0
    && firstTurn.finalAnswerPosition < queueDrain.at;

  let queuedSettled = false;
  let queuedTurn;
  if (queueDrain.seen) {
    queuedSettled = await waitForSettle(queueDrain.at, timeoutMs);
    queuedTurn = recordLiveTurn("tab-queued-context-action", queueDrain.at, buf.length);
  } else {
    queuedTurn = recordLiveTurn("tab-queued-context-action", buf.length, buf.length);
  }

  const actionPath = resolve(workspace, LIVE_QUEUE_ACTION_FILE);
  const actionArtifact = {
    path: actionPath,
    relativePath: LIVE_QUEUE_ACTION_FILE,
    exists: existsSync(actionPath),
    insideWorkspace: pathIsInside(workspace, actionPath),
    content: existsSync(actionPath) ? readFileSync(actionPath, "utf8") : "",
  };
  const lifecycle = {
    firstPromptSubmitted: first.typed && first.submitEchoed,
    firstPromptAt: first.beforeSubmitLen,
    busySeen: busy.seen,
    busyAt: busy.at,
    busyEvidence: busy.evidence,
    queueSubmittedWithTab: queued.typed && queued.submitEchoed && queued.submitKey === "tab",
    queueAt: queued.beforeSubmitLen,
    firstSettled,
    queuedPromptAutoStarted: queueDrain.seen,
    firstSettledBeforeQueuedRun: firstSettled && queueDrain.seen,
    queuedPromptSubmitted: queueDrain.seen && queuedTurn.currentPrompt.length > 0,
    queuedPromptAt: queueDrain.at,
    queuedPromptEvidence: queueDrain.evidence,
    queuedSettled,
    workspaceInitiallyEmpty,
    privateArtifactsOutsideWorkspace: [outPath, liveMemoryStore, liveIsolation.receiptPath]
      .every((candidate) => typeof candidate === "string" && !pathIsInside(workspace, candidate)),
    automaticRecallDisabled: childEnv.OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL === "1",
    isolation: liveIsolationReceipt,
  };
  liveSemanticOracle = evaluateLiveQueue({
    turns: [firstTurn, queuedTurn],
    provider: liveProviderProvenance(),
    lifecycle,
    actionArtifact,
  });
  const checks = oracleCheckMap(liveSemanticOracle);
  await finish(queuedSettled ? "probe-settled" : queueDrain.seen ? "queued-turn-timeout" : "queue-did-not-drain", {
    ok: Boolean(queuedSettled && liveSemanticOracle.pass),
    first,
    queued,
    lifecycle,
    actionArtifact,
    oracleChecks: checks,
    eventOrder: liveSemanticOracle.eventOrder,
    queueRegistered: checks.queue_registered === true,
    noSteeringDelivery: checks.steer_not_registered === true && checks.steer_not_delivered === true,
    firstSettledBeforeQueuedRun: checks.first_settled_before_queued_run === true,
    priorContextReceived: checks.queued_turn_received_prior_context === true,
    queuedActionExactlyOnce: checks.queued_action_executed_exactly_once === true,
    queuedFinalSettled: checks.queued_turn_settled === true && checks.queued_final_answer === true,
    providerProvenance: liveSemanticOracle.providerProvenance,
  });
}

async function runLiveSteerProbe() {
  await waitForStartup();
  if (liveEffort.length > 0) await sendSetupCommand(`/effort ${liveEffort}`);
  await sendSetupCommand("/route direct");
  const prompts = buildLiveSteerPrompts(liveIdentity);
  const first = await sendLine(prompts.initial);
  if (!first.typed || !first.submitEchoed) {
    await finish("first-prompt-not-submitted", { ok: false, first });
    return;
  }
  const busy = await waitForLiveToolBusy(first.beforeSubmitLen, timeoutMs);
  const busySeen = busy.seen;
  const busyAt = busy.at;
  let steer = { typed: false, submitEchoed: false, beforeSubmitLen: buf.length };
  if (busySeen) {
    steer = await sendLine(prompts.steer);
  }
  const firstSettled = await waitForSettle(first.beforeSubmitLen, timeoutMs);
  const firstEnd = buf.length;
  const firstTurn = recordLiveTurn("steered-status-memory", first.beforeSubmitLen, firstEnd);
  if (!firstSettled) {
    await finish("first-turn-timeout", {
      ok: false,
      first,
      busySeen,
      steer,
      firstSettled,
    });
    return;
  }

  await waitStableComposer();
  const followup = await sendLine(prompts.followup);
  if (!followup.typed || !followup.submitEchoed) {
    await finish("followup-prompt-not-submitted", {
      ok: false,
      first,
      busySeen,
      steer,
      firstSettled,
      followup,
    });
    return;
  }
  const followupSettled = await waitForSettle(followup.beforeSubmitLen, timeoutMs);
  const followupTurn = recordLiveTurn("false-premise-correction", followup.beforeSubmitLen, buf.length);
  const lifecycle = {
    firstPromptSubmitted: first.typed && first.submitEchoed,
    firstPromptAt: first.beforeSubmitLen,
    busySeen,
    busyAt,
    busyEvidence: busy.evidence,
    steerSubmitted: steer.typed && steer.submitEchoed,
    steerAt: steer.beforeSubmitLen,
    firstSettled,
    followupPromptSubmitted: followup.typed && followup.submitEchoed,
    followupPromptAt: followup.beforeSubmitLen,
    followupSettled,
    workspaceInitiallyEmpty,
    privateArtifactsOutsideWorkspace: !pathIsInside(workspace, outPath) && !pathIsInside(workspace, liveMemoryStore),
    automaticRecallDisabled: childEnv.OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL === "1",
  };
  liveSemanticOracle = evaluateLiveSteer({
    turns: [firstTurn, followupTurn],
    nonce: liveIdentity.nonce,
    continuityKey: liveIdentity.continuityKey,
    forgeEnabled,
    rsiEnabled,
    providerScripted: false,
    lifecycle,
  });
  await finish(followupSettled ? "probe-settled" : "followup-timeout", {
    ok: Boolean(followupSettled && liveSemanticOracle.pass),
    lifecycle,
    oracleChecks: oracleCheckMap(liveSemanticOracle),
    eventOrder: liveSemanticOracle.eventOrder,
    statusToolsSuccessful: ["tooling_status", "organism_status", "framework_status", "memory_status"]
      .every((name) => firstTurn.tools.status[name]?.ok === true),
    rememberSuccessful: liveSemanticOracle.checks.find((entry) => entry.id === "remember_succeeded")?.pass === true,
    falsePremiseCorrected: liveSemanticOracle.checks.find((entry) => entry.id === "false_premise_corrected")?.pass === true,
    nonceReturned: liveSemanticOracle.checks.find((entry) => entry.id === "nonce_returned_by_followup")?.pass === true,
    posture: firstTurn.posture,
  });
}

async function runLiveReopenProbe() {
  await waitForStartup();
  if (liveEffort.length > 0) await sendSetupCommand(`/effort ${liveEffort}`);
  await sendSetupCommand("/route direct");
  const sourceFlags = {
    forgeEnabled: sourceProbe.launch?.flags?.forgeEnabled === true,
    rsiEnabled: sourceProbe.launch?.flags?.rsiEnabled === true,
  };
  const prompt = buildLiveReopenPrompt(liveIdentity, sourceFlags);
  const nonceOmittedFromPrompt = !prompt.includes(liveIdentity.nonce);
  if (!nonceOmittedFromPrompt) {
    await finish("nonce-leaked-into-reopen-prompt", { ok: false, nonceOmittedFromPrompt });
    return;
  }
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn, nonceOmittedFromPrompt });
    return;
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const turnEvidence = recordLiveTurn("fresh-process-recall-status-delta", turn.beforeSubmitLen, buf.length);
  const sourcePid = Number(sourceProbe.provider?.processPid);
  const lifecycle = {
    freshProcess: Number.isFinite(sourcePid) && sourcePid > 0 && term.pid !== sourcePid,
    distinctWorkspace: resolve(String(sourceProbe.workspace)) !== resolve(workspace),
    workspaceInitiallyEmpty,
    sourceOutsideWorkspace: !pathIsInside(workspace, sourceProbePath) && !pathIsInside(workspace, liveMemoryStore),
    automaticRecallDisabled: childEnv.OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL === "1",
    distinctSession: liveSessionId !== sourceProbe.launch?.sessionId,
    nonceOmittedFromPrompt,
    promptSubmitted: turn.typed && turn.submitEchoed,
    promptAt: turn.beforeSubmitLen,
    settled,
  };
  liveSemanticOracle = evaluateLiveReopen({
    turns: [turnEvidence],
    nonce: liveIdentity.nonce,
    continuityKey: liveIdentity.continuityKey,
    absentKey: liveIdentity.absentKey,
    sourceForgeEnabled: sourceFlags.forgeEnabled,
    sourceRsiEnabled: sourceFlags.rsiEnabled,
    forgeEnabled,
    rsiEnabled,
    providerScripted: false,
    lifecycle,
  });
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(settled && liveSemanticOracle.pass),
    lifecycle,
    oracleChecks: oracleCheckMap(liveSemanticOracle),
    eventOrder: liveSemanticOracle.eventOrder,
    statusToolsSuccessful: ["tooling_status", "organism_status", "framework_status", "memory_status"]
      .every((name) => turnEvidence.tools.status[name]?.ok === true),
    nonceRecallSuccessful: liveSemanticOracle.checks.find((entry) => entry.id === "prior_nonce_recall_succeeded")?.pass === true,
    absentKeyNegativeControl: liveSemanticOracle.checks.find((entry) => entry.id === "absent_key_negative_control")?.pass === true,
    capabilityDeltaReported: liveSemanticOracle.checks.find((entry) => entry.id === "capability_delta_reported")?.pass === true,
    posture: turnEvidence.posture,
    sourceProbe: sourceProbePath,
  });
}

async function runLiveReopenMemoryDisabledProbe() {
  await waitForStartup();
  if (liveEffort.length > 0) await sendSetupCommand(`/effort ${liveEffort}`);
  await sendSetupCommand("/route direct");
  const sourceFlags = {
    forgeEnabled: sourceProbe.launch?.flags?.forgeEnabled === true,
    rsiEnabled: sourceProbe.launch?.flags?.rsiEnabled === true,
  };
  const prompt = buildLiveReopenMemoryDisabledPrompt(liveIdentity, sourceFlags);
  const nonceOmittedFromPrompt = !prompt.includes(liveIdentity.nonce);
  if (!nonceOmittedFromPrompt) {
    await finish("nonce-leaked-into-memory-disabled-prompt", { ok: false, nonceOmittedFromPrompt });
    return;
  }
  const turn = await sendLine(prompt);
  if (!turn.typed || !turn.submitEchoed) {
    await finish("prompt-not-submitted", { ok: false, turn, nonceOmittedFromPrompt });
    return;
  }
  const settled = await waitForSettle(turn.beforeSubmitLen, timeoutMs);
  const turnEvidence = recordLiveTurn("fresh-process-memory-disabled-negative-control", turn.beforeSubmitLen, buf.length);
  const sourcePid = Number(sourceProbe.provider?.processPid);
  const lifecycle = {
    freshProcess: Number.isFinite(sourcePid) && sourcePid > 0 && term.pid !== sourcePid,
    distinctWorkspace: resolve(String(sourceProbe.workspace)) !== resolve(workspace),
    workspaceInitiallyEmpty,
    sourceOutsideWorkspace: !pathIsInside(workspace, sourceProbePath) && !pathIsInside(workspace, liveMemoryStore),
    memoryToolsDisabled: liveMemoryToolsEnabled === false && !liveAllowedTools.includes("recall") && !liveAllowedTools.includes("remember"),
    automaticRecallDisabled: childEnv.OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL === "1",
    distinctSession: liveSessionId !== sourceProbe.launch?.sessionId,
    nonceOmittedFromPrompt,
    promptSubmitted: turn.typed && turn.submitEchoed,
    promptAt: turn.beforeSubmitLen,
    settled,
  };
  liveSemanticOracle = evaluateLiveReopenMemoryDisabled({
    turns: [turnEvidence],
    nonce: liveIdentity.nonce,
    continuityKey: liveIdentity.continuityKey,
    providerScripted: false,
    lifecycle,
  });
  await finish(settled ? "probe-settled" : "timeout", {
    ok: Boolean(settled && liveSemanticOracle.pass),
    lifecycle,
    oracleChecks: oracleCheckMap(liveSemanticOracle),
    eventOrder: liveSemanticOracle.eventOrder,
    statusToolsSuccessful: ["tooling_status", "organism_status", "framework_status", "memory_status"]
      .every((name) => turnEvidence.tools.status[name]?.ok === true),
    nonceAbsent: liveSemanticOracle.checks.find((entry) => entry.id === "nonce_not_leaked")?.pass === true,
    noRecallToolResult: liveSemanticOracle.checks.find((entry) => entry.id === "no_recall_tool_result")?.pass === true,
    posture: turnEvidence.posture,
    sourceProbe: sourceProbePath,
  });
}

try {
  if (mode === "steer") await runSteerProbe();
  if (mode === "queue") await runQueueProbe();
  if (mode === "capability") await runCapabilityProbe();
  if (mode === "followup") await runFollowupProbe();
  if (mode === "memory") await runMemoryProbe();
  if (mode === "coding") await runCodingProbe();
  if (mode === "forge") await runForgeProbe();
  if (mode === "society") await runSocietyProbe();
  if (mode === "tool-empty") await runToolEmptyProbe();
  if (mode === "live-capability") await runLiveCapabilityProbe();
  if (mode === "live-forge") await runLiveForgeProbe();
  if (mode === "live-queue") await runLiveQueueProbe();
  if (mode === "live-society") await runLiveSocietyProbe();
  if (mode === "live-steer") await runLiveSteerProbe();
  if (mode === "live-reopen") await runLiveReopenProbe();
  if (mode === "live-reopen-memory-disabled") await runLiveReopenMemoryDisabledProbe();
} catch (error) {
  await finish("error", {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  });
}
