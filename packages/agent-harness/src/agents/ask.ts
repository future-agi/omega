/**
 * Ask a person: a host-declared tool that suspends the durable run with a question and a JSON Schema, and runs only
 * with an answer that matched the schema. The answer is untrusted input: it is size-capped and validated before
 * anything runs, it stays out of error messages, events, traces and the decision record, and it reaches only
 * the tool's own `run` handler (or, without one, the model as the tool result).
 */
import { createHash } from "node:crypto";
import { canonicalJson, defineTool, validateAgainstSchema, type JsonObject, type JsonValue, type ToolDefinition } from "@omega/core";

/** The most bytes of one serialized answer. */
export const OMEGA_ASK_ANSWER_MAX_BYTES = 65_536;
const NAME = /^[a-z][a-z0-9_]{0,31}$/;
export const ASK_TOOL_PREFIX = "omega_ask_";
const MAX_ASKS = 8;
const MAX_QUESTION_CHARS = 2000;
const MAX_SCHEMA_BYTES = 16_384;

/** What a pending ask shows the person: the question and the schema the answer must match. */
export interface OmegaAgentAskPrompt {
  readonly question: string;
  readonly schema: JsonObject;
}

/** One host-declared question. Its tool is named `omega_ask_<name>`. */
export interface OmegaAgentAskTool {
  /** 1-32 of a-z, 0-9 or '_', starting with a letter. */
  readonly name: string;
  /** What the model may use the tool for; shown in the tool's description. */
  readonly description: string;
  /** The question put to the person, up to 2000 characters. */
  readonly question: string;
  /** JSON Schema the answer must match, up to 16 KiB serialized. The answer is refused before the run continues when it does not. */
  readonly answerSchema: JsonObject;
  /**
   * Receives the validated answer. Its return value is the tool result the model sees. Absent: the tool result is
   * the answer itself. Do not use an ask for credentials, tokens or other secrets: with a `run` handler the answer
   * goes to `run` and stays out of the transcript, and without one the answer is the tool result and is written to
   * the transcript. Keep secrets out of the return value when the model must not see them.
   */
  readonly run?: (answer: JsonValue, context: { readonly sessionId: string; readonly signal: AbortSignal }) => JsonValue | Promise<JsonValue>;
}

export interface ResolvedAsk {
  /** By tool name (`omega_ask_<name>`). */
  readonly specs: ReadonlyMap<string, OmegaAgentAskTool>;
  readonly toolNames: readonly string[];
  /** Session identity: the names and a digest of every question and schema, so a resume cannot change either. */
  readonly feature: JsonObject;
}

export function resolveAskOptions(input: unknown, durableApprovals: boolean): ResolvedAsk | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_ASKS) throw new Error(`ask must list 1-${MAX_ASKS} questions`);
  if (!durableApprovals) throw new Error("ask requires durableApprovals: true");
  const specs = new Map<string, OmegaAgentAskTool>();
  for (const item of input as unknown[]) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new Error("each ask must be an object");
    const spec = item as OmegaAgentAskTool;
    if (typeof spec.name !== "string" || !NAME.test(spec.name)) throw new Error("ask name must be 1-32 of a-z, 0-9 or '_', starting with a letter");
    if (typeof spec.description !== "string" || !spec.description.trim() || spec.description.length > 500) throw new Error(`ask ${spec.name}: description must be 1-500 characters`);
    if (typeof spec.question !== "string" || !spec.question.trim() || spec.question.length > MAX_QUESTION_CHARS) throw new Error(`ask ${spec.name}: question must be 1-${MAX_QUESTION_CHARS} characters`);
    const schema = spec.answerSchema;
    if (schema === null || typeof schema !== "object" || Array.isArray(schema)) throw new Error(`ask ${spec.name}: answerSchema must be a JSON Schema object`);
    if (Buffer.byteLength(JSON.stringify(schema)) > MAX_SCHEMA_BYTES) throw new Error(`ask ${spec.name}: answerSchema is larger than ${MAX_SCHEMA_BYTES} bytes`);
    if (spec.run !== undefined && typeof spec.run !== "function") throw new Error(`ask ${spec.name}: run must be a function`);
    const tool = `${ASK_TOOL_PREFIX}${spec.name}`;
    if (specs.has(tool)) throw new Error(`ask name "${spec.name}" is repeated`);
    specs.set(tool, spec);
  }
  const toolNames = [...specs.keys()].sort();
  const digest = createHash("sha256").update(canonicalJson(toolNames.map((tool) => {
    const spec = specs.get(tool)!;
    return { name: spec.name, question: spec.question, schema: spec.answerSchema } as unknown as JsonValue;
  }))).digest("hex");
  return { specs, toolNames, feature: { ask: { names: toolNames, digest } } };
}

/** Why an answer is refused: a fixed sentence plus schema paths, with no part of the value. */
export function askAnswerProblem(schema: JsonObject, value: unknown): string | undefined {
  let bytes: number;
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return "the answer is not JSON";
    bytes = Buffer.byteLength(text);
  } catch { return "the answer is not JSON"; }
  if (bytes > OMEGA_ASK_ANSWER_MAX_BYTES) return `the answer is larger than ${OMEGA_ASK_ANSWER_MAX_BYTES} bytes`;
  const verdict = validateAgainstSchema(value, schema);
  if (verdict.valid) return undefined;
  const paths = [...new Set(verdict.errors.map((error) => error.path || "/"))].slice(0, 5);
  return `the answer does not match the schema (at ${paths.join(", ")})`;
}

/**
 * Answers granted to approved ask calls of one run (one instance per run), taken once each by the tool's execution.
 * Core hands the tool its own call id as `input.callId`, after the model's arguments, so a model cannot name another call's answer.
 */
export class AskAnswers {
  private readonly granted = new Map<string, JsonValue>();
  grant(callId: string, value: JsonValue): void { this.granted.set(callId, structuredClone(value)); }
  take(callId: unknown): JsonValue | undefined {
    if (typeof callId !== "string") return undefined;
    const value = this.granted.get(callId);
    this.granted.delete(callId);
    return value;
  }
}

export function askToolDefinition(spec: OmegaAgentAskTool, answers: AskAnswers): ToolDefinition {
  const name = `${ASK_TOOL_PREFIX}${spec.name}`;
  return defineTool({
    name,
    description: `${spec.description}\nAsks a person: "${spec.question}" The run waits for their answer.`,
    inputSchema: { type: "object", properties: { note: { type: "string", maxLength: 500 } }, additionalProperties: false },
    annotations: { risk: "medium", openWorld: false, approval: { mode: "always", reason: "Waits for a person's answer" }, metadata: { executionOrder: "serial" } },
    async execute(input: JsonObject, context): Promise<JsonValue> {
      const value = answers.take(input.callId);
      if (value === undefined) throw new Error("No recorded answer for this question");
      // Checked again against the handle's own schema, not only the stored one.
      const problem = askAnswerProblem(spec.answerSchema, value);
      if (problem) throw new Error("The recorded answer does not match the question's schema");
      if (!spec.run) return value;
      return spec.run(value, { sessionId: context.sessionId, signal: context.signal ?? new AbortController().signal });
    }
  });
}
