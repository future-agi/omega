#!/usr/bin/env node
// source-contract-registry - base-owned behavioral contracts for self-edits.
//
// Candidate-owned selftests prove that a candidate can run its own tests. These
// contracts prove that critical public behavior from the current base survives.
//
// ISOLATION (ruling 57 (5), with ruling 55): the process that decides (runSourceContractChecks, and so --check-repo) loads
// no candidate code. Each contract runs in its own child, source-contract-child.mjs from this checkout, which freezes the
// intrinsic prototypes before it imports the candidate and returns one JSON line carrying a per-run nonce on its own
// file descriptor. The verdict is decided from that line only; a child that crashes, times out, exits non-zero or returns
// anything malformed fails its check.
// WHERE THE CLAUSES RUN: a contract is a PROBE and a JUDGE. The probe (data: the exports to read and the
// calls to make, with plain JSON arguments) is all the child runs: it imports the candidate, makes those calls, and
// reports each export's type and primitive value and each call's result as JSON text, or what it threw
// (probeSourceContractInThisProcess). The judge, every clause, runs in this process on those plain values, with this
// process's own built-ins. A candidate can replace a static method or a global inside the child (Array.isArray,
// Object.keys, ...: the freeze covers prototypes only), but no clause runs there, so that changes no verdict; what the
// child reports is the candidate's own behaviour, which is what the clauses judge: the JSON form of what each call returns
// (JSON.stringify of the result, so a result's own toJSON decides that form).
// WHERE THE CONTRACTS ARE: the probes and clauses of every contract are in source-contract-definitions.mjs;
// this file runs them (the probe in the child, the clauses here). Both files are hard-denied.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
// The contracts themselves (probes and clauses) live in source-contract-definitions.mjs, hard-denied too.
import { SOURCE_CONTRACTS as CONTRACTS, SOURCE_CONTRACT_HINTS as CONTRACT_HINTS } from "./source-contract-definitions.mjs";
import { hardenRsiEntryPoint } from "../runtime/harden-process.mjs";

export const SOURCE_CONTRACT_REGISTRY_PROTOCOL = "omega-source-contract-registry/v0";
const CONTRACT_CHILD = fileURLToPath(new URL("./source-contract-child.mjs", import.meta.url));
const CONTRACT_CHILD_PROTOCOL = "omega-source-contract-child/v2";
export const SOURCE_CONTRACT_CHILD_TIMEOUT_MS = 45000;

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

// Clause collector: every contract evaluates ALL of its clauses and reports the
// full failure list in one pass, so a self-editing proposer can repair every
// violated clause in a single retry instead of discovering one clause per gate run.
// observed: what the probe saw, as plain values ({ exports: { name: value }, calls: { label: { value } | { threw } } }).
function makeClauseCollector(observed) {
  const failures = [];
  const check = (cond, message) => {
    if (!cond) failures.push(String(message || "unnamed contract clause failed"));
    return !!cond;
  };
  const checkEqual = (actual, expected, label) => {
    if (actual !== expected) {
      failures.push(label + " must equal " + expected + "; got " + cleanText(actual == null ? "<missing>" : actual, 300));
      return false;
    }
    return true;
  };
  // The value the probe call `label` returned, or null after recording what it threw.
  const fixture = (label) => {
    const call = observed.calls[label];
    if (!call) {
      failures.push(label + " was not probed");
      return null;
    }
    if (call.threw !== undefined) {
      failures.push(label + " threw: " + cleanText(call.threw, 400));
      return null;
    }
    return call.value;
  };
  const exported = (name) => observed.exports[name];
  const done = (detail) => {
    if (failures.length) {
      const err = new Error(failures.map((f, i) => (i + 1) + ") " + f).join(" | "));
      err.failures = failures.slice();
      throw err;
    }
    return detail;
  };
  return { check, checkEqual, fixture, exported, done, failures };
}

// Captured when this module is evaluated: in the contract child that is before the candidate is imported, so a candidate
// that replaces one of these afterwards does not change what the probe reports.
const PROBE_STRINGIFY = JSON.stringify;
const PROBE_TEXT = String;
const probeText = (e) => {
  try { return PROBE_TEXT((e && e.message) || e).slice(0, 2000); } catch { return "an exception whose message cannot be read"; }
};

async function importCandidate(repoDir, file) {
  const abs = resolve(repoDir, file);
  if (!existsSync(abs)) throw new Error("candidate file missing: " + file);
  const priorArgv = Array.isArray(process.argv) ? process.argv.slice() : [];
  try {
    process.argv = [priorArgv[0] || process.execPath, "__omega_source_contract_candidate__"];
    return await import(pathToFileURL(abs).href + "?sourceContract=" + Date.now() + "-" + Math.random().toString(16).slice(2));
  } finally {
    process.argv = priorArgv;
  }
}

export function registeredSourceContractFiles() {
  return Object.keys(CONTRACTS).sort();
}

export function sourceContractHintsForFile(file) {
  const key = cleanText(file, 300);
  return (CONTRACT_HINTS[key] || []).slice();
}

/**
 * The probe step, IN THIS PROCESS: imports the candidate module `file` from `repoDir`, reads the named exports and makes the
 * named calls (plain JSON arguments), and reports only plain JSON text:
 *   { importError } | { exports: { name: { type, json? } }, calls: [{ label, threw } | { label, json }] }
 * (json is an export's primitive value or a call's result, as JSON text; null when the result has no JSON form). It judges
 * nothing. Only the isolated child (source-contract-child.mjs) calls it in the gate's flow.
 */
export async function probeSourceContractInThisProcess({ repoDir, file, exports = [], calls = [] } = {}) {
  let mod;
  try {
    mod = await importCandidate(resolve(repoDir || "."), file);
  } catch (e) {
    return { importError: probeText(e) };
  }
  const reportedExports = {};
  for (const name of exports) {
    let value;
    try { value = mod[name]; } catch { reportedExports[name] = { type: "unreadable" }; continue; }   // e.g. a binding not yet initialized
    const type = value === null ? "null" : typeof value;
    reportedExports[name] = type === "null" || type === "string" || type === "number" || type === "boolean" ? { type, json: PROBE_STRINGIFY(value) } : { type };
  }
  const reportedCalls = [];
  for (const call of calls) {
    let fn;
    try { fn = mod[call.fn]; } catch (e) { reportedCalls.push({ label: call.label, threw: probeText(e) }); continue; }
    if (typeof fn !== "function") {
      reportedCalls.push({ label: call.label, threw: "mod." + call.fn + " is not a function" });   // V8's text for the old direct call
      continue;
    }
    let raw;
    try {
      raw = fn(...call.args);
    } catch (e) {
      reportedCalls.push({ label: call.label, threw: probeText(e) });
      continue;
    }
    let json;
    try {
      json = PROBE_STRINGIFY(raw);
    } catch (e) {
      reportedCalls.push({ label: call.label, threw: "its result has no plain JSON form: " + probeText(e) });
      continue;
    }
    reportedCalls.push({ label: call.label, json: json === undefined ? null : json });
  }
  return { exports: reportedExports, calls: reportedCalls };
}

// The judge step: every clause of `contract`, in THIS process, on the probe's plain values. Returns the check rows.
function judgeSourceContract(contract, file, observed) {
  const name = contract.name;
  const c = makeClauseCollector(observed);
  try {
    const detail = contract.judge(c);
    return [{ file, ok: true, kind: "source-contract", name, detail }];
  } catch (e) {
    // Multi-clause failures land as ONE check per violated clause so the
    // proposer can repair the complete set in a single retry.
    const failures = Array.isArray(e && e.failures) ? e.failures : null;
    if (failures && failures.length) return failures.map((failure) => ({ file, ok: false, kind: "source-contract", name, reason: String(failure).slice(0, 1500) }));
    return [{ file, ok: false, kind: "source-contract", name, reason: String(e && e.message || e).slice(0, 3000) }];
  }
}

// The probe's report as plain values: { importError } | { exports: { name: value }, calls: { label: { value } | { threw } } },
// or null when it is not the report of exactly this contract's probe.
function observedFromReport(contract, report) {
  if (!report || typeof report !== "object") return null;
  if (typeof report.importError === "string") return { importError: report.importError };
  const { exports: names, calls: wanted } = contract.probe;
  if (!report.exports || typeof report.exports !== "object" || Array.isArray(report.exports) || !Array.isArray(report.calls)) return null;
  if (Object.keys(report.exports).length !== names.length || report.calls.length !== wanted.length) return null;
  const parse = (json) => (json === null ? undefined : JSON.parse(json));
  try {
    const exportsSeen = {};
    for (const exportName of names) {
      const entry = report.exports[exportName];
      if (!entry || typeof entry.type !== "string" || (entry.json !== undefined && typeof entry.json !== "string")) return null;
      exportsSeen[exportName] = entry.json === undefined ? undefined : parse(entry.json);
    }
    const callsSeen = {};
    for (let i = 0; i < wanted.length; i += 1) {
      const entry = report.calls[i];
      if (!entry || entry.label !== wanted[i].label) return null;
      if (typeof entry.threw === "string" && entry.json === undefined) callsSeen[entry.label] = { threw: entry.threw };
      else if (entry.threw === undefined && (entry.json === null || typeof entry.json === "string")) callsSeen[entry.label] = { value: parse(entry.json) };
      else return null;
    }
    return { exports: exportsSeen, calls: callsSeen };
  } catch {
    return null;
  }
}

/**
 * Runs contract `index` of `file` against the module in `repoDir` IN THIS PROCESS: the probe imports the candidate here and
 * the judge runs here too, so built-ins the candidate replaces apply to the clauses. Never called by the gate (it uses
 * runSourceContractChecks); kept to show that difference. Returns { name, rows: [{ file, ok, kind, name, detail | reason }] }.
 */
export async function evaluateSourceContractInThisProcess(repoDir, file, index) {
  const contract = (CONTRACTS[file] || [])[index];
  const name = (contract && contract.name) || "sourceContract";
  if (!contract) return { name, rows: [{ file, ok: false, kind: "source-contract", name, reason: "no contract #" + index + " for " + file }] };
  const report = await probeSourceContractInThisProcess({ repoDir, file, exports: contract.probe.exports, calls: contract.probe.calls });
  const observed = observedFromReport(contract, report);
  if (!observed || observed.importError !== undefined) return { name, rows: [{ file, ok: false, kind: "source-contract", name, reason: observed ? observed.importError.slice(0, 3000) : "malformed probe report" }] };
  return { name, rows: judgeSourceContract(contract, file, observed) };
}

// One contract: its probe in its own child, its clauses here. The probe's values come only from the child's one
// nonce-bearing line on fd 3 (see ISOLATION above); the judge then runs in this process on those values.
function runContractInChild({ repoDir, file, index, contract, timeoutMs }) {
  const name = contract.name;
  const failClosed = (why) => [{ file, ok: false, kind: "source-contract", name, reason: "contract check failed closed: " + why }];
  const nonce = randomBytes(16).toString("hex");
  const res = spawnSync(process.execPath, [CONTRACT_CHILD], {
    input: JSON.stringify({ nonce, repoDir, file, index, exports: contract.probe.exports, calls: contract.probe.calls }),
    stdio: ["pipe", "ignore", "pipe", "pipe"],
    env: { ...process.env, OMEGA_ALLOW_INTRINSIC_MUTATION: "" },
    cwd: dirname(CONTRACT_CHILD), encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 << 20,
  });
  const stderrTail = cleanText(res.stderr, 4000).slice(-600);
  if (res.error) return failClosed(res.error.code === "ETIMEDOUT" ? "the child timed out after " + timeoutMs + " ms" : "the child did not finish: " + cleanText(res.error.message, 300));
  const lines = String((res.output && res.output[3]) || "").split("\n").filter(Boolean);
  if (lines.length !== 1) return failClosed((lines.length ? lines.length + " lines" : "no result") + " on the child's result channel (exit " + (res.signal || res.status) + ")" + (stderrTail ? ": " + stderrTail : ""));
  if (res.status !== 0) return failClosed("the child exited " + (res.signal || res.status) + " after its result" + (stderrTail ? ": " + stderrTail : ""));
  let message = null;
  try { message = JSON.parse(lines[0]); } catch {}
  if (!message || message.protocol !== CONTRACT_CHILD_PROTOCOL || message.nonce !== nonce || message.file !== file || message.index !== index) {
    return failClosed("malformed result (protocol, nonce, file or index)");
  }
  if (typeof message.childError === "string") return failClosed("the child: " + cleanText(message.childError, 300));
  const observed = observedFromReport(contract, message);
  if (!observed) return failClosed("malformed result (the probe's exports or calls)");
  if (observed.importError !== undefined) return [{ file, ok: false, kind: "source-contract", name, reason: observed.importError.slice(0, 3000) }];
  return judgeSourceContract(contract, file, observed);
}

export async function runSourceContractChecks({ repoDir, files = [], timeoutMs = SOURCE_CONTRACT_CHILD_TIMEOUT_MS } = {}) {
  const root = resolve(repoDir || ".");
  const requested = new Set((Array.isArray(files) ? files : []).map((file) => cleanText(file, 300)).filter(Boolean));
  const selected = registeredSourceContractFiles().filter((file) => requested.size === 0 || requested.has(file));
  const checks = [];
  for (const file of selected) {
    (CONTRACTS[file] || []).forEach((contract, index) => {
      checks.push(...runContractInChild({ repoDir: root, file, index, contract, timeoutMs }));
    });
  }
  return { protocol: SOURCE_CONTRACT_REGISTRY_PROTOCOL, ok: checks.every((check) => check.ok === true), checks };
}

function optionValue(name) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : "";
}

export async function runSourceContractRegistrySelftest() {
  const repoDir = resolve(fileURLToPath(import.meta.url), "../../..");
  const result = await runSourceContractChecks({ repoDir, files: registeredSourceContractFiles() });
  if (!result.ok) {
    for (const check of result.checks.filter((c) => !c.ok)) console.error("[source-contract-registry] FAIL " + check.file + " " + check.name + ": " + check.reason);
  }

  // Multi-failure reporting: a candidate violating several clauses must surface
  // ALL of them in one gate run (one check row per clause), not just the first.
  let multiOk = false;
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const badRoot = mkdtempSync(resolve(tmpdir(), "source-contract-selftest-"));
  try {
    const badFile = "rsi/components/society-improvement-organ.mjs";
    mkdirSync(resolve(badRoot, "rsi/components"), { recursive: true });
    writeFileSync(resolve(badRoot, badFile), [
      "export const SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL = \"omega-society-improvement-organ/v1-wrong\";",
      "export function classifySocietyImprovementIssue() { return { protocol: null, targetOrgans: \"not-an-array\", actions: [], needsSourcePatch: false }; }",
      "export function buildSocietyImprovementFeedbackRecord() { return { protocol: \"wrong\", action: \"\" }; }",
      "export function planSocietyImprovementWork() { return { issues: [], records: [], goals: [], governance: [], summary: {} }; }",
      "",
    ].join("\n"), "utf8");
    const bad = await runSourceContractChecks({ repoDir: badRoot, files: [badFile] });
    const failing = bad.checks.filter((c) => !c.ok);
    multiOk = bad.ok === false && failing.length >= 5;
    if (!multiOk) console.error("[source-contract-registry] FAIL multi-failure reporting: expected >=5 failing clause checks, got " + failing.length);
  } catch (e) {
    console.error("[source-contract-registry] FAIL multi-failure fixture: " + String(e && e.message || e));
  } finally {
    rmSync(badRoot, { recursive: true, force: true });
  }

  const pass = result.checks.filter((c) => c.ok).length + (multiOk ? 1 : 0);
  const fail = result.checks.filter((c) => !c.ok).length + (multiOk ? 0 : 1);
  console.log("[source-contract-registry-selftest] " + pass + " pass / " + fail + " fail");
  return result.ok && multiOk;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--selftest")) {
    process.exitCode = (await runSourceContractRegistrySelftest()) ? 0 : 1;
  } else if (process.argv.includes("--check-repo")) {
    // P-POLL ruling 51: the source-promotion gate (rsi-git-matrix validateTouchedSourceContracts) imports the
    // candidate's model-written modules into this process, so it freezes the built-in prototypes before the first one
    // loads. Unfrozen, a candidate that broke every clause and made Array.prototype.push a no-op printed ok: true.
    // This does not freeze JSON, console or the constructors, so a hostile candidate can still replace JSON.stringify
    // or console.log here: the gate's integrity against one needs process isolation, which this does not provide.
    // The --selftest branch loads only this checkout's own modules and is not hardened.
    await hardenRsiEntryPoint({ entry: "source-contract-registry" });
    const repoDir = optionValue("--check-repo") || ".";
    const filesJson = optionValue("--files-json") || "[]";
    let files = [];
    try { files = JSON.parse(filesJson); } catch { files = []; }
    const result = await runSourceContractChecks({ repoDir, files });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  }
}
