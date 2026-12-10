#!/usr/bin/env node
// probe-rsi-producer-proof-chain - summarize producer proof readiness from logs.
//
// No model calls and no benchmark execution. With --write it appends one audit
// row derived from existing omega-org audit and ledger artifacts.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildProducerProofChainProof,
  producerProofChainAuditRow,
} from "../rsi/components/producer-proof-chain.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const auditPath = resolve(repo, "rsi/runtime/omega-org.audit.jsonl");
const ledgerPath = resolve(repo, "rsi/runtime/omega-org.ledger.jsonl");
const PRODUCER_PROOF_CHAIN_AUDIT_KIND = "producer-proof-chain-proof";
const shouldWrite = process.argv.includes("--write");

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split(/\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return null;
    try { return JSON.parse(trimmed); } catch { return null; }
  }).filter(Boolean);
}

const args = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.includes("=")).map((arg) => {
  const idx = arg.indexOf("=");
  return [arg.slice(0, idx), arg.slice(idx + 1)];
}));

const proof = buildProducerProofChainProof({
  auditRows: readJsonl(auditPath),
  ledgerRows: readJsonl(ledgerPath),
}, {
  benchmark: args.benchmark || "",
  task: args.task || "",
  team: args.team || "",
});

if (shouldWrite) {
  appendFileSync(auditPath, JSON.stringify(producerProofChainAuditRow(proof, { source: "probe-rsi-producer-proof-chain" })) + "\n");
}

console.log("[rsi-producer-proof-chain] status=" + proof.proofStatus +
  " task=" + proof.benchmark + ":" + proof.task +
  " readiness=" + proof.readinessStatus +
  "/" + proof.readinessAction +
  " strongSmoke=" + proof.strongSmokeRows +
  " verifiedOutcomes=" + proof.verifiedOutcomeRows +
  " priorVerified=" + proof.hadPriorVerifiedChain +
  " oracle=" + proof.oracle +
  " skipped=" + proof.oracleSkipped +
  " wrote=" + (shouldWrite ? "yes" : "no"));

process.exitCode = proof.proofStatus === "MISSING_PRODUCER_PROOF" ? 1 : 0;
