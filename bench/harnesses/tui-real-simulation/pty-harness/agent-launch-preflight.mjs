/**
 * Can the agent binary under test START? One concern, asked before a shard spends slots on it.
 *
 * ── THE DEFECT THIS EXISTS TO PREVENT ───────────────────────────────────────────────────────────
 *
 * The campaign runs the compiled CLI out of a repository that other lanes are editing and
 * rebuilding. On 2026-07-28 one of them rebuilt `packages/core/dist` at 16:47:44 from a tree whose
 * barrel had lost `export * from "./memory-operational-lesson-sweep.js"`, while `packages/cli/dist`
 * — built 10:30 from a tree that still had it — went on importing `planOperationalLessonSweep`. The
 * two halves of the same product no longer linked, so EVERY spawn died in the ESM loader:
 *
 *     SyntaxError: The requested module '@omega/core' does not provide an export named
 *                  'planOperationalLessonSweep'
 *     Node.js v26.4.0
 *
 * MEASURED on the live corpus-10k campaign (`goal10k`): 23 consecutive attempts, exit code 1,
 * signal 0, child lifetime ~1.0 s each (spawn 00:36:59.182 → exit 00:37:00.208 on the first of
 * shard 4), every capture carrying that identical stack. First casualty 16:54:00 — the first task
 * launched after the 16:47:44 rebuild — and then the whole of shards 2, 3 and 4. Two and a half
 * hours of wall clock, 23 corpus slots offered and returned untouched, and NOT ONE of them reached
 * a model.
 *
 * Two things were wrong, and this module is the second one's fix:
 *
 *   1. THE REASON LIED BY OMISSION. All 23 were recorded `child-exited` — a label that describes
 *      the PTY, not the product. It is the same string a genuine mid-turn crash gets, so 23 attempts
 *      wearing it said nothing about a binary that never ran. See {@link classifyChildExit}: a child
 *      that dies before the prompt is submitted is not a failed turn, it is an absent one.
 *   2. NOBODY ASKED FIRST. A shard launched ten tasks, each with its own environment provisioning,
 *      docker lease and oracle, against a binary that could not have executed any of them. One
 *      cheap question — "does this thing load?" — answered once per shard, converts hours of
 *      unattributable garbage into one loud line. See {@link evaluateAgentLaunch}.
 *
 * ── WHY IT ONLY FAILS ON A PROVEN LOAD FAILURE ──────────────────────────────────────────────────
 *
 * This gate can stop a live campaign, so it must never stop one on a guess. A non-zero exit is NOT
 * evidence: a CLI that does not recognise the probe flag exits non-zero while being perfectly able
 * to run a task, and aborting the campaign over that would be a worse defect than the one being
 * fixed. `ok:false` is therefore claimed only for facts that mean the program never ran — the
 * loader's own error codes, or a launcher that cannot be spawned at all — and everything else is
 * left to the per-task evidence, which is where a failure that only shows up under a real task
 * belongs.
 *
 * The SHARD-ABORT the caller builds on this is narrower still: `runtimeLoadFailure` only. A
 * launcher that cannot be spawned — an unbuilt tree, nothing named `omega` on PATH — already has a
 * precise and immediate owner in `runner-setup-failed`, and a second opinion about it would change
 * how an unbuilt tree behaves without fixing anything that was measured. Proven, live, and only
 * that: the caller was found over-reaching here by compiling HEAD into a tree with no `dist`, where
 * two bookkeeping tests that never intended to launch anything were stopped by this gate.
 *
 * Nothing here is benchmark-aware: no family, task id, category or corpus is reachable from this
 * file, and the patterns are Node's, not ours.
 */

import { spawnSync } from "node:child_process";

/** Reason: the child exited before the prompt was ever submitted — nothing was asked of the model. */
export const AGENT_EXITED_BEFORE_PROMPT = "agent-exited-before-prompt";
/** Reason: the child exited after the prompt was submitted. The historical meaning, unchanged. */
export const CHILD_EXITED = "child-exited";

/**
 * The probe. `--version` is the cheapest argument that makes the process load its whole module
 * graph and then stop: a link failure happens before any argument is parsed, so what the flag MEANS
 * does not matter — only that the program is asked to exist.
 */
export const AGENT_LAUNCH_PROBE_ARGS = Object.freeze(["--version"]);
export const DEFAULT_LAUNCH_PROBE_TIMEOUT_MS = 30_000;

/** How much of the child's output is kept as the diagnostic. Enough for a stack, not a transcript. */
export const DEFAULT_DIAGNOSTIC_LINES = 8;
export const DEFAULT_DIAGNOSTIC_CHARS = 2_000;

/**
 * A shard that aborts here is re-offered by the supervisor immediately, so an unrepaired build
 * would spin the loop. Waiting before the abort makes the retry cadence about a minute — loud
 * enough to read in the log, cheap enough to leave running while a human fixes the build.
 */
export const LAUNCH_BACKOFF_ENV = "TUI_SIM_LAUNCH_PREFLIGHT_BACKOFF_MS";
export const DEFAULT_LAUNCH_BACKOFF_MS = 60_000;
/** Set to `0`/`false` to run a shard without asking. Exists for probes, never for the campaign. */
export const LAUNCH_PREFLIGHT_ENV = "TUI_SIM_LAUNCH_PREFLIGHT";

/**
 * The Node runtime refusing to load a program, in every shape it says it.
 *
 * These are the loader's own strings and error codes. None of them can be produced by an agent
 * talking about code: they are emitted by `node:internal/modules/*` before user code runs, and each
 * one means the process could not have executed a task no matter what it was asked.
 */
const RUNTIME_LOAD_FAILURE_PATTERNS = Object.freeze([
  /does not provide an export named/u,
  /\bERR_MODULE_NOT_FOUND\b/u,
  /\bMODULE_NOT_FOUND\b/u,
  /\bERR_REQUIRE_ESM\b/u,
  /\bERR_UNKNOWN_FILE_EXTENSION\b/u,
  /\bERR_PACKAGE_PATH_NOT_EXPORTED\b/u,
  /\bERR_PACKAGE_IMPORT_NOT_DEFINED\b/u,
  /\bERR_INVALID_MODULE_SPECIFIER\b/u,
  /\bERR_UNSUPPORTED_DIR_IMPORT\b/u,
  /\bERR_DLOPEN_FAILED\b/u,
  /Cannot find module/u,
  /Cannot find package/u,
  /node:internal\/modules\/(?:esm|cjs)\//u,
]);

/**
 * True when the text is the runtime refusing the program rather than the program reporting
 * something. Pure, so the contract is testable without spawning anything.
 */
export function isRuntimeLoadFailure(text) {
  const value = String(text ?? "");
  if (value.length === 0) return false;
  return RUNTIME_LOAD_FAILURE_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * The last few meaningful lines of a child's output, as one line-broken string.
 *
 * Kept SHORT and taken from the TAIL because the useful part of a load failure — the error and its
 * code — is what the runtime prints last, and because this string ends up in a result row that a
 * human reads in a log, not in an evidence artifact.
 */
export function launchDiagnostic(text, lines = DEFAULT_DIAGNOSTIC_LINES, chars = DEFAULT_DIAGNOSTIC_CHARS) {
  const value = String(text ?? "")
    .replace(/\r\n?/gu, "\n")
    // Terminal control sequences: the diagnostic is read by a human in a log, not replayed.
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001B[@-Z\\-_]/gu, "");
  const kept = value
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(-Math.max(1, Math.floor(lines)))
    .join("\n");
  return kept.length > chars ? kept.slice(-chars) : kept;
}

/**
 * Did the launcher start? Pure over an already-collected spawn result.
 *
 * `ok:false` is claimed ONLY when the evidence proves the program never ran: the runtime said so,
 * or the launcher could not be spawned. A non-zero status on its own is reported (`status`) and
 * deliberately not treated as a failure — see the header.
 */
export function evaluateAgentLaunch({ status, signal, stdout, stderr, error } = {}) {
  const output = `${String(stdout ?? "")}${String(stderr ?? "")}`;
  const diagnostic = launchDiagnostic(output);
  if (error !== undefined && error !== null) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: "launcher-not-spawnable",
      runtimeLoadFailure: false,
      status: status ?? null,
      signal: signal ?? null,
      diagnostic: diagnostic.length > 0 ? `${message}\n${diagnostic}` : message,
    };
  }
  if (isRuntimeLoadFailure(output)) {
    return {
      ok: false,
      reason: "runtime-refused-to-load",
      runtimeLoadFailure: true,
      status: status ?? null,
      signal: signal ?? null,
      diagnostic,
    };
  }
  return {
    ok: true,
    reason: "launcher-loads",
    runtimeLoadFailure: false,
    status: status ?? null,
    signal: signal ?? null,
    diagnostic,
  };
}

/**
 * Ask the question for real: spawn the resolved launcher with the probe argument and evaluate it.
 *
 * `launch` is whatever `resolveOmegaLaunch()` returned, so the probe goes through exactly the
 * executable and argument prefix a task would use — a preflight against a different launcher than
 * the one under test would prove nothing.
 */
export function preflightAgentLaunch(launch, options = {}) {
  const spawn = options.spawn ?? spawnSync;
  const timeoutMs = Math.max(1, Number(options.timeoutMs ?? DEFAULT_LAUNCH_PROBE_TIMEOUT_MS));
  const args = [...(launch?.argsPrefix ?? []), ...(options.probeArgs ?? AGENT_LAUNCH_PROBE_ARGS)];
  let result;
  try {
    result = spawn(launch?.executable, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      env: options.env ?? process.env,
    });
  } catch (error) {
    result = { error };
  }
  return {
    ...evaluateAgentLaunch(result ?? {}),
    executable: launch?.executable,
    args,
  };
}

/** Whether a shard should ask at all. Default ON; only an explicit `0`/`false` turns it off. */
export function launchPreflightEnabled(env = process.env) {
  const raw = String(env?.[LAUNCH_PREFLIGHT_ENV] ?? "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

export function launchPreflightBackoffMs(env = process.env) {
  const raw = env?.[LAUNCH_BACKOFF_ENV];
  if (raw === undefined || String(raw).trim().length === 0) return DEFAULT_LAUNCH_BACKOFF_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_LAUNCH_BACKOFF_MS;
}

/**
 * What a PTY child's exit MEANS, given how far the run had got.
 *
 * The split is structural, not textual: either the prompt had been submitted to the agent or it had
 * not. When it had not, the model was never asked anything, so the attempt is an absence of
 * evidence and must not be filed under the same name as a turn that crashed halfway. That
 * distinction is the whole point of the campaign — it exists to catch our own failures being
 * scored as the model's — and 23 attempts had it laundered away by one shared string.
 *
 * `runtimeLoadFailure` and `diagnostic` are EVIDENCE attached to the reason, never a substitute for
 * it: the reason stays structural so a startup failure with an unrecognised diagnostic still gets
 * named correctly.
 */
export function classifyChildExit({ promptTyped = false, screenText = "" } = {}) {
  const runtimeLoadFailure = isRuntimeLoadFailure(screenText);
  const diagnostic = launchDiagnostic(screenText);
  return {
    why: promptTyped === true ? CHILD_EXITED : AGENT_EXITED_BEFORE_PROMPT,
    ...(runtimeLoadFailure ? { runtimeLoadFailure: true } : {}),
    ...(diagnostic.length > 0 ? { startupDiagnostic: diagnostic } : {}),
  };
}
