// Transient-container-host readiness for the PTY benchmark drive layer.
//
// DEFECT this addresses. Every container entry point in the harness probed the
// docker daemon exactly ONCE and threw on the first error. On the live
// corpus-10k campaign that cost 8 attempts across 8 families inside a single
// contiguous host window (campaign.log lines 94-121), all of them with the same
// two transient signatures:
//
//   dial unix /var/run/docker.sock: connect: no such file or directory   (×6)
//   spawnSync docker ETIMEDOUT                                          (×2)
//
// Neither is a statement about the benchmark, the model, or even the machine's
// configuration — it is a daemon that was restarting. A single-shot probe turns
// a few seconds of host flapping into permanently unscored attempts spanning
// bfcl, bigcodebench, browsecomp, evalplus, swe-bench, swe-bench-verified, tau2
// and webvoyager.
//
// FIX. One shared, bounded readiness gate that every container entry point uses:
// classify the failure, retry ONLY transient ones with capped backoff, and fail
// fast and loudly on anything structural (a bad image digest, a permission
// error, a missing binary) so a real misconfiguration is never papered over.
//
// BORROWED DESIGN. The campaign supervisor already had both halves of this and
// they were simply never pushed down into the harness:
//   * its preflight uses `docker image ls`, NOT `docker info`, with the recorded
//     reason that `docker info` "passed for 38 hours while the containerd
//     content store was returning EIO on every read and write" — so readiness
//     here means a probe that actually touches the store, and a zero exit with
//     empty output is NOT ready;
//   * its memory floor is a bounded wait-and-retry loop rather than an abort,
//     for exactly the reason that applies here: the resource is reclaimable.
// The transient-vs-structural split and the capped exponential backoff are the
// same shape codex CLI uses for sandbox/daemon errors.

export const DOCKER_READY_ATTEMPTS_ENV = "TUI_SIM_DOCKER_READY_ATTEMPTS";
export const DOCKER_READY_BACKOFF_ENV = "TUI_SIM_DOCKER_READY_BACKOFF_MS";
export const DOCKER_READY_MAX_BACKOFF_ENV = "TUI_SIM_DOCKER_READY_MAX_BACKOFF_MS";

export const DEFAULT_DOCKER_READY_ATTEMPTS = 6;
export const DEFAULT_DOCKER_READY_BACKOFF_MS = 2_000;
export const DEFAULT_DOCKER_READY_MAX_BACKOFF_MS = 20_000;
// Hard cap so a mistyped env can never park a campaign shard forever.
export const MAX_DOCKER_READY_ATTEMPTS = 20;

/**
 * Signatures of a docker host that is momentarily unavailable rather than
 * misconfigured. Deliberately narrow: anything not matched here is treated as
 * structural and fails on the first attempt, because retrying a permission
 * error or a digest mismatch only wastes the campaign's clock and hides a bug.
 */
const TRANSIENT_PATTERNS = [
  /dial unix .*docker\.sock/i,
  /connect: no such file or directory/i,
  /cannot connect to the docker daemon/i,
  /is the docker daemon running/i,
  /docker daemon is not running/i,
  /\bETIMEDOUT\b/,
  /\bECONNREFUSED\b/,
  /\bECONNRESET\b/,
  /\bEPIPE\b/,
  /\bEAGAIN\b/,
  /i\/o timeout/i,
  /context deadline exceeded/i,
  /the docker daemon is restarting/i,
  /server is not responding/i,
  /request returned 5\d\d/i,
];

export function isTransientDockerFailure(detail) {
  const text = String(detail ?? "");
  if (text.trim().length === 0) return false;
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The strictly narrower question: did the command provably never REACH the
 * daemon? Only these signatures prove the call had no effect, so only these are
 * safe to retry for a MUTATING command (`docker run`, `docker create`). A
 * client-side ETIMEDOUT does not qualify — the container may well have been
 * started and then killed — so a timeout is left to the caller's own policy
 * rather than silently replayed.
 */
const UNREACHABLE_PATTERNS = [
  /dial unix .*docker\.sock/i,
  /connect: no such file or directory/i,
  /cannot connect to the docker daemon/i,
  /is the docker daemon running/i,
  /docker daemon is not running/i,
  /\bECONNREFUSED\b/,
  /the docker daemon is restarting/i,
];

export function isDockerDaemonUnreachable(detail) {
  const text = String(detail ?? "");
  if (text.trim().length === 0) return false;
  return UNREACHABLE_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The failure text of a spawnSync-shaped result. `error.message` carries the
 * ETIMEDOUT/ENOENT class; stderr carries the daemon's own message.
 */
export function dockerFailureDetail(run) {
  if (run === undefined || run === null) return "docker probe produced no result";
  const parts = [run?.error?.message, run?.stderr, run?.stdout]
    .map((value) => String(value ?? "").trim())
    .filter((value) => value.length > 0);
  if (parts.length === 0) return `docker exited with status ${run?.status ?? "unknown"}`;
  return parts.join("\n").slice(-2000);
}

function envInteger(env, name) {
  const raw = env?.[name];
  if (raw === undefined || String(raw).trim().length === 0) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.floor(value) : undefined;
}

export function dockerReadinessPolicy(env = {}) {
  const attempts = Math.max(
    1,
    Math.min(MAX_DOCKER_READY_ATTEMPTS, envInteger(env, DOCKER_READY_ATTEMPTS_ENV) ?? DEFAULT_DOCKER_READY_ATTEMPTS),
  );
  const backoffMs = Math.max(0, envInteger(env, DOCKER_READY_BACKOFF_ENV) ?? DEFAULT_DOCKER_READY_BACKOFF_MS);
  const maxBackoffMs = Math.max(
    backoffMs,
    envInteger(env, DOCKER_READY_MAX_BACKOFF_ENV) ?? DEFAULT_DOCKER_READY_MAX_BACKOFF_MS,
  );
  return { attempts, backoffMs, maxBackoffMs };
}

/** Capped exponential backoff: 1×, 2×, 4×, … clamped at maxBackoffMs. */
export function backoffDelayMs(policy, attemptIndex) {
  if (!(policy?.backoffMs > 0)) return 0;
  return Math.min(policy.maxBackoffMs, policy.backoffMs * 2 ** Math.max(0, attemptIndex));
}

/** Blocking sleep — the container entry points are all spawnSync-shaped. */
export function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run a docker-shaped operation, retrying ONLY transient host failures.
 *
 * `attempt()` returns a spawnSync-shaped result; `succeeded(result)` decides
 * what "worked" means for this particular call (a zero exit with EMPTY output is
 * not success for a version/readiness probe — see the `docker info` note above).
 *
 * Returns `{ ok, result, attempts, waitedMs, detail, transient }`. It NEVER
 * throws: the caller owns the error message and its own semantics.
 */
export function retryTransientDocker({
  attempt,
  succeeded,
  policy,
  sleep = sleepSync,
  onRetry,
  retryable = isTransientDockerFailure,
} = {}) {
  const resolved = policy ?? dockerReadinessPolicy();
  let waitedMs = 0;
  let result;
  let detail = "";
  for (let index = 0; index < resolved.attempts; index += 1) {
    result = attempt(index);
    if (succeeded(result) === true) {
      return { ok: true, result, attempts: index + 1, waitedMs, detail: "", transient: false };
    }
    detail = dockerFailureDetail(result);
    const transient = retryable(detail) === true;
    if (!transient) {
      return { ok: false, result, attempts: index + 1, waitedMs, detail, transient: false };
    }
    if (index === resolved.attempts - 1) {
      return { ok: false, result, attempts: index + 1, waitedMs, detail, transient: true };
    }
    const delayMs = backoffDelayMs(resolved, index);
    onRetry?.({ attempt: index + 1, delayMs, detail });
    sleep(delayMs);
    waitedMs += delayMs;
  }
  return { ok: false, result, attempts: resolved.attempts, waitedMs, detail, transient: true };
}

/** Human-readable suffix so a burned attempt records that it WAS retried. */
export function retryDescription(outcome) {
  if (outcome === undefined || outcome === null) return "";
  const { attempts = 0, waitedMs = 0, transient = false } = outcome;
  if (attempts <= 1) return "";
  return ` (after ${attempts} attempts over ${Math.round(waitedMs / 1000)}s; ${transient ? "transient host failure" : "structural failure"})`;
}
