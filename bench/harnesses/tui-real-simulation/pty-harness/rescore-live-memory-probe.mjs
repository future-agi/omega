import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { analyzeAssistantTurn, stripTerminal } from "./live-probe-oracle.mjs";
import { evaluateLiveMemory } from "./memory-probe-oracle.mjs";

const runDir = resolve(process.argv[2] ?? "");
const probePath = resolve(runDir, "memory.probe.json");
const semanticPath = resolve(runDir, "memory.semantic-oracle.json");
if (!existsSync(probePath) || !existsSync(semanticPath)) {
  throw new Error(`missing memory probe evidence in ${runDir}`);
}

const probe = readJson(probePath);
const previous = readJson(semanticPath);
const lifecycle = previous.checks?.find((entry) => entry.id === "separate_transcript_stores")?.evidence;
if (lifecycle === null || typeof lifecycle !== "object") {
  throw new Error("previous oracle does not contain lifecycle evidence");
}
const names = ["seed", "known", "absent", "cross"];
const turns = names.map((name) => {
  const rawText = `${probe.artifacts?.[name]?.raw}.txt`;
  const text = stripTerminal(readFileSync(rawText, "utf8"));
  const markers = [...text.matchAll(/^\s*▌\s+you\s*$/gimu)];
  const start = markers.at(-1)?.index ?? 0;
  return analyzeAssistantTurn(text.slice(start), {
    id: `memory-${name}`,
    startOffset: start,
    endOffset: text.length,
  });
});
const privateMemoryPath = findSharedMemoryPath(runDir);
const memoryDocument = readJson(privateMemoryPath);
const records = Array.isArray(memoryDocument.records) ? memoryDocument.records : [];
const { key, absentKey, value } = probe.randomExpectation;
const fact = `Synthetic project preference: ${key} maps exactly to ${value}.`;
const exactRecords = records.filter((record) => record?.scope === "workspace" && record?.content === fact);
const isolation = Object.fromEntries(names.map((name) => [
  name === "cross" ? "crossProject" : name,
  readJson(probe.artifacts[name].isolation),
]));
const oracle = evaluateLiveMemory({
  key,
  absentKey,
  value,
  turns,
  provider: probe.provider,
  lifecycle,
  persisted: {
    exactFactCount: exactRecords.length,
    userFactTagged: exactRecords.length === 1 && Array.isArray(exactRecords[0].tags) && exactRecords[0].tags.includes("user-fact"),
    projectIdMatches: exactRecords.length === 1 && exactRecords[0].workspaceId === probe.launch.projectA,
    recordId: exactRecords[0]?.id ?? null,
  },
  isolation,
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

function findSharedMemoryPath(dir) {
  const candidates = [];
  for (const name of readDirectory(dir)) {
    const path = resolve(dir, name, "shared-memory.json");
    if (name.startsWith(".omega-probe-private-") && existsSync(path)) candidates.push(path);
  }
  if (candidates.length !== 1) {
    throw new Error(`expected one private shared-memory store, found ${candidates.length}`);
  }
  return candidates[0];
}

function readDirectory(dir) {
  return readdirSync(dir);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}
