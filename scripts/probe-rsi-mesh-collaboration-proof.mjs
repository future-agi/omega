#!/usr/bin/env node
// probe-rsi-mesh-collaboration-proof - summarize same-task mesh collaboration.
//
// No model calls and no benchmark runs. With --write it appends one audit row
// derived from existing omega-org audit/ledger/mesh artifacts.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildMeshCollaborationProof,
  meshCollaborationAuditRow,
} from "../rsi/components/mesh-collaboration-proof.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const auditPath = resolve(repo, "rsi/runtime/omega-org.audit.jsonl");
const ledgerPath = resolve(repo, "rsi/runtime/omega-org.ledger.jsonl");
const meshPath = resolve(repo, "rsi/runtime/omega-org.mesh.json");
const shouldWrite = process.argv.includes("--write");

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split(/\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return null;
    try { return JSON.parse(trimmed); } catch { return null; }
  }).filter(Boolean);
}

function readJson(path) {
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return {}; }
}

const args = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.includes("=")).map((arg) => {
  const idx = arg.indexOf("=");
  return [arg.slice(0, idx), arg.slice(idx + 1)];
}));

const proof = buildMeshCollaborationProof({
  auditRows: readJsonl(auditPath),
  ledgerRows: readJsonl(ledgerPath),
  meshArtifact: readJson(meshPath),
}, {
  benchmark: args.benchmark || "",
  task: args.task || "",
  team: args.team || "",
});

if (shouldWrite) {
  appendFileSync(auditPath, JSON.stringify(meshCollaborationAuditRow(proof, { source: "probe-rsi-mesh-collaboration-proof" })) + "\n");
}

console.log("[rsi-mesh-collaboration-proof] ok=" + proof.ok +
  " status=" + proof.proofStatus +
  " task=" + proof.benchmark + ":" + proof.task +
  " roles=" + proof.rolesPlanned +
  " evidenceRoles=" + proof.distinctEvidenceRoles +
  " intent=" + proof.intentDelivered +
  " outcome=" + proof.outcomeDelivered +
  " candidates=" + proof.candidateCount +
  " oracle=" + proof.oracle +
  " wrote=" + (shouldWrite ? "yes" : "no"));

process.exitCode = proof.ok ? 0 : 1;
