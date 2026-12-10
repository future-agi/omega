// policy-governance-operator - the operator's commands for the governance ledger (C3b round 3; its polish, lead ruling
// 150 (c)). Run as `node rsi/components/policy-governance.mjs <command>`, by the operator, never by the loop. This file is
// hard-denied (rsi/components/source-path-firewall.mjs), like policy-governance.mjs, whose rules it applies.
//
//   operator-keygen --out <private.pem>
//       makes an Ed25519 key and writes it encrypted (PKCS#8 PEM, aes-256-cbc) with the passphrase in
//       OMEGA_OPERATOR_KEY_PASSPHRASE (mode 0600, never over an existing file); prints the OMEGA_GOVERNANCE_OPERATOR_KEYS
//       value of its public half.
//   violations [--ledger <file> | --ctx <OMEGA_CTX>]
//       the uncleared violations per genome, with each row's id.
//   clear --genome <id> --operator <who> --reason <why> --key <private.pem> [--rows <id,...>] [--ledger <file> | --ctx <dir>]
//       signs a clear of the listed rows (default: every uncleared violation row of that genome), appends it to that ledger
//       and prints it. Run it on your own machine, against a copy of the fleet's ledger. The key must be encrypted (its
//       passphrase in OMEGA_OPERATOR_KEY_PASSPHRASE, set for this command only) and one of this process's
//       OMEGA_GOVERNANCE_OPERATOR_KEYS.
//   apply-clear --row <file> [--ledger <file> | --ctx <dir>]
//       on the fleet's host: appends the clear row `clear` printed (the last line of <file>) after checking that it
//       verifies with this process's OMEGA_GOVERNANCE_OPERATOR_KEYS and lists only uncleared violation rows of its genome
//       in this ledger. It needs no key.
//
// LEAD RULING 150 (c). Operator keys never live on a fleet or runner host. operator-keygen and clear refuse to run where
// one runs (operatorHostRefusal): when their environment carries a variable the fleet or the promote gate sets for a
// runner (RUNNER_ENV_MARKERS), or when an RSI context they would read or write (--ctx, OMEGA_CTX, the ledger's context, the
// key file's directory) holds a fleet's start record or pid list, or the promote gate's canary runs (RUN_HOST_FILES). clear
// also refuses a key that is not encrypted. A key file elsewhere on such a host, used from a shell that names none of those
// contexts and none of those variables, is not detected: keep the key on your own machine.
//
// What the signature covers: clear rows only. The governance ledger and the source-lineage ledger are plain files that any
// process of the fleet's OS user can write, a runner included: it can add or remove violation rows (unsigned, B1's format),
// or append a later copy of its own proposal without proposerGenome. Only an OS sandbox, or ledgers the runner cannot
// write, closes that.

import { generateKeyPairSync, createPrivateKey } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GENOME_LINEAGE_CLEARED, OPERATOR_KEYS_ENV, OPERATOR_KEY_PASSPHRASE_ENV, genomePolicyViolations, governanceLedgerFile,
  operatorKeyId, operatorPublicKeys, signLineageClear, verifyLineageClear,
} from "./policy-governance.mjs";

// The variables the fleet (omega-fleet.mjs) or the promote gate's canaries (rsi-git-matrix.mjs) set in a runner's
// environment: a process that carries one was started by a fleet or a gate.
export const RUNNER_ENV_MARKERS = Object.freeze([
  "OMEGA_MATRIX_ID", "OMEGA_MATRIX_SOURCE_COMMIT", "OMEGA_MATRIX_AGENT_ID", "OMEGA_MATRIX_RUNNER_SCRIPT",
  "OMEGA_FLEET_RUN_STARTED_AT", "OMEGA_GIT_CANARY",
]);
// What a fleet or the promote gate leaves in the RSI context it runs from (relative path, what it is).
export const RUN_HOST_FILES = Object.freeze([
  ["omega-fleet.run-start.json", "a fleet's start record"],
  ["omega-fleet.pids.json", "a fleet's runner pid list"],
  ["rsi-git/canary", "the promote gate's smoke canary runs"],
  ["rsi-git/fitness-canary", "the promote gate's fitness canary runs"],
]);

/** The RSI context a governance ledger belongs to: <ctx> for <ctx>/rsi-git/ledgers/<file>, else the ledger's directory. */
export function ledgerContext(ledgerFile) {
  const dir = dirname(resolve(String(ledgerFile)));
  return basename(dir) === "ledgers" && basename(dirname(dir)) === "rsi-git" ? dirname(dirname(dir)) : dir;
}

/** Why this process runs on a fleet or runner host, or null. `contexts`: the RSI contexts it would use. */
export function operatorHostRefusal({ env = process.env, contexts = [] } = {}) {
  const marker = RUNNER_ENV_MARKERS.find((key) => env && typeof env[key] === "string" && env[key] !== "");
  if (marker) return "its environment carries " + marker + ", which a fleet or the promote gate sets for a runner";
  for (const ctx of [...new Set(contexts.filter(Boolean).map((c) => resolve(String(c))))]) {
    for (const [rel, what] of RUN_HOST_FILES) if (existsSync(resolve(ctx, rel))) return ctx + " holds " + what + " (" + rel + ")";
  }
  return null;
}

/** The operator's private key in `file`: { key } or { error }. A key that is not encrypted is refused. */
export function readOperatorKey(file, env = process.env) {
  let bytes;
  try { bytes = readFileSync(String(file)); } catch (e) { return { error: "cannot read the key " + file + ": " + String((e && e.message) || e) }; }
  let plain = null;
  try { plain = createPrivateKey({ key: bytes }); } catch {}
  if (plain) return { error: "the key " + file + " is not encrypted: an operator key is kept encrypted with a passphrase (operator-keygen writes it so)" };
  const passphrase = env && env[OPERATOR_KEY_PASSPHRASE_ENV];
  if (!passphrase) return { error: "the key " + file + " is encrypted: set " + OPERATOR_KEY_PASSPHRASE_ENV + " for this command" };
  try { return { key: createPrivateKey({ key: bytes, passphrase }) }; } catch (e) {
    return { error: "cannot decrypt the key " + file + ": " + String((e && e.message) || e).split("\n")[0] };
  }
}

/** The operator's commands (see the header). Returns the exit code: 0, or 2 with the reason on stderr. */
export function runOperatorCli(argv, env = process.env) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; };
  const fail = (text) => { console.error("[policy-governance] " + text); return 2; };
  const command = argv[0];
  const ctxArg = arg("--ctx");
  const ledgerFile = arg("--ledger") || (ctxArg || env.OMEGA_CTX ? governanceLedgerFile(ctxArg || env.OMEGA_CTX) : null);
  const hostRefusal = (contexts) => {
    const why = operatorHostRefusal({ env, contexts: [ctxArg, env.OMEGA_CTX, ...contexts] });
    return why ? fail("refused on a fleet or runner host: " + why + ". Operator keys never live on a fleet or runner host: keep"
      + " the key on your own machine, run clear there against a copy of the fleet's ledger, and append the row it prints"
      + " on the fleet's host with apply-clear") : null;
  };
  if (command === "operator-keygen") {
    const out = arg("--out");
    if (!out) return fail("operator-keygen needs --out <private.pem>");
    const refused = hostRefusal([dirname(resolve(out))]);
    if (refused !== null) return refused;
    const passphrase = env[OPERATOR_KEY_PASSPHRASE_ENV];
    if (!passphrase) return fail("operator-keygen needs " + OPERATOR_KEY_PASSPHRASE_ENV + ": the key is written encrypted with it");
    const pair = generateKeyPairSync("ed25519");
    writeFileSync(out, pair.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase }), { mode: 0o600, flag: "wx" });
    console.log(OPERATOR_KEYS_ENV + "=" + pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") + "   # keyId " + operatorKeyId(pair.publicKey));
    return 0;
  }
  if (!ledgerFile) return fail("give --ledger <file> or --ctx <OMEGA_CTX> (or set OMEGA_CTX)");
  const counts = genomePolicyViolations(ledgerFile, { env });
  if (command === "violations") {
    console.log(JSON.stringify({ ledger: ledgerFile, genomes: Object.fromEntries(counts) }, null, 2));
    return 0;
  }
  const append = (row) => {
    mkdirSync(dirname(ledgerFile), { recursive: true });
    appendFileSync(ledgerFile, JSON.stringify(row) + "\n");
    console.log(JSON.stringify(row));
    return 0;
  };
  if (command === "apply-clear") {
    const rowFile = arg("--row");
    if (!rowFile) return fail("apply-clear needs --row <file> (the line clear printed)");
    let row = null;
    try { row = JSON.parse(readFileSync(rowFile, "utf8").trim().split("\n").pop()); } catch (e) { return fail("cannot read a clear row in " + rowFile + ": " + String((e && e.message) || e)); }
    if (!row || row.kind !== GENOME_LINEAGE_CLEARED) return fail(rowFile + " holds no " + GENOME_LINEAGE_CLEARED + " row");
    const check = verifyLineageClear(row, operatorPublicKeys(env));
    if (!check.ok) return fail("the clear row in " + rowFile + " would clear nothing here: " + check.reason);
    const open = (counts.get(row.genomeId) || { rows: [] }).rows;
    const unknown = row.clears.filter((id) => !open.includes(id));
    if (unknown.length) return fail("not an uncleared violation row of " + row.genomeId + " in " + ledgerFile + ": " + unknown.join(", "));
    return append(row);
  }
  if (command !== "clear") return fail("usage: policy-governance.mjs --selftest | operator-keygen | violations | clear | apply-clear (see policy-governance-operator.mjs)");
  const genomeId = arg("--genome"), operator = arg("--operator"), reason = arg("--reason"), keyFile = arg("--key");
  if (!genomeId || !operator || !reason || !keyFile) return fail("clear needs --genome, --operator, --reason and --key");
  const refused = hostRefusal([ledgerContext(ledgerFile), dirname(resolve(keyFile))]);
  if (refused !== null) return refused;
  const open = (counts.get(genomeId) || { rows: [] }).rows;
  const rows = arg("--rows") ? arg("--rows").split(",").map((x) => x.trim()).filter(Boolean) : open;
  if (!rows.length) return fail("genome " + genomeId + " has no uncleared violation row in " + ledgerFile);
  const unknown = rows.filter((id) => !open.includes(id));
  if (unknown.length) return fail("not an uncleared violation row of " + genomeId + ": " + unknown.join(", "));
  const read = readOperatorKey(keyFile, env);
  if (read.error) return fail(read.error);
  const privateKey = read.key;
  if (!operatorPublicKeys(env).has(operatorKeyId(privateKey))) return fail("key " + operatorKeyId(privateKey) + " is not one of this process's " + OPERATOR_KEYS_ENV + "; the fleet and the gate would ignore the clear");
  return append(signLineageClear({ genomeId, operator, reason, clears: rows, privateKey }));
}

function runSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[policy-governance-operator-selftest] FAIL " + name); } };
  const dir = mkdtempSync(resolve(tmpdir(), "policy-governance-operator-"));
  try {
    ok("a runner's environment is a runner host", /OMEGA_MATRIX_AGENT_ID/.test(String(operatorHostRefusal({ env: { OMEGA_MATRIX_AGENT_ID: "g1" } }))));
    mkdirSync(resolve(dir, "rsi-git/fitness-canary"), { recursive: true });
    ok("a context with canary runs is a runner host", /fitness canary runs/.test(String(operatorHostRefusal({ env: {}, contexts: [ledgerContext(resolve(dir, "rsi-git/ledgers/governance.jsonl"))] }))));
    ok("a plain directory is not", operatorHostRefusal({ env: {}, contexts: [resolve(dir, "rsi-git")] }) === null);
    const pair = generateKeyPairSync("ed25519");
    writeFileSync(resolve(dir, "plain.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem" }));
    writeFileSync(resolve(dir, "sealed.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "selftest" }));
    ok("a key that is not encrypted is refused", /is not encrypted/.test(String(readOperatorKey(resolve(dir, "plain.pem"), { [OPERATOR_KEY_PASSPHRASE_ENV]: "selftest" }).error)));
    const sealed = readOperatorKey(resolve(dir, "sealed.pem"), { [OPERATOR_KEY_PASSPHRASE_ENV]: "selftest" });
    ok("an encrypted key opens with its passphrase only", sealed.key && operatorKeyId(sealed.key) === operatorKeyId(pair.publicKey) && /set OMEGA_OPERATOR_KEY_PASSPHRASE/.test(String(readOperatorKey(resolve(dir, "sealed.pem"), {}).error)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log("[policy-governance-operator-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = process.argv.includes("--selftest") ? (runSelftest() ? 0 : 1) : runOperatorCli(process.argv.slice(2));
}
