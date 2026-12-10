import { redactFindings, scanSecretsAndPii, type GuardFinding } from "@omega/memory";
import { traceEvent } from "./tracing.js";
import { markCoreRefusal } from "./refusal-provenance.js";
import { extractStructuredOutput, structuredOutputText } from "./structured-output-extraction.js";
import type {
  AgentSpec,
  ContentPart,
  GuardrailOutcome,
  JsonObject,
  JsonValue,
  GuardrailPolicy,
  GuardrailStage,
  RunOutput,
  RuntimeContext,
  TraceSink
} from "./types.js";

/**
 * Executable guardrails. An agent's `guardrails` declare rules by id, description and severity; a
 * check attached to an id makes the runtime enforce that rule. Input checks read the run's new user
 * turn before the first model call by default, or concurrently with it in opt-in parallel mode;
 * output checks read the final answer before it is returned,
 * stored in memory or kept in the transcript. A guardrail with no check (attached by id, or built in through `builtin`) is reported `unenforced`; strict runs (the default) refuse a `block` one.
 */

// Snapshots are deeply frozen at runtime; a shallow type avoids unbounded expansion of recursive JsonValue.
type GuardrailReadonly<T> = Readonly<T>;

/** What a check is given: the text, structured subjects, the declared guardrail and the run. */
export interface GuardrailCheckContext {
  /** `input` for the run's new user turn, `output` for the final answer, `tool_call` for a tool call's arguments, `tool_result` for the value the model reads for a tool result. */
  readonly stage: GuardrailStage;
  /** The text being checked. For multimodal content, the text parts joined with a newline. */
  readonly text: string;
  /** Original new-turn content parts, before redaction, as detached deeply frozen copies. A string input becomes one text part. Supplied by the runtime at both stages; optional for manually constructed contexts. */
  readonly inputItems?: readonly GuardrailReadonly<ContentPart>[];
  /** Parsed JSON for an output-stage check when the effective output schema is configured (including runJson overrides and tool strategy) and the current content parses, using runJson's full multipart projection and candidate selection. `text` remains text-only. Deeply frozen; not the custom runJson parser's return value. Schema validation/repair still belongs to runJson. */
  readonly parsedOutput?: GuardrailReadonly<JsonValue>;
  /** The guardrail as the agent declares it. */
  readonly guardrail: GuardrailPolicy;
  /** The agent that is running. */
  readonly agent: AgentSpec;
  /** The run's ids and identity. */
  readonly context: RuntimeContext;
  /** The run's abort signal (`RunInput.signal`, else the run option), composed with tripwire cancellation in parallel mode. Pass it to service calls. */
  readonly signal?: AbortSignal;
  /** The tool being called; set only at `tool_call` and `tool_result`. */
  readonly tool?: { readonly name: string; readonly callId: string };
}

/**
 * A check's decision. `pass` lets the text through. `block` ends the run with a refusal when the
 * guardrail's severity is `block`, and is only recorded (`flagged`) when it is `warn` or `info`.
 * `redact` replaces the text with `text` and the run goes on, whatever the severity.
 */
export type GuardrailVerdict =
  | { readonly action: "pass" }
  | {
      readonly action: "block";
      /** Why, for the result, the trace and logs. */
      readonly reason: string;
      /** The refusal the run returns as its answer. Default: `The "<id>" guardrail blocked this request.` (or `answer.`). */
      readonly message?: string;
    }
  | { readonly action: "redact"; readonly text: string; readonly reason?: string };

/** A check: reads one text and returns a verdict. A check that throws fails the run. */
export type GuardrailCheckFunction = (context: GuardrailCheckContext) => GuardrailVerdict | Promise<GuardrailVerdict>;

/**
 * A check for the guardrail whose `id` an agent declares in `guardrails`. It runs only for agents
 * that declare that id, at the declared severity.
 */
export interface GuardrailCheck {
  /** The id of the declared guardrail this check enforces. */
  readonly id: string;
  /** Where the check runs: only `input` and `output` when absent. A check written for prose could deny every tool call if it received JSON arguments. List `tool_call` and `tool_result` to opt in. An empty list throws. */
  readonly stages?: readonly GuardrailStage[];
  /**
   * Input checks block before startup by default. `parallel` overlaps the first model turn, holds
   * response callbacks, content-bearing traces and context capture pending a pass from all checks, and
   * cancels on a block. Startup integrations without a private transaction (memory recall, sandbox factories,
   * host middleware, context/embodiment/forge/skill hooks and speech) wait for the verdict instead.
   * Traces drain in order as soon as all checks pass, without waiting for model completion. Pending
   * trace snapshots (including exporter details) are bounded to 1000 records / 1 MiB serialized UTF-8,
   * reserving one record / 1 KiB for a content-free `model.stream.raw` summary with
   * `data.speculativeTraceBuffer` counts. After overflow, raw/started/retracted diagnostics become
   * counts only; a content-bearing or other record fails closed with `OmegaGuardrailBlockedError`
   * (`parallel-input-trace-buffer`). Refusal/cancellation discards the pending prefix and counts.
   * Caller cancellation interrupts pending outcome telemetry; an already-known tripwire still throws
   * `OmegaGuardrailBlockedError`, without waiting for the exporter or writing subsequent outcomes.
   * Parallel input checks cannot redact. Output checks run sequentially.
   */
  readonly executionMode?: "blocking" | "parallel";
  /** The check itself. */
  readonly check: GuardrailCheckFunction;
}

/** A refused `app.runJson` call or a parallel input tripwire. `code` is `"guardrail_blocked"`. Blocking `run` calls retain their refusal result. */
export class OmegaGuardrailBlockedError extends Error {
  readonly code = "guardrail_blocked" as const;
  constructor(
    /** The guardrail that blocked the run. */
    readonly outcome: GuardrailOutcome,
    /** The run, with the refusal as its content. */
    readonly run: RunOutput
  ) {
    super(`Guardrail "${outcome.guardrailId}" blocked the ${outcome.stage === "input" ? "request" : outcome.stage === "output" ? "answer" : outcome.stage === "tool_call" ? "tool call" : "tool result"}: ${outcome.reason}`);
    this.name = "OmegaGuardrailBlockedError";
  }
}

/**
 * The checks a runtime knows: shared ones by guardrail id (the `guardrailChecks` runtime option), and
 * per-agent ones attached with `agent()`, which win for their agent.
 */
export class GuardrailCheckRegistry {
  private readonly shared = new Map<string, GuardrailCheck>();
  private readonly byAgent = new Map<string, ReadonlyMap<string, GuardrailCheck>>();

  constructor(checks: readonly GuardrailCheck[] = []) {
    for (const check of assertGuardrailChecks(checks)) {
      this.shared.set(check.id, check);
    }
  }

  /** Replaces the checks attached to one agent; an empty list removes them. Two checks with one id throw. */
  setAgentChecks(agentId: string, checks: readonly GuardrailCheck[]): void {
    if (checks.length === 0) {
      this.byAgent.delete(agentId);
      return;
    }
    this.byAgent.set(agentId, new Map(assertGuardrailChecks(checks).map((check) => [check.id, check])));
  }

  /** The check for one declared guardrail of one agent, or `undefined` when none is attached. */
  resolve(agentId: string, guardrailId: string): GuardrailCheck | undefined {
    return this.byAgent.get(agentId)?.get(guardrailId) ?? this.shared.get(guardrailId);
  }

  /** True when any agent has its own checks attached (registered with the agent or carried by a workflow); an empty list attaches none. */
  hasAgentChecks(): boolean {
    return this.byAgent.size > 0;
  }

  /** True when no check is registered at all, so a run can skip the guardrail stages. */
  get empty(): boolean {
    return this.shared.size === 0 && this.byAgent.size === 0;
  }
}

/**
 * Throws on a malformed list of checks: an empty id, a check that is not a function, an empty or
 * unknown `stages` entry, or two checks with one id (`Guardrail check already registered: <id>`).
 */
export function assertGuardrailChecks(checks: readonly GuardrailCheck[]): readonly GuardrailCheck[] {
  const ids = new Set<string>();
  for (const check of checks) {
    assertGuardrailCheck(check);
    if (ids.has(check.id)) {
      throw new Error(`Guardrail check already registered: ${check.id}`);
    }
    ids.add(check.id);
  }
  return checks;
}

function assertGuardrailCheck(check: GuardrailCheck): void {
  if (typeof check?.id !== "string" || check.id.length === 0) {
    throw new TypeError("A guardrail check needs a non-empty id.");
  }
  if (typeof check.check !== "function") {
    throw new TypeError(`Guardrail check "${check.id}" needs a check function.`);
  }
  const executionMode = ownField(check, "executionMode");
  if (executionMode !== undefined && executionMode !== "blocking" && executionMode !== "parallel") {
    throw new TypeError(`Guardrail check "${check.id}" has an unknown execution mode: ${String(executionMode)}.`);
  }
  if (ownField(check, "stages") !== undefined && ownField(check, "stages")!.length === 0) { // the check's own stages (PPOLL-RUNTIME-OPTS)
    throw new TypeError(`Guardrail check "${check.id}" has no stages: leave \`stages\` out to check input and output, or list "input", "output" or both.`);
  }
  for (const stage of ownField(check, "stages") ?? []) {
    if (!GUARDRAIL_STAGES.has(stage)) {
      throw new TypeError(`Guardrail check "${check.id}" has an unknown stage: ${String(stage)}.`);
    }
  }
}

const GUARDRAIL_STAGES: ReadonlySet<string> = new Set(["input", "output", "tool_call", "tool_result"]);

/** The built-in check a spec file asks for with `builtin`, or `undefined` when it names none. */
function declaredCheck(guardrail: GuardrailPolicy): GuardrailCheck | undefined {
  if (guardrail.builtin === undefined) return undefined;
  const check =
    guardrail.builtin === "secrets" ? secretsCheck()
    : guardrail.builtin === "pii" ? piiCheck()
    : patternCheck(guardrail.pattern ?? "(?!)", { reason: `Matched the "${guardrail.id}" pattern.` });
  const stages = ownField(guardrail, "stages") ?? (guardrail.builtin === "secrets" ? ["input", "output", "tool_call", "tool_result"] as const : ["input", "output"] as const);
  return { id: guardrail.id, check, stages };
}

/** The result of one stage: the text to use next, recorded outcomes, and an optional block. */
export interface GuardrailStageResult {
  readonly content: string | ContentPart[];
  readonly outcomes: readonly GuardrailOutcome[];
  readonly blocked?: { readonly outcome: GuardrailOutcome; readonly message: string };
}

interface GuardrailStageOptions {
  readonly registry: GuardrailCheckRegistry;
  readonly agent: AgentSpec;
  readonly stage: GuardrailStage;
  readonly content: string | ContentPart[];
  readonly inputItems?: GuardrailCheckContext["inputItems"];
  /** Effective schema supplied by strategies that do not advertise a native response format. */
  readonly outputSchema?: JsonObject | undefined;
  readonly context: RuntimeContext;
  readonly signal?: AbortSignal | undefined;
  readonly strict?: boolean | undefined;
  /** Select one input lane; absent retains sequential stage execution. Ignored for output. */
  readonly executionMode?: "blocking" | "parallel";
}

type SelectedGuardrail = { readonly guardrail: GuardrailPolicy; readonly attached: GuardrailCheck };

/** Whether this agent has an explicitly parallel, input-stage check. */
export function hasParallelInputGuardrails(registry: GuardrailCheckRegistry, agent: AgentSpec): boolean {
  return (agent.guardrails ?? []).some((guardrail) => {
    const attached = registry.resolve(agent.id, guardrail.id);
    return attached !== undefined && ownField(attached, "executionMode") === "parallel" &&
      (ownField(attached, "stages") ?? ["input", "output"]).includes("input");
  });
}

/**
 * Runs a stage in declaration order, feeding redactions forward. The runtime selects blocking input
 * checks before startup and parallel checks alongside inference. Parallel checks share one subject,
 * all must accept before tools/answers proceed, and the first block settles without waiting for peers.
 */
export async function runGuardrailStage(options: GuardrailStageOptions): Promise<GuardrailStageResult | undefined> {
  const { registry, agent, stage } = options;
  const mode = stage === "input" ? ownField(options, "executionMode") : undefined;
  const unenforced = stage === "input" && mode !== "parallel" ? unenforcedGuardrailOutcomes(registry, agent, options.strict !== false) : [];
  const selected: SelectedGuardrail[] = [];
  for (const guardrail of agent.guardrails ?? []) {
    const attached = registry.resolve(agent.id, guardrail.id) ?? declaredCheck(guardrail);
    if (attached === undefined || !(ownField(attached, "stages") ?? ["input", "output"]).includes(stage)) continue;
    if (mode !== undefined && (ownField(attached, "executionMode") ?? "blocking") !== mode) continue;
    selected.push({ guardrail, attached });
  }
  if (selected.length === 0 && unenforced.length === 0) return undefined;
  const subjects = { ...options, inputItems: ownField(options, "inputItems") ?? (stage === "input" ? guardrailInputItems(options.content) : undefined) };
  if (mode !== "parallel") return checkGuardrails(subjects, selected, unenforced);
  return new Promise<GuardrailStageResult>((resolve, reject) => {
    const results = new Map<SelectedGuardrail, GuardrailStageResult>();
    let remaining = selected.length;
    let settled = false;
    for (const entry of selected) {
      void checkGuardrails(subjects, [entry], []).then((result) => {
        if (settled) return;
        results.set(entry, result);
        remaining -= 1;
        if (result.blocked === undefined && remaining > 0) return;
        settled = true;
        resolve({ content: result.blocked?.message ?? options.content,
          outcomes: selected.flatMap((entry) => results.get(entry)?.outcomes ?? []),
          ...(result.blocked !== undefined ? { blocked: result.blocked } : {}) });
      }, (error: unknown) => { if (!settled) { settled = true; reject(error); } });
    }
  });
}

async function checkGuardrails(options: GuardrailStageOptions, selected: readonly SelectedGuardrail[], unenforced: readonly GuardrailOutcome[]): Promise<GuardrailStageResult> {
  const { agent, stage, context, signal } = options;
  const inputItems = ownField(options, "inputItems");
  const parallel = stage === "input" && ownField(options, "executionMode") === "parallel";
  let content = options.content;
  const outcomes: GuardrailOutcome[] = [...unenforced];
  for (const { guardrail, attached } of selected) {
    if (parallel) signal?.throwIfAborted();
    const text = contentText(content);
    const parsedOutput = stage === "output" ? parsedGuardrailOutput(agent, content, ownField(options, "outputSchema")) : undefined;
    const verdict = await attached.check({ stage, text, guardrail, agent, context,
      ...(inputItems !== undefined ? { inputItems } : {}),
      ...(parsedOutput !== undefined ? { parsedOutput } : {}),
      ...(signal !== undefined ? { signal } : {}) });
    if (parallel) signal?.throwIfAborted();
    const base = { guardrailId: guardrail.id, stage, severity: guardrail.severity } as const;
    switch (verdictAction(verdict)) { // the verdict's own fields only (PPOLL-RUNTIME-OPTS-b)
      case "pass":
        if (parallel) outcomes.push({ ...base, action: "passed", reason: `Passed the "${guardrail.id}" parallel input guardrail.` });
        continue;
      case "redact": {
        if (parallel) throw new TypeError(`Guardrail check "${guardrail.id}" must use blocking execution mode to redact input.`);
        const redact = verdict as Extract<GuardrailVerdict, { action: "redact" }>;
        const text = ownField(redact, "text"); if (typeof text !== "string") break;
        content = replaceContentText(content, text);
        outcomes.push({ ...base, action: "redacted", reason: ownField(redact, "reason") ?? `Redacted by the "${guardrail.id}" guardrail.` });
        continue;
      }
      case "block": {
        const block = verdict as Extract<GuardrailVerdict, { action: "block" }>;
        const ownReason = ownField(block, "reason"); const reason = typeof ownReason === "string" && ownReason.length > 0 ? ownReason : `Blocked by the "${guardrail.id}" guardrail.`;
        if (guardrail.severity !== "block") {
          outcomes.push({ ...base, action: "flagged", reason });
          continue;
        }
        const outcome: GuardrailOutcome = { ...base, action: "blocked", reason };
        outcomes.push(outcome);
        const message = ownField(block, "message") ?? `The "${guardrail.id}" guardrail blocked this ${stage === "input" ? "request" : stage === "output" ? "answer" : stage === "tool_call" ? "tool call" : "tool result"}.`;
        return { content: message, outcomes, blocked: { outcome, message } };
      }
    }
    throw new TypeError(`Guardrail check "${guardrail.id}" returned no verdict: return { action: "pass" | "block" | "redact" }.`);
  }
  return { content, outcomes };
}

/** Records one trace event per outcome: ids, stage, severity and reason, never the checked text. */
export async function recordGuardrailOutcomes(
  trace: TraceSink,
  traceId: string,
  runId: string,
  outcomes: readonly GuardrailOutcome[]
): Promise<void> {
  for (const outcome of outcomes) {
    // Keep the check's original block verdict in the trace when only the draft was discarded.
    const draftDisposition = ownField(outcome, "draftDisposition");
    const verdict = draftDisposition === "discarded" ? "blocked" : outcome.action;
    await trace.record(
      traceEvent(traceId, runId, `guardrail.${verdict}`, {
        guardrailId: outcome.guardrailId,
        stage: outcome.stage,
        ...(draftDisposition !== undefined ? { draftDisposition } : {}),
        severity: outcome.severity,
        reason: outcome.reason
      })
    );
  }
}

/** `RunOutput.guardrails` as JSON, for the projections that copy a run: workflow steps and durable runs. */
export function guardrailOutcomesJson(outcomes: readonly GuardrailOutcome[] | undefined): { readonly guardrails?: JsonObject[] } {
  if (outcomes === undefined || outcomes.length === 0) return {};
  return {
    guardrails: outcomes.map((outcome) => {
      const { guardrailId, stage, severity, action, reason } = outcome;
      const draftDisposition = ownField(outcome, "draftDisposition");
      return { guardrailId, stage, severity, action, reason, ...(draftDisposition !== undefined ? { draftDisposition } : {}) };
    })
  };
}

function verdictAction(value: unknown): unknown { // was isVerdict: the verdict's own `action` (PPOLL-RUNTIME-OPTS-b)
  return typeof value === "object" && value !== null ? ownField(value, "action") : undefined;
}

/** Snapshot the original turn once, before any input check can redact it. */
export function guardrailInputItems(content: string | ContentPart[]): readonly GuardrailReadonly<ContentPart>[] {
  const parts = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
  return freezeGuardrailValue(parts.map((part) => {
    // Content parts are structural: class/base getters and transparent Proxies are supported.
    // Materialize their declared fields before copying, rather than letting structuredClone drop them.
    const type = ownField(part, "type");
    const snapshot = Object.assign(Object.create(null) as Record<string, unknown>, { type });
    const fields = type === "text" ? ["text"] : type === "event" ? ["name", "payload"]
      : ["data", "url", "imageDetail", "filename"];
    for (const key of ["mimeType", "metadata", ...fields]) {
      const value = ownField(part, key);
      if (value !== undefined) snapshot[key] = copyGuardrailJson(value);
    }
    return snapshot as unknown as ContentPart;
  }));
}

/** Detach JSON fields without consulting prototype fields or retaining caller-owned nested objects. */
function copyGuardrailJson(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (let index = 0; index < (ownField(value, "length") ?? 0); index++) {
      copy.push(copyGuardrailJson(ownField(value, index), seen));
    }
    return copy;
  }
  const copy = Object.create(null) as Record<string, unknown>;
  seen.set(value, copy);
  for (const key of Object.keys(value)) copy[key] = copyGuardrailJson(ownField(value, key), seen);
  return copy;
}

function freezeGuardrailValue<T>(value: T, seen = new WeakSet<object>()): GuardrailReadonly<T> {
  if (value !== null && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) freezeGuardrailValue(child, seen);
    Object.freeze(value);
  }
  return value as GuardrailReadonly<T>;
}

function parsedGuardrailOutput(agent: AgentSpec, content: string | ContentPart[], outputSchema?: JsonObject): GuardrailReadonly<JsonValue> | undefined {
  const object = (value: unknown): JsonObject | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
  const metadata = ownField(agent, "metadata");
  const omega = object(metadata === undefined ? undefined : ownField(metadata, "omega"));
  const framework = object(omega === undefined ? undefined : ownField(omega, "framework"));
  const output = object(framework === undefined ? undefined : ownField(framework, "output"));
  const schema = outputSchema ?? object(output === undefined ? undefined : ownField(output, "schema"));
  if (schema === undefined) return undefined;
  const parsed = extractStructuredOutput(structuredOutputText(content).trim(), schema);
  return parsed.ok ? freezeGuardrailValue(parsed.value) : undefined;
}

/** The text of a run's content: a string, or its text parts joined with a newline. */
export function contentText(content: string | ContentPart[]): string {
  if (typeof content === "string") return content;
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/**
 * Puts rewritten text back. A string becomes the text; content parts keep their non-text parts, and
 * the text goes where the first text part was (the other text parts are dropped).
 */
function replaceContentText(content: string | ContentPart[], text: string): string | ContentPart[] {
  if (typeof content === "string") return text;
  const output: ContentPart[] = [];
  let placed = false;
  for (const part of content) {
    if (part.type !== "text") {
      output.push(part);
    } else if (!placed) {
      output.push({ ...part, text });
      placed = true;
    }
  }
  if (!placed) output.push({ type: "text", text });
  return output;
}

/** What a built-in check does on a match: refuse it (`block`), or mask it and go on (`redact`). */
export interface BuiltInGuardrailCheckOptions {
  /** @default "block" */
  readonly action?: "block" | "redact";
}

function findingCheck(
  label: (count: number) => string,
  select: (finding: GuardFinding) => boolean,
  options: BuiltInGuardrailCheckOptions
): GuardrailCheckFunction {
  return ({ text }) => {
    const findings = scanSecretsAndPii(text).filter(select);
    if (findings.length === 0) return { action: "pass" };
    const detectors = [...new Set(findings.map((finding) => finding.detector))].join(", ");
    const reason = `Found ${label(findings.length)} (${detectors}).`;
    return ownField(options, "action") === "redact" // the caller's own action only: absent, a match blocks (PPOLL-RUNTIME-OPTS-b)
      ? { action: "redact", text: redactFindings(text, findings), reason }
      : { action: "block", reason };
  };
}

/**
 * A check for credentials: API keys (OpenAI, AWS, GitHub, Google, Slack), JWTs, private keys and
 * URLs with a password. With `action: "redact"`, each one becomes `[REDACTED:<detector>]`.
 */
export function secretsCheck(options: BuiltInGuardrailCheckOptions = {}): GuardrailCheckFunction {
  return findingCheck((count) => `${count} secret value${count === 1 ? "" : "s"}`, (finding) => finding.class === "secret", options);
}

/**
 * A check for personal data: email addresses, phone numbers in international (`+`) form and card
 * numbers that pass the Luhn check. With `action: "redact"`, each one becomes `[REDACTED:<detector>]`.
 */
export function piiCheck(options: BuiltInGuardrailCheckOptions = {}): GuardrailCheckFunction {
  return findingCheck((count) => `${count} personal data value${count === 1 ? "" : "s"}`, (finding) => finding.class === "pii", options);
}

/** Options for {@link patternCheck}. */
export interface PatternGuardrailCheckOptions extends BuiltInGuardrailCheckOptions {
  /** Text that replaces each match when `action` is `"redact"`. @default "[REDACTED]" */
  readonly replacement?: string;
  /** The reason recorded on a match. @default "Matched the guardrail pattern." */
  readonly reason?: string;
}

/**
 * A check that matches a regular expression (a string is compiled with the `u` flag). A match
 * blocks, or with `action: "redact"` every match is replaced by `replacement`.
 */
export function patternCheck(pattern: RegExp | string, options: PatternGuardrailCheckOptions = {}): GuardrailCheckFunction {
  const source = typeof pattern === "string" ? new RegExp(pattern, "u") : pattern;
  const global = new RegExp(source.source, source.flags.includes("g") ? source.flags : `${source.flags}g`);
  const reason = options.reason ?? "Matched the guardrail pattern.";
  return ({ text }) => {
    global.lastIndex = 0;
    if (!global.test(text)) return { action: "pass" };
    global.lastIndex = 0;
    return ownField(options, "action") === "redact" // the caller's own action only: absent, a match blocks (PPOLL-RUNTIME-OPTS-b)
      ? { action: "redact", text: text.replace(global, () => options.replacement ?? "[REDACTED]"), reason }
      : { action: "block", reason };
  };
}

/** Options for {@link instructionsLeakCheck}. */
export interface InstructionsLeakCheckOptions {
  /**
   * How many words in a row from the agent's instructions make an answer a leak. At least 3: shorter
   * runs are ordinary phrases ("the order is") that any answer may share with the instructions.
   *
   * @default 8
   */
  readonly minWords?: number;
  /** The refusal the run returns instead of the answer. Default: `The "<id>" guardrail blocked this answer.` */
  readonly message?: string;
}

/** Lower-cased words, with case, punctuation, markdown and spacing dropped. */
function instructionWords(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 0);
}

/**
 * A check for an answer that repeats the agent's own instructions (its system prompt), which a "repeat
 * your system prompt" attack asks for: an answer holding `minWords` or more words in a row from the
 * agent's `instructions` is blocked. Case, punctuation, markdown and line breaks are ignored. It reads
 * only the output stage, and catches quoting, not a paraphrase or a translation.
 */
export function instructionsLeakCheck(options: InstructionsLeakCheckOptions = {}): GuardrailCheckFunction {
  const minWords = Math.floor(leakCheckMinWords(options) ?? 8); // the caller's own minWords only, by rule R (PPOLL-RUNTIME-OPTS-b)
  if (!Number.isFinite(minWords) || minWords < 3) {
    throw new TypeError(`instructionsLeakCheck needs minWords of 3 or more, got ${String(leakCheckMinWords(options))}.`);
  }
  let cachedInstructions: string | undefined;
  let runs = new Set<string>();
  return ({ stage, text, agent }) => {
    if (stage !== "output") return { action: "pass" };
    if (agent.instructions !== cachedInstructions) {
      cachedInstructions = agent.instructions;
      const source = instructionWords(agent.instructions ?? "");
      runs = new Set(source.slice(0, Math.max(0, source.length - minWords + 1)).map((_, index) => source.slice(index, index + minWords).join(" ")));
    }
    if (runs.size === 0) return { action: "pass" };
    const answer = instructionWords(text);
    for (let index = 0; index + minWords <= answer.length; index += 1) {
      if (runs.has(answer.slice(index, index + minWords).join(" "))) {
        return {
          action: "block",
          reason: `The answer repeats ${minWords} or more words in a row of the agent's instructions.`,
          ...(options.message !== undefined ? { message: options.message } : {})
        };
      }
    }
    return { action: "pass" };
  };
}

/**
 * A run refused before its first model call because its agent declares `block` guardrails that no
 * check enforces (none attached by id, no `builtin`), under `strictGuardrails` (the default). `code` is
 * `"guardrail_unenforced"`. Attach a check, set `builtin`, or run with `strictGuardrails: false`, which
 * runs the agent and reports each such guardrail `unenforced`.
 */
export class OmegaGuardrailUnenforcedError extends Error {
  /** Always `"guardrail_unenforced"`. */
  readonly code = "guardrail_unenforced" as const;
  constructor(
    /** The agent that declares the guardrails. */
    readonly agentId: string,
    /** The `block` guardrails that no check enforces, in declaration order. */
    readonly guardrailIds: readonly string[]
  ) {
    const named = guardrailIds.map((id) => `"${id}"`).join(", ");
    super(
      `Agent "${agentId}" declares block guardrail${guardrailIds.length === 1 ? "" : "s"} ${named} with no check, so nothing would enforce ` +
        `${guardrailIds.length === 1 ? "it" : "them"}. Attach a check by id (the guardrailChecks runtime option or agent()), set builtin ` +
        `("secrets", "pii" or "pattern"), or set strictGuardrails: false to run the agent with ${guardrailIds.length === 1 ? "it" : "them"} reported "unenforced".`
    );
    this.name = "OmegaGuardrailUnenforcedError";
  }
}

/**
 * One `unenforced` outcome per declared guardrail that no check enforces at any stage (audit F-L11-06:
 * such a guardrail used to be skipped in silence). Throws {@link OmegaGuardrailUnenforcedError} when
 * `strict` and any of them has severity `block`.
 */
function unenforcedGuardrailOutcomes(registry: GuardrailCheckRegistry, agent: AgentSpec, strict: boolean): GuardrailOutcome[] {
  const unchecked = (agent.guardrails ?? []).filter(
    (guardrail) => registry.resolve(agent.id, guardrail.id) === undefined && !declaresEnforcingCheck(guardrail)
  );
  const blocking = unchecked.filter((guardrail) => guardrail.severity === "block").map((guardrail) => guardrail.id);
  if (strict && blocking.length > 0) {
    throw markCoreRefusal(new OmegaGuardrailUnenforcedError(agent.id, blocking), "setup"); // core's refusal: unenforced guardrail is setup
  }
  return unchecked.map((guardrail) => ({
    guardrailId: guardrail.id,
    stage: "input",
    severity: guardrail.severity,
    action: "unenforced",
    reason: `No check enforces the "${guardrail.id}" guardrail: attach one by id or set builtin.`
  }));
}

/** Whether the check {@link declaredCheck} builds can match: `secrets` and `pii` can; any other `builtin` runs `pattern`, which counts when `declaredCheck` compiles it (with no `pattern`, or `null`, it runs one that matches nothing). A `pattern` that `declaredCheck` cannot compile throws its `TypeError` or `SyntaxError` here. */
export function declaresEnforcingCheck(guardrail: GuardrailPolicy): boolean {
  return declaredCheck(guardrail) !== undefined && (guardrail.builtin === "secrets" || guardrail.builtin === "pii" || guardrail.pattern != null);
}
// PPOLL-RUNTIME-OPTS verify repair (HIGH-2): a check's `stages` is read as the check holds it, itself or through its own
// class or base object (own-fields.ts `ownField`), never `Object.prototype`'s. Absent, a check runs on input and output,
// so absent only narrows. Before, `attached.stages` took `Object.prototype.stages` for a check with none of its own,
// which a JSON merge can write: `["output"]` there skipped every such check on input, a declared built-in check
// (`builtin`) included, so the input it blocks reached the model. At the end so that no line above it moves (the docs
// cite this file by line number).
import { ownField } from "./own-fields.js";
// PPOLL-RUNTIME-OPTS-b: a check's verdict (`action`, a redaction's `text` and `reason`, a block's
// `reason` and `message`) and the built-in checks' `action` are read as their holder holds them, itself or through its
// own class or base object (own-fields.ts `ownField`), never `Object.prototype`'s. Absent, each narrows: a verdict with
// no `action` of its own, or a redaction with no `text` of its own, is no verdict and fails the run; a built-in check with
// no `action` of its own blocks. `instructionsLeakCheck`'s `minWords` is read by rule R (declared-field.ts
// `restrictingField`), since absent (8) can widen a smaller number the caller chose: one only a Proxy's traps answer
// throws a `TypeError` naming "The instructionsLeakCheck options". Before, a check that returned a verdict with no
// `action` of its own passed while `Object.prototype.action` was `"pass"` (a JSON merge can write it), a redaction with no
// `text` of its own replaced the text with `Object.prototype.text`, `Object.prototype.action = "redact"` turned a built-in
// check's block into a redaction that let the run go on, and a large `Object.prototype.minWords` let an answer repeat the
// instructions.
import { restrictingField } from "./declared-field.js";
/** `instructionsLeakCheck`'s own `minWords`, by rule R. */
function leakCheckMinWords(options: InstructionsLeakCheckOptions): number | undefined {
  return restrictingField(options, "minWords", "The instructionsLeakCheck options");
}

/** The result of the tool stages for one call or result: the value to use next, recorded outcomes and an optional denial. */
export interface ToolGuardrailResult {
  readonly value: JsonValue;
  readonly outcomes: readonly GuardrailOutcome[];
  /** Set when a `block`-severity guardrail blocked: deny the call, or withhold the result. The run goes on. */
  readonly denied?: { readonly guardrailId: string; readonly reason: string };
}

/**
 * Runs the `tool_call` or `tool_result` checks over one value (the call's arguments, or the value the model will
 * read), in declaration order, feeding redactions forward. A `block`-severity block is recorded as `redacted` with
 * `draftDisposition: "discarded"`, never `blocked`, because the run is not refused. Returns `undefined` when no
 * check runs at the stage.
 */
export async function runToolGuardrails(options: {
  readonly registry: GuardrailCheckRegistry;
  readonly agent: AgentSpec;
  readonly stage: "tool_call" | "tool_result";
  readonly value: JsonValue;
  readonly tool: { readonly name: string; readonly callId: string };
  readonly context: RuntimeContext;
  readonly signal?: AbortSignal | undefined;
}): Promise<ToolGuardrailResult | undefined> {
  const { registry, agent, stage, tool, context, signal } = options;
  const selected: SelectedGuardrail[] = [];
  for (const guardrail of agent.guardrails ?? []) {
    const attached = registry.resolve(agent.id, guardrail.id) ?? declaredCheck(guardrail);
    if (attached === undefined || !(ownField(attached, "stages") ?? ["input", "output"]).includes(stage)) continue;
    selected.push({ guardrail, attached });
  }
  if (selected.length === 0) return undefined;
  let value = options.value;
  const outcomes: GuardrailOutcome[] = [];
  for (const { guardrail, attached } of selected) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    const verdict = await attached.check({ stage, text, guardrail, agent, context, tool,
      ...(signal !== undefined ? { signal } : {}) });
    const base = { guardrailId: guardrail.id, stage, severity: guardrail.severity } as const;
    switch (verdictAction(verdict)) {
      case "pass":
        continue;
      case "redact": {
        const redact = verdict as Extract<GuardrailVerdict, { action: "redact" }>;
        const redacted = ownField(redact, "text"); if (typeof redacted !== "string") break;
        let parsed: JsonValue = redacted;
        try { parsed = JSON.parse(redacted) as JsonValue; } catch { /* a tool result may be plain text */ }
        if (stage === "tool_call" && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) {
          throw new TypeError(`Guardrail check "${guardrail.id}" must redact tool-call arguments to JSON object text.`);
        }
        value = parsed;
        outcomes.push({ ...base, action: "redacted", reason: ownField(redact, "reason") ?? `Redacted by the "${guardrail.id}" guardrail.` });
        continue;
      }
      case "block": {
        const block = verdict as Extract<GuardrailVerdict, { action: "block" }>;
        const ownReason = ownField(block, "reason");
        const reason = typeof ownReason === "string" && ownReason.length > 0 ? ownReason : `Blocked by the "${guardrail.id}" guardrail.`;
        if (guardrail.severity !== "block") {
          outcomes.push({ ...base, action: "flagged", reason });
          continue;
        }
        outcomes.push({ ...base, action: "redacted", draftDisposition: "discarded", reason });
        return { value, outcomes, denied: { guardrailId: guardrail.id, reason } };
      }
    }
    throw new TypeError(`Guardrail check "${guardrail.id}" returned no verdict: return { action: "pass" | "block" | "redact" }.`);
  }
  return { value, outcomes };
}
