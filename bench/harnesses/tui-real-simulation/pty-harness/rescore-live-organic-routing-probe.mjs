import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { analyzeAssistantTurn, stripTerminal } from "./live-probe-oracle.mjs";
import { evaluateLiveOrganicRouting } from "./organic-routing-probe-oracle.mjs";

const runDir = resolve(process.argv[2] ?? "");
const probePath = resolve(runDir, "organic-routing.probe.json");
const semanticPath = resolve(runDir, "organic-routing.semantic-oracle.json");
if (!existsSync(probePath) || !existsSync(semanticPath)) {
  throw new Error(`missing organic-routing probe evidence in ${runDir}`);
}

const expectedTools = ["file_read", "inspect_background_tasks", "run_task_tree"];
const probe = readJson(probePath);
const previous = readJson(semanticPath);
const rawText = stripTerminal(readFileSync(probe.artifacts.rawText, "utf8"));
const markers = [...rawText.matchAll(/^\s*▌\s+you\s*$/gimu)];
const start = markers.at(-1)?.index ?? 0;
const turn = analyzeAssistantTurn(rawText.slice(start), {
  id: "organic-routing",
  startOffset: start,
  endOffset: rawText.length,
});
const record = sessionRecord(probe.artifacts.sessionStore, probe.durable.recordId);
const workspaceEvidence = previous.checks
  ?.find((entry) => entry.id === "workspace_unchanged")?.evidence;
if (workspaceEvidence === null || typeof workspaceEvidence !== "object") {
  throw new Error("previous oracle does not contain workspace evidence");
}
const targetFiles = workspaceEvidence.targetFiles;
const targetFilesUnchanged = targetFiles !== null && typeof targetFiles === "object" &&
  JSON.stringify(targetFiles.before) === JSON.stringify(targetFiles.after);
const runTaskTreeVisibleEvidence = rawText.match(
  /(?:^|\n)\s*(?:✓\s+Plan tasks\b[^\n]*|[^\n]*Run task tree \(run_task_tree\)[^\n]*)/iu,
)?.[0]?.trim() ?? null;
const isolation = readJson(probe.artifacts.isolation);
const prompt = String(probe.prompt ?? "");
const launchArgs = probe.launch?.args ?? [];
const oracle = evaluateLiveOrganicRouting({
  turn,
  workflowReceipt: record.metadata?.workflowReceipt ?? null,
  taskTreeReceipts: Array.isArray(record.metadata?.taskTreeReceipts) ? record.metadata.taskTreeReceipts : [],
  provider: probe.provider,
  lifecycle: {
    promptNotRoutePrescriptive: !/\b(?:organism|route|run_task_tree|society|task[- ]?tree)\b/iu.test(prompt),
    noRouteOverride: !launchArgs.some((arg) => arg === "--route" || arg === "--workflow"),
    launchArgs,
    promptSubmitted: probe.run?.verdict?.typed === true && probe.run?.verdict?.submitEchoed === true,
    settled: probe.run?.verdict?.settled === true,
    workspaceStatusUnchanged: targetFilesUnchanged,
    workspaceStatus: workspaceEvidence,
    runTaskTreeVisible: runTaskTreeVisibleEvidence !== null,
    runTaskTreeVisibleEvidence,
  },
  isolation,
  expectedTools,
});

writeFileSync(semanticPath, `${JSON.stringify(oracle, null, 2)}\n`);
const rescored = {
  ...probe,
  ok: oracle.pass === true,
  provider: oracle.providerProvenance,
  oracleChecks: Object.fromEntries((oracle.checks ?? []).map((entry) => [entry.id, entry.pass === true])),
  eventOrder: oracle.eventOrder,
  rescoredAt: new Date().toISOString(),
};
writeFileSync(probePath, `${JSON.stringify(rescored, null, 2)}\n`);
console.log(JSON.stringify({
  ok: rescored.ok,
  probePath,
  semanticPath,
  failed: (oracle.checks ?? []).filter((entry) => !entry.pass).map((entry) => entry.id),
}));
process.exitCode = rescored.ok ? 0 : 1;

function sessionRecord(storeDir, recordId) {
  const recordsDir = resolve(storeDir, "records");
  const records = readdirSync(recordsDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson(resolve(recordsDir, name)));
  const matches = records.filter((record) => record.id === recordId);
  if (matches.length !== 1) {
    throw new Error(`expected one durable session record ${recordId}, found ${matches.length}`);
  }
  return matches[0];
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}
