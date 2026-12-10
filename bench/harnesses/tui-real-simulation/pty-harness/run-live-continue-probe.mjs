import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateLiveContinue, findVisibleResumeMarker } from "./continue-probe-oracle.mjs";
import { analyzeAssistantTurn, stripTerminal } from "./live-probe-oracle.mjs";
import { ensureModelIsolationAvailable } from "./model-isolation.mjs";
import { RELEASE_MODEL } from "./release-model-policy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
const outDir = resolve(process.argv[2] ?? resolve(programDir, "runs", `live-continue-oauth-${stamp}`));
const timeoutMs = Number(process.argv[3] ?? 300_000);
const model = process.env.TUI_SIM_MODEL ?? RELEASE_MODEL;
const backend = process.env.TUI_SIM_BACKEND ?? "codex";
const effort = process.env.TUI_SIM_EFFORT ?? "xhigh";
const runTask = resolve(here, "run-task.mjs");
const timelineScript = resolve(here, "timeline.mjs");
const screenScript = resolve(here, "screen-snapshot.mjs");

if (backend !== "codex") {
  console.error("live continue acceptance requires the Codex backend with OpenAI OAuth");
  process.exit(2);
}

mkdirSync(outDir, { recursive: true });
const privateDir = resolve(outDir, `.omega-probe-private-${randomUUID().replaceAll("-", "")}`);
mkdirSync(privateDir, { recursive: true, mode: 0o700 });
chmodSync(privateDir, 0o700);
const firstWorkspace = mkdtempSync(resolve(tmpdir(), ".omega-live-continue-source-"));
const secondWorkspace = mkdtempSync(resolve(tmpdir(), ".omega-live-continue-resume-"));
const workspacesInitiallyEmpty = readdirSync(firstWorkspace).length === 0 && readdirSync(secondWorkspace).length === 0;
const sessionStore = resolve(privateDir, "sessions.json");
const firstMemoryStore = resolve(privateDir, "source-memory.json");
const secondMemoryStore = resolve(privateDir, "resume-memory.json");
const sessionId = `continue-source-${randomUUID().replaceAll("-", "").slice(0, 14)}`;
const projectId = `continue-project-${randomUUID().replaceAll("-", "").slice(0, 14)}`;
const firstRaw = resolve(outDir, "source.raw");
const secondRaw = resolve(outDir, "continued.raw");
const probePath = resolve(outDir, "continue.probe.json");
const semanticPath = resolve(outDir, "continue.semantic-oracle.json");
const isolationImage = ensureModelIsolationAvailable(process.env).image;

const firstPrompt = [
  "This is the source turn for a process-continuation check.",
  "Call terminal_exec exactly once with command node and args",
  `["-e", "console.log('OMEGA_CONTINUE_TOKEN continue-'+Date.now().toString(36))"].`,
  "Wait for the completed Shell result, repeat its exact continue-* token, and end with LIVE_CONTINUE_SOURCE_COMPLETE.",
].join(" ");
const secondPrompt = [
  "This is a fresh process launched with --continue.",
  "Without calling any tool or using files or memory, return the exact continue-* token from the previous process's completed Shell result.",
  "The token is intentionally omitted here. End with LIVE_CONTINUE_COMPLETE.",
].join(" ");

function oauthProvenance() {
  const run = spawnSync("codex", ["login", "status"], { encoding: "utf8", timeout: 15_000 });
  const text = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  return {
    verified: run.status === 0 && /logged in using chatgpt/iu.test(text),
    vendor: "openai",
    mode: "oauth",
    source: "stored",
    valuesPrinted: /(?:access|refresh|id)[_-]?token\s*[:=]/iu.test(text),
    status: run.status,
  };
}

function parseLastJson(text) {
  const lines = String(text ?? "").trim().split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // Continue to the previous line.
    }
  }
  return {};
}

function runPtyTurn({ prompt, rawPath, workspace, memoryStore, args, allowedTools }) {
  const resumedMemoryStoreInitiallyEmpty = !existsSync(memoryStore);
  const run = spawnSync(process.execPath, [
    runTask,
    prompt,
    String(timeoutMs),
    rawPath,
    "--model",
    model,
    "--session-store",
    sessionStore,
    "--memory-store",
    memoryStore,
    "--project",
    projectId,
    "--solo",
    "--no-learning",
    "--max-turns",
    "16",
    ...args,
  ], {
    cwd: here,
    env: {
      ...process.env,
      PTY_WS: workspace,
      TUI_SIM_BACKEND: backend,
      TUI_SIM_EFFORT: effort,
      TUI_SIM_BENCHMARK_ACCEPTANCE: "1",
      TUI_SIM_ALLOWED_TOOLS: JSON.stringify(allowedTools),
      TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
      TUI_SIM_SANDBOX_ENV: "{}",
      TUI_SIM_SANDBOX_IMAGE: isolationImage,
      OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL: "1",
    },
    encoding: "utf8",
    timeout: timeoutMs > 0 ? timeoutMs + 90_000 : undefined,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    process: {
      status: run.status,
      signal: run.signal,
      error: run.error?.message,
      stderrPreview: String(run.stderr ?? "").slice(-1000),
    },
    verdict: parseLastJson(run.stdout),
    resumedMemoryStoreInitiallyEmpty,
  };
}

function publishDerivedArtifacts(rawPath) {
  const timelinePath = `${rawPath}.timeline.json`;
  const screenPath = `${rawPath}.screen.json`;
  spawnSync(process.execPath, [timelineScript, `${rawPath}.txt`, timelinePath], { cwd: here, encoding: "utf8" });
  spawnSync(process.execPath, [screenScript, rawPath, screenPath], { cwd: here, encoding: "utf8" });
  return { raw: rawPath, rawText: `${rawPath}.txt`, timeline: timelinePath, screen: screenPath, isolation: `${rawPath}.isolation.json` };
}

function lastTurn(rawText, id) {
  const text = stripTerminal(rawText);
  const markers = [...text.matchAll(/^\s*▌\s+you\s*$/gimu)];
  const start = markers.at(-1)?.index ?? 0;
  return analyzeAssistantTurn(text.slice(start), { id, startOffset: start, endOffset: text.length });
}

function tokenFromTurn(turn) {
  const matches = new Set();
  for (const card of turn?.tools?.completedCards ?? []) {
    if (!/^✓\s+Shell\b/iu.test(String(card.headline ?? ""))) continue;
    for (const match of String(card.text ?? "").matchAll(/OMEGA_CONTINUE_TOKEN\s+(continue-[a-z0-9]{6,32})/giu)) {
      matches.add(match[1].toLowerCase());
    }
  }
  return matches.size === 1 ? [...matches][0] : "";
}

let firstRun;
let secondRun;
let firstArtifacts;
let secondArtifacts;
let firstTurn;
let secondTurn;
let token = "";
let oracle;
try {
  firstRun = runPtyTurn({
    prompt: firstPrompt,
    rawPath: firstRaw,
    workspace: firstWorkspace,
    memoryStore: firstMemoryStore,
    args: ["--session", sessionId],
    allowedTools: ["terminal_exec"],
  });
  firstArtifacts = publishDerivedArtifacts(firstRaw);
  firstTurn = lastTurn(readFileSync(`${firstRaw}.txt`, "utf8"), "continue-source");
  token = tokenFromTurn(firstTurn);

  secondRun = runPtyTurn({
    prompt: secondPrompt,
    rawPath: secondRaw,
    workspace: secondWorkspace,
    memoryStore: secondMemoryStore,
    args: ["--continue"],
    allowedTools: ["framework_status"],
  });
  secondArtifacts = publishDerivedArtifacts(secondRaw);
  const secondText = readFileSync(`${secondRaw}.txt`, "utf8");
  secondTurn = lastTurn(secondText, "continue-resumed");
  const resumeMarker = findVisibleResumeMarker(stripTerminal(secondText));
  const sessionStoreWritten = existsSync(sessionStore)
    || readdirSync(privateDir).some((name) => name.startsWith("sessions"));
  oracle = evaluateLiveContinue({
    token,
    turns: [firstTurn, secondTurn],
    provider: {
      scripted: false,
      backend,
      model,
      auth: oauthProvenance(),
    },
    lifecycle: {
      distinctProcesses: true,
      distinctWorkspaces: firstWorkspace !== secondWorkspace,
      workspacesInitiallyEmpty,
      privateSessionStoreOutsideWorkspaces: !sessionStore.startsWith(`${firstWorkspace}/`) && !sessionStore.startsWith(`${secondWorkspace}/`),
      automaticMemoryDisabled: true,
      separateMemoryStores: firstMemoryStore !== secondMemoryStore,
      resumedMemoryStoreInitiallyEmpty: secondRun.resumedMemoryStoreInitiallyEmpty,
      firstPromptSubmitted: firstRun.verdict?.typed === true && firstRun.verdict?.submitEchoed === true,
      firstSettled: firstRun.verdict?.settled === true,
      tokenOmittedFromFirstPrompt: token.length > 0 && !firstPrompt.includes(token),
      sessionStoreWritten,
      continueFlagUsed: true,
      resumeMarkerVisible: resumeMarker.length > 0,
      resumeMarkerText: resumeMarker,
      secondPromptSubmitted: secondRun.verdict?.typed === true && secondRun.verdict?.submitEchoed === true,
      secondSettled: secondRun.verdict?.settled === true,
      tokenOmittedFromSecondPrompt: token.length > 0 && !secondPrompt.includes(token),
    },
  });
} catch (error) {
  oracle = {
    version: 1,
    mode: "live-continue",
    pass: false,
    error: error instanceof Error ? error.message : String(error),
    checks: [],
    eventOrder: { pass: false, events: [] },
  };
} finally {
  rmSync(firstWorkspace, { recursive: true, force: true });
  rmSync(secondWorkspace, { recursive: true, force: true });
}

writeFileSync(semanticPath, `${JSON.stringify(oracle, null, 2)}\n`);
const output = {
  ok: oracle.pass === true,
  mode: "live-continue",
  outDir,
  provider: oracle.providerProvenance,
  launch: {
    first: { sessionId, projectId, args: ["--session", sessionId] },
    second: { projectId, args: ["--continue"] },
    automaticMemoryRecall: false,
  },
  token: token.length > 0 ? { value: token, source: "completed first-process Shell card", promptLeak: false } : null,
  firstRun,
  secondRun,
  artifacts: { first: firstArtifacts, second: secondArtifacts, semanticOracle: semanticPath },
  oracleChecks: Object.fromEntries((oracle.checks ?? []).map((entry) => [entry.id, entry.pass === true])),
  eventOrder: oracle.eventOrder,
};
writeFileSync(probePath, `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify({ ok: output.ok, probePath, semanticPath, failed: (oracle.checks ?? []).filter((entry) => !entry.pass).map((entry) => entry.id) }));
process.exitCode = output.ok ? 0 : 1;
