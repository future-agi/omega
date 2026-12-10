// policy-governance - what the RSI loop does with the governance ledger (C3b round 2, lead ruling 89 (a) and (c)).
//
// THE LEDGER. <OMEGA_CTX>/rsi-git/ledgers/governance.jsonl, beside the matrix's promotion-decisions.jsonl. P-POLL B1
// (rsi/runtime/harden-process.mjs applyGenomePolicyEnv, B1 r4) appends one row each time a genome's policy env carries a
// variable the genome may not set: { ts, kind: "genome-policy-violation", genomeId, key, [keyLength], valueSha256, source,
// reason }, never the value. This module reads that format; it does not import B1, so it works before and after the B1
// merge. It counts as B1's genomePolicyViolations does: a genome's violations are its distinct (key, value hash) pairs,
// its attempts every row.
//
// RULING 89 (a). A genome with a policy violation is never promoted and never picked as a parent:
//   - genomePolicyRefusal(genomeId, violations): the named reason, or null;
//   - excludeViolatingGenomes(agents, violations): the population without them, and what was left out;
//   - flagViolatingLineages(ledgerFile, refused, { stage }): one "genome-lineage-flagged" row per refused genome and call.
//     B1's reader counts only its own kind, so a flag is not counted as a violation.
// The promote gate (rsi/runtime/rsi-git-matrix.mjs promoteSourceCandidate: the challenger genome, the population it carries
// and reseeds), the evolution cycle, restage and recombination use them.
//
// ROUND 3 (lead rulings on the round-2 open questions).
//   - "Uncleared". A violation counts until an operator clears it, and only an operator can: a "genome-lineage-cleared" row
//     { ts, kind, genomeId, operator (who), reason (why), clears: [the governanceRowId of each violation row it clears],
//     keyId, signature } signed with an Ed25519 key whose public half is in OMEGA_GOVERNANCE_OPERATOR_KEYS of the reading
//     process's environment (the operator's: the fleet, the controller, the promote CLI). A row without a valid signature
//     by such a key clears nothing and is listed as ignored; a clear lists rows, so a violation written after it counts
//     again. Only the operator's commands (policy-governance-operator.mjs, with the operator's private key) sign one.
//   - The fleet binds no genome with an uncleared violation (rsi-git-matrix.mjs matchAgentSlot and the active-matrix
//     resolvers; refuseViolatingBindings flags each refusal, stage "fleet-bind").
//   - A source proposal records its proposing genome; every promote path refuses a change from a genome with one.
//   - recordOperatorOverride: each operator override of the fitness canary's profile or benchmark, as a ledger row.
//
// RULING 89 (c). OMEGA_ORG_SELF_REWRITE comes from the environment only. scale.json is the operator's fleet configuration,
// which matrix commands write; dropScaleOperatorSwitches(raw, ...) removes the keys it may not carry (selfRewrite) before
// the fleet uses it and records each read as an "operator-switch-violation" row here; selfRewriteFromEnvironment(env) is
// the value the fleet gives its runners. `omega-matrix --self-rewrite` sets the variable in the processes it launches.
//
// This file is hard-denied (rsi/components/source-path-firewall.mjs): a self-edit cannot change what a violation does.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { proposalProvenanceRefusal } from "./proposer-provenance-store.mjs";

export const POLICY_GOVERNANCE_PROTOCOL = "omega-policy-governance/v0";
export const GENOME_POLICY_VIOLATION = "genome-policy-violation"; // the row kind B1 r4 writes
export const GENOME_LINEAGE_FLAGGED = "genome-lineage-flagged";
export const OPERATOR_SWITCH_VIOLATION = "operator-switch-violation";
export const GENOME_LINEAGE_CLEARED = "genome-lineage-cleared";
export const OPERATOR_OVERRIDE = "operator-override";
export const OPERATOR_KEYS_ENV = "OMEGA_GOVERNANCE_OPERATOR_KEYS"; // base64 SPKI DER Ed25519 public keys, comma- or space-separated

/** The governance ledger of an RSI context directory (the operator's OMEGA_CTX). The same path B1 writes. */
export function governanceLedgerFile(ctx) {
  return resolve(String(ctx), "rsi-git", "ledgers", "governance.jsonl");
}

const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");

/** The id of a governance-ledger row: the sha256 of its line, as written (what a clear row lists). */
export function governanceRowId(line) {
  return sha256Hex(String(line).replace(/\r?\n$/, ""));
}

function ledgerEntries(ledgerFile) {
  let text = "";
  try { text = readFileSync(String(ledgerFile), "utf8"); } catch { return []; }
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { const row = JSON.parse(line); if (row && typeof row === "object" && !Array.isArray(row)) entries.push({ id: governanceRowId(line), row }); } catch {}
  }
  return entries;
}

/** The operator public keys a process trusts (OMEGA_GOVERNANCE_OPERATOR_KEYS of `env`): Map keyId -> KeyObject. */
export function operatorPublicKeys(env = process.env) {
  const keys = new Map();
  for (const text of String((env && env[OPERATOR_KEYS_ENV]) || "").split(/[\s,]+/).filter(Boolean)) {
    try {
      const der = Buffer.from(text, "base64");
      const key = createPublicKey({ key: der, format: "der", type: "spki" });
      if (key.asymmetricKeyType === "ed25519") keys.set(operatorKeyId(key), key);
    } catch {}
  }
  return keys;
}

/** The id of an operator key: the first 16 hex of the sha256 of its public half (SPKI DER). */
export function operatorKeyId(key) {
  const pub = key && key.type === "private" ? createPublicKey(key) : key;
  return sha256Hex(pub.export({ type: "spki", format: "der" })).slice(0, 16);
}

// The bytes an operator signs: every field of a clear row but the signature, in a fixed order.
function clearPayload(row) {
  return Buffer.from(JSON.stringify([POLICY_GOVERNANCE_PROTOCOL, GENOME_LINEAGE_CLEARED, row.ts, row.genomeId, row.operator, row.reason, row.clears, row.keyId]));
}

/** Whether a "genome-lineage-cleared" row is signed by one of `keys` (operatorPublicKeys): { ok, reason }. */
export function verifyLineageClear(row, keys = operatorPublicKeys()) {
  if (!row || row.kind !== GENOME_LINEAGE_CLEARED) return { ok: false, reason: "not a clear row" };
  if (typeof row.genomeId !== "string" || !row.genomeId) return { ok: false, reason: "names no genome" };
  if (typeof row.operator !== "string" || !row.operator.trim()) return { ok: false, reason: "names no operator" };
  if (typeof row.reason !== "string" || !row.reason.trim()) return { ok: false, reason: "gives no reason" };
  if (!Array.isArray(row.clears) || !row.clears.length || !row.clears.every((id) => /^[0-9a-f]{64}$/.test(String(id)))) return { ok: false, reason: "lists no violation row" };
  const key = keys instanceof Map ? keys.get(String(row.keyId)) : null;
  if (!key) return { ok: false, reason: "key " + String(row.keyId) + " is not an operator key of this process (" + OPERATOR_KEYS_ENV + ")" };
  let ok = false;
  try { ok = cryptoVerify(null, clearPayload(row), key, Buffer.from(String(row.signature || ""), "base64")); } catch {}
  return ok ? { ok: true, reason: "" } : { ok: false, reason: "the signature does not verify with operator key " + row.keyId };
}

/**
 * A signed "genome-lineage-cleared" row for `genomeId` (the operator's `clear` command writes it): who (`operator`), why
 * (`reason`), which violation rows (`clears`, governanceRowIds), signed with the operator's Ed25519 `privateKey`.
 */
export function signLineageClear({ genomeId, operator, reason, clears, privateKey, ts = new Date().toISOString() } = {}) {
  const key = privateKey && privateKey.type === "private" ? privateKey : createPrivateKey(privateKey);
  const row = { ts: String(ts), kind: GENOME_LINEAGE_CLEARED, genomeId: String(genomeId), operator: String(operator), reason: String(reason),
    clears: [...new Set((clears || []).map(String))], keyId: operatorKeyId(key) };
  return { ...row, signature: cryptoSign(null, clearPayload(row), key).toString("base64") };
}

/**
 * Per genome id, the UNCLEARED policy violations a governance ledger holds: { violations, attempts, keys, rows, cleared,
 * ignoredClears } (keys sorted, distinct; rows = the uncleared violation rows' ids; cleared = how many of its rows a
 * verified operator clear covers; ignoredClears = clear rows naming it that clear nothing, with why). Only genomes with an
 * uncleared violation or an ignored clear are listed, and only one with violations > 0 is refused. A clear covers the rows
 * it lists that come before it in the ledger and name its genome. A missing or unreadable ledger holds none; a line that
 * is not JSON, or another kind, is skipped. `env` gives the operator keys (OMEGA_GOVERNANCE_OPERATOR_KEYS).
 */
export function genomePolicyViolations(ledgerFile, { env = process.env } = {}) {
  const entries = ledgerEntries(ledgerFile);
  const keys = operatorPublicKeys(env);
  const before = new Map(); // violation row id -> its genome, for rows seen so far
  const cleared = new Set();
  const ignored = new Map();
  for (const { id, row } of entries) {
    if (row.kind === GENOME_POLICY_VIOLATION && row.genomeId != null) before.set(id, String(row.genomeId));
    if (row.kind !== GENOME_LINEAGE_CLEARED) continue;
    const check = verifyLineageClear(row, keys);
    const covered = check.ok ? row.clears.filter((v) => before.get(String(v)) === row.genomeId) : [];
    if (covered.length) for (const v of covered) cleared.add(String(v));
    else if (row.genomeId) {
      const list = ignored.get(String(row.genomeId)) || [];
      list.push({ id, reason: check.ok ? "it lists no earlier violation row of this genome" : check.reason });
      ignored.set(String(row.genomeId), list);
    }
  }
  const counts = new Map();
  const seen = new Set();
  const blank = () => ({ violations: 0, attempts: 0, keys: [], rows: [], cleared: 0, ignoredClears: [] });
  for (const { id, row } of entries) {
    if (row.kind !== GENOME_POLICY_VIOLATION || row.genomeId == null) continue;
    const genomeId = String(row.genomeId);
    const count = counts.get(genomeId) || blank();
    counts.set(genomeId, count);
    if (cleared.has(id)) { count.cleared += 1; continue; }
    const variable = JSON.stringify([genomeId, row.key, row.valueSha256]);
    if (!seen.has(variable)) { seen.add(variable); count.violations += 1; }
    count.attempts += 1;
    count.rows.push(id);
    const key = String(row.key);
    if (!count.keys.includes(key)) { count.keys.push(key); count.keys.sort(); }
  }
  for (const [genomeId, list] of ignored) {
    const count = counts.get(genomeId) || blank();
    count.ignoredClears = list;
    counts.set(genomeId, count);
  }
  for (const [genomeId, count] of counts) if (!(count.violations > 0) && !count.ignoredClears.length) counts.delete(genomeId);
  return counts;
}

/** Why `genomeId` is never promoted or selected as a parent, or null when the ledger holds no violation of it. */
export function genomePolicyRefusal(genomeId, violations) {
  if (genomeId == null || !(violations instanceof Map)) return null;
  const id = String(genomeId);
  const count = violations.get(id);
  if (!count || !(count.violations > 0)) return null;
  return {
    genomeId: id, violations: count.violations, attempts: count.attempts, keys: count.keys.slice(), rows: (count.rows || []).slice(),
    reason: "genome " + id + " has " + count.violations + " policy violation" + (count.violations === 1 ? "" : "s")
      + " in the governance ledger (" + count.keys.join(", ") + "): a genome whose policy env carried a variable that is not"
      + " its own is never promoted or selected as a parent",
  };
}

/** The genomes of `agents` that may be selected, and the refusals of those left out (with each one's branch). */
export function excludeViolatingGenomes(agents, violations) {
  const kept = [];
  const excluded = [];
  for (const agent of Array.isArray(agents) ? agents : []) {
    const refusal = agent ? genomePolicyRefusal(agent.agentId, violations) : null;
    if (refusal) excluded.push({ ...refusal, branch: agent.branch || null });
    else kept.push(agent);
  }
  return { agents: kept, excluded };
}

/**
 * Appends one "genome-lineage-flagged" row per distinct genome of `refused` to the ledger (`context`, when given, is
 * recorded too: the team a binding was refused for, the proposal a promotion was refused for). Returns the rows written.
 */
export function flagViolatingLineages(ledgerFile, refused, { stage = "selection", context = null, now = () => new Date().toISOString() } = {}) {
  const rows = [];
  const done = new Set();
  for (const r of Array.isArray(refused) ? refused : []) {
    if (!r || !r.genomeId || done.has(r.genomeId)) continue;
    done.add(r.genomeId);
    rows.push({ ts: now(), kind: GENOME_LINEAGE_FLAGGED, genomeId: r.genomeId, branch: r.branch || null, stage: String(stage),
      ...(context ? { context } : {}), violations: r.violations, keys: r.keys, reason: r.reason });
  }
  if (rows.length) {
    try {
      mkdirSync(dirname(String(ledgerFile)), { recursive: true });
      appendFileSync(String(ledgerFile), rows.map((row) => JSON.stringify(row) + "\n").join(""));
    } catch {}
  }
  return rows;
}

/**
 * Round 3: the genome a source proposal comes from, read from the proposing runner's environment as the fleet set it:
 * { genomeId, source, processGenomeId (OMEGA_MATRIX_AGENT_ID), lineages (the agent ids of OMEGA_MATRIX_LINEAGE_ROSTER_JSON) }.
 * genomeId is the process's genome, or the roster's only lineage; null for a proposal from outside the fleet (an operator).
 */
export function proposingGenomeFromEnvironment(env = process.env) {
  const processGenomeId = env && typeof env.OMEGA_MATRIX_AGENT_ID === "string" && env.OMEGA_MATRIX_AGENT_ID.trim() ? env.OMEGA_MATRIX_AGENT_ID.trim() : null;
  let roster = [];
  try { roster = JSON.parse(String((env && env.OMEGA_MATRIX_LINEAGE_ROSTER_JSON) || "[]")); } catch {}
  const lineages = [...new Set((Array.isArray(roster) ? roster : []).map((l) => (l && l.agentId != null ? String(l.agentId) : "")).filter(Boolean))].sort();
  const genomeId = processGenomeId || (lineages.length === 1 ? lineages[0] : null);
  const source = processGenomeId ? "OMEGA_MATRIX_AGENT_ID of the proposing process" : genomeId ? "the proposing process's only lineage" : "none: the proposing process names no genome";
  return { genomeId, source, processGenomeId, lineages };
}

/**
 * Round 3: why a proposal is refused for the genome that wrote it, or null. Every genome its record names counts (its
 * genome, the proposing process's genome and each lineage of that process's roster): a process that hosts a genome with
 * an uncleared violation may have written the change. The two-argument compatibility API retains its missing-field
 * exemption. Production callers supply controller provenance, which refuses erased, changed or unrecorded attribution.
 */
export function proposalGenomeRefusal(proposal, violations, provenance) {
  if (provenance !== undefined) {
    const refusal = proposalProvenanceRefusal(proposal, provenance);
    if (refusal) return refusal;
  }
  const g = proposal && proposal.proposerGenome && typeof proposal.proposerGenome === "object" ? proposal.proposerGenome : null;
  if (!g) return null;
  const named = [[g.genomeId, "its proposing genome"], [g.processGenomeId, "the proposing process's genome"], ...(Array.isArray(g.lineages) ? g.lineages : []).map((id) => [id, "a lineage of the proposing process"])];
  for (const [id, role] of named) {
    const refusal = id ? genomePolicyRefusal(id, violations) : null;
    if (refusal) return { ...refusal, role, proposalId: proposal.proposalId || null, reason: "proposal " + String(proposal.proposalId || "?") + " comes from " + role + ": " + refusal.reason };
  }
  return null;
}

// The scale.json keys that would carry an operator switch, and why each is dropped.
export const SCALE_OPERATOR_SWITCHES = Object.freeze({
  selfRewrite: "scale.json cannot turn on the runner's self-rewrite: OMEGA_ORG_SELF_REWRITE comes from the environment only"
    + " (omega-matrix --self-rewrite sets it in the processes it launches)",
});

/**
 * scale.json as the fleet may use it: a copy of `raw` without the SCALE_OPERATOR_SWITCHES keys. Each key present is logged
 * through `log` (name and a sha256 prefix of its JSON value, never the value) and, with `ledgerFile`, recorded there as an
 * "operator-switch-violation" row { ts, kind, key, valueSha256, source: scaleFile, reason }. Returns { scale, dropped }.
 */
export function dropScaleOperatorSwitches(raw, { scaleFile = "scale.json", ledgerFile = null, log = (text) => process.stderr.write(text) } = {}) {
  const scale = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  const dropped = [];
  for (const [key, reason] of Object.entries(SCALE_OPERATOR_SWITCHES)) {
    if (!Object.prototype.hasOwnProperty.call(scale, key)) continue;
    let text;
    try { text = JSON.stringify(scale[key]); } catch { text = String(scale[key]); }
    const valueSha256 = createHash("sha256").update(String(text)).digest("hex");
    delete scale[key];
    const row = { ts: new Date().toISOString(), kind: OPERATOR_SWITCH_VIOLATION, key, valueSha256, source: String(scaleFile), reason };
    let recorded = " Not recorded: no governance ledger was given.";
    if (ledgerFile) {
      try {
        mkdirSync(dirname(String(ledgerFile)), { recursive: true });
        appendFileSync(String(ledgerFile), JSON.stringify(row) + "\n");
        recorded = " Recorded in " + ledgerFile + ".";
      } catch (e) {
        recorded = " NOT recorded in " + ledgerFile + ": " + String(e && e.message || e) + ".";
      }
    }
    try { log("[fleet] ignored " + key + " (value sha256 " + valueSha256.slice(0, 16) + ") in " + scaleFile + ": " + reason + "." + recorded + "\n"); } catch {}
    dropped.push(row);
  }
  return { scale, dropped };
}

/**
 * Records one operator override of a promote-gate decision a self-edit cannot make (the fitness canary's profile or its
 * benchmark, forced from the operator's environment) as an "operator-override" row { ts, kind, key, valueSha256, decision,
 * context } and logs it. Returns the row.
 */
export function recordOperatorOverride(ledgerFile, { key, value, decision, context = null, log = (text) => process.stderr.write(text) } = {}) {
  const row = { ts: new Date().toISOString(), kind: OPERATOR_OVERRIDE, key: String(key), valueSha256: sha256Hex(String(value)), decision: String(decision), ...(context ? { context } : {}) };
  let recorded = " Not recorded: no governance ledger was given.";
  if (ledgerFile) {
    try {
      mkdirSync(dirname(String(ledgerFile)), { recursive: true });
      appendFileSync(String(ledgerFile), JSON.stringify(row) + "\n");
      recorded = " Recorded in " + ledgerFile + ".";
    } catch (e) { recorded = " NOT recorded in " + ledgerFile + ": " + String(e && e.message || e) + "."; }
  }
  try { log("[governance] operator override " + row.key + " -> " + row.decision + "." + recorded + "\n"); } catch {}
  return row;
}

/** The OMEGA_ORG_SELF_REWRITE the fleet gives its runners: "1" only when the fleet's own environment says "1". */
export function selfRewriteFromEnvironment(env = process.env) {
  return env && env.OMEGA_ORG_SELF_REWRITE === "1" ? "1" : "0";
}

// THE OPERATOR'S SECRETS (C3b round 3 polish; the round-3 check's LOW 5). Only the operator's own commands read the
// passphrase of the operator's encrypted key (policy-governance-operator.mjs). The controller's fleet launch (omega-matrix.mjs
// fleetLaunchEnv) leaves it out. The controller, the fleet and the substrate drop it first, before any other module of theirs
// runs (policy-governance-secrets.mjs, the same list), and the fleet and the substrate drop it again before they start any
// child, so no runner, canary or selftest process gets it. The OS still shows a process's starting environment (see there).
export const OPERATOR_KEY_PASSPHRASE_ENV = "OMEGA_OPERATOR_KEY_PASSPHRASE";
export const OPERATOR_SECRET_ENV = Object.freeze([OPERATOR_KEY_PASSPHRASE_ENV]);

/** A copy of `env` without the OPERATOR_SECRET_ENV variables. */
export function withoutOperatorSecrets(env = process.env) {
  const out = { ...env };
  for (const key of OPERATOR_SECRET_ENV) delete out[key];
  return out;
}

/** Removes the OPERATOR_SECRET_ENV variables from `env` in place (a process's own environment); returns `env`. */
export function dropOperatorSecrets(env = process.env) {
  for (const key of OPERATOR_SECRET_ENV) delete env[key];
  return env;
}

function runSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[policy-governance-selftest] FAIL " + name); } };
  const v = new Map([["g1", { violations: 2, attempts: 3, keys: ["A", "B"] }]]);
  ok("a genome with violations is refused, named", /genome g1 has 2 policy violations .*\(A, B\)/.test(String(genomePolicyRefusal("g1", v) && genomePolicyRefusal("g1", v).reason)));
  ok("a clean genome is not refused", genomePolicyRefusal("g2", v) === null && genomePolicyRefusal(null, v) === null);
  const ex = excludeViolatingGenomes([{ agentId: "g1", branch: "b1" }, { agentId: "g2" }], v);
  ok("selection keeps only the clean genome", ex.agents.length === 1 && ex.agents[0].agentId === "g2" && ex.excluded[0].branch === "b1");
  const d = dropScaleOperatorSwitches({ selfRewrite: true, depth: 2 }, { log: () => {} });
  ok("scale.json selfRewrite is dropped, other keys kept", !("selfRewrite" in d.scale) && d.scale.depth === 2 && d.dropped.length === 1);
  ok("self-rewrite is on only for OMEGA_ORG_SELF_REWRITE=1", selfRewriteFromEnvironment({ OMEGA_ORG_SELF_REWRITE: "1" }) === "1" && selfRewriteFromEnvironment({ OMEGA_ORG_SELF_REWRITE: "true" }) === "0" && selfRewriteFromEnvironment({}) === "0");
  const secretEnv = { PATH: "/bin", [OPERATOR_KEY_PASSPHRASE_ENV]: "selftest" };
  ok("the operator's key passphrase is left out of a child's environment", !(OPERATOR_KEY_PASSPHRASE_ENV in withoutOperatorSecrets(secretEnv)) && withoutOperatorSecrets(secretEnv).PATH === "/bin" && secretEnv[OPERATOR_KEY_PASSPHRASE_ENV] === "selftest" && !(OPERATOR_KEY_PASSPHRASE_ENV in dropOperatorSecrets(secretEnv)));
  // Round 3: a clear counts only when an operator key signed it, and covers only the rows it lists.
  const dir = mkdtempSync(resolve(tmpdir(), "policy-governance-"));
  try {
    const ledger = resolve(dir, "governance.jsonl");
    const operator = generateKeyPairSync("ed25519");
    const stranger = generateKeyPairSync("ed25519");
    const env = { [OPERATOR_KEYS_ENV]: operator.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
    const violation = (ts) => JSON.stringify({ ts, kind: GENOME_POLICY_VIOLATION, genomeId: "g1", key: "A", valueSha256: "0".repeat(64), source: "selftest", reason: "selftest" });
    writeFileSync(ledger, violation("2026-01-01T00:00:00.000Z") + "\n");
    const first = genomePolicyViolations(ledger, { env }).get("g1");
    const forged = signLineageClear({ genomeId: "g1", operator: "op", reason: "selftest", clears: first.rows, privateKey: stranger.privateKey });
    appendFileSync(ledger, JSON.stringify(forged) + "\n");
    const afterForged = genomePolicyViolations(ledger, { env }).get("g1");
    ok("a clear signed by a key that is not an operator key clears nothing", afterForged.violations === 1 && afterForged.ignoredClears.length === 1 && /not an operator key/.test(afterForged.ignoredClears[0].reason));
    appendFileSync(ledger, JSON.stringify(signLineageClear({ genomeId: "g1", operator: "op", reason: "selftest", clears: first.rows, privateKey: operator.privateKey })) + "\n");
    const afterClear = genomePolicyViolations(ledger, { env });
    appendFileSync(ledger, violation("2026-01-02T00:00:00.000Z") + "\n");
    const again = genomePolicyViolations(ledger, { env }).get("g1");
    ok("an operator-signed clear clears the rows it lists; a later violation counts again", genomePolicyRefusal("g1", afterClear) === null && again.violations === 1 && again.cleared === 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log("[policy-governance-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

// THE OPERATOR'S COMMANDS (operator-keygen, violations, clear, apply-clear) are in policy-governance-operator.mjs and run
// through this file: `node rsi/components/policy-governance.mjs <command>` (C3b round 3; its polish, lead ruling 150 (c)).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--selftest")) process.exitCode = runSelftest() ? 0 : 1;
  else import("./policy-governance-operator.mjs").then(({ runOperatorCli }) => { process.exitCode = runOperatorCli(process.argv.slice(2)); });
}
