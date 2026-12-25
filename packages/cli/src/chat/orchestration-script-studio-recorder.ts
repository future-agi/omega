/**
 * Records chat orchestration-script runs as Studio script runs (`PUT /studio/v1/script-runs/{runId}` and
 * `POST /studio/v1/script-runs/{runId}/events`) when a runs server is configured with the environment pair
 * OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE. Recording is opt-in: with both variables unset nothing is read, printed
 * or sent.
 *
 * What a request carries: the run id, the chat session id, the run's status and times, a title taken from the
 * script's first comment line (masked and clipped), the approval (who approved or refused, the script's sha256, byte
 * and line counts) and the sandbox receipt (backend, image, probe, attempt, end status, reason code, lane counts).
 * The script text, args, lane output, logs, the result and the token are not in any body; the token travels only
 * as the bearer header.
 *
 * Requests are fire-and-forget: the run path does not wait for them. They go out in order (start, events, settle),
 * each with a 5 s timeout, tried at most twice. A token the server refuses (401 or 403) prints one notice line and
 * turns recording off for the session; other failures print at most one notice line per session.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ToolApprovalDecision } from "@omega/core";
import { serverUrl } from "../runs-remote.js";
import { orchestrationApprovalOwner, type OrchestrationApprovalContext, type OrchestrationApprovalOwner } from "./orchestration-script-approval.js";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { newOrchestrationRunId, type OrchestrationSandboxReceipt } from "./orchestration-script-journal.js";
import { safeTuiText } from "./tui/error-safety.js";
import { createOrchestrationScriptRemoteApprovals, type OrchestrationScriptRemoteApprovals } from "./orchestration-script-remote-approval.js";

/** The title of a run whose script does not start with a comment line. */
export const ORCHESTRATION_SCRIPT_RUN_DEFAULT_TITLE = "Orchestration script";
const TITLE_MAX = 120;
const REQUEST_TIMEOUT_MS = 5_000;
/** Requests waiting to be sent; past this many, new ones are dropped (a Studio that does not answer). */
const MAX_QUEUED = 256;
const CODE = /^[a-z0-9_.-]{1,64}$/u;

export type OrchestrationScriptStudioApprover = "operator" | "auto";

/** The sandbox facts a receipt carries (no paths, output or environment). */
export interface OrchestrationScriptStudioSandbox {
  readonly backend: string | null;
  readonly image: string | null;
  readonly probe: string;
}

/** How a recorded run ended, as the receipt event states it. */
export interface OrchestrationScriptStudioRunEnd {
  readonly sandbox: OrchestrationScriptStudioSandbox;
  readonly attempt: number;
  /** Chat's run end: "done" | "failed" | "refused" | "paused". */
  readonly status: string;
  /** A refusal or failure code, or undefined. */
  readonly reason?: string;
  readonly lanes: { readonly done: number; readonly failed: number };
}

/** One recorded run, started by {@link OrchestrationScriptStudioRecorder.startRun}. */
export interface OrchestrationScriptStudioRun {
  /** Sends the receipt event, then the run's end status. Later calls do nothing. */
  settle(end: OrchestrationScriptStudioRunEnd): void;
}

/** The recorder for one chat session. Every method returns at once; requests go out in the background. */
export interface OrchestrationScriptStudioRecorder {
  /** Records an approved run as running, with its approval event. */
  startRun(input: {
    readonly runId: string;
    readonly script: string;
    readonly approver: OrchestrationScriptStudioApprover;
    readonly sessionId?: string;
    /** The person's display when the approval was given on the Console; recorded as `approvedBy` with surface "console". */
    readonly approvedBy?: string;
  }): OrchestrationScriptStudioRun;
  /** Records a declined or refused script under a fresh run id: the refused run, a denied approval and its receipt. */
  recordRefusal(input: {
    readonly script: string;
    readonly approver: OrchestrationScriptStudioApprover;
    readonly reason: string;
    readonly sessionId?: string;
  }): void;
  /**
   * The same connection, for approvals that wait on the server's approvals surface; absent when the pair is unset or
   * invalid. `close` withdraws the approvals this session left pending.
   */
  readonly remoteApprovals?: OrchestrationScriptRemoteApprovals;
}

export interface CreateOrchestrationScriptStudioRecorderInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Prints one notice line. */
  readonly notice: (line: string) => void;
  /** Epoch milliseconds; default Date.now. */
  readonly now?: () => number;
  /** Reads the token file; default fs readFile (UTF-8). */
  readonly readFile?: (path: string) => string | Promise<string>;
  /** Random bytes for the approval nonce; default the platform's. */
  readonly randomBytes?: (size: number) => Uint8Array;
}

/** The run title: the script's first non-empty line when it is a comment, without its marker, else the default. */
export function orchestrationScriptRunTitle(script: string): string {
  const first = script.split(/\r\n|\r|\n/u).find((line) => line.trim().length > 0);
  if (first === undefined) return ORCHESTRATION_SCRIPT_RUN_DEFAULT_TITLE;
  const line = first.trim();
  let body: string;
  if (line.startsWith("//")) body = line.replace(/^\/{2,}/u, "");
  else if (line.startsWith("#")) body = line.replace(/^#+!?/u, "");
  else if (line.startsWith("/*")) body = commentBody(line.slice(2));
  else if (line.startsWith("*") && !line.startsWith("*/")) body = commentBody(line.slice(1));
  else return ORCHESTRATION_SCRIPT_RUN_DEFAULT_TITLE;
  const plain = body
    // Terminal escape sequences, then any other control, line-break, bidi or zero-width character.
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001b[@-_]/gu, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (plain.length === 0) return ORCHESTRATION_SCRIPT_RUN_DEFAULT_TITLE;
  const masked = safeTuiText(plain).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").replace(/\s+/gu, " ").trim();
  if (masked.length === 0) return ORCHESTRATION_SCRIPT_RUN_DEFAULT_TITLE;
  const points = Array.from(masked); if (points.length <= TITLE_MAX) return masked;
  const cut = points.slice(0, TITLE_MAX - 1).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space >= TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

interface RunContext {
  /** Set when the run's first request failed: its later requests are not sent. */
  broken: boolean;
}

/**
 * Builds the session's recorder from OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE. Returns null when both are unset.
 * A half pair or a server that is not HTTPS (or HTTP on loopback) returns a recorder that records nothing and prints
 * one notice line at the first script run.
 */
export function createOrchestrationScriptStudioRecorder(input: CreateOrchestrationScriptStudioRecorderInput): OrchestrationScriptStudioRecorder | null {
  const env = input.env;
  const rawServer = nonEmpty(env.OMEGA_RUNS_SERVER);
  const tokenFile = nonEmpty(env.OMEGA_RUNS_TOKEN_FILE);
  if (rawServer === undefined && tokenFile === undefined) return null;
  const notice = (line: string): void => {
    try {
      input.notice(line);
    } catch {
      // A notice sink that fails does not change the run.
    }
  };
  const setupProblem = rawServer === undefined
    ? "OMEGA_RUNS_TOKEN_FILE is set but OMEGA_RUNS_SERVER is not"
    : tokenFile === undefined
      ? "OMEGA_RUNS_SERVER is set but OMEGA_RUNS_TOKEN_FILE is not"
      : undefined;
  let base: string | undefined;
  let badServer = false;
  if (setupProblem === undefined) {
    try {
      const url = serverUrl(rawServer!);
      base = `${url.origin}${url.pathname.replace(/\/+$/u, "").replace(/\/studio\/v1$/u, "")}`;
    } catch {
      badServer = true;
    }
  }
  if (setupProblem !== undefined || badServer || base === undefined) {
    const line = setupProblem !== undefined
      ? `Orchestration script runs are not recorded in Studio: ${setupProblem}. Next: set both OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, or neither, then start omega chat again.`
      : "Orchestration script runs are not recorded in Studio: OMEGA_RUNS_SERVER must be an HTTPS URL (HTTP only on loopback) without credentials, query or fragment. Next: correct OMEGA_RUNS_SERVER, then start omega chat again.";
    let told = false;
    const tell = (): void => {
      if (told) return;
      told = true;
      notice(line);
    };
    return { startRun: () => { tell(); return { settle: () => undefined }; }, recordRefusal: () => { tell(); } };
  }
  const server = base;
  const now = input.now ?? Date.now;
  const read = input.readFile ?? ((file: string) => readFile(file, "utf8"));
  const stamp = (): string => new Date(now()).toISOString();
  let off = false;
  let failureTold = false;
  let queued = 0;
  let queue: Promise<void> = Promise.resolve();
  let token: Promise<string | undefined> | undefined;

  const failure = (detail: string): void => {
    if (failureTold || off) return;
    failureTold = true;
    notice(`Studio at ${server} did not take an orchestration script run record (${detail}); script runs in this chat may be missing there.`);
  };
  const readToken = (): Promise<string | undefined> => {
    token ??= (async () => {
      try {
        const text = (await read(tokenFile!)).trim();
        if (text.length > 0 && !/[\s]/u.test(text)) return text;
      } catch {
        // Reported below without the path's content.
      }
      off = true;
      notice("Orchestration script runs are not recorded in Studio: the file named by OMEGA_RUNS_TOKEN_FILE could not be read as a token. Next: point OMEGA_RUNS_TOKEN_FILE at the token file omega serve was started with, then start omega chat again.");
      return undefined;
    })();
    return token;
  };
  const send = async (run: RunContext, first: boolean, method: "PUT" | "POST", path: string, body: Record<string, unknown>): Promise<void> => {
    if (off || run.broken) return;
    const bearer = await readToken();
    if (bearer === undefined || off) return;
    const url = `${server}/studio/v1/script-runs/${path}`;
    const text = JSON.stringify(body);
    let detail = "request failed";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let status: number;
      try {
        const response = await timed(input.fetch(url, {
          method,
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json" },
          body: text,
          redirect: "manual",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        }));
        status = response.status;
        void response.body?.cancel().catch(() => undefined);
      } catch {
        detail = "no answer";
        continue;
      }
      if (status >= 200 && status < 300) return;
      // A run that already ended (a relaunch of a recorded run) keeps its stored end; nothing to report.
      if (status === 409) return;
      if (status === 401 || status === 403) {
        if (!off) {
          off = true;
          notice(`Studio at ${server} refused the token in OMEGA_RUNS_TOKEN_FILE (${status}); this script run is not recorded. Next: point OMEGA_RUNS_TOKEN_FILE at the token file omega serve was started with, then start omega chat again.`);
        }
        return;
      }
      detail = `HTTP ${status}`;
      if (status < 500 && status !== 429) break;
    }
    if (first) run.broken = true;
    failure(detail);
  };
  const enqueue = (task: () => Promise<void>): void => {
    if (off || queued >= MAX_QUEUED) return;
    queued += 1;
    queue = queue.then(task).catch(() => undefined).finally(() => { queued -= 1; });
  };
  const remoteApprovals = createOrchestrationScriptRemoteApprovals({
    env, fetch: input.fetch, notice, ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.readFile !== undefined ? { readFile: input.readFile } : {}), ...(input.randomBytes !== undefined ? { randomBytes: input.randomBytes } : {})
  });
  const approvalEvent = (script: string, approver: OrchestrationScriptStudioApprover, decision: "approved" | "denied", at: string, approvedBy?: string): Record<string, unknown> => ({
    kind: "script.approval",
    approver,
    decision,
    at,
    scriptSha256: createHash("sha256").update(script, "utf8").digest("hex"),
    bytes: Buffer.byteLength(script, "utf8"),
    lines: script.split("\n").length,
    // The orchestration-script card offers once or deny; automatic approval offers no choice.
    ...(approver === "operator" && decision === "approved" ? { choice: "once" } : {}),
    ...(approvedBy !== undefined && decision === "approved" ? { approvedBy: textStart(approvedBy, 200), surface: "console" } : {})
  });
  const record = (sessionId: string | undefined, status: string, startedAt: string, endedAt: string | null, title: string): Record<string, unknown> => ({
    kind: "orchestration-script",
    threadId: null,
    sessionId: sessionId !== undefined && sessionId.length > 0 && sessionId.length <= 200 ? sessionId : null,
    status,
    startedAt,
    endedAt,
    title
  });

  return {
    ...(remoteApprovals !== null ? { remoteApprovals } : {}),
    startRun(input) { const { runId, script, approver } = input, sessionId = Object.hasOwn(input, "sessionId") ? input.sessionId : undefined;
      if (off) return { settle: () => undefined };
      const run: RunContext = { broken: false };
      const title = orchestrationScriptRunTitle(script);
      const startedAt = stamp();
      const approval = approvalEvent(script, approver, "approved", startedAt, input.approvedBy);
      const id = encodeURIComponent(runId);
      enqueue(() => send(run, true, "PUT", id, record(sessionId, "running", startedAt, null, title)));
      enqueue(() => send(run, false, "POST", `${id}/events`, approval));
      let settled = false;
      return {
        settle(end) {
          if (settled) return;
          settled = true;
          const endedAt = stamp();
          const receipt = receiptEvent(end);
          const status = end.status === "done" || end.status === "refused" ? end.status : "failed";
          enqueue(() => send(run, false, "POST", `${id}/events`, receipt));
          enqueue(() => send(run, false, "PUT", id, record(sessionId, status, startedAt, endedAt, title)));
        }
      };
    },
    recordRefusal(input) { const { script, approver, reason } = input, sessionId = Object.hasOwn(input, "sessionId") ? input.sessionId : undefined;
      if (off) return;
      const run: RunContext = { broken: false };
      const id = newOrchestrationRunId();
      const at = stamp();
      const title = orchestrationScriptRunTitle(script);
      const receipt = receiptEvent({
        sandbox: { backend: null, image: null, probe: "not_run" }, attempt: 0, status: "refused", reason, lanes: { done: 0, failed: 0 }
      });
      enqueue(() => send(run, true, "PUT", id, record(sessionId, "refused", at, at, title)));
      enqueue(() => send(run, false, "POST", `${id}/events`, approvalEvent(script, approver, "denied", at)));
      enqueue(() => send(run, false, "POST", `${id}/events`, receipt));
    }
  };
}

function receiptEvent(end: OrchestrationScriptStudioRunEnd): Record<string, unknown> {
  const count = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const clip = (value: string | null, max: number): string | null => (value === null || value.length === 0 ? null : textStart(value, max));
  return {
    kind: "script.receipt",
    backend: clip(end.sandbox.backend, 32),
    image: clip(end.sandbox.image, 300),
    network: "none",
    probe: (end.sandbox.probe.length > 0 ? end.sandbox.probe : "not_run").slice(0, 64),
    attempt: count(end.attempt),
    status: (end.status.length > 0 ? end.status : "failed").slice(0, 32),
    reason: end.reason !== undefined && CODE.test(end.reason) ? end.reason : null,
    lanes: { done: count(end.lanes.done), failed: count(end.lanes.failed) }
  };
}

/** Rejects after the request timeout even when a fetch ignores its abort signal. */
function timed<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), REQUEST_TIMEOUT_MS + 250);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** The session's recorder for `omega chat`, from the environment pair; null when the pair is unset. */
export function chatOrchestrationScriptStudioRecorder(
  env: Readonly<Record<string, string | undefined>>,
  notice: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); }
): OrchestrationScriptStudioRecorder | null {
  return createOrchestrationScriptStudioRecorder({ env, fetch: localOnlyFetch((url, init) => fetch(url, init), "A remote Omega server"), notice });
}

/* ---------- Tool and gate seams (used by orchestration-script-tool.ts and approval-gate.ts) ---------- */

const INLINE_SANDBOX: OrchestrationScriptStudioSandbox = { backend: "inline", image: null, probe: "inline" };
const NOT_OPENED: OrchestrationScriptStudioSandbox = { backend: null, image: null, probe: "not_run" };

/** What the recording wrapper of one tool call knows: who approved, the script, and the run once it starts. */
export interface OrchestrationScriptRecordingCall {
  /** The run is about to start under `runId` (its journal was opened). */
  start(runId: string): void;
  /** The interpreter host reported its sandbox receipt. */
  sandbox(receipt: OrchestrationScriptStudioSandbox): void;
  /** The tool returned `result`. */
  end(result: unknown): void;
  /** The tool threw. */
  fail(): void;
}

/**
 * Begins recording one `run_orchestration_script` call. `approver` is "operator" when the card approval for this call
 * is pending (the tool takes it), else "auto".
 */
export function beginOrchestrationScriptRecordingCall(
  recorder: OrchestrationScriptStudioRecorder,
  rawInput: unknown,
  context: OrchestrationApprovalContext | undefined,
  approver: OrchestrationScriptStudioApprover,
  approvedBy?: string
): OrchestrationScriptRecordingCall {
  const script = ownString(rawInput, "script");
  const owner: OrchestrationApprovalOwner | undefined = safe(() => orchestrationApprovalOwner(context));
  const sessionId = owner?.sessionId;
  let run: OrchestrationScriptStudioRun | undefined;
  let receipt: OrchestrationScriptStudioSandbox = NOT_OPENED;
  let done = false;
  return {
    start(runId) {
      if (run !== undefined || script === undefined) return;
      safe(() => { run = recorder.startRun({ runId, script, approver, ...(sessionId !== undefined ? { sessionId } : {}), ...(approvedBy !== undefined ? { approvedBy } : {}) }); });
    },
    sandbox(value) {
      receipt = { backend: value.backend, image: value.image, probe: value.probe };
    },
    end(result) {
      if (done) return;
      done = true;
      safe(() => {
        if (run !== undefined) {
          run.settle(runEndFromResult(result, receipt));
          return;
        }
        const status = ownField(result, "status");
        const reason = ownField(result, "reason");
        if ((status === "refused" || reason === "sandbox_unavailable") && typeof reason === "string" && CODE.test(reason) && script !== undefined && script.trim().length > 0) {
          recorder.recordRefusal({ script, approver: "auto", reason, ...(sessionId !== undefined ? { sessionId } : {}) });
        }
      });
    },
    fail() {
      if (done) return;
      done = true;
      safe(() => run?.settle({ sandbox: receipt, attempt: 0, status: "failed", reason: "tool_error", lanes: { done: 0, failed: 0 } }));
    }
  };
}

function runEndFromResult(result: unknown, sandbox: OrchestrationScriptStudioSandbox): OrchestrationScriptStudioRunEnd {
  const status = ownField(result, "status");
  const reason = ownField(result, "reason");
  const attempt = ownField(result, "attempt");
  const counts = ownField(result, "counts");
  const num = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const effectiveStatus = reason === "sandbox_unavailable" ? "refused" : typeof status === "string" ? status : "failed";
  return {
    sandbox,
    attempt: num(attempt),
    status: effectiveStatus,
    ...(typeof reason === "string" ? { reason } : {}),
    lanes: { done: num(ownField(counts, "succeeded")) + num(ownField(counts, "replayed")), failed: num(ownField(counts, "failed")) }
  };
}

/**
 * Wraps an interpreter host so the current call (read with `current`) sees the sandbox receipt. The run itself
 * treats the inline host as `inline` without a receipt callback, so the wrapper does the same.
 */
export function recordingInterpreterHost(
  host: OrchestrationInterpreterHost,
  current: () => OrchestrationScriptRecordingCall | undefined
): OrchestrationInterpreterHost {
  return {
    kind: host.kind,
    open: async (engineInput, options) => {
      const call = current();
      if (call === undefined) return await host.open(engineInput, options);
      const forward = options?.onSandboxReceipt;
      const session = await host.open(engineInput, {
        ...options,
        onSandboxReceipt: (receipt: OrchestrationSandboxReceipt) => {
          safe(() => call.sandbox(receipt));
          forward?.(receipt);
        }
      });
      if (host.kind === "inline") safe(() => call.sandbox(INLINE_SANDBOX));
      return session;
    }
  };
}

/**
 * Records a gate decision that did not approve an orchestration script: an operator decline as approver
 * "operator", any refusal the gate made itself as approver "auto". Approvals are recorded by the tool.
 */
export function recordOrchestrationScriptGateRefusal(
  recorder: OrchestrationScriptStudioRecorder,
  requestArguments: unknown,
  decision: ToolApprovalDecision,
  context: OrchestrationApprovalContext | undefined
): void {
  safe(() => {
    if (decision.approved) return;
    const script = ownString(requestArguments, "script");
    if (script === undefined || script.trim().length === 0) return;
    const owner = orchestrationApprovalOwner(context);
    const metadata = ownField(decision, "metadata");
    const refusal = ownField(metadata, "refusal");
    const declineCause = ownField(metadata, "declineCause");
    let approver: OrchestrationScriptStudioApprover = "auto";
    let reason: string;
    if (typeof refusal === "string" && CODE.test(refusal)) reason = refusal;
    else if (ownField(metadata, "posture") === "plan") reason = "plan_mode";
    else if (declineCause === "no_interactive_channel" || declineCause === "timed_out") reason = declineCause;
    else if (declineCause === "interrupted") {
      approver = "operator";
      reason = "operator_interrupted";
    } else if (owner === undefined) reason = "approval_owner_missing";
    else {
      approver = "operator";
      reason = "operator_declined";
    }
    recorder.recordRefusal({ script, approver, reason, ...(owner !== undefined ? { sessionId: owner.sessionId } : {}) });
  });
}

function ownField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function ownString(value: unknown, key: string): string | undefined {
  const field = ownField(value, key);
  return typeof field === "string" ? field : undefined;
}

function safe<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

// A block comment's text up to its first close marker, or the whole rest of the line when it does not close there. Code
// after the close (for example `/* a */ run()`) would be script bytes, so such a line has no title text.
function commentBody(rest: string): string {
  const close = rest.indexOf("*/");
  if (close === -1) return rest.replace(/^\*+/u, "");
  return rest.slice(close + 2).trim().length > 0 ? "" : rest.slice(0, close).replace(/^\*+|\*+$/gu, "");
}
import { localOnlyFetch } from "@omega/core";
import { textStart } from "../society/text-start.js";
