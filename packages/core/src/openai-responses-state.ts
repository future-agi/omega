import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json.js";
import type { Message, ModelRequest, ModelResponse } from "./types.js";

/** OpenAI's own API base URL; only this route gets the retention default. */
const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

/**
 * Models OpenAI lists as supporting extended (`"24h"`) prompt cache retention.
 * Source: https://developers.openai.com/api/docs/guides/prompt-caching (section "Extended prompt cache retention").
 * A dated snapshot (`gpt-5.1-2025-11-13`) matches its alias.
 */
export const OPENAI_EXTENDED_CACHE_RETENTION_MODELS: readonly string[] = [
  "gpt-5.5", "gpt-5.5-pro", "gpt-5.4", "gpt-5.2", "gpt-5.1-codex-max", "gpt-5.1", "gpt-5.1-codex", "gpt-5.1-codex-mini",
  "gpt-5.1-chat-latest", "gpt-5", "gpt-5-codex", "gpt-4.1"
];

const SNAPSHOT_SUFFIX = /-\d{4}-\d{2}-\d{2}$/;

/** Whether OpenAI lists `model` (or the alias of a dated snapshot) for extended retention. */
export function modelSupportsExtendedCacheRetention(model: string): boolean {
  const alias = model.replace(SNAPSHOT_SUFFIX, "");
  return OPENAI_EXTENDED_CACHE_RETENTION_MODELS.includes(alias);
}

/**
 * The environment variables a Future AGI deployment's container carries. The control plane injects
 * `OMEGA_DEPLOY_ID`, `OMEGA_DEPLOY_ENV` and `OMEGA_RUN_SOURCE` at container start; the run-event URL and the two
 * credential digests belong to the serve process of a managed deployment. `OMEGA_DEPLOY_NAME` and
 * `OMEGA_DEPLOY_REVISION` are not listed: `omega deploy` stamps them into every image, self-hosted ones included.
 */
export const MANAGED_DEPLOYMENT_ENV_SIGNALS: readonly string[] = [
  "OMEGA_DEPLOY_ID", "OMEGA_DEPLOY_ENV", "OMEGA_RUN_SOURCE",
  "OMEGA_RUN_EVENTS_URL", "OMEGA_PLATFORM_CREDENTIAL_DIGEST", "OMEGA_REVISION_CONTROL_DIGEST"
];

/** The name of the first managed-deployment variable `env` sets to a non-blank value, or `undefined`. */
export function managedDeploymentSignal(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  return MANAGED_DEPLOYMENT_ENV_SIGNALS.find((name) => (Object.hasOwn(env, name) ? env[name] ?? "" : "").trim() !== "");
}

/**
 * The `prompt_cache_retention` value sent when the caller sets nothing. On OpenAI's own API, for a listed model:
 * `"24h"` only for the operator's own key (`billingSource` `"caller"`) outside a managed deployment, otherwise
 * `"in_memory"`. Any other base URL or model: `undefined`, which sends nothing.
 */
export function defaultPromptCacheRetention(
  baseUrl: string, model: string,
  context: { readonly billingSource?: string | undefined; readonly env?: Readonly<Record<string, string | undefined>> } = {}
): "24h" | "in_memory" | undefined {
  if (!isOpenAIApiBaseUrl(baseUrl) || !modelSupportsExtendedCacheRetention(model)) return undefined;
  return context.billingSource === "caller" && managedDeploymentSignal(context.env) === undefined ? "24h" : "in_memory";
}

/**
 * From GPT-6.2 on, OpenAI places top-level `instructions` after `input` and bills them uncached on every request; its
 * prompt-caching guide (read 2026-12-23) says to send them as the first `developer` message instead.
 */
export function defaultCacheSystemInInput(baseUrl: string, model: string): boolean {
  return isOpenAIApiBaseUrl(baseUrl) && /^gpt-(?:6\.(?:[2-9]|\d{2})|[7-9]|\d{2})/.test(model);
}

/** Whether a failed request's error text names the field, so the request may be sent once more without it. */
export function errorNamesField(error: unknown, field: string, statuses: readonly number[]): boolean {
  if (!(error instanceof Error)) return false;
  const status: unknown = Object.getOwnPropertyDescriptor(error, "status")?.value;
  return typeof status === "number" && statuses.includes(status) && error.message.includes(field);
}

/** Why a model call that could have chained sends the whole history. */
export type ResponsesChainFallbackReason =
  | "model_changed"
  | "history_rewritten"
  | "no_new_messages"
  | "previous_response_rejected"
  | "tool_search";

/** What a provider reports in `response.metadata.responsesChain` when a call asked to chain. */
export interface ResponsesChainOutcome {
  readonly mode: "chained" | "full";
  readonly reason?: ResponsesChainFallbackReason;
}

type ChainRequest = { readonly previousResponseId: string; readonly newMessagesFrom: number };

interface ChainLink {
  readonly providerId: string;
  readonly model: string;
  readonly responseId: string;
  /** Messages the call sent; the next call carries them unchanged, then the model's answer. */
  readonly sent: number;
  readonly digest: string;
  /** What the model answered, as the next call must carry it: the stored response continues from this answer. */
  readonly answer: string;
}

/** The answer a message or response carries: its text and its tool calls. */
function answerDigest(content: unknown, toolCalls: unknown): string {
  return createHash("sha256").update(canonicalJson({ content: content ?? "", toolCalls: toolCalls ?? [] } as never)).digest("hex");
}

function digestOf(messages: readonly Message[]): string {
  return createHash("sha256").update(canonicalJson(messages)).digest("hex");
}

/**
 * Per-run state for `responsesChaining`. `plan` decides, for one model call, whether the request may continue the
 * previous response; `record` stores the response id of a finished call. A fresh tracker (a new run, or a run resumed
 * from a checkpoint) has no link, so its first call sends the whole history.
 */
export class ResponsesChainTracker {
  private link: ChainLink | undefined;
  private broken: ResponsesChainFallbackReason | undefined;

  /** The chain to send for this call, or the reason the whole history goes (absent for a first call). */
  plan(providerId: string, request: ModelRequest): { readonly chain?: ChainRequest; readonly fallback?: ResponsesChainFallbackReason } {
    const link = this.link;
    if (link === undefined) return this.broken !== undefined ? { fallback: this.broken } : {};
    const messages = request.messages;
    if (link.providerId !== providerId || link.model !== request.agent.model) return this.fail("model_changed");
    // The previous call's messages, then the model's answer, then only new messages.
    if (messages.length <= link.sent) return this.fail("history_rewritten");
    const answer = messages[link.sent];
    // An edit of the answer (middleware, a repaired handoff) leaves the stored response out of step with the local history.
    if (answer?.role !== "assistant" || answerDigest(answer.content, answer.toolCalls) !== link.answer
      || digestOf(messages.slice(0, link.sent)) !== link.digest) return this.fail("history_rewritten");
    const from = link.sent + 1;
    if (messages.length <= from) return this.fail("no_new_messages");
    return { chain: { previousResponseId: link.responseId, newMessagesFrom: from } };
  }

  /** Stores the response id of a finished call; a response without one (another provider) leaves nothing to chain to. */
  record(providerId: string, request: ModelRequest, response: ModelResponse): void {
    const id = response.metadata?.providerResponseId;
    if (typeof id !== "string" || id === "") {
      this.link = undefined;
      this.broken = undefined;
      return;
    }
    this.broken = undefined;
    this.link = { providerId, model: request.agent.model, responseId: id, sent: request.messages.length, digest: digestOf(request.messages), answer: answerDigest(response.content, response.toolCalls) };
  }

  private fail(reason: ResponsesChainFallbackReason): { readonly fallback: ResponsesChainFallbackReason } {
    this.link = undefined;
    this.broken = reason;
    return { fallback: reason };
  }
}

// Declared last so the lines above keep their numbers (docs cite them).

/**
 * Whether `baseUrl` is OpenAI's own API base URL, with or without slashes at its end: the same answer as
 * `baseUrl.replace(/\/+$/, "") === OPENAI_API_BASE_URL`, whose own end is no slash, in time linear in the URL's length.
 * That pattern backtracks on a long run of slashes inside the URL.
 */
function isOpenAIApiBaseUrl(baseUrl: string): boolean {
  if (!baseUrl.startsWith(OPENAI_API_BASE_URL)) return false;
  for (let index = OPENAI_API_BASE_URL.length; index < baseUrl.length; index += 1)
    if (baseUrl[index] !== "/") return false;
  return true;
}

/** The `instructions` of a request whose system prompt is in `input`. */
export const SYSTEM_IN_INPUT_INSTRUCTIONS = "Follow the developer instructions and complete the user request accurately.";

type OptionsThatTouchTheInput = "conversation" | "prompt" | "truncation";

/** Every other option of the Responses provider. A new one has to be put here, or above when the API keeps, adds to or cuts the input for it. */
const OPTIONS_THAT_LEAVE_THE_INPUT_ALONE = {
  id: true, model: true, baseUrl: true, apiKey: true, token: true, defaultHeaders: true, fetch: true,
  timeoutMs: true, totalTimeoutMs: true, firstByteTimeoutMs: true, streamIdleTimeoutMs: true, requireStream: true,
  store: true, background: true, backgroundPoll: true, metadata: true, safetyIdentifier: true, serviceTier: true,
  limits: true, maxOutputTokens: true, honorsMaxOutputTokens: true, maxToolCalls: true,
  supportsToolChoiceNone: true, supportsTemperature: true, supportsOriginalImageDetail: true,
  parallelToolCalls: true, strictTools: true, allowedTools: true, toolSearch: true, hostedTools: true,
  mcpServers: true, mcpApproval: true, mcpApprovalBridge: true, include: true, verbosity: true,
  nativeStructuredOutput: true, nativeStructuredOutputDefault: true,
  reasoningModel: true, reasoningEffort: true, reasoningSummary: true,
  outputTokenParameter: true, reasoningField: true, supportsToolChoice: true,
  promptCacheRetention: true, defaultPromptCacheKey: true, keepsTurnHints: true, cacheSystemInInput: true
} satisfies Record<Exclude<keyof StructuredResponsesOptions, OptionsThatTouchTheInput> | "nativeStructuredOutputDefault", true>;

/**
 * Whether a request carries the system prompt as the first message of `input` when `cacheSystemInInput` is not set: only
 * for a model that bills `instructions` uncached, and only when each option set is known to leave the input alone. In a
 * stored conversation or a chained response the prompt would stay for good, and truncation could cut it off.
 */
export function systemPromptGoesInInput(options: Readonly<Record<string, unknown>> & { readonly baseUrl: string; readonly model: string }): boolean {
  return defaultCacheSystemInInput(options.baseUrl, options.model) && Object.entries(options).every(([name, value]) =>
    value === undefined || Object.hasOwn(OPTIONS_THAT_LEAVE_THE_INPUT_ALONE, name) || (name === "truncation" && value === "disabled"));
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import type { StructuredResponsesOptions } from "./models.js";
