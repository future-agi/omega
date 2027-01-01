/**
 * answer-before-check.ts: a finished answer stays the turn's answer when only the extra check after it could not run.
 *
 * After a change, a run given as an argument is asked once to run the tests, although its answer is written. When the request for
 * that failed (the account lost the model, the network went away), the whole turn counted as failed: exit code 1 and "The message was
 * not answered", for work that was done and reported.
 *
 * Kept is only what the check has not put in doubt. Where the agent did anything after its answer but look and run tests that passed,
 * the answer may speak of a state that is gone, and the turn fails as before.
 */
import type { Message, ModelUsage, RunOutput, ToolResult, TraceEvent } from "@omega/core";
import { ownField } from "../own-fields.js";
import { shellCommandOnlyLooks } from "./tui/red-green-shell.js";
import { testInvocation } from "./tui/red-green-invocation.js";
import { contentToText } from "./utils.js";

/**
 * What the runtime asks for after an answer it has no objection to. The other reasons to go on (a missing file, an action that
 * was promised and not done, a verifier that found something) say that the answer is wrong, so it is not kept then.
 */
const ONLY_A_CHECK: ReadonlySet<string> = new Set([
  "verify_before_finish",
  "pre_finish_verify",
  "pid_final_verify",
]);

const LOOKING_TOOLS: ReadonlySet<string> = new Set([
  "file_read",
  "file_list",
  "find_files",
  "grep",
]);

export interface AnswerBeforeCheck {
  /** The transcript of the run as far as the runtime made it. */
  committed(messages: readonly Message[]): void;
  /** One model reply of the run, for what the turn cost. */
  heard(response: { readonly usage?: ModelUsage | undefined }): void;
  saw(result: ToolResult): void;
  trace(event: Pick<TraceEvent, "kind" | "runId" | "traceId">): void;
  /** The run's output with the answer from before the check; undefined when there is none, or it is in doubt. */
  output(run: { readonly agentId: string; readonly sessionId: string }): RunOutput | undefined;
}

/** For one run of one turn. */
export function createAnswerBeforeCheck(): AnswerBeforeCheck {
  let messages: readonly Message[] = [];
  const results = new Map<string, ToolResult>();
  const usage: Record<string, unknown> = {};
  let started: { readonly runId: string; readonly traceId: string } | undefined;
  return {
    committed(now) {
      messages = [...now];
    },
    heard(response) {
      for (const [key, value] of Object.entries(response.usage ?? {}))
        if (typeof value === "number")
          usage[key] = (typeof usage[key] === "number" ? usage[key] : 0) + value;
    },
    saw(result) {
      results.set(result.id, result);
    },
    trace(event) {
      if (event.kind === "run.started") started ??= { runId: event.runId, traceId: event.traceId };
    },
    output({ agentId, sessionId }) {
      const kept = answerBeforeCheck(messages, results);
      if (kept === undefined || started === undefined) return undefined;
      return {
        id: started.runId,
        traceId: started.traceId,
        agentId: agentId as RunOutput["agentId"],
        sessionId,
        content: kept.content,
        messages: [...kept.messages],
        toolResults: [...results.values()],
        learningItems: [],
        memoriesWritten: [],
        ...(Object.keys(usage).length > 0 ? { usage: usage as ModelUsage } : {}),
        metadata: { extraCheck: { status: "not_finished" } },
      };
    },
  };
}

/** The last answer in front of a mere check, with the transcript up to it. */
export function answerBeforeCheck(
  messages: readonly Message[],
  results: ReadonlyMap<string, ToolResult>,
): { readonly content: Message["content"]; readonly messages: readonly Message[] } | undefined {
  const asked = messages
    .map(
      ({ role, metadata }) => role === "user" && typeof metadata?.runtimeContinuation === "string",
    )
    .lastIndexOf(true);
  if (asked < 1 || !ONLY_A_CHECK.has(String(messages[asked]!.metadata!.runtimeContinuation)))
    return undefined;
  const answer = messages[asked - 1]!;
  if (answer.role !== "assistant" || (answer.toolCalls?.length ?? 0) > 0) return undefined;
  if (contentToText(answer.content).trim() === "") return undefined;
  const after = messages.slice(asked + 1);
  // A person who wrote in between asked for something else.
  if (after.some(({ role }) => role === "user")) return undefined;
  const calls = after.flatMap(({ toolCalls }) => toolCalls ?? []);
  const known = new Set(
    messages
      .slice(0, asked)
      .flatMap(({ toolCalls }) => toolCalls ?? [])
      .map(({ id }) => id),
  );
  const saidOf = new Set(calls.map(({ id }) => id));
  // A call whose step was not written down before the run ended still ran.
  if ([...results.keys()].some((id) => !known.has(id) && !saidOf.has(id))) return undefined;
  if (!calls.every((call) => leavesTheAnswer(call, results.get(call.id)))) return undefined;
  return { content: answer.content, messages: messages.slice(0, asked) };
}

/** Whether the answer still stands after this call: it only looked, or it ran tests and they passed. */
function leavesTheAnswer(
  call: { readonly name: string; readonly arguments: unknown },
  result: ToolResult | undefined,
): boolean {
  if (result === undefined || !result.ok) return false;
  if (LOOKING_TOOLS.has(call.name)) return true;
  if (call.name !== "shell") return false;
  const { content } = result;
  if (content === null || typeof content !== "object" || Array.isArray(content)) return false;
  const command = ownField(call.arguments as object, "command");
  if (typeof command !== "string" || ownField(content, "background") === true) return false;
  if (shellCommandOnlyLooks(command)) return true;
  const run = testInvocation({
    name: call.name,
    ok: true,
    detail: command,
    arguments: call.arguments,
  });
  return (
    run !== undefined &&
    run.pure &&
    run.exitIsTheTests &&
    ownField(content, "exitCode") === 0 &&
    ownField(content, "timedOut") !== true
  );
}
