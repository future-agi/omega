// The runtime tool-call cap is per submitted TUI turn. A benchmark may explicitly opt into treating
// it as a strict whole-task cap, but benchmark drivers can submit extra
// user turns (conversation prompts, continuations, natural-language setup, or budget finalization),
// which would replenish that ledger and make a claimed whole-task cap false. This preflight is the
// fail-closed compatibility boundary for that opt-in; ordinary multi-turn harness runs keep the
// existing per-turn meaning of OMEGA_MAX_TOOL_CALLS_PER_TURN.

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { resolve } from "node:path";

const MIN_CAP = 1;
const MAX_CAP = 256;
const STRICT_TASK_CAP_ENV = "TUI_SIM_STRICT_TASK_TOOL_CAP";
export const STRICT_TASK_SCHEDULE_STORE_MAX_BYTES = 1024 * 1024;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const INERT_SETUP_COMMANDS = [
  /^\/effort\s+(?:low|medium|high|xhigh)$/iu,
  /^\/workflow\s+(?:elastic|auto|direct|organism|society)$/iu,
];

function strictTaskCapEnabled(env) {
  return String(env[STRICT_TASK_CAP_ENV] ?? "").trim() === "1";
}

class ScheduleStoreInspectionError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "ScheduleStoreInspectionError";
    this.reason = reason;
  }
}

function scheduleStoreInspectionError(reason, message) {
  return new ScheduleStoreInspectionError(reason, message);
}

function nodeErrorCode(error) {
  return typeof error === "object" && error !== null && typeof error.code === "string"
    ? error.code
    : undefined;
}

function optionalOpenFlag(value) {
  return Number.isInteger(value) ? value : 0;
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameStableFileState(left, right) {
  return sameFile(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

function sameStableRootState(left, right) {
  // The workspace root legitimately changes as tasks create answers and other outputs. Its identity
  // protects the static parent walk; scheduler mutation history lives on .omega and the store inode.
  return sameFile(left, right);
}

function sameStableOmegaState(left, right) {
  // TUI startup legitimately writes unrelated session and approval state below .omega. Directory
  // timestamps therefore cannot attest scheduler activity without false-invalidating normal tasks.
  return sameFile(left, right);
}

function metadataValue(value) {
  return typeof value === "bigint" ? value.toString(10) : String(value);
}

function scheduleStoreFingerprint(storeState, bytes) {
  if (storeState === undefined || bytes === undefined) return "absent";
  const state = {
    protocol: "omega-strict-scheduler-store-fingerprint/v2",
    store: {
      dev: metadataValue(storeState.dev),
      ino: metadataValue(storeState.ino),
      size: metadataValue(storeState.size),
      ctimeNs: metadataValue(storeState.ctimeNs),
      mtimeNs: metadataValue(storeState.mtimeNs),
      contentHash: createHash("sha256").update(bytes).digest("hex"),
    },
  };
  return `state:${createHash("sha256").update(JSON.stringify(state)).digest("hex")}`;
}

function unsafeStoreError(detail = "requires the persisted schedule store to be a regular file") {
  return scheduleStoreInspectionError(
    "scheduler-store-unsafe",
    `A strict benchmark task cap ${detail}.`,
  );
}

function oversizeStoreError() {
  return scheduleStoreInspectionError(
    "scheduler-store-oversize",
    `A strict benchmark task cap rejects a persisted schedule store larger than ` +
    `${STRICT_TASK_SCHEDULE_STORE_MAX_BYTES} bytes.`,
  );
}

function unreadableStoreError() {
  return scheduleStoreInspectionError(
    "scheduler-store-unreadable",
    "A strict benchmark task cap requires the persisted schedule store to be readable.",
  );
}

function racedStoreError() {
  return scheduleStoreInspectionError(
    "scheduler-store-raced",
    "A strict benchmark task cap detected the persisted schedule store changing during inspection.",
  );
}

function inspectScheduleStoreParents(workspaceRoot) {
  const rootPath = resolve(workspaceRoot);
  let rootState;
  try {
    rootState = lstatSync(rootPath, { bigint: true });
  } catch {
    throw unreadableStoreError();
  }
  if (rootState.isSymbolicLink()) {
    throw unsafeStoreError("rejects a symlinked workspace root");
  }
  if (!rootState.isDirectory()) {
    throw unsafeStoreError("requires the workspace root to be a directory");
  }

  const omegaPath = resolve(rootPath, ".omega");
  let omegaState;
  try {
    omegaState = lstatSync(omegaPath, { bigint: true });
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return Object.freeze({ rootState, omegaState: undefined });
    }
    throw unreadableStoreError();
  }
  if (omegaState.isSymbolicLink()) {
    throw unsafeStoreError("rejects a symlinked .omega schedule-store directory");
  }
  if (!omegaState.isDirectory()) {
    throw unsafeStoreError("requires .omega to be a schedule-store directory");
  }
  return Object.freeze({ rootState, omegaState });
}

function sameScheduleStoreParents(left, right) {
  if (!sameStableRootState(left.rootState, right.rootState)) return false;
  if (left.omegaState === undefined || right.omegaState === undefined) {
    return left.omegaState === right.omegaState;
  }
  return sameStableOmegaState(left.omegaState, right.omegaState);
}

function absentStoreResult() {
  return Object.freeze({
    kind: "absent",
    fingerprint: scheduleStoreFingerprint(undefined, undefined),
  });
}

/**
 * Read the scheduler store without following symlinks and without trusting a path-level size check.
 * A nonblocking open means a regular-file-to-FIFO race cannot hang the harness; fstat then rejects
 * every non-regular descriptor before any read. The extra byte detects growth without allocating or
 * reading beyond the fixed store limit. Portable Node has no openat-style descriptor walk, so this
 * also rejects statically symlinked workspace/.omega directories and rechecks their identities around
 * the read; it assumes those already-validated parent directories are not concurrently swapped in the
 * remaining syscall windows.
 */
function readScheduledTaskStore(workspaceRoot) {
  const storePath = resolve(workspaceRoot, ".omega", "scheduled-tasks.json");
  const initialParents = inspectScheduleStoreParents(workspaceRoot);
  // Do not probe through a parent that did not exist at validation time. A newly-created store will
  // change the next runtime fingerprint from absent to present without risking an out-of-tree read.
  // Return immediately so normal TUI startup may create .omega concurrently without turning this
  // no-read probe into a false race; the next watchdog probe validates the new parent before use.
  if (initialParents.omegaState === undefined) return absentStoreResult();
  let pathState;
  try {
    pathState = lstatSync(storePath, { bigint: true });
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      const finalParents = inspectScheduleStoreParents(workspaceRoot);
      if (!sameScheduleStoreParents(initialParents, finalParents)) throw racedStoreError();
      return absentStoreResult();
    }
    throw unreadableStoreError();
  }
  if (pathState.isSymbolicLink()) {
    throw unsafeStoreError("rejects a symlinked persisted schedule store");
  }
  if (!pathState.isFile()) throw unsafeStoreError();
  if (pathState.size < 0n) throw unsafeStoreError();
  if (pathState.size > BigInt(STRICT_TASK_SCHEDULE_STORE_MAX_BYTES)) throw oversizeStoreError();

  const flags = constants.O_RDONLY |
    optionalOpenFlag(constants.O_NOFOLLOW) |
    optionalOpenFlag(constants.O_NONBLOCK) |
    optionalOpenFlag(constants.O_CLOEXEC);
  let descriptor;
  let openedState;
  let finalDescriptorState;
  let bytes;
  try {
    const openingParents = inspectScheduleStoreParents(workspaceRoot);
    if (!sameScheduleStoreParents(initialParents, openingParents)) throw racedStoreError();
    descriptor = openSync(storePath, flags);
    openedState = fstatSync(descriptor, { bigint: true });
    if (!openedState.isFile()) throw unsafeStoreError();
    if (!sameFile(pathState, openedState)) throw racedStoreError();
    if (openedState.size < 0n) throw unsafeStoreError();
    if (openedState.size > BigInt(STRICT_TASK_SCHEDULE_STORE_MAX_BYTES)) throw oversizeStoreError();

    const expectedSize = Number(openedState.size);
    const buffer = Buffer.allocUnsafe(expectedSize + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(
        descriptor,
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (count === 0) break;
      bytesRead += count;
    }
    finalDescriptorState = fstatSync(descriptor, { bigint: true });
    if (!finalDescriptorState.isFile()) throw unsafeStoreError();
    if (finalDescriptorState.size > BigInt(STRICT_TASK_SCHEDULE_STORE_MAX_BYTES)) throw oversizeStoreError();
    if (
      !sameStableFileState(openedState, finalDescriptorState) ||
      bytesRead !== expectedSize
    ) {
      throw racedStoreError();
    }
    bytes = buffer.subarray(0, bytesRead);
  } catch (error) {
    if (error instanceof ScheduleStoreInspectionError) throw error;
    if (["ELOOP", "ENOENT"].includes(nodeErrorCode(error) ?? "")) throw racedStoreError();
    throw unreadableStoreError();
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* descriptor cleanup is best effort */ }
    }
  }

  let finalPathState;
  let finalParents;
  try {
    finalPathState = lstatSync(storePath, { bigint: true });
    finalParents = inspectScheduleStoreParents(workspaceRoot);
  } catch {
    throw racedStoreError();
  }
  if (finalPathState.isSymbolicLink() || !finalPathState.isFile()) throw racedStoreError();
  if (!sameStableFileState(pathState, finalPathState)) throw racedStoreError();
  if (!sameScheduleStoreParents(initialParents, finalParents)) throw racedStoreError();
  return Object.freeze({
    kind: "present",
    bytes,
    fingerprint: scheduleStoreFingerprint(finalPathState, bytes),
  });
}

function scheduledTaskStoreSnapshot(workspaceRoot) {
  return readScheduledTaskStore(workspaceRoot).fingerprint;
}

function runtimeInspectionReason(error) {
  return error instanceof ScheduleStoreInspectionError
    ? error.reason
    : "scheduler-store-unreadable";
}

function parseScheduledTasks(store) {
  if (store.kind === "absent") return undefined;
  let parsed;
  try {
    parsed = JSON.parse(store.bytes.toString("utf8"));
  } catch {
    throw scheduleStoreInspectionError(
      "scheduler-store-invalid",
      "A strict benchmark task cap rejects an invalid persisted schedule store.",
    );
  }
  if (!Array.isArray(parsed)) {
    throw scheduleStoreInspectionError(
      "scheduler-store-invalid",
      "A strict benchmark task cap rejects an invalid persisted schedule store.",
    );
  }
  return parsed;
}

function assertNoActiveScheduledTasks(parsed) {
  if (parsed === undefined) return;
  // The scheduler treats any non-fired/non-cancelled clock task as eligible. Mirror that fail-closed
  // boundary: unknown, missing, or malformed statuses are not inert history and must be refused.
  const active = parsed.filter((task) => {
    if (typeof task !== "object" || task === null || Array.isArray(task)) return true;
    const status = String(task.status ?? "").trim().toLowerCase();
    return !["fired", "cancelled"].includes(status);
  });
  if (active.length > 0) {
    throw new Error(
      `A strict benchmark task cap rejects ${active.length} active persisted schedule` +
      `${active.length === 1 ? "" : "s"}; scheduled prompts can create additional model turns.`,
    );
  }
}

function setupCommands(env) {
  const raw = env.TUI_SIM_SETUP_COMMANDS ?? (env.TUI_SIM_EFFORT ? `/effort ${env.TUI_SIM_EFFORT}` : "");
  if (CONTROL_CHARACTER.test(String(raw))) {
    throw new Error(
      "A strict benchmark task cap rejects control characters in TUI_SIM_SETUP_COMMANDS.",
    );
  }
  if (String(raw).trim().length === 0) return [];
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    // Match run-task.mjs: fall back to newline/semicolon-separated commands below.
  }
  if (Array.isArray(parsed)) {
    const commands = parsed.map(String).filter((line) => line.trim().length > 0);
    if (commands.some((command) => CONTROL_CHARACTER.test(command))) {
      throw new Error(
        "A strict benchmark task cap rejects control characters in TUI_SIM_SETUP_COMMANDS.",
      );
    }
    return commands;
  }
  return String(raw).split(/\n|;/u).map((line) => line.trim()).filter((line) => line.length > 0);
}

export function assertCappedTaskHasSingleSubmission({ env = {}, runner = "run-task.mjs" } = {}) {
  if (!strictTaskCapEnabled(env)) return;

  const rawCap = String(env.OMEGA_MAX_TOOL_CALLS_PER_TURN ?? "").trim();
  if (rawCap.length === 0) {
    throw new Error(
      `${STRICT_TASK_CAP_ENV}=1 requires a non-empty OMEGA_MAX_TOOL_CALLS_PER_TURN.`,
    );
  }

  const cap = Number(rawCap);
  if (!Number.isInteger(cap) || cap < MIN_CAP || cap > MAX_CAP) {
    throw new Error(
      `OMEGA_MAX_TOOL_CALLS_PER_TURN must be an integer from ${MIN_CAP} through ${MAX_CAP} ` +
      "when it is used as a strict benchmark task cap.",
    );
  }

  const guardMode = String(env.OMEGA_TOOL_REPETITION_GUARD ?? "").trim().toLowerCase();
  if (["0", "false", "off", "advisory"].includes(guardMode)) {
    throw new Error(
      "OMEGA_MAX_TOOL_CALLS_PER_TURN is set but the enforcing tool guard is disabled; " +
      "a capped benchmark task requires OMEGA_TOOL_REPETITION_GUARD=enforce.",
    );
  }

  if (runner !== "run-task.mjs") {
    throw new Error(
      "An explicit OMEGA_MAX_TOOL_CALLS_PER_TURN task cap requires the single-prompt " +
      "run-task.mjs topology; conversation and user-simulator runners replenish the per-turn ledger.",
    );
  }

  if (
    String(env.TUI_SIM_MAX_CONTINUATIONS ?? "") !== "0"
    || String(env.TUI_SIM_CONTINUATIONS ?? "") !== "0"
    || String(env.TUI_SIM_TURN_FINALIZE ?? "") !== "0"
  ) {
    throw new Error(
      "An explicit OMEGA_MAX_TOOL_CALLS_PER_TURN cap applies to one submitted TUI turn. " +
      "Set TUI_SIM_MAX_CONTINUATIONS=0, TUI_SIM_CONTINUATIONS=0, and " +
      "TUI_SIM_TURN_FINALIZE=0 so harness resubmissions cannot reset the task cap.",
    );
  }

  const unsafeSetup = setupCommands(env).find((command) => (
    CONTROL_CHARACTER.test(command)
    || !INERT_SETUP_COMMANDS.some((allowed) => allowed.test(command.trim()))
  ));
  if (unsafeSetup !== undefined) {
    throw new Error(
      "A strict benchmark task cap permits only inert /effort and /workflow " +
      "TUI_SIM_SETUP_COMMANDS; model, continuation, background, scheduling, and free-text " +
      "commands can create or alter model turns.",
    );
  }
}

/**
 * A persisted schedule can submit a fresh model turn independently of the PTY driver and replenish
 * the per-turn ledger. Strict task-cap runs therefore refuse any active schedule in the workspace
 * (or in a seed directory before it is copied). Fired/cancelled history is inert and remains valid.
 */
export function assertStrictTaskWorkspaceHasNoActiveSchedules({
  env = {},
  workspaceRoot,
} = {}) {
  if (!strictTaskCapEnabled(env)) return;
  const root = String(workspaceRoot ?? "").trim();
  if (root.length === 0) {
    throw new Error(`${STRICT_TASK_CAP_ENV}=1 requires an explicit workspace for schedule preflight.`);
  }
  assertNoActiveScheduledTasks(parseScheduledTasks(readScheduledTaskStore(root)));
}

/**
 * Runtime attestation for the scheduler side of a strict task cap.
 *
 * The TUI owns the actual invariant: strict mode keeps one task-scoped tool budget and must not
 * replenish it when an internal schedule submits another model turn. The harness independently
 * fingerprints the scheduler store before spawn and watches it until shutdown. Any mutation — even
 * create-then-fire or create-then-cancel, whose final status looks inert — proves that the strict
 * single-task topology drifted while the run was live and invalidates the attempt without exposing
 * schedule prompts or task data in its verdict.
 */
export function createStrictTaskRuntimeScheduleGuard({
  env = {},
  workspaceRoot,
} = {}) {
  if (!strictTaskCapEnabled(env)) {
    return Object.freeze({
      enabled: false,
      check: () => Object.freeze({ ok: true }),
    });
  }
  const root = String(workspaceRoot ?? "").trim();
  if (root.length === 0) {
    throw new Error(`${STRICT_TASK_CAP_ENV}=1 requires an explicit workspace for runtime guarding.`);
  }
  const baselineStore = readScheduledTaskStore(root);
  // Revalidate at the exact runtime-baseline read. A schedule inserted after the earlier preflight
  // must not become the fingerprint that the watchdog subsequently treats as safe.
  assertNoActiveScheduledTasks(parseScheduledTasks(baselineStore));
  const baseline = baselineStore.fingerprint;
  return Object.freeze({
    enabled: true,
    check: () => {
      let current;
      try {
        current = scheduledTaskStoreSnapshot(root);
      } catch (error) {
        return Object.freeze({ ok: false, reason: runtimeInspectionReason(error) });
      }
      return current === baseline
        ? Object.freeze({ ok: true })
        : Object.freeze({ ok: false, reason: "scheduler-store-mutated" });
    },
  });
}
