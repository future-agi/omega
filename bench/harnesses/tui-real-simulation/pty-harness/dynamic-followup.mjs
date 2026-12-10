import { spawnSync } from "node:child_process";

export function parseDynamicPromptCommand(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = [raw]; }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((part) => typeof part !== "string" || part.length === 0)) {
    throw new Error("TUI_SIM_DYNAMIC_PROMPT_COMMAND must be a command string or non-empty JSON string array");
  }
  return { command: parsed[0], args: parsed.slice(1) };
}

export function selectAssistantOutput(timeline, turn) {
  const candidates = (timeline?.events ?? []).filter((event) =>
    event?.kind === "assistant_output" &&
    (event.turn === turn || event.turn === undefined) &&
    typeof event.text === "string" &&
    event.text.trim().length > 0
  );
  return candidates.reduce((best, event) => {
    if (best === undefined || event.text.length >= best.text.length) return event;
    return best;
  }, undefined)?.text;
}

export function terminalAssistantFailure(text) {
  if (typeof text !== "string") return undefined;
  return /(?:^|\n)\s*Message failed:/i.test(text)
    ? "assistant-terminal-failure"
    : undefined;
}

// Transient transport/provider failure shapes seen from the user-simulator
// subprocess (its provider call rides the same networks as the main provider
// path, which already retries these). Mirrors PROVIDER_FAILURE_PATTERN /
// OMEGA_CODEX_FETCH_RETRIES discipline: retry only what a fresh attempt can
// plausibly fix; deterministic contract errors fail immediately.
const TRANSIENT_DYNAMIC_PROMPT_PATTERN =
  /\b(?:timed?.?out|timeout|fetch failed|network|socket hang ?up|econn(?:reset|refused|aborted)|etimedout|eai_again|epipe|rate.?limit|overloaded|too many requests|429|50[0234]|bad gateway|service unavailable|gateway time)\b|couldn'?t reach/iu;

/**
 * Replay-safe by PHASE rather than by error name.
 *
 * DEFECT this closes, measured on the live corpus-10k campaign.
 * `tau2-telecom-e20f2a6e…` completed EIGHT clean settled agent turns and was
 * then thrown away whole, because the user-simulator's own provider call
 * returned, verbatim:
 *
 *   dynamic prompt command failed: Codex request transport failed before
 *   response headers after 1 attempt(s) (body_bytes=19528 input_items=29
 *   tools=30 instructions_chars=4738): TLS record integrity failure
 *
 * The retry loop below was already there and already correct in shape — this
 * string simply matched none of the enumerated names above, so `transient` was
 * false and the FIRST attempt was the last. An enumeration of error names can
 * never be complete; a new TLS or socket failure mode silently becomes fatal
 * again.
 *
 * The phase is the honest predicate. "Before response headers" means the server
 * never began a response, so the request provably had no effect and a fresh
 * attempt is safe — the same reasoning docker-readiness.mjs uses to decide that
 * `isDockerDaemonUnreachable` may be replayed while a client-side timeout may
 * not. It is also the rule codex CLI applies to its own request retries.
 *
 * Deliberately narrow, and matched on the PHASE CLAUSE ONLY. The bare error
 * names that accompany it — `TLS record integrity failure`, `bad record mac`,
 * `EPROTO` — are NOT listed, because those same names also occur AFTER headers,
 * where a replay would re-run a user-simulator turn that has already taken a
 * side effect (the simulator can call user tools: a live turn in this very
 * conversation invoked `toggle_wifi`). Only the transport's own typed statement
 * that no response had begun qualifies. It does not touch the contract errors
 * below it, which must still fail on the first attempt.
 */
const REPLAY_SAFE_TRANSPORT_PATTERN = /\bbefore response headers\b/iu;

export function isReplaySafeTransportFailure(detail) {
  return REPLAY_SAFE_TRANSPORT_PATTERN.test(String(detail ?? ""));
}

export function isTransientDynamicPromptFailure(detail) {
  const text = String(detail ?? "");
  return TRANSIENT_DYNAMIC_PROMPT_PATTERN.test(text) || isReplaySafeTransportFailure(text);
}

/**
 * A CLOSED vocabulary describing why the user-simulator bridge gave up.
 *
 * DEFECT this addresses: a bridge failure aborted a conversation that had
 * already completed 13 clean agent turns, and the only thing that survived into
 * the campaign record was the string "dynamic-prompt-failed". The error detail
 * is free text carrying model output, so the public-result projection correctly
 * drops it — which left the failure permanently undiagnosable. Five live tau2
 * attempts are unscored and there is no way to tell whether the cause was the
 * network, the simulator's own contract, or the turn cap.
 *
 * A closed vocabulary is projectable (it is a descriptor, not free text), so the
 * cause travels into the campaign record with zero leak surface. A non-terminal
 * attempt that cannot say WHY it is non-terminal teaches nothing.
 */
export const DYNAMIC_PROMPT_FAILURE_CLASSES = Object.freeze([
  "transient-exhausted", // retryable transport, retries used up
  "spawn-failed",        // the bridge process could not be started at all
  "contract",            // the bridge ran and returned an invalid/absent receipt
  "turn-cap",            // the conversation hit its configured user-turn cap
  "ended-early",         // the simulated user declared done before the first prompt
  "unknown",
]);

export function classifyDynamicPromptFailure(error) {
  const detail = error instanceof Error ? error.message : String(error ?? "");
  if (/exceeded \d+ user turns/i.test(detail)) return "turn-cap";
  if (/ended before the first prompt/i.test(detail)) return "ended-early";
  if (/invalid receipt|returned no follow-up prompt/i.test(detail)) return "contract";
  if (/\bENOENT\b|\bEACCES\b|spawnSync/i.test(detail)) return "spawn-failed";
  if (error?.transient === true || isTransientDynamicPromptFailure(detail)) return "transient-exhausted";
  return "unknown";
}

function defaultBackoffWait(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function runDynamicPromptCommandOnce({ command, args, input, cwd, env }) {
  const run = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    input: JSON.stringify(input),
    maxBuffer: 32 * 1024 * 1024,
  });
  if (run.status !== 0 || run.error !== undefined) {
    const detail = run.error?.message ?? String(run.stderr || run.stdout || "").trim().slice(-2000);
    const error = new Error(`dynamic prompt command failed: ${detail || `exit ${run.status}`}`);
    error.transient = isTransientDynamicPromptFailure(detail);
    throw error;
  }
  const lines = String(run.stdout ?? "").trim().split("\n").filter(Boolean);
  let output;
  try { output = JSON.parse(lines.at(-1) ?? ""); } catch { output = undefined; }
  if (output?.ok !== true || typeof output.done !== "boolean") {
    throw new Error("dynamic prompt command returned an invalid receipt");
  }
  if (!output.done && (typeof output.prompt !== "string" || output.prompt.trim().length === 0)) {
    throw new Error("dynamic prompt command returned no follow-up prompt");
  }
  return output;
}

export function runDynamicPromptCommand(options) {
  const requested = Number(options.attempts ?? options.env?.TUI_SIM_DYNAMIC_PROMPT_ATTEMPTS ?? 3);
  const attempts = Number.isFinite(requested) ? Math.max(1, Math.min(6, Math.floor(requested))) : 3;
  const backoffMs = Number.isFinite(Number(options.backoffMs)) ? Number(options.backoffMs) : 2000;
  const wait = options.wait ?? defaultBackoffWait;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return runDynamicPromptCommandOnce(options);
    } catch (error) {
      lastError = error;
      // How many attempts were actually spent is the difference between "the
      // network blipped once" and "the bridge is down"; carry it on the error so
      // the campaign record can say which.
      if (error instanceof Error) error.attempts = attempt;
      if (error?.transient !== true || attempt === attempts) throw error;
      wait(backoffMs * attempt);
    }
  }
  throw lastError;
}
