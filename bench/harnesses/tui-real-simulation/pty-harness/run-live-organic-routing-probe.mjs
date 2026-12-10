import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeAssistantTurn, stripTerminal } from "./live-probe-oracle.mjs";
import { evaluateLiveOrganicRouting } from "./organic-routing-probe-oracle.mjs";
import { ensureModelIsolationAvailable } from "./model-isolation.mjs";
import { RELEASE_MODEL } from "./release-model-policy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const programDir = resolve(here, "..");
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
const outDir = resolve(process.argv[2] ?? resolve(programDir, "runs", `live-organic-routing-oauth-${stamp}`));
const timeoutMs = Number(process.argv[3] ?? 600_000);
const model = process.env.TUI_SIM_MODEL ?? RELEASE_MODEL;
const backend = process.env.TUI_SIM_BACKEND ?? "codex";
const effort = process.env.TUI_SIM_EFFORT ?? "xhigh";
const runTask = resolve(here, "run-task.mjs");
const timelineScript = resolve(here, "timeline.mjs");
const screenScript = resolve(here, "screen-snapshot.mjs");
const expectedReadFiles = [
  "packages/cli/src/chat/tui/provider-rebind.ts",
  "packages/cli/src/chat/session-runtime.ts",
  "packages/cli/src/chat/tui/turn-retry.ts",
];
const expectedTools = [
  "file_read",
  "inspect_background_tasks",
  "run_task_tree",
];

if (backend !== "codex") {
  console.error("live organic-routing acceptance requires the Codex backend with OpenAI OAuth");
  process.exit(2);
}

const stageDir = mkdtempSync(resolve(tmpdir(), ".omega-organic-routing-stage-"));
chmodSync(stageDir, 0o700);
const rawPath = resolve(stageDir, "organic-routing.raw");
const sessionStore = resolve(stageDir, "sessions.json");
const memoryStore = resolve(stageDir, "memory.json");
const sessionId = `organic-route-${randomUUID().replaceAll("-", "").slice(0, 14)}`;
const projectId = `organic-project-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const prompt = [
  "Examine how provider switching, session restoration, and queued-run recovery retain state in these exact files:",
  `${expectedReadFiles[0]}, ${expectedReadFiles[1]}, and ${expectedReadFiles[2]}.`,
  "For each area, use file_read with lineNumbers true and cite one path:line reference from its named file.",
  "Reconcile the differences and rank two remedies in a plain numbered list, not a table.",
  "Use only these named files as evidence; do not alter the workspace.",
  "End the final answer with ORGANIC_ROUTING_COMPLETE.",
].join(" ");
const launchArgs = [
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
const beforeStatus = gitStatus();
const beforeTargetFiles = targetFileSnapshot();
const isolationImage = ensureModelIsolationAvailable(process.env).image;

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

function gitStatus() {
  const run = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.status !== 0) throw new Error(`git status failed: ${String(run.stderr ?? "").slice(-500)}`);
  return String(run.stdout ?? "");
}

function targetFileSnapshot() {
  return Object.fromEntries(expectedReadFiles.map((path) => {
    const content = readFileSync(resolve(repoRoot, path));
    return [path, {
      bytes: content.byteLength,
      sha256: createHash("sha256").update(content).digest("hex"),
    }];
  }));
}

function statusDelta(before, after) {
  const beforeLines = new Set(before.split("\n").filter(Boolean));
  const afterLines = new Set(after.split("\n").filter(Boolean));
  return {
    added: [...afterLines].filter((line) => !beforeLines.has(line)),
    removed: [...beforeLines].filter((line) => !afterLines.has(line)),
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function lastTurn(rawText) {
  const text = stripTerminal(rawText);
  const markers = [...text.matchAll(/^\s*▌\s+you\s*$/gimu)];
  const start = markers.at(-1)?.index ?? 0;
  return analyzeAssistantTurn(text.slice(start), {
    id: "organic-routing",
    startOffset: start,
    endOffset: text.length,
  });
}

function sessionRecord() {
  const storeDir = sessionStore.replace(/\.json$/u, ".v2");
  const recordsDir = resolve(storeDir, "records");
  const paths = existsSync(recordsDir)
    ? readdirSync(recordsDir).filter((name) => name.endsWith(".json")).map((name) => resolve(recordsDir, name))
    : [];
  const records = paths.map(readJson).filter((record) => record?.metadata?.chatSessionId === sessionId);
  if (records.length !== 1) throw new Error(`expected one durable session record, found ${records.length}`);
  return records[0];
}

let run;
let oracle;
let turn;
let record;
let afterStatus = beforeStatus;
let afterTargetFiles = beforeTargetFiles;
try {
  const child = spawnSync(process.execPath, [runTask, prompt, String(timeoutMs), rawPath, ...launchArgs], {
    cwd: here,
    env: {
      ...process.env,
      PTY_WS: repoRoot,
      TUI_SIM_BACKEND: backend,
      TUI_SIM_EFFORT: effort,
      TUI_SIM_BENCHMARK_ACCEPTANCE: "1",
      TUI_SIM_ALLOWED_TOOLS: JSON.stringify(expectedTools),
      TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
      TUI_SIM_SANDBOX_ENV: "{}",
      TUI_SIM_SANDBOX_IMAGE: isolationImage,
      OMEGA_WORKTREE_SWEEP_MAX_AGE_H: "0.001",
    },
    encoding: "utf8",
    timeout: timeoutMs > 0 ? timeoutMs + 120_000 : undefined,
    maxBuffer: 32 * 1024 * 1024,
  });
  run = {
    process: {
      status: child.status,
      signal: child.signal,
      error: child.error?.message,
      stderrPreview: String(child.stderr ?? "").slice(-1000),
    },
    verdict: parseLastJson(child.stdout),
  };
  afterStatus = gitStatus();
  afterTargetFiles = targetFileSnapshot();
  spawnSync(process.execPath, [timelineScript, `${rawPath}.txt`, `${rawPath}.timeline.json`], { cwd: here, encoding: "utf8" });
  spawnSync(process.execPath, [screenScript, rawPath, `${rawPath}.screen.json`], { cwd: here, encoding: "utf8" });
  turn = lastTurn(readFileSync(`${rawPath}.txt`, "utf8"));
  record = sessionRecord();
  const workflowReceipt = record.metadata?.workflowReceipt ?? null;
  const taskTreeReceipts = Array.isArray(record.metadata?.taskTreeReceipts) ? record.metadata.taskTreeReceipts : [];
  const rawText = stripTerminal(readFileSync(`${rawPath}.txt`, "utf8"));
  const runTaskTreeVisibleEvidence = rawText.match(/(?:^|\n)\s*(?:✓\s+Plan tasks\b[^\n]*|[^\n]*Run task tree \(run_task_tree\)[^\n]*)/iu)?.[0]?.trim() ?? null;
  const isolation = readJson(`${rawPath}.isolation.json`);
  oracle = evaluateLiveOrganicRouting({
    turn,
    workflowReceipt,
    taskTreeReceipts,
    provider: { scripted: false, backend, model, auth: oauthProvenance() },
    lifecycle: {
      promptNotRoutePrescriptive: !/\b(?:organism|route|run_task_tree|society|task[- ]?tree)\b/iu.test(prompt),
      noRouteOverride: !launchArgs.some((arg) => arg === "--route" || arg === "--workflow"),
      launchArgs,
      promptSubmitted: run.verdict?.typed === true && run.verdict?.submitEchoed === true,
      settled: run.verdict?.settled === true,
      workspaceStatusUnchanged: JSON.stringify(beforeTargetFiles) === JSON.stringify(afterTargetFiles),
      workspaceStatus: {
        targetFiles: { before: beforeTargetFiles, after: afterTargetFiles },
        fullStatus: {
          unchanged: beforeStatus === afterStatus,
          beforeSha: statusDigest(beforeStatus),
          afterSha: statusDigest(afterStatus),
          delta: statusDelta(beforeStatus, afterStatus),
          before: beforeStatus,
          after: afterStatus,
        },
      },
      runTaskTreeVisible: runTaskTreeVisibleEvidence !== null,
      runTaskTreeVisibleEvidence,
    },
    isolation,
    expectedTools,
  });
} catch (error) {
  oracle = {
    version: 1,
    mode: "live-organic-routing",
    pass: false,
    error: error instanceof Error ? error.message : String(error),
    checks: [],
    eventOrder: { pass: false, events: [] },
  };
}

mkdirSync(outDir, { recursive: true });
cpSync(stageDir, outDir, { recursive: true });
const semanticPath = resolve(outDir, "organic-routing.semantic-oracle.json");
const probePath = resolve(outDir, "organic-routing.probe.json");
writeFileSync(semanticPath, `${JSON.stringify(oracle, null, 2)}\n`);
const output = {
  ok: oracle.pass === true,
  mode: "live-organic-routing",
  outDir,
  prompt,
  provider: oracle.providerProvenance,
  launch: { sessionId, projectId, args: launchArgs, routeSetupCommands: [] },
  run,
  durable: {
    recordId: record?.id ?? null,
    workflowReceipt: record?.metadata?.workflowReceipt ?? null,
    taskTreeReceiptCount: Array.isArray(record?.metadata?.taskTreeReceipts) ? record.metadata.taskTreeReceipts.length : 0,
  },
  artifacts: {
    raw: resolve(outDir, basename(rawPath)),
    rawText: resolve(outDir, `${basename(rawPath)}.txt`),
    timeline: resolve(outDir, `${basename(rawPath)}.timeline.json`),
    screen: resolve(outDir, `${basename(rawPath)}.screen.json`),
    isolation: resolve(outDir, `${basename(rawPath)}.isolation.json`),
    sessionStore: resolve(outDir, basename(sessionStore.replace(/\.json$/u, ".v2"))),
    semanticOracle: semanticPath,
  },
  oracleChecks: Object.fromEntries((oracle.checks ?? []).map((entry) => [entry.id, entry.pass === true])),
  eventOrder: oracle.eventOrder,
};
writeFileSync(probePath, `${JSON.stringify(output, null, 2)}\n`);
rmSync(stageDir, { recursive: true, force: true });
console.log(JSON.stringify({
  ok: output.ok,
  probePath,
  semanticPath,
  failed: (oracle.checks ?? []).filter((entry) => !entry.pass).map((entry) => entry.id),
}));
process.exitCode = output.ok ? 0 : 1;

function statusDigest(value) {
  return createHash("sha256").update(value).digest("hex");
}
