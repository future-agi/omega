import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { scoreRccpArtifacts } from "./rccp-parser-oracle.mjs";

const runDir = resolve(process.argv[2] ?? "");
const probePath = resolve(runDir, "rccp.probe.json");
if (!existsSync(probePath)) {
  throw new Error(`missing RCCP probe artifact: ${probePath}`);
}

const probe = readJson(probePath);
const paths = Object.fromEntries(
  Object.entries(probe.artifacts ?? {})
    .filter(([, value]) => typeof value === "string")
    .map(([name, value]) => [name, artifactPath(runDir, value)]),
);
for (const name of ["raw", "actions", "spec", "initialSession", "finalSession", "isolation", "exactScreen", "semanticOracle"]) {
  if (typeof paths[name] !== "string" || !existsSync(paths[name])) {
    throw new Error(`missing RCCP ${name} artifact in ${runDir}`);
  }
}

const artifactIntegrity = Object.fromEntries(
  Object.entries(probe.artifactDigests ?? {}).map(([name, expected]) => {
    const path = paths[name];
    const actual = typeof path === "string" && existsSync(path) ? digest(path) : null;
    return [name, typeof expected === "string" && expected.length === 64 && actual === expected];
  }),
);
const spec = readJson(paths.spec);
const scored = scoreRccpArtifacts({
  raw: readFileSync(paths.raw, "utf8"),
  actionLogText: readFileSync(paths.actions, "utf8"),
  spec,
  provider: probe.provider,
  isolation: readJson(paths.isolation),
  initialSessionRecord: readJson(paths.initialSession),
  finalSessionRecord: readJson(paths.finalSession),
  exactScreen: readJson(paths.exactScreen),
  artifactIntegrity,
  binary: probe.binary,
});
if (typeof probe.error === "string" && probe.error.length > 0) {
  scored.oracle.checks.unshift({ id: "runner_completed", pass: false, evidence: probe.error });
  scored.oracle.pass = false;
}

writeJson(paths.semanticOracle, scored.oracle);
const rescored = {
  ...probe,
  ok: scored.oracle.pass === true,
  oracleChecks: Object.fromEntries(scored.oracle.checks.map((entry) => [entry.id, entry.pass === true])),
  eventOrder: scored.oracle.eventOrder,
  rescoredAt: new Date().toISOString(),
  rescore: {
    artifactIntegrity,
    evaluatedFrom: scored.oracle.evaluatedFrom,
    promptTextUsedAsSemanticEvidence: scored.oracle.promptTextUsedAsSemanticEvidence,
  },
};
writeJson(probePath, rescored);
console.log(JSON.stringify({
  ok: rescored.ok,
  probePath,
  semanticPath: paths.semanticOracle,
  failed: scored.oracle.checks.filter((entry) => !entry.pass).map((entry) => entry.id),
}));
process.exitCode = rescored.ok ? 0 : 1;

function artifactPath(root, value) {
  const path = resolve(root, value);
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`RCCP artifact escapes the run directory: ${value}`);
  }
  return path;
}

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}
