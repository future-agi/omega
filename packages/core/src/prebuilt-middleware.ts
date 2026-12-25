import { createHash } from "node:crypto";
import { canonicalJson, sha256Hex } from "./canonical-json.js"; import { summarizerTranscriptMask } from "./summarizer-transcript-mask.js"; import { fencedJsonString } from "@omega/memory/stores"; import { escapeRoleLabels, SUMMARY_FENCE_HEADER } from "./summary-buffer-thread-store.js";
import { ownField, regExpMatchAll, regExpReplace, regExpTest } from "./own-fields.js";
import { estimateContextTokens, estimateMessageTokens, estimatePromptOverheadTokens } from "./context-budget.js";
import { RUNTIME_MIDDLEWARE_REFUSAL_MESSAGE_MAX_CHARS, type RuntimeMiddleware, type RuntimeMiddlewareContext } from "./runtime-middleware.js";
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";
import type { ContentPart, JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

/**
 * One condition for compacting: every field it gives must hold. A count or share holds once the request reaches it.
 * `tokens` and `fraction` use the same estimate as `maxTokens` (messages plus tool schemas).
 */
export interface SummarizationTriggerCondition {
  /** Holds when the estimated request tokens reach this positive number. */
  readonly tokens?: number;
  /** Holds when the request carries at least this many messages, system messages included. A positive whole number. */
  readonly messages?: number;
  /** Holds when the estimated request tokens reach this share, in (0, 1], of `contextWindow`. */
  readonly fraction?: number;
}

/** How much of the end of the request stays verbatim: a message count, or a token budget. */
export type SummarizationKeepPolicy = { readonly messages: number } | { readonly tokens: number };

/** Options for request-only history summarization; this does not impose a hard context limit. */
export interface SummarizeHistoryMiddlewareOptions {
  /**
   * Summarize when the estimated message and tool-schema tokens exceed this positive budget. Required unless
   * `trigger` is given; with `trigger`, it is still checked but `trigger` decides when to compact.
   */
  readonly maxTokens?: number;
  /**
   * When to compact: one condition, or a list that compacts when any of its conditions holds. Inside one condition,
   * every field given must hold. Without it, `maxTokens` decides.
   */
  readonly trigger?: SummarizationTriggerCondition | readonly SummarizationTriggerCondition[];
  /**
   * The model's input-token window, which a `fraction` condition is measured against. Required with `fraction`: the
   * middleware context names the agent's model only by id, not its provider's declared limits.
   */
  readonly contextWindow?: number;
  /** Minimum number of trailing messages kept verbatim; tool pairs may extend it. Defaults to 6. Not with `keep`. */
  readonly keepLastMessages?: number;
  /**
   * The trailing messages kept verbatim, by count or by estimated tokens; tool pairs may extend it. A token budget
   * keeps at least the last message. An alternative to `keepLastMessages`; giving both is a TypeError.
   */
  readonly keep?: SummarizationKeepPolicy;
  /**
   * Summarize a detached copy of the older non-system messages, with the current run context. A rejection rejects
   * the run. Required unless `model` is given; when both are given, this one is used.
   */
  readonly summarize?: (messages: Message[], context: RuntimeMiddlewareContext) => Promise<string>;
  /**
   * The model the built-in summarizer calls when `summarize` is not given. It gets a fixed instruction and the older
   * messages' text, capped at {@link SUMMARIZE_HISTORY_INPUT_CHARS} characters. When the call fails or answers with no
   * text, the request goes to the model unchanged, and a later model call tries again. When the run's signal aborts,
   * the run rejects.
   */
  readonly model?: ModelProvider;
  /**
   * The system instruction the built-in summarizer sends in place of the default one. A non-blank string. Used with
   * `model`; a `summarize` function writes its own prompt, so this is not read when `summarize` is given.
   */
  readonly summaryPrompt?: string;
  /**
   * The text placed before the summary in the replacement user message, ahead of the summary itself. A string.
   * Defaults to `"Summary of earlier conversation:\n"`.
   */
  readonly summaryPrefix?: string;
  /** Middleware name used in traces and errors. Defaults to `summarize-history`. */
  readonly name?: string;
}

/**
 * The most characters of older conversation text the built-in summarizer sends. Past it, the summarizer sends the
 * first user message's text (up to 2,000 characters) and the most recent part, within this total plus a short omission marker.
 */
export const SUMMARIZE_HISTORY_INPUT_CHARS = 16_000;

/** How much of the first user message, usually the goal, a capped summary input keeps. */
const FIRST_USER_MESSAGE_CHARS = 2_000;

const SUMMARY_INSTRUCTION = [
  "Summarize the conversation below so the summary can replace it.",
  "Keep the user's goals, decisions made, facts and figures found, tool results that still matter, and open questions.",
  "Write plain text, without a preamble."
].join(" ");

const DEFAULT_SUMMARY_PREFIX = "Summary of earlier conversation:\n";

const LEGACY_RANGE_MESSAGE = "maxTokens must be positive and finite; keepLastMessages must be a nonnegative safe integer";

function invalid(message: string): TypeError {
  return new TypeError(`summarizeHistoryMiddleware: ${message}`);
}

function isRecord(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveOption(value: unknown, field: string, wholeNumber = false): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || (wholeNumber && !Number.isSafeInteger(value))) {
    throw invalid(`${field} must be a positive finite ${wholeNumber ? "whole number" : "number"}`);
  }
  return value;
}

/** A checked condition. Every field is an own property, so an absent one never reads Object.prototype. */
interface TriggerCondition {
  readonly tokens: number | undefined;
  readonly messages: number | undefined;
  readonly fraction: number | undefined;
}

function readTrigger(value: unknown): TriggerCondition[] | undefined {
  if (value === undefined) return undefined;
  const list: readonly unknown[] = Array.isArray(value) ? value : [value];
  if (list.length === 0) throw invalid("trigger must name at least one condition");
  return list.map((item, index) => {
    const path = Array.isArray(value) ? `trigger[${index}]` : "trigger";
    if (!isRecord(item)) throw invalid(`${path} must be an object of tokens, messages or fraction`);
    const tokens = positiveOption(ownField(item, "tokens"), `${path}.tokens`);
    const messages = positiveOption(ownField(item, "messages"), `${path}.messages`, true);
    const fraction = positiveOption(ownField(item, "fraction"), `${path}.fraction`);
    if (fraction !== undefined && fraction > 1) throw invalid(`${path}.fraction must be in (0, 1]`);
    if (tokens === undefined && messages === undefined && fraction === undefined) {
      throw invalid(`${path} must give tokens, messages or fraction`);
    }
    return { tokens, messages, fraction };
  });
}

function readKeep(value: unknown): { readonly messages: number | undefined; readonly tokens: number | undefined } | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid("keep must be { messages } or { tokens }");
  const messages = positiveOption(ownField(value, "messages"), "keep.messages", true);
  const tokens = positiveOption(ownField(value, "tokens"), "keep.tokens");
  if ((messages === undefined) === (tokens === undefined)) throw invalid("keep must give exactly one of messages or tokens");
  return { messages, tokens };
}

/** The first index of the trailing messages that fit `budget` estimated tokens, keeping at least the last one. */
function tokenBudgetCut(messages: readonly Message[], budget: number): number {
  let cut = messages.length;
  let used = 0;
  while (cut > 0) {
    const next = used + estimateMessageTokens(messages[cut - 1]!);
    if (next > budget && cut < messages.length) break;
    used = next;
    cut--;
  }
  return cut;
}

function partText(part: ContentPart): string {
  if (part.type === "text") return part.text;
  if (part.type === "event") return `${part.name}: ${JSON.stringify(part.payload)}`;
  return `[${part.type}]`;
}

function contentText(content: Message["content"] | ModelResponse["content"]): string {
  return typeof content === "string" ? content : content.map(partText).join("\n");
}

function transcriptText(messages: readonly Message[]): string { const mask = summarizerTranscriptMask();
  return messages.map((message) => {
    const label = message.role === "tool" ? `tool ${message.name ?? message.toolCallId ?? ""}`.trim() : message.role;
    const calls = (message.toolCalls ?? []).map((call) => `[tool call ${call.name} ${JSON.stringify(call.arguments)}]`);
    return [`${label}: ${escapeRoleLabels(mask(message, contentText(message.content)))}`, ...calls].join("\n"); // labels inside message text cannot forge a turn
  }).join("\n\n");
}

/** The older text, capped: the first user message's opening, an omission marker, then the most recent part. */
function cappedTranscriptText(messages: readonly Message[]): string {
  const text = transcriptText(messages);
  if (text.length <= SUMMARIZE_HISTORY_INPUT_CHARS) return text;
  const first = messages.find((message) => message.role === "user");
  const head = first === undefined ? "" : textStart(`user: ${escapeRoleLabels(contentText(first.content))}`, FIRST_USER_MESSAGE_CHARS);
  const tail = text.slice(text.length - (SUMMARIZE_HISTORY_INPUT_CHARS - head.length));
  return `${head === "" ? "" : `${head}\n\n`}[earlier text omitted]\n${tail}`;
}

/**
 * The built-in summarizer: one call to `model`. A failure or an empty answer resolves to an empty string, except
 * that an aborted signal rejects with its reason, so the run stops instead of sending the uncompacted request.
 */
async function summarizeWithModel(
  model: ModelProvider, messages: readonly Message[], signal: AbortSignal | undefined, instruction: string = SUMMARY_INSTRUCTION
): Promise<string> {
  try {
    const text = cappedTranscriptText(messages);
    const request: ModelRequest = {
      agent: { id: "summarize-history", name: "History summarizer", instructions: instruction, model: model.id },
      messages: [
        { role: "system", content: instruction },
        { role: "user", content: `Conversation to summarize:\n\n${text}` }
      ],
      tools: [],
      modalities: ["text"],
      ...(signal !== undefined ? { signal } : {})
    };
    const response = await generateViaStream(model, request, { stream: spendBudgetLedgerForProvider(model) === undefined });
    return contentText(response.content).trim();
  } catch {
    signal?.throwIfAborted();
    return "";
  }
}

/**
 * Compact only model requests, preserving system messages and complete tool-call/result groups.
 * Summaries are cached by run id, prefix length and content in the run's state-map-scoped cache.
 * The transcript stays intact; a retained suffix or a long summary can still exceed `maxTokens`.
 */
export function summarizeHistoryMiddleware(options: SummarizeHistoryMiddlewareOptions): RuntimeMiddleware {
  const maxTokens = ownField(options, "maxTokens");
  const keepLastMessages = ownField(options, "keepLastMessages");
  const trigger = readTrigger(ownField(options, "trigger"));
  const keepOption = ownField(options, "keep");
  if (keepOption !== undefined && keepLastMessages !== undefined) throw invalid("give keep or keepLastMessages, not both");
  const keep = keepLastMessages ?? 6;
  const maxTokensInvalid = (trigger === undefined || maxTokens !== undefined)
    && (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0);
  if (maxTokensInvalid || !Number.isSafeInteger(keep) || keep < 0) throw new RangeError(LEGACY_RANGE_MESSAGE);
  const keepPolicy = readKeep(keepOption);
  const contextWindow = positiveOption(ownField(options, "contextWindow"), "contextWindow");
  if (contextWindow === undefined && trigger?.some((condition) => condition.fraction !== undefined) === true) {
    throw invalid("contextWindow is required for a trigger fraction");
  }
  const summarize = ownField(options, "summarize");
  const model = ownField(options, "model");
  if (summarize !== undefined && typeof summarize !== "function") throw invalid("summarize must be a function");
  if (model !== undefined && (!isRecord(model) || typeof ownField(model, "generate") !== "function")) {
    throw invalid("model must be a ModelProvider");
  }
  if (summarize === undefined && model === undefined) throw invalid("summarize or model is required");
  const summaryPrompt = ownField(options, "summaryPrompt");
  if (summaryPrompt !== undefined && (typeof summaryPrompt !== "string" || summaryPrompt.trim() === "")) {
    throw invalid("summaryPrompt must be a non-blank string");
  }
  const summaryPrefix = ownField(options, "summaryPrefix");
  if (summaryPrefix !== undefined && typeof summaryPrefix !== "string") throw invalid("summaryPrefix must be a string");
  const window = contextWindow ?? Number.POSITIVE_INFINITY;
  const keepTokens = keepPolicy?.tokens;
  const keepMessages = keepPolicy?.messages ?? keep;
  const holds = (condition: TriggerCondition, tokens: number, count: number): boolean =>
    (condition.tokens === undefined || tokens >= condition.tokens)
    && (condition.messages === undefined || count >= condition.messages)
    && (condition.fraction === undefined || tokens >= condition.fraction * window);
  const caches = new WeakMap<RuntimeMiddlewareContext["state"], Map<string, { fingerprint: string; summary: Promise<string> }>>();
  return {
    name: ownField(options, "name") ?? "summarize-history",
    async beforeModel(request, context) {
      const tokens = estimateContextTokens(request.messages) + estimatePromptOverheadTokens({ tools: request.tools });
      if (trigger === undefined ? tokens <= maxTokens! : !trigger.some((condition) => holds(condition, tokens, request.messages.length))) return;
      const messages = request.messages;
      let cut = keepTokens !== undefined ? tokenBudgetCut(messages, keepTokens) : Math.max(0, messages.length - keepMessages);
      const owners = new Map<string, number>();
      messages.forEach((message, index) => message.toolCalls?.forEach((call) => owners.set(call.id, index)));
      // Walk backwards over the growing suffix, including non-adjacent and multiple tool results.
      for (let index = messages.length - 1; index >= cut; index--) {
        const message = messages[index]!;
        if (message.role === "tool") cut = Math.min(cut, owners.get(message.toolCallId ?? message.name ?? "") ?? cut);
      }
      const head = messages.slice(0, cut);
      const prefix = head.filter((message) => message.role !== "system");
      if (prefix.length === 0) return;
      let cache = caches.get(context.state);
      if (cache === undefined) { cache = new Map(); caches.set(context.state, cache); }
      const key = `${context.runId}:${prefix.length}`;
      const fingerprint = sha256Hex(canonicalJson(prefix));
      const cached = cache.get(key);
      let summary = cached?.fingerprint === fingerprint ? cached.summary : undefined;
      if (summary === undefined) {
        summary = summarize !== undefined
          ? Promise.resolve().then(() => summarize(structuredClone(prefix), context))
          : summarizeWithModel(model!, prefix, request.signal, summaryPrompt);
        cache.set(key, { fingerprint, summary });
      }
      const text = await summary;
      if (summarize === undefined && text === "") {
        // The built-in summarizer failed or answered nothing: send the request as it is, and try again next call.
        if (cache.get(key)?.summary === summary) cache.delete(key);
        return;
      }
      return { ...request, messages: [
        ...head.filter((message) => message.role === "system"),
        { role: "user" as const, content: `${summaryPrefix ?? DEFAULT_SUMMARY_PREFIX}${SUMMARY_FENCE_HEADER}\n${fencedJsonString(text)}` }, ...messages.slice(cut)
      ] };
    }
  };
}

/** Options for {@link dynamicSystemPrompt}. */
export interface DynamicSystemPromptOptions {
  /** Middleware name used in traces and errors. Defaults to `dynamic-system-prompt`. */
  readonly name?: string;
}

/**
 * A middleware that sets the system message from `prompt` before every model call. `prompt` receives the request
 * about to be sent and the middleware context, and returns the system text, directly or as a promise. The text
 * replaces the request's leading system message, which holds the agent's instructions, or becomes the first message when
 * the request has none; the text does not join an existing one. Other messages and later system messages stay. A
 * rejection from `prompt`, or a result that is not a non-blank string, rejects the run. The transcript is unchanged.
 */
export function dynamicSystemPrompt(
  prompt: (request: ModelRequest, context: RuntimeMiddlewareContext) => string | Promise<string>,
  options: DynamicSystemPromptOptions = {}
): RuntimeMiddleware {
  if (typeof prompt !== "function") throw new TypeError("dynamicSystemPrompt: prompt must be a function");
  return {
    name: ownField(options, "name") ?? "dynamic-system-prompt",
    async beforeModel(request, context) {
      const text: unknown = await prompt(request, context);
      if (typeof text !== "string" || text.trim() === "") {
        throw new TypeError("dynamicSystemPrompt: prompt must return a non-blank string");
      }
      const system: Message = { role: "system", content: text };
      const leading = request.messages[0]?.role === "system";
      return { ...request, messages: [system, ...request.messages.slice(leading ? 1 : 0)] };
    }
  };
}

/** Options for {@link dynamicModel}. */
export interface DynamicModelOptions {
  /** Middleware name used in traces and errors. Defaults to `dynamic-model`. */
  readonly name?: string;
}

/**
 * A middleware that picks the model for each model call. `pick` receives the request about to be sent and the middleware
 * context, and returns the id of a registered model, directly or as a promise, or `undefined` to keep the agent's model.
 * The call goes to that model's provider after the same selection check a run-level `model` gets: an unknown or
 * unavailable model rejects the run with `OmegaModelSelectionError` before anything is sent. The chosen model counts
 * toward the run's call limits and spend budget like the agent's model, and `model.requested` in the trace names it.
 * A result that is neither a string nor `undefined` rejects the run. The transcript is unchanged. A runtime with
 * `dualProcess` refuses this middleware, as it does any `wrapModelCall` hook.
 */
export function dynamicModel(
  pick: (request: ModelRequest, context: RuntimeMiddlewareContext) => string | undefined | Promise<string | undefined>,
  options: DynamicModelOptions = {}
): RuntimeMiddleware {
  if (typeof pick !== "function") throw new TypeError("dynamicModel: pick must be a function");
  return {
    name: ownField(options, "name") ?? "dynamic-model",
    async wrapModelCall(request, next, context) {
      const model: unknown = await pick(request, context);
      if (model === undefined) return next();
      if (typeof model !== "string") throw new TypeError("dynamicModel: pick must return a model id or undefined");
      return next({ ...request, agent: { ...request.agent, model } });
    }
  };
}

/** The built-in, heuristic PII detector categories. IPv4, compact mod-97-valid IBANs, URLs and MAC addresses are opt-in. */
export type PiiKind = "email" | "phone" | "card" | "ip" | "iban" | "url" | "mac_address";

type LegacyPiiKind = Exclude<PiiKind, "ip" | "iban" | "url" | "mac_address">;

type PiiBoundary = "input" | "toolResult" | "output" | "toolArguments";

/** Thrown inside the middleware by `block`; `beforeTool` turns it into a refusal. */
class PiiBlockedError extends Error {}

/** The deepest nesting `toolArguments` handling walks; a deeper value is left unchanged. */
const PII_TOOL_ARGUMENT_MAX_DEPTH = 64;

/** How one PII kind is handled: `redact`, `mask`, `hash` or `block`. */
export type PiiStrategy = "redact" | "mask" | "hash" | "block";

/** A custom detector: a pattern, or a function returning the `[start, end)` offsets to treat as PII. */
export type PiiCustomDetector = RegExp | ((text: string) => readonly { readonly start: number; readonly end: number }[]);

/**
 * Options for PII handling on user input, string-valued tool results and assistant output.
 * The type parameter adds opt-in kinds to the legacy callback contract; use
 * `PiiRedactionMiddlewareOptions<PiiKind>` for options supporting every detector.
 */
export interface PiiRedactionMiddlewareOptions<K extends PiiKind = LegacyPiiKind> {
  /** Detectors to enable; defaults to email, phone and Luhn-validated payment cards. */
  readonly detectors?: readonly K[];
  /**
   * Boundaries to handle; defaults to input and toolResult. Output handles model-response text only.
   * `toolArguments` handles the string leaves of the arguments of the tool calls the model emits. It is
   * opt-in because it changes what the tool receives. With `block`, the call is refused (the model gets
   * a failed tool result whose error names only the kind and the `toolArguments` boundary, and the run
   * continues) instead of throwing. `beforeTool` runs before approval, so an approver sees the handled arguments.
   */
  readonly applyTo?: readonly ("input" | "toolResult" | "output" | "toolArguments")[];
  /**
   * Defaults to redact (the legacy replacement). Mask keeps the last four match characters, starring
   * the rest; hash emits `<kind>:<first 12 SHA-256 hex digits>` of the exact match; block throws an
   * error containing only the kind and boundary, never the value. Hashing is not anonymization.
   */
  readonly strategy?: PiiStrategy | Readonly<Partial<Record<PiiKind | (string & {}), PiiStrategy>>>;
  /**
   * Extra detectors keyed by kind name, such as `ssn` or `api_key`. A RegExp is matched globally; a
   * function returns match offsets. Matches use the strategy for their kind and the replacement
   * `[REDACTED_<KIND>]` with the key upper-cased. A pattern with nested unbounded quantifiers
   * (for example `(a+)+`) is rejected with a TypeError, as is a group repeated without bound whose
   * alternatives start with the same character (for example `(a|ab)*`); two set-like leading atoms
   * such as `\d` and `[0-9]` are not compared. Custom detectors run before the built-in ones.
   */
  readonly customDetectors?: Readonly<Record<string, PiiCustomDetector>>;
  /**
   * Redact string leaves nested in structured (JSON) tool results; keys and non-strings stay. Defaults to `true`.
   * A value other than `true` or `false` is rejected with a TypeError.
   */
  readonly structuredToolResults?: boolean;
  /**
   * A literal replacement used only by redact. Defaults to `[REDACTED_<KIND>]`.
   * Handles legacy defaults plus selected kinds; detector selection, not this callback, infers K.
   */
  readonly replacement?: (kind: LegacyPiiKind | NoInfer<K>) => string;
  /** Middleware name used in traces and errors. Defaults to `pii-redaction`. */
  readonly name?: string;
}

const PII_STRATEGIES: readonly string[] = ["redact", "mask", "hash", "block"];

/** True when a pattern source nests an unbounded quantifier inside a group that is itself repeated without bound. */
function hasNestedUnboundedQuantifier(source: string): boolean {
  const open: boolean[] = [];
  let inClass = false;
  let previousUnbounded = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    if (character === "\\") { index++; previousUnbounded = false; continue; }
    if (inClass) { if (character === "]") inClass = false; continue; }
    if (character === "[") { inClass = true; previousUnbounded = false; continue; }
    if (character === "(") { open.push(false); previousUnbounded = false; continue; }
    if (character === ")") {
      const innerUnbounded = open.pop() ?? false;
      const next = source[index + 1];
      const repeats = next === "*" || next === "+" || (next === "{" && regExpTest(/^\{\d+,\}/, source.slice(index + 1)));
      if (innerUnbounded && repeats) return true;
      if (open.length > 0 && (innerUnbounded || repeats)) open[open.length - 1] = true;
      previousUnbounded = false;
      continue;
    }
    const unbounded = character === "*" || character === "+" || (character === "{" && regExpTest(/^\{\d+,\}/, source.slice(index)));
    if (unbounded && !previousUnbounded && open.length > 0) open[open.length - 1] = true;
    previousUnbounded = unbounded;
  }
  return false;
}

/** True when a leading atom is a single literal character. */
const isLiteralAtom = (atom: string): boolean => atom.length === 1 && atom !== "." && atom !== "[";

/** True when two alternatives can both start with the same character, judged from their leading atoms. */
function leadingAtomsOverlap(first: string, second: string): boolean {
  if (first === second) return true;
  const set = isLiteralAtom(first) ? second : first;
  const literal = isLiteralAtom(first) ? first : second;
  if (!isLiteralAtom(literal) || isLiteralAtom(set) || set === "(") return false;
  try {
    return regExpTest(new RegExp(`^${set}$`, "s"), literal);
  } catch {
    return false;
  }
}

/**
 * True when a group with two alternatives whose leading atoms can match the same character is itself
 * repeated without bound, such as `(a|a)+` or `(a|ab)*c`. Leading atoms are a literal character, an
 * escape, a character class or `.`; two set-like atoms (`\d` and `[0-9]`) are not compared.
 */
function hasOverlappingAlternation(source: string): boolean {
  const frames: { leads: string[]; atStart: boolean; skip: boolean }[] = [{ leads: [], atStart: true, skip: true }];
  for (let index = 0; index < source.length; index++) {
    const frame = frames[frames.length - 1]!;
    const character = source[index]!;
    let atom = character;
    if (character === "\\") { atom = character + (source[index + 1] ?? ""); index++; }
    else if (character === "[") {
      let end = index + 1;
      while (end < source.length && source[end] !== "]") end += source[end] === "\\" ? 2 : 1;
      atom = source.slice(index, end + 1);
      index = end;
    } else if (character === "(") {
      const lookaround = source[index + 1] === "?" && (source[index + 2] === "=" || source[index + 2] === "!" || (source[index + 2] === "<" && (source[index + 3] === "=" || source[index + 3] === "!")));
      if (frame.atStart) { frame.leads.push("("); frame.atStart = false; }
      frames.push({ leads: [], atStart: true, skip: lookaround });
      if (source[index + 1] === "?") {
        if (source[index + 2] === ":") index += 2;
        else if (source[index + 2] === "<" && source[index + 3] !== "=" && source[index + 3] !== "!") { const close = source.indexOf(">", index); if (close > index) index = close; }
        else if (lookaround) index += source[index + 2] === "<" ? 3 : 2;
      }
      continue;
    } else if (character === ")") {
      const closed = frames.pop()!;
      if (frames.length === 0) { frames.push({ leads: [], atStart: false, skip: true }); continue; }
      const next = source[index + 1];
      const repeats = next === "*" || next === "+" || (next === "{" && regExpTest(/^\{\d+,\}/, source.slice(index + 1)));
      if (repeats && !closed.skip) {
        for (let a = 0; a < closed.leads.length; a++) {
          for (let b = a + 1; b < closed.leads.length; b++) if (leadingAtomsOverlap(closed.leads[a]!, closed.leads[b]!)) return true;
        }
      }
      continue;
    } else if (character === "|") { frame.atStart = true; continue; }
    if (frame.atStart) { frame.leads.push(atom); frame.atStart = false; }
  }
  return false;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let index = digits.length - 1, double = false; index >= 0; index--, double = !double) {
    const value = Number(digits[index]) * (double ? 2 : 1);
    sum += value > 9 ? value - 9 : value;
  }
  return sum % 10 === 0;
}

// The ownField contract: own, class and base-prototype fields are the caller's; Object.prototype never is.
function ownPiiField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  // ownField reads class and base-prototype fields (getter-backed responses, class options) but never
  // Object.prototype; requiring an own property here silently skipped legitimate class-backed values.
  return ownField(value, key);
}

function passesIban(candidate: string): boolean {
  const upper = candidate.toUpperCase();
  const rearranged = upper.slice(4) + upper.slice(0, 4);
  let remainder = 0;
  for (const character of rearranged) {
    const code = character.charCodeAt(0);
    // Letters expand to two decimal digits (A=10 ... Z=35); never parse the entire IBAN as a Number.
    remainder = (remainder * (code >= 65 ? 100 : 10) + (code >= 65 ? code - 55 : code - 48)) % 97;
  }
  return remainder === 1;
}

// URL path and query characters: no whitespace, quotes, angle brackets, braces, pipe, caret, backslash or backtick.
const URL_PATH = String.raw`(?:[/?#][^\s<>"{}|\\^\x60]*)?`;
// http(s) with a host, or a bare www. host with at least one more label; never inside a word, dotted token or email.
// Square brackets are allowed only after the host, so bracketed IPv6 hosts are not matched.
const URL_CANDIDATE = String.raw`(?<!\w)https?:\/\/[a-z\d][^\s<>"{}|\\^\x60\[\]/?#]*${URL_PATH}|(?<![\w.@-])www\.[a-z\d-]+(?:\.[a-z\d-]+)+${URL_PATH}`;
// Six hex pairs with one separator throughout. A pair must not continue a word or another hex-pair run.
const MAC_CANDIDATE = String.raw`(?<!\w)(?<!(?<!\w)[\da-f]{2}[:-])(?:(?:[\da-f]{2}:){5}|(?:[\da-f]{2}-){5})[\da-f]{2}(?!\w|[:-][\da-f]{2}(?!\w))`;

/**
 * Split a URL match into the URL and its trailing punctuation; a closing parenthesis or square bracket
 * stays when it has an opening one. Counts once, then walks back: linear in the match length.
 */
function trimUrl(candidate: string): readonly [string, string] {
  let parens = 0;
  let brackets = 0;
  for (const character of candidate) {
    if (character === "(") parens--;
    else if (character === ")") parens++;
    else if (character === "[") brackets--;
    else if (character === "]") brackets++;
  }
  // parens and brackets now hold closes minus opens.
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1]!;
    if (".,;:!?'\"".includes(last)) end--;
    else if (last === ")" && parens > 0) { end--; parens--; }
    else if (last === "]" && brackets > 0) { end--; brackets--; }
    else break;
  }
  return [candidate.slice(0, end), candidate.slice(end)];
}

/**
 * Handle email addresses, 10–15-digit phone-like sequences and 13–19-digit Luhn-valid cards.
 * Opt-in detectors recognize IPv4 octets 0–255 and compact IBANs (two country letters, two check
 * digits, 1–30 alphanumerics, mod-97-valid; no country registry or spaced-IBAN normalization),
 * http(s) and bare `www.` URLs without trailing punctuation (every link, public docs links in tool
 * output included; bracketed IPv6 hosts are not matched), and MAC addresses (six hex pairs, one
 * `:` or `-` separator throughout).
 * User/assistant text (including text parts), string tool results and the string leaves of structured
 * tool results change; keys and non-string values stay. Set `structuredToolResults: false` for string results only.
 * With `applyTo: ["toolArguments"]` (opt-in), `beforeTool` handles the string leaves of the arguments of
 * model-emitted tool calls (nested objects and arrays to 64 levels; a deeper value is left unchanged).
 * `redact`, `mask` and `hash` edit the arguments the tool runs with; `block` refuses the call, so the
 * model gets a failed tool result that names only the kind and the boundary, such as
 * "PII email blocked at toolArguments; this call was not run.", and the run continues. `beforeTool` runs before approval.
 * Input edits change requests, not transcripts. Output uses afterModel, not already-delivered stream
 * events or onModelResponse callbacks. Detection is heuristic, not a privacy guarantee.
 */
export function piiRedactionMiddleware<K extends PiiKind = LegacyPiiKind>(options: PiiRedactionMiddlewareOptions<K> = {}): RuntimeMiddleware {
  const detectors = new Set<PiiKind>(ownPiiField(options, "detectors") ?? ["email", "phone", "card"]);
  // Only explicitly selected K values or the legacy defaults can enter this set.
  const isEnabledKind = (kind: PiiKind): kind is K | LegacyPiiKind => detectors.has(kind);
  const applyTo = new Set(ownPiiField(options, "applyTo") ?? ["input", "toolResult"]);
  const strategyOption = ownPiiField(options, "strategy") ?? "redact";
  const strategyFor = (kind: string): PiiStrategy => typeof strategyOption === "string"
    ? strategyOption
    : (ownField(strategyOption, kind) ?? ownField(strategyOption, "*") ?? "redact") as PiiStrategy;
  for (const value of typeof strategyOption === "string" ? [strategyOption] : Object.values(strategyOption)) {
    if (!PII_STRATEGIES.includes(value as string)) throw new TypeError("PII strategy must be redact, mask, hash or block");
  }
  const structuredToolResultsOption: unknown = ownPiiField(options, "structuredToolResults");
  const structuredToolResults = structuredToolResultsOption === undefined ? true : structuredToolResultsOption;
  if (typeof structuredToolResults !== "boolean") throw new TypeError("piiRedactionMiddleware: structuredToolResults must be true or false.");
  const customOption = ownPiiField(options, "customDetectors") ?? {};
  const custom: { readonly kind: string; readonly detect: (text: string) => readonly (readonly [number, number])[] }[] = [];
  for (const [kind, detector] of Object.entries(customOption)) {
    if (detector instanceof RegExp) {
      const source = detector.source;
      if (hasNestedUnboundedQuantifier(source)) throw new TypeError(`PII custom detector ${kind} has nested unbounded quantifiers`);
      if (hasOverlappingAlternation(source)) throw new TypeError(`PII custom detector ${kind} has overlapping alternatives under an unbounded quantifier`);
      const flags = regExpReplace(detector.flags, /[gy]/g, "") + "g";
      const pattern = new RegExp(source, flags);
      custom.push({ kind, detect: (text) => regExpMatchAll(text, pattern)
        .filter((found) => found[0].length > 0).map((found) => [found.index, found.index + found[0].length] as const) });
    } else if (typeof detector === "function") {
      custom.push({ kind, detect: (text) => detector(text).map((range) => [range.start, range.end] as const) });
    } else throw new TypeError(`PII custom detector ${kind} must be a RegExp or a function`);
  }
  const replacement = ownPiiField(options, "replacement") ?? ((kind: PiiKind) => `[REDACTED_${kind.toUpperCase()}]`);
  // One pass means replacement text is never scanned again. Consume malformed IP quads whole so
  // invalid octets cannot fall through as phones, or become partial valid addresses.
  const ipCandidate = String.raw`(?<![\w.])\(?(?:\d+\.){3,}\d+(?!\w|\.\d)`;
  // With IP enabled, a numeric prefix must stop before a quad, and numeric fallback must obey
  // dotted-token boundaries too. Otherwise it can swallow an IP or match a version's suffix.
  // Keep the legacy numeric expression byte-identical when IP is not selected.
  // With MAC addresses enabled, a numeric match must neither start at one after "(" or "+", nor run
  // into one ("12 00-11-22-33-44-55"); both strings stay byte-identical when MAC is not selected.
  const mac = detectors.has("mac_address");
  const macStart = mac ? `(?!${MAC_CANDIDATE})` : "";
  const numericCandidate = detectors.has("ip")
    ? String.raw`(?<![\w.])\+?\(?${macStart}\d(?:(?!${mac ? `${ipCandidate}|${MAC_CANDIDATE}` : ipCandidate})(?:[\d ()-]|\.(?!\s)))*\d(?!\w|\.\d)`
    : mac
      ? String.raw`(?<!\w)\+?\(?${macStart}\d(?:(?!${MAC_CANDIDATE})(?:[\d ()-]|\.(?!\s)))*\d(?!\w)`
      : String.raw`(?<!\w)\+?\(?\d(?:[\d ()-]|\.(?!\s))*\d(?!\w)`;
  // Earlier matches win; at one position, earlier alternatives win, so an email beats a URL and a MAC beats a phone.
  const candidates = new RegExp([
    String.raw`[\w.%+-]+@[\w.-]+\.[a-z]{2,}`,
    // Named groups record which alternative matched; the guards above reuse MAC_CANDIDATE unnamed.
    ...(detectors.has("url") ? [`(?<url>${URL_CANDIDATE})`] : []),
    ...(mac ? [`(?<mac>${MAC_CANDIDATE})`] : []),
    ...(detectors.has("iban") ? [String.raw`(?<!\w)[a-z]{2}\d{2}[a-z\d]{1,30}(?!\w)`] : []),
    ...(detectors.has("ip") ? [ipCandidate] : []),
    numericCandidate
  ].join("|"), "gi");
  const transform = (text: string, boundary: PiiBoundary): string => regExpReplace(text, candidates, (matched: string, ...rest: unknown[]) => {
    // With named groups, the last replacer argument is the groups object.
    const groups = rest[rest.length - 1];
    const matchedBy = (name: "url" | "mac"): boolean =>
      typeof groups === "object" && groups !== null && typeof ownField(groups, name) === "string";
    const isUrl = matchedBy("url");
    // A URL's trailing punctuation is kept as text, outside the match every strategy sees.
    const [candidate, trailing]: readonly [string, string] = isUrl ? trimUrl(matched) : [matched, ""];
    const digits = regExpReplace(candidate, /\D/g, "");
    const wrapper = candidate.startsWith("(") ? "(" : "";
    const unwrapped = candidate.slice(wrapper.length);
    let kind: PiiKind | undefined;
    if (isUrl) kind = "url";
    else if (candidate.includes("@")) kind = "email";
    else if (matchedBy("mac")) kind = "mac_address";
    else if (detectors.has("iban") && regExpTest(/^[a-z]{2}\d{2}[a-z\d]{1,30}$/i, candidate)) {
      if (passesIban(candidate)) kind = "iban";
    } else if (detectors.has("ip") && regExpTest(/^(?:\d+\.){3,}\d+$/, unwrapped)) {
      if (regExpTest(/^(?:\d{1,3}\.){3}\d{1,3}$/, unwrapped) && unwrapped.split(".").every((octet) => Number(octet) <= 255)) kind = "ip";
    } else if (digits.length >= 13 && digits.length <= 19 && regExpTest(/^\d[\d -]*\d$/, unwrapped) && passesLuhn(digits)) kind = "card";
    else if (digits.length >= 10 && digits.length <= 15) kind = "phone";
    if (kind === undefined) return matched;
    const prefix = kind === "card" || kind === "ip" ? wrapper : "";
    const match = candidate.slice(prefix.length);
    if (!isEnabledKind(kind)) return matched;
    return prefix + handle(kind, match, boundary, (name) => replacement(name as LegacyPiiKind)) + trailing;
  });
  const handle = (kind: string, match: string, boundary: PiiBoundary, replace: (kind: string) => string): string => {
    switch (strategyFor(kind)) {
      case "block": throw new PiiBlockedError(`PII ${kind} blocked at ${boundary}`);
      case "mask": return "*".repeat(Math.max(0, match.length - 4)) + match.slice(-4);
      case "hash": return `${kind}:${createHash("sha256").update(match).digest("hex").slice(0, 12)}`;
      default: return replace(kind);
    }
  };
  const applyCustom = (text: string, boundary: PiiBoundary): string => {
    let current = text;
    for (const { kind, detect } of custom) {
      const ranges = detect(current)
        .filter(([start, end]) => Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= current.length)
        .sort((a, b) => a[0] - b[0]);
      let out = "";
      let cursor = 0;
      for (const [start, end] of ranges) {
        if (start < cursor) continue;
        out += current.slice(cursor, start) + handle(kind, current.slice(start, end), boundary, (name) => `[REDACTED_${name.toUpperCase()}]`);
        cursor = end;
      }
      current = out + current.slice(cursor);
    }
    return current;
  };
  const transformAll = (text: string, boundary: PiiBoundary): string =>
    transform(applyCustom(text, boundary), boundary);
  const transformJson = (value: JsonValue): JsonValue => {
    if (typeof value === "string") return transformAll(value, "toolResult");
    if (Array.isArray(value)) return value.map(transformJson);
    if (typeof value === "object" && value !== null) {
      const copy: { [key: string]: JsonValue } = {};
      for (const [key, item] of Object.entries(value)) Object.defineProperty(copy, key, { value: transformJson(item), enumerable: true, writable: true, configurable: true });
      return copy;
    }
    return value;
  };
  const transformArguments = (value: JsonValue, depth: number, state: { changed: boolean }): JsonValue => {
    if (typeof value === "string") {
      const next = transformAll(value, "toolArguments");
      if (next !== value) state.changed = true;
      return next;
    }
    if (typeof value !== "object" || value === null) return value;
    // A value past the limit is kept as it is.
    if (depth >= PII_TOOL_ARGUMENT_MAX_DEPTH) return value;
    if (Array.isArray(value)) return value.map((item) => transformArguments(item, depth + 1, state));
    const copy: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(value)) Object.defineProperty(copy, key, { value: transformArguments(item, depth + 1, state), enumerable: true, writable: true, configurable: true });
    return copy;
  };
  const transformContent = (content: Message["content"], boundary: "input" | "output"): Message["content"] =>
    typeof content === "string" ? transformAll(content, boundary) : content.map((part) => {
      if (ownPiiField(part, "type") !== "text") return part;
      // Untyped read: "text" is not a key every ContentPart has; the string check narrows it.
      const text: unknown = ownField(part, "text");
      // The spread copies own fields only; restate the checked type so a base-held one is kept.
      return typeof text === "string" ? { ...part, type: "text" as const, text: transformAll(text, boundary) } : part;
    });
  return withTraceToolArgumentEdit({
    name: ownPiiField(options, "name") ?? "pii-redaction",
    beforeModel(request) {
      if (!applyTo.has("input")) return;
      const messages = ownPiiField(request, "messages");
      if (messages === undefined) return;
      return { ...request, messages: messages.map((message) => {
        if (ownPiiField(message, "role") !== "user") return message;
        const content = ownPiiField(message, "content");
        // Restate the checked role: the spread copies own fields only.
        return content === undefined ? message : { ...message, role: "user" as const, content: transformContent(content, "input") };
      }) };
    },
    beforeTool(call) {
      if (!applyTo.has("toolArguments")) return;
      const args = ownPiiField(call, "arguments");
      if (args === undefined) return;
      const state = { changed: false };
      try {
        const edited = transformArguments(args, 0, state);
        return state.changed ? { arguments: edited as JsonObject } : undefined;
      } catch (error) {
        // The message holds only the kind and the boundary, not an argument name or value.
        if (error instanceof PiiBlockedError) {
          const message = `${error.message}; this call was not run.`;
          return {
            limit: "refuse" as const,
            message: message.length <= RUNTIME_MIDDLEWARE_REFUSAL_MESSAGE_MAX_CHARS ? message : "PII blocked at toolArguments; this call was not run."
          };
        }
        throw error;
      }
    },
    afterTool(result) {
      if (!applyTo.has("toolResult")) return;
      const content = ownPiiField(result, "content");
      if (typeof content === "string") return { ...result, content: transformAll(content, "toolResult") };
      if (structuredToolResults && content !== undefined) return { ...result, content: transformJson(content) };
    },
    afterModel(response) {
      if (!applyTo.has("output")) return;
      const content = ownPiiField(response, "content");
      if (content !== undefined) return { ...response, content: transformContent(content, "output") };
    }
  }, applyTo.has("toolArguments") ? (args: JsonObject) => piiTracedArguments(args, transformArguments) : undefined);
}
export { toolRetryMiddleware, withModelFallback } from "./prebuilt-retry.js";
export { toolSelectionMiddleware, type ToolSelectionInput, type ToolSelectionMiddlewareOptions } from "./tool-selection-middleware.js";
export { clearToolResultsMiddleware, type ClearToolResultsMiddlewareOptions } from "./context-editing-middleware.js";
export { createTodoListTool, todoListMiddleware, TODO_ITEM_MAX_CONTENT_CHARS, TODO_LIST_MAX_ITEMS, type TodoItem, type TodoListMiddleware, type TodoListMiddlewareOptions, type TodoStatus } from "./todo-list-middleware.js";
import { withTraceToolArgumentEdit } from "./trace-tool-arguments.js";
/** The arguments as trace details record them: what the tool receives, or a kind-only marker when the call is blocked. */
function piiTracedArguments(
  args: JsonObject,
  edit: (value: JsonValue, depth: number, state: { changed: boolean }) => JsonValue
): JsonObject {
  const state = { changed: false };
  try {
    const edited = edit(args, 0, state);
    return state.changed ? edited as JsonObject : args;
  } catch (error) {
    // The message holds only the kind and the boundary, not an argument name or value.
    if (error instanceof PiiBlockedError) return { blocked: error.message };
    throw error;
  }
}
import { textStart } from "./society-text-cut.js";
