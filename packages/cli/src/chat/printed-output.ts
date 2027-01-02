/**
 * What a command of the chat prints, for the person. The model gets a form that fits its window (core,
 * command-output-spill.ts); the person gets the lines while the command runs, and every line that the sandbox kept.
 *
 * The chat's `shell` and `terminal_exec` run in a scope that carries the call, and the sandbox of the session hands the
 * output over there. Only a call that somebody asked for is kept, and only its own command: a tool can run others beside it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type {
  JsonValue,
  SandboxCommandResult,
  SandboxRunCommand,
  ToolDefinition,
} from "@omega/core";
import { ownField } from "../own-fields.js";

export interface PrintedOutput {
  readonly stdout: string;
  readonly stderr: string;
  /** How many lines came, when the sandbox did not keep the middle of a very long output. */
  readonly lines?: number;
}

/** Hears a command while it runs. */
export interface OutputListener {
  readonly hear: (stream: "stdout" | "stderr", chunk: string) => void;
  /** The newest part of what came until now; undefined when nothing did. */
  readonly heard: () => string | undefined;
  /** The command has ended, or nobody waits for it any more. */
  readonly end: () => void;
}

interface Call {
  listener: OutputListener | undefined;
  started: boolean;
  printed?: PrintedOutput;
  /** What the tool gave back. */
  result?: JsonValue;
}

/** By the id of the call. */
const calls = new Map<string, Call>();
const thisCall = new AsyncLocalStorage<Call>();

export function isCommandTool(name: string): boolean {
  return name === "shell" || name === "terminal_exec";
}

/** Keep what this call prints until {@link takePrinted}. */
export function keepPrinted(id: string, listener?: OutputListener): void {
  calls.get(id)?.listener?.end();
  calls.set(id, { listener, started: false });
}

/**
 * What the call printed, once. Undefined when its command did not run to its end, or when `content` is not what the tool
 * gave back: whoever changed that had a reason, and the raw output would undo it.
 */
function releaseCall(call: Call | undefined): void {
  if (call === undefined) return;
  call.listener?.end();
  call.listener = undefined;
  delete call.printed;
  delete call.result;
}

export function takePrinted(id: string, content: unknown): PrintedOutput | undefined {
  const call = calls.get(id);
  calls.delete(id);
  const printed = call?.printed;
  const result = call?.result;
  releaseCall(call);
  if (printed === undefined || result === undefined) return undefined;
  return (["stdout", "stderr"] as const).every(
    (stream) => ownText(content, stream) === ownText(result, stream),
  )
    ? printed
    : undefined;
}

/** The newest part of what a call had printed when it was stopped, once. */
export function takeHeard(id: string): string | undefined {
  const call = calls.get(id);
  const text = call?.listener?.heard();
  calls.delete(id);
  releaseCall(call);
  return text;
}

export function forgetPrinted(): void {
  for (const call of calls.values()) releaseCall(call);
  calls.clear();
}

/** A command tool whose calls can be kept; every other tool as it is. */
export function withPrintedOutput(tool: ToolDefinition): ToolDefinition {
  if (!isCommandTool(tool.name)) return tool;
  return {
    ...tool,
    execute: async (input, context) => {
      const call = context.toolCallId === undefined ? undefined : calls.get(context.toolCallId);
      if (call === undefined) return tool.execute(input, context);
      const result = await thisCall.run(call, async () => tool.execute(input, context));
      call.result = result;
      return result;
    },
  };
}

/** The sandbox runs a command: the first one in the scope of a call is its own. */
export async function runPrinted(
  command: SandboxRunCommand,
  run: (command: SandboxRunCommand) => Promise<SandboxCommandResult>,
): Promise<SandboxCommandResult> {
  const call = thisCall.getStore();
  if (call === undefined || call.started) return run(command);
  call.started = true;
  let lines = 0;
  const hear = (stream: "stdout" | "stderr", chunk: string): void => {
    for (let at = chunk.indexOf("\n"); at !== -1; at = chunk.indexOf("\n", at + 1)) lines += 1;
    call.listener?.hear(stream, chunk);
  };
  const result = await run({
    ...command,
    onStdoutChunk: (chunk) => {
      hear("stdout", chunk);
      return command.onStdoutChunk?.(chunk);
    },
    onStderrChunk: (chunk) => {
      hear("stderr", chunk);
      return command.onStderrChunk?.(chunk);
    },
  });
  const { stdout, stderr } = result;
  call.printed = { stdout, stderr, ...(result.truncated === true ? { lines } : {}) };
  return result;
}

function ownText(value: unknown, field: string): string | undefined {
  const text = typeof value === "object" && value !== null ? ownField(value, field) : undefined;
  return typeof text === "string" ? text : undefined;
}
