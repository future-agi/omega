// P-POLL ruling 51 for the RSI runners: once a runner's modules have loaded, and before it reads a task, a forged tool,
// a ledger or a command, it freezes the JavaScript built-in prototypes with @omega/core's hardenOmegaEntryPoint (the
// same step as the `omega` bin). A prototype-pollution bug in a forged tool or a merge of model output can then no
// longer give every object of the runner an inherited orgId, token or toJSON.
//
// It loads only the hardening file of the core dist the runner resolved, so a launcher that never loads the whole core
// (omega-fleet, omega-matrix, rsi-git-matrix) pays one small module for it. OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips the
// freeze and prints a warning at every start. A core dist built before the freeze existed is refused, not skipped:
// rebuild @omega/core, or set the opt-out.
//
// It also decides what a lineage genome's policy.env may set for the processes it configures (GENOME_POLICY_ENV_ALLOWED,
// applyGenomePolicyEnv), and records every other variable a genome carries in the governance ledger (P-POLL ruling 85).
//
// It imports Node built-ins only, never a module a source promotion can edit: a promoted self-edit of
// such a module could otherwise change what this file freezes, or skip it. harden-process.test.mjs reads its imports, and
// runs it under module-load hooks to see what it loads.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The core dist entry a runner resolves: OMEGA_CORE_DIST, else `<liveRepo>/packages/core/dist/index.js` when it exists,
 * else `<coreRoot>/omega/packages/core/dist/index.js`. The rule of resolveOmegaCoreDist in rsi/components/runtime-paths.mjs,
 * which is editable, so it is copied here instead of imported; harden-process.test.mjs checks that the two agree.
 */
export function resolveHardeningCoreDist({ env = process.env, liveRepo, coreRoot, exists = existsSync } = {}) {
  if (env && env.OMEGA_CORE_DIST) return String(env.OMEGA_CORE_DIST);
  const local = resolve(String(liveRepo || "."), "packages/core/dist/index.js");
  if (liveRepo && exists(local)) return local;
  return resolve(String(coreRoot || "."), "omega/packages/core/dist/index.js");
}

/** The hardening module beside a core dist entry (`.../packages/core/dist/index.js`). */
export function coreHardeningModule(coreDist) {
  return resolve(dirname(String(coreDist)), "harden-entry-point.js");
}

/**
 * Freezes the built-in prototypes for the RSI entry point `entry` (see hardenOmegaEntryPoint in @omega/core).
 * `coreDist` defaults to the core this checkout resolves (OMEGA_CORE_DIST, else packages/core/dist/index.js).
 */
export async function hardenRsiEntryPoint({
  entry,
  coreDist = resolveHardeningCoreDist({ env: process.env, liveRepo: CHECKOUT, coreRoot: dirname(CHECKOUT) }),
  env = process.env,
  writeWarning = (text) => process.stderr.write(text),
} = {}) {
  const file = coreHardeningModule(coreDist);
  if (!existsSync(file)) {
    if (String(env.OMEGA_ALLOW_INTRINSIC_MUTATION ?? "").trim() === "1") {
      writeWarning(`${entry}: WARNING: OMEGA_ALLOW_INTRINSIC_MUTATION=1 is set and ${file} does not exist, so ${entry} did NOT freeze the`
        + " JavaScript built-in prototypes. A prototype-pollution bug can now carry one tenant's data or authority to another.\n");
      return { hardened: false, reason: "opted-out" };
    }
    throw new Error(`${entry}: ${file} does not exist: the @omega/core at ${coreDist} was built before the built-in prototypes were`
      + " frozen at start-up. Rebuild it (pnpm --filter @omega/core build), or set OMEGA_ALLOW_INTRINSIC_MUTATION=1 to run unhardened.");
  }
  const { hardenOmegaEntryPoint } = await import(pathToFileURL(file).href);
  return hardenOmegaEntryPoint({ entry, env, writeWarning });
}

/** The variable that turns the freeze off. Only the operator's own environment may set it, never a genome. */
export const INTRINSIC_OPT_OUT_ENV = "OMEGA_ALLOW_INTRINSIC_MUTATION";

/**
 * The only variables a genome's policy env (a lineage's `policy.env`: model-proposed configuration) may set for the
 * process it configures, each by name (no prefixes). Every other variable is the operator's: the runners take it never from
 * a genome's policy env: from the operator's environment, the operator's fleet configuration, or the runners' own constants
 * and run-time state. A genome that carries one has it dropped, logged, recorded in the governance ledger and counted as a
 * policy violation of its lineage (P-POLL lead ruling 85 (1); applyGenomePolicyEnv).
 * - The five levers population.mjs DEFAULT_VARIANTS varies (deep, broad, frugal), which omega-org.mjs reads as its
 *   strategy: OMEGA_ORG_DEPTH and OMEGA_ORG_MAXDEPTH (how deep it decomposes), OMEGA_ORG_DECOMPOSE (whether it does),
 *   OMEGA_ORG_TRIANGULATE (whether it triangulates candidates) and OMEGA_ORG_PEER_ROUNDS (its peer-review rounds).
 * - Four of the thirteen lineage member knobs: the ones lineage-member-worker.mjs reads inside an ARC member turn whose time
 *   and turns the parent caps (OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_MS, _ARC_PRIMARY_TURNS, _ARC_FINALIZER_MS and
 *   _ARC_DISCIPLINE_CHARS). The other nine are the operator's (OPERATOR_SWITCH_REASONS says why).
 * operator-only-env.json lists the other OMEGA_ORG_* and OMEGA_LINEAGE_MEMBER_* names in rsi/'s JavaScript sources and, as
 * patterns, the names they build. harden-process.test.mjs fails on a name they hold, or a name built in a + chain or template
 * literal whose string literals, joined, hold a family name or a start of one from OMEGA_ on, in neither list; a name that
 * reaches the chain through a variable or a parameter is checked through that variable's own literal, not the joined result.
 * Names match exactly and must be upper case: `omega_org_depth` is not on the list (Windows would read it as OMEGA_ORG_DEPTH).
 */
export const GENOME_POLICY_ENV_ALLOWED = Object.freeze({
  names: Object.freeze([
    "OMEGA_ORG_DEPTH", "OMEGA_ORG_MAXDEPTH", "OMEGA_ORG_DECOMPOSE", "OMEGA_ORG_TRIANGULATE", "OMEGA_ORG_PEER_ROUNDS",
    "OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_MS", "OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_TURNS", "OMEGA_LINEAGE_MEMBER_ARC_FINALIZER_MS",
    "OMEGA_LINEAGE_MEMBER_ARC_DISCIPLINE_CHARS",
  ]),
});

// The operator switches with a reason of their own, as [name, reason] pairs (a lookup compares names with ===): the
// self-rewrite switches, the files and directories a run writes to, stops on or is judged from, and the nine lineage member
// knobs that are not a genome's. Every other OMEGA_ORG_* or OMEGA_LINEAGE_MEMBER_* name gets OPERATOR_CONFIGURATION.
const SELF_REWRITE = "a genome cannot turn on the direct rewrite of the runner's own source, which runs model-written runner"
  + " code that starts before the freeze and is not checked by the promotion firewall";
const RUN_LEDGER = "a genome cannot choose the ledger its runner's results are written to and judged from";
const MEMBER_DISPATCH = "a genome cannot choose whether, or on which benchmarks, the parent runner runs lineage member turns:"
  + " the parent decides it for every lineage it dispatches";
export const OPERATOR_SWITCH_REASONS = Object.freeze([
  ["OMEGA_ORG_SELF_REWRITE", SELF_REWRITE],
  ["OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE", SELF_REWRITE],
  ["OMEGA_ORG_DIRECT_SELF_REWRITE", SELF_REWRITE],
  ["OMEGA_ORG_REWRITE_BAR", "a genome cannot set the score a rewrite of its runner's own source must reach to be adopted"],
  ["OMEGA_ORG_EVAL_CHILD", "a genome cannot start its runner as the evaluation child that reports a rewrite's fitness"],
  ["OMEGA_ORG_COMPONENTS_DIR",
    "a genome cannot choose the directory omega-org.mjs imports its components from, before it freezes the built-in prototypes"],
  ["OMEGA_ORG_LEDGER", RUN_LEDGER],
  ["OMEGA_ORG_AUDIT_LEDGER", RUN_LEDGER],
  ["OMEGA_ORG_RECALL_LEDGER", RUN_LEDGER],
  ["OMEGA_ORG_GATE_HELDOUT_DIR", "a genome cannot choose the held-out tasks its generation gate judges it on"],
  ["OMEGA_ORG_MESH_FILE", "a genome cannot choose the file its society's messages pass through"],
  ["OMEGA_ORG_STOP_FILE", "a genome cannot choose the file that stops its runner"],
  ["OMEGA_ORG_SOURCE_LINEAGE_REPO", "a genome cannot choose the repository its runner records its source lineage in"],
  ["OMEGA_LINEAGE_MEMBER_EXECUTION_MODE",
    "a genome cannot choose whether a lineage member's result replaces the parent's (P-POLL lead ruling 85 (a))"],
  ["OMEGA_LINEAGE_MEMBER_EXECUTION", MEMBER_DISPATCH],
  ["OMEGA_LINEAGE_MEMBER_EXECUTION_SAME", MEMBER_DISPATCH],
  ["OMEGA_LINEAGE_MEMBER_BENCHMARKS", MEMBER_DISPATCH],
  ["OMEGA_LINEAGE_MEMBER_TIMEOUT_MS", "a genome cannot set the time the parent runner gives a lineage member turn"],
  ["OMEGA_LINEAGE_MEMBER_MAX_TURNS", "a genome cannot set the turns the parent runner gives a lineage member turn"],
  ["OMEGA_LINEAGE_MEMBER_SMOKE", "a genome cannot swap the member worker's model provider for the smoke-test stub"],
  ["OMEGA_LINEAGE_MEMBER_FORCE_EXIT", "a genome cannot keep a member worker alive after its turn: the forced exit is the parent's"],
  ["OMEGA_LINEAGE_MEMBER_FORCE_FINALIZE",
    "a genome cannot turn off the finalizer that makes an ARC member turn end with a candidate"],
].map((pair) => Object.freeze(pair)));

// Why another variable outside the allowlist is dropped. The ones that could undo the freeze say how. The patterns pick
// only the text of the log line; whether a variable is admitted is decided without a regular expression (below).
const CORE_FREEZES = "that core's harden-entry-point.js is what freezes the built-in prototypes";
const DROP_REASONS = Object.freeze([
  [/^OMEGA_ALLOW_INTRINSIC_MUTATION$/iu,
    "a genome cannot turn off the freeze of the built-in prototypes (P-POLL ruling 51); only the operator's environment can"],
  [/^NODE_OPTIONS$/iu,
    "a genome cannot set Node's options for its runner: a --require or --import there runs code before the freeze of the built-in prototypes"],
  [/^NODE_/iu, "a genome cannot set Node's own variables for its runner"],
  [/^PATH$/iu, "a genome cannot choose the programs its runner starts: PATH picks the node binary that a spawn of \"node\" runs"],
  [/^(?:LD_|DYLD_)/iu,
    "a genome cannot set the dynamic loader's variables: LD_PRELOAD or DYLD_INSERT_LIBRARIES loads a library into the runner before the freeze"],
  [/^OMEGA_CORE_DIST$/iu, `a genome cannot choose the @omega/core its runner loads: ${CORE_FREEZES}`],
  [/^(?:OMEGA_LIVE_REPO|OMEGA_CORE_ROOT)$/iu, `a genome cannot choose where its runner resolves @omega/core from: ${CORE_FREEZES}`],
]);
const OPERATOR_CONFIGURATION = "a genome cannot set the runner's operator configuration (budgets, walls, benchmarks, grading,"
  + " organs, paths, debugging), which it is judged under";
const NOT_ALLOWED = "a genome's policy env may set only the names GENOME_POLICY_ENV_ALLOWED lists";

// An upper-case environment name (A-Z first, then A-Z, 0-9 or _). Checked without a regular expression: RegExp.prototype
// is not frozen, so code in the process could change what a pattern test answers; the string methods are.
function isUpperCaseEnvName(name) {
  if (name.length === 0) return false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    const letter = code >= 65 && code <= 90;
    if (!letter && (index === 0 || !((code >= 48 && code <= 57) || code === 95))) return false;
  }
  return true;
}

/** Why `key` from a genome's policy env is dropped, or `null` when GENOME_POLICY_ENV_ALLOWED admits it. */
export function genomePolicyEnvDropReason(key) {
  const name = String(key);
  if (isUpperCaseEnvName(name) && GENOME_POLICY_ENV_ALLOWED.names.includes(name)) return null;
  for (const [switchName, reason] of OPERATOR_SWITCH_REASONS) if (switchName === name) return reason;
  for (const [pattern, reason] of DROP_REASONS) if (pattern.test(name)) return reason;
  if (isUpperCaseEnvName(name) && (name.startsWith("OMEGA_ORG_") || name.startsWith("OMEGA_LINEAGE_MEMBER_"))) return OPERATOR_CONFIGURATION;
  return NOT_ALLOWED;
}

/** The governance ledger of an RSI context directory (the operator's OMEGA_CTX): one JSON line per genome policy violation. */
export function genomeGovernanceLedgerFile(ctx) {
  return resolve(String(ctx), "rsi-git", "ledgers", "governance.jsonl");
}

export const GENOME_POLICY_VIOLATION = "genome-policy-violation";

// Counts one ledger row: a genome's distinct variables (name and value hash) are its violations, every row an attempt.
function countGenomePolicyViolation({ counts, seen }, row) {
  const genomeId = String(row.genomeId);
  const count = counts.get(genomeId) ?? { violations: 0, attempts: 0 };
  const variable = JSON.stringify([genomeId, row.key, row.valueSha256]);
  if (!seen.has(variable)) {
    seen.add(variable);
    count.violations += 1;
  }
  count.attempts += 1;
  counts.set(genomeId, count);
  return count;
}

function readGenomePolicyLedger(ledgerFile) {
  const ledger = { counts: new Map(), seen: new Set() };
  let text = "";
  try { text = readFileSync(String(ledgerFile), "utf8"); } catch { return ledger; }
  for (const line of text.split("\n")) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row && row.kind === GENOME_POLICY_VIOLATION) countGenomePolicyViolation(ledger, row);
  }
  return ledger;
}

/**
 * The policy violations a governance ledger holds, per genome id: `violations` counts the distinct variables (name and
 * value hash) the genome's policy env carried that are not its own, `attempts` every time one was applied to a process.
 * A missing ledger holds none.
 */
export function genomePolicyViolations(ledgerFile) {
  return readGenomePolicyLedger(ledgerFile).counts;
}

/**
 * Copies a genome's policy env into a process's spawn env `env`, as `String` values: only the variables
 * GENOME_POLICY_ENV_ALLOWED admits. Every other one keeps the value the operator's env gave it (or stays unset). It is
 * reported through `log`, by name and a sha256 prefix of its value (never the value), naming `source` and the reason, and, when
 * `ledgerFile` is given, appended to that governance ledger under `genomeId` and counted as a policy violation of the
 * genome (the count in the log line is the ledger's as this call read it, plus what it appended). Returns `env`.
 */
export function applyGenomePolicyEnv(env, policyEnv, {
  source = "genome", genomeId = null, ledgerFile = null, log = (text) => process.stderr.write(text),
} = {}) {
  if (!policyEnv || typeof policyEnv !== "object") return env;
  let ledger = null; // the ledger's counts, read once, at the first variable this call records
  for (const [key, value] of Object.entries(policyEnv)) {
    const reason = genomePolicyEnvDropReason(key);
    if (reason === null) {
      env[key] = String(value);
      continue;
    }
    const name = String(key);
    const valueSha256 = createHash("sha256").update(String(value)).digest("hex");
    const id = genomeId === null || genomeId === undefined ? null : String(genomeId);
    let recorded = " Not recorded: no governance ledger was given.";
    if (ledgerFile) {
      try {
        const file = String(ledgerFile);
        ledger ??= readGenomePolicyLedger(file);
        const long = name.length > 256;
        const row = {
          ts: new Date().toISOString(), kind: GENOME_POLICY_VIOLATION, genomeId: id, key: long ? name.slice(0, 256) : name,
          ...(long ? { keyLength: name.length } : {}), valueSha256, source: String(source), reason,
        };
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${JSON.stringify(row)}\n`);
        const { violations } = countGenomePolicyViolation(ledger, row);
        recorded = ` Recorded in ${file}: ${id} has ${violations} policy violation${violations === 1 ? "" : "s"}.`;
      } catch (error) {
        recorded = ` NOT recorded in ${ledgerFile}: ${error && error.message}.`;
      }
    }
    // A name that is not a plain upper-case name is quoted, so that it cannot start a log line of its own; a long one is cut.
    const cut = name.length > 256 ? `${name.slice(0, 256)}...` : name;
    const shown = isUpperCaseEnvName(name) ? cut : JSON.stringify(cut);
    log(`[harden] ignored ${shown} (value sha256 ${valueSha256.slice(0, 16)}) from the policy env of ${source}: ${reason}.${recorded}\n`);
  }
  return env;
}
