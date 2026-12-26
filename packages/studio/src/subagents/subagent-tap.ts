// A run's subagents, live: one concern. Core records a subagent session's start, its end and a refusal by a cap
// (`subagent.started`, `.finished`, `.failed`, `.timed_out`, `.cancelled`, `.refused`) only in the trace sink it is
// given. Studio wraps the app's sink: each such event recorded while a Studio run executes is stored at once in that
// run's log as a Studio event of kind `studio.subagent` (through attempt-taps.ts; outside an attempt it does nothing),
// value-free: the session and run ids, the parent session, the task (cut to 200 characters), the profile name, the
// runtime, the duration, the exit code and a refusal's code and message. A terminal event that names its command (a
// spawn the supervisor or runner started directly) also keeps its stdout preview, masked (its command path and
// directory, cwd and arguments become [masked], and secrets are masked as the trace export masks them, secrets first) and then
// cut to 500 characters; a value-free
// one (a spawn a tool started: `program` and `argCount`, no `command`) keeps no output. The command, its arguments,
// the working directory, env, stdin, stderr and summary stay in the trace. The trace record is awaited first and
// unchanged. A sink is wrapped once, however many runs share it. Fields are read only when they are the event data's
// own.

import path from "node:path";
import { knownSecretValuesNow, redactSecretsInText, type JsonObject, type TraceEvent, type TraceSink } from "@omega/core";
import { STUDIO_SUBAGENT_EVENT_KIND, STUDIO_SUBAGENT_OUTPUT_CHARS, STUDIO_SUBAGENT_TASK_CHARS, type StudioSubagentEvent, type StudioSubagentPhase } from "@omega/studio-protocol";
import type { StudioRunEventEmitter } from "../handoffs/delegation-tap.js";

const tapped = new WeakSet<object>();

const PHASES: Readonly<Record<string, StudioSubagentPhase>> = {
  "subagent.started": "started", "subagent.finished": "finished", "subagent.failed": "failed", "subagent.timed_out": "timed_out",
  "subagent.cancelled": "cancelled", "subagent.refused": "refused"
};

/** Wraps `trace.record` so the subagent events of runs Studio executes are stored in their run's log through `emit`. */
export function tapStudioSubagents(trace: TraceSink | undefined, emit: StudioRunEventEmitter): void {
  if (trace === undefined || tapped.has(trace)) return;
  const record = trace.record.bind(trace);
  try {
    (trace as { record: TraceSink["record"] }).record = async (event: TraceEvent) => {
      await record(event);
      const subagent = studioSubagentEventOf(event);
      if (subagent !== undefined) emit(STUDIO_SUBAGENT_EVENT_KIND, subagent as unknown as JsonObject);
    };
    tapped.add(trace);
  } catch { /* a frozen sink: subagents stay in the trace only */ }
}

/** What a subagent trace event says for Studio, value-free; undefined for any other kind or one that names no session. */
export function studioSubagentEventOf(event: TraceEvent): StudioSubagentEvent | undefined {
  const phase = Object.hasOwn(PHASES, event.kind) ? PHASES[event.kind] : undefined;
  if (phase === undefined) return undefined;
  const data = objectOf(event.data);
  if (data === undefined) return undefined;
  const metadata = objectOf(own(data, "metadata"));
  const started = phase === "started";
  const refused = phase === "refused";
  const sessionId = refused ? text(own(data, "sessionId")) : started && metadata !== undefined ? text(own(metadata, "subagentSessionId")) : null;
  const subagentRunId = refused ? null : text(own(data, started ? "subagentRunId" : "id"));
  if (sessionId === null && subagentRunId === null) return undefined;
  const task = text(own(data, refused ? "task" : "taskPreview"));
  return {
    phase, sessionId, subagentRunId,
    parentSessionId: phase === "started" || refused ? text(own(data, "parentSubagentSessionId")) : null,
    task: task === null ? null : textStart(task, STUDIO_SUBAGENT_TASK_CHARS),
    profileName: text(own(data, "profileName")),
    runtime: text(own(data, "runtime")),
    at: event.timestamp,
    durationMs: started || refused ? null : count(own(data, "durationMs")),
    exitCode: started || refused ? null : integer(own(data, "exitCode")),
    code: refused ? text(own(data, "code")) : null,
    message: refused ? text(own(data, "message")) : null,
    childRunId: metadata === undefined ? null : text(own(metadata, "childRunId")),
    ...(started || refused ? {} : outputOf(data))
  };
}

/** A terminal event's output for Studio: a stdout preview only when the event names its command (not value-free), masked, then cut. */
function outputOf(data: object): { readonly valueFree: boolean; readonly outputPreview: string | null } {
  const command = own(data, "command") !== undefined;
  const program = own(data, "program") !== undefined;
  const evidence = objectOf(own(data, "evidence"));
  const stdout = command && !program && evidence !== undefined ? own(evidence, "stdoutPreview") : undefined;
  return { valueFree: program && !command, outputPreview: typeof stdout === "string" ? textStart(maskedOutput(stdout, data), STUDIO_SUBAGENT_OUTPUT_CHARS) : null };
}

const MASK = "[masked]";

/**
 * Output masked as a value-free trace masks a tool spawn's text: the command given with a directory, that directory,
 * the working directory as given and resolved against the process directory, and each argument of 3 or more
 * characters become [masked], longest first. The trace export's secret masking runs first, on the whole text: the
 * secret values the process environment holds, and secret shapes. Arguments are masked after it, so an argument that
 * sits inside a secret cannot split the secret and hide it from the redaction.
 */
function maskedOutput(stdout: string, data: object): string {
  const commandValue = own(data, "command");
  const cwdValue = own(data, "cwd");
  const argsValue = own(data, "args");
  const values: string[] = [];
  if (typeof commandValue === "string") {
    const trimmed = commandValue.trim();
    if (/[\\/]/.test(trimmed)) values.push(trimmed, path.dirname(trimmed));
  }
  if (typeof cwdValue === "string" && cwdValue.trim() !== "" && cwdValue !== ".") values.push(cwdValue, path.resolve(process.cwd(), cwdValue));
  if (Array.isArray(argsValue)) for (const arg of argsValue) if (typeof arg === "string") values.push(arg);
  // Secrets first: masking an argument that sits inside a secret would split it and leave fragments the redaction misses.
  const redacted = redactSecretsInText(stdout, { values: knownSecretValuesNow() });
  return [...new Set(values)].filter((value) => value.length >= 3 && value !== "/").sort((a, b) => b.length - a.length)
    .reduce((text, value) => replaceEvery(text, value), redacted);
}

/** `text` with every occurrence of `value` replaced by [masked], by index (no String-separator dispatch). */
function replaceEvery(text: string, value: string): string {
  let out = "";
  let from = 0;
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, from)) {
    out += text.slice(from, at) + MASK;
    from = at + value.length;
  }
  return out + text.slice(from);
}

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function objectOf(value: unknown): object | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}
import { textStart } from "../whole-text.js";
