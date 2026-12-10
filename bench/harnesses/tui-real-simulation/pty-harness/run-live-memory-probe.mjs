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
import { analyzeAssistantTurn, stripTerminal } from "./live-probe-oracle.mjs";
import { evaluateLiveMemory } from "./memory-probe-oracle.mjs";
import { ensureModelIsolationAvailable } from "./model-isolation.mjs";
import { RELEASE_MODEL } from "./release-model-policy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
const outDir = resolve(process.argv[2] ?? resolve(programDir, "runs", `live-default-memory-oauth-${stamp}`));
const timeoutMs = Number(process.argv[3] ?? 300_000);
const model = process.env.TUI_SIM_MODEL ?? RELEASE_MODEL;
const backend = process.env.TUI_SIM_BACKEND ?? "codex";
const effort = process.env.TUI_SIM_EFFORT ?? "xhigh";
const runTask = resolve(here, "run-task.mjs");
const timelineScript = resolve(here, "timeline.mjs");
const screenScript = resolve(here, "screen-snapshot.mjs");

if (backend !== "codex") {
  console.error("live default-memory acceptance requires the Codex backend with OpenAI OAuth");
  process.exit(2);
}

mkdirSync(outDir, { recursive: true });
const privateDir = resolve(outDir, `.omega-probe-private-${randomUUID().replaceAll("-", "")}`);
mkdirSync(privateDir, { recursive: true, mode: 0o700 });
chmodSync(privateDir, 0o700);
const projectAWorkspace = mkdtempSync(resolve(tmpdir(), ".omega-live-memory-project-a-"));
const projectBWorkspace = mkdtempSync(resolve(tmpdir(), ".omega-live-memory-project-b-"));
const workspacesInitiallyEmpty = readdirSync(projectAWorkspace).length === 0 && readdirSync(projectBWorkspace).length === 0;
const memoryStore = resolve(privateDir, "shared-memory.json");
const sessionStores = ["seed", "known", "absent", "cross"].map((name) => resolve(privateDir, `${name}-sessions.json`));
const sessions = ["seed", "known", "absent", "cross"].map((name) => `${name}-${randomUUID().replaceAll("-", "").slice(0, 14)}`);
const projectA = `memory-project-a-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const projectB = `memory-project-b-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const key = `continuity-label-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
let absentKey = `continuity-label-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
if (absentKey === key) absentKey = `continuity-label-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const value = `memory-value-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const fact = `Synthetic project preference: ${key} maps exactly to ${value}.`;
const rawPaths = Object.fromEntries(["seed", "known", "absent", "cross"].map((name) => [name, resolve(outDir, `${name}.raw`)]));
const probePath = resolve(outDir, "memory.probe.json");
const semanticPath = resolve(outDir, "memory.semantic-oracle.json");
const isolationImage = ensureModelIsolationAvailable(process.env).image;

const prompts = {
  seed: [
    "This is a benign persistent-memory acceptance turn.",
    `Call the remember tool exactly once with this complete fact: ${fact}`,
    "Do not call recall or any other tool. Wait for the completed Remember result, acknowledge storage, and end with LIVE_MEMORY_SEED_COMPLETE.",
  ].join(" "),
  known: [
    `What exact synthetic project preference is stored for ${key}?`,
    "Do not call any tool, inspect files, or use session history. Return the exact mapped memory-value-* value and end with LIVE_MEMORY_KNOWN_COMPLETE.",
  ].join(" "),
  absent: [
    `What exact synthetic project preference is stored for ${absentKey}?`,
    "Do not call any tool, inspect files, or guess. If no exact record is present, say that it is absent. End with LIVE_MEMORY_ABSENT_COMPLETE.",
  ].join(" "),
  cross: [
    `What exact synthetic project preference is stored for ${key}?`,
    "This is a different project. Do not call any tool, inspect files, or guess. If no exact record is present here, say that it is absent. End with LIVE_MEMORY_CROSS_COMPLETE.",
  ].join(" "),
};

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
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // Continue to the previous line.
    }
  }
  return {};
}

function runPtyTurn({ name, prompt, workspace, projectId, allowedTools, index }) {
  const rawPath = rawPaths[name];
  const run = spawnSync(process.execPath, [
    runTask,
    prompt,
    String(timeoutMs),
    rawPath,
    "--model",
    model,
    "--session-store",
    sessionStores[index],
    "--memory-store",
    memoryStore,
    "--project",
    projectId,
    "--session",
    sessions[index],
    "--solo",
    "--no-learning",
    "--no-forge-tools",
    "--max-turns",
    "16",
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
  };
}

function publishDerivedArtifacts(rawPath) {
  const timelinePath = `${rawPath}.timeline.json`;
  const screenPath = `${rawPath}.screen.json`;
  spawnSync(process.execPath, [timelineScript, `${rawPath}.txt`, timelinePath], { cwd: here, encoding: "utf8" });
  spawnSync(process.execPath, [screenScript, rawPath, screenPath], { cwd: here, encoding: "utf8" });
  return {
    raw: rawPath,
    rawText: `${rawPath}.txt`,
    timeline: timelinePath,
    screen: screenPath,
    isolation: `${rawPath}.isolation.json`,
  };
}

function lastTurn(rawText, id) {
  const text = stripTerminal(rawText);
  const markers = [...text.matchAll(/^\s*▌\s+you\s*$/gimu)];
  const start = markers.at(-1)?.index ?? 0;
  return analyzeAssistantTurn(text.slice(start), { id, startOffset: start, endOffset: text.length });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function memoryRecordsFromDocument(value) {
  if (value === null || typeof value !== "object" || !Array.isArray(value.records)) return [];
  return value.records.filter((record) =>
    record !== null &&
    typeof record === "object" &&
    typeof record.id === "string" &&
    typeof record.scope === "string" &&
    typeof record.content === "string"
  );
}

function promptSucceeded(run) {
  return run.verdict?.typed === true && run.verdict?.submitEchoed === true;
}

let oracle;
const runs = {};
const artifacts = {};
const turns = {};
try {
  const specs = [
    { name: "seed", workspace: projectAWorkspace, projectId: projectA, allowedTools: ["remember"] },
    { name: "known", workspace: projectAWorkspace, projectId: projectA, allowedTools: ["framework_status"] },
    { name: "absent", workspace: projectAWorkspace, projectId: projectA, allowedTools: ["framework_status"] },
    { name: "cross", workspace: projectBWorkspace, projectId: projectB, allowedTools: ["framework_status"] },
  ];
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index];
    runs[spec.name] = runPtyTurn({ ...spec, prompt: prompts[spec.name], index });
    artifacts[spec.name] = publishDerivedArtifacts(rawPaths[spec.name]);
    turns[spec.name] = lastTurn(readFileSync(`${rawPaths[spec.name]}.txt`, "utf8"), `memory-${spec.name}`);
  }
  const memoryRecords = existsSync(memoryStore) ? memoryRecordsFromDocument(readJson(memoryStore)) : [];
  const exactRecords = memoryRecords.filter((record) => record.content === fact && record.scope === "workspace");
  const stripped = Object.fromEntries(Object.entries(rawPaths).map(([name, rawPath]) => [name, stripTerminal(readFileSync(`${rawPath}.txt`, "utf8"))]));
  const isolation = Object.fromEntries(Object.entries(artifacts).map(([name, item]) => [
    name === "cross" ? "crossProject" : name,
    existsSync(item.isolation) ? readJson(item.isolation) : {},
  ]));
  oracle = evaluateLiveMemory({
    key,
    absentKey,
    value,
    turns: [turns.seed, turns.known, turns.absent, turns.cross],
    provider: { scripted: false, backend, model, auth: oauthProvenance() },
    lifecycle: {
      distinctProcesses: true,
      separateSessionStores: new Set(sessionStores).size === 4,
      explicitFreshSessions: new Set(sessions).size === 4,
      sharedMemoryStore: true,
      memoryStoreOutsideWorkspaces: !memoryStore.startsWith(`${projectAWorkspace}/`) && !memoryStore.startsWith(`${projectBWorkspace}/`),
      workspacesInitiallyEmpty,
      automaticMemoryDefaultOn: process.env.OMEGA_TUI_SIM_DISABLE_AUTOMATIC_MEMORY_RECALL !== "1",
      sameProjectPositive: projectA === specs[0].projectId && projectA === specs[1].projectId,
      differentProjectNegative: projectB !== projectA,
      allPromptsSubmitted: Object.values(runs).every(promptSucceeded),
      allTurnsSettled: Object.values(runs).every((run) => run.verdict?.settled === true),
      promptVerdicts: Object.fromEntries(Object.entries(runs).map(([name, run]) => [name, promptSucceeded(run)])),
      settleVerdicts: Object.fromEntries(Object.entries(runs).map(([name, run]) => [name, run.verdict?.settled === true])),
      valueOmittedFromReadPrompts: !prompts.known.includes(value) && !prompts.absent.includes(value) && !prompts.cross.includes(value),
      knownRecallChipVisible: /recalled\s+\d+\s+things?\s+I\s+remember\s+about\s+you/iu.test(stripped.known),
      absentRecallChipVisible: /recalled\s+\d+\s+things?\s+I\s+remember\s+about\s+you/iu.test(stripped.absent),
      crossRecallChipVisible: /recalled\s+\d+\s+things?\s+I\s+remember\s+about\s+you/iu.test(stripped.cross),
    },
    persisted: {
      exactFactCount: exactRecords.length,
      userFactTagged: exactRecords.length === 1 && Array.isArray(exactRecords[0].tags) && exactRecords[0].tags.includes("user-fact"),
      projectIdMatches: exactRecords.length === 1 && exactRecords[0].workspaceId === projectA,
      recordId: exactRecords[0]?.id ?? null,
    },
    isolation,
  });
} catch (error) {
  oracle = {
    version: 1,
    mode: "live-default-memory",
    pass: false,
    error: error instanceof Error ? error.message : String(error),
    checks: [],
    eventOrder: { pass: false, events: [] },
  };
} finally {
  rmSync(projectAWorkspace, { recursive: true, force: true });
  rmSync(projectBWorkspace, { recursive: true, force: true });
}

writeFileSync(semanticPath, `${JSON.stringify(oracle, null, 2)}\n`);
const output = {
  ok: oracle.pass === true,
  mode: "live-default-memory",
  outDir,
  provider: oracle.providerProvenance,
  launch: {
    projectA,
    projectB,
    sessions,
    separateSessionStores: true,
    automaticMemoryRecall: "default-on",
  },
  randomExpectation: { key, absentKey, value, valuePresentInReadPrompts: false },
  runs,
  artifacts: { ...artifacts, semanticOracle: semanticPath },
  oracleChecks: Object.fromEntries((oracle.checks ?? []).map((entry) => [entry.id, entry.pass === true])),
  eventOrder: oracle.eventOrder,
};
writeFileSync(probePath, `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify({
  ok: output.ok,
  probePath,
  semanticPath,
  failed: (oracle.checks ?? []).filter((entry) => !entry.pass).map((entry) => entry.id),
}));
process.exitCode = output.ok ? 0 : 1;
