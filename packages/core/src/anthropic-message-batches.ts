import { anthropicBatchRouteOf, isVertexAnthropicProvider, type AnthropicBatchRoute } from "./anthropic-batch-route.js";
import { deniedToolNameSet } from "./agent-tool-allowlist.js";
import { deniedUseInBatchMessage } from "./anthropic-mcp-deny.js";
import { ModelProviderHttpError, retryAfterMsFromHeaders } from "./model-provider-http-error.js";
import { ownField } from "./own-fields.js";
import { ANTHROPIC_SCHEMA_FAILURE } from "./anthropic-schema-failure.js";
import { accrueSpend, priceTokensUsd, type OmegaModelPrice } from "./spend-budget.js";
import type { JsonObject, ModelRequest, ModelResponse, ModelUsage } from "./types.js";

/**
 * Message Batches limits, from the Anthropic "Batch processing" guide and the "Create a Message Batch" reference
 * (https://platform.claude.com/docs/en/build-with-claude/batch-processing,
 * https://platform.claude.com/docs/en/api/creating-message-batches): 1 to 100,000 requests or 256 MB per batch,
 * a `custom_id` of `^[a-zA-Z0-9_-]{1,64}$` that is unique in the batch, and 1 to 1000 batches per list page.
 */
export const ANTHROPIC_MESSAGE_BATCH_LIMITS = Object.freeze({
  maxRequests: 100_000,
  maxBytes: 256 * 1024 * 1024,
  maxCustomIdLength: 64,
  maxListLimit: 1000
});

/** The batch discount on all usage: 50 percent of the standard price (the "Batch processing" guide, Pricing). */
export const ANTHROPIC_MESSAGE_BATCH_DISCOUNT = 0.5;

/** The reasons {@link AnthropicMessageBatchError} carries. */
export type AnthropicMessageBatchErrorCode =
  | "unsupported_route"
  | "invalid_custom_id"
  | "duplicate_custom_id"
  | "invalid_request_count"
  | "batch_too_large"
  | "invalid_batch_id"
  | "invalid_list_options"
  | "results_not_ready"
  | "invalid_response";

/** A refusal before any request is sent, or an answer the client cannot read. The message holds no request or response text. */
export class AnthropicMessageBatchError extends Error {
  constructor(readonly code: AnthropicMessageBatchErrorCode, message: string) {
    super(message);
    this.name = "AnthropicMessageBatchError";
  }
}

/** One request of a batch: the id its result comes back under, and the request a normal call takes. */
export interface AnthropicBatchRequest {
  readonly customId: string;
  readonly request: ModelRequest;
}

/** The batch counts by outcome. */
export interface AnthropicBatchRequestCounts {
  readonly processing: number;
  readonly succeeded: number;
  readonly errored: number;
  readonly canceled: number;
  readonly expired: number;
}

/** A Message Batch. */
export interface AnthropicMessageBatch {
  readonly id: string;
  readonly processingStatus: "in_progress" | "canceling" | "ended";
  readonly requestCounts: AnthropicBatchRequestCounts;
  /** RFC 3339 timestamps, as the API sends them. */
  readonly createdAt: string;
  readonly endedAt?: string;
  readonly expiresAt?: string;
  readonly cancelInitiatedAt?: string;
  /** Set once processing ends. */
  readonly resultsUrl?: string;
}

/** The options of {@link AnthropicMessageBatches.list}. */
export interface AnthropicBatchListOptions {
  /** 1 to 1000; the API default is 20. */
  readonly limit?: number;
  readonly afterId?: string;
  readonly beforeId?: string;
  readonly signal?: AbortSignal;
}

/** One page of batches, newest first. */
export interface AnthropicBatchPage {
  readonly batches: readonly AnthropicMessageBatch[];
  readonly hasMore: boolean;
  readonly firstId?: string;
  readonly lastId?: string;
}

/** The outcome of one request. A `succeeded` response is what a normal call returns. */
export type AnthropicBatchResult =
  | { readonly type: "succeeded"; readonly response: ModelResponse }
  | { readonly type: "errored"; readonly errorType: string; readonly code?: "OMEGA_DENIED_TOOL_UNAVAILABLE"; readonly tool?: string }
  | { readonly type: "canceled" }
  | { readonly type: "expired" };

/** One line of the results file. */
export interface AnthropicBatchResultItem {
  readonly customId: string;
  readonly result: AnthropicBatchResult;
}

/** The options of {@link AnthropicMessageBatches.results}. */
export interface AnthropicBatchResultsOptions {
  /**
   * The requests the batch was created from. A `succeeded` message is mapped with its request's tools, so a tool call
   * comes back under the Omega tool name; without the request, tool names stay as the API sent them. The requests'
   * agents also supply the deny list for a batch this client did not create (see {@link AnthropicMessageBatches}).
   */
  readonly requests?: readonly AnthropicBatchRequest[];
  readonly signal?: AbortSignal;
}

const MAX_LINE_BYTES = 64 * 1024 * 1024;

/** The batches whose deny sets a client keeps; the oldest is dropped past it. */
const MAX_KEPT_DENIAL_BATCHES = 1000;

/** What a request's agent denies, and the server tools its request carried (`undefined` when not known). */
interface BatchDenial {
  readonly denied: ReadonlySet<string>;
  readonly serverTools: ReadonlySet<string> | undefined;
}

/** The names of the provider server tools a request body carries: its `tools` entries that are neither function tools nor connector toolsets. */
function serverToolNames(params: JsonObject): ReadonlySet<string> {
  const names = new Set<string>();
  const tools = ownField(params, "tools");
  if (!Array.isArray(tools)) return names;
  for (const tool of tools) {
    if (!isRecord(tool)) continue;
    const type = ownField(tool, "type");
    const name = ownField(tool, "name");
    if (typeof type === "string" && type !== "custom" && type !== "mcp_toolset" && typeof name === "string") names.add(name);
  }
  return names;
}

/**
 * Message Batches on an Anthropic provider: `create`, `get`, `list`, `cancel` and `results`. Each request body is built by
 * the provider's own request builder, so it matches the body a normal call sends, except that the default `web_search` and
 * `web_fetch` server tools are left out (a `serverTools` object set on the provider is sent); headers, credential refresh on a 401 and
 * deadlines are the provider's. Batch usage is reported per result and is not reserved or enforced by a spend budget.
 *
 * An agent's `deniedTools` holds for results too. `create` keeps, for each request whose agent denies tools, the denied
 * tool names (names only) and the server tools the request carried, with the batch's id, in this client. `results` marks a
 * `succeeded` result errored (`errorType: "provider_override_prevented"`, `code: "OMEGA_DENIED_TOOL_UNAVAILABLE"`, `tool`)
 * and returns none of its content when its message uses a denied connector or server tool, or a server tool the request did not
 * carry. A client that did not create the batch reads the deny list from `options.requests`; with neither, results are returned as read.
 */
export class AnthropicMessageBatches {
  private readonly route: AnthropicBatchRoute;
  /** Per batch id, per custom id: the denied tool names and the server tools the request carried. Tool names only. */
  private readonly denials = new Map<string, Map<string, BatchDenial>>();

  /** Throws when `provider` is not an Anthropic Messages provider, or is the Vertex route (no batch endpoint). */
  constructor(provider: unknown) {
    const route = anthropicBatchRouteOf(provider);
    if (route === undefined) {
      throw new AnthropicMessageBatchError("unsupported_route", "Message Batches need an AnthropicMessagesProvider.");
    }
    if (isVertexAnthropicProvider(provider)) {
      throw new AnthropicMessageBatchError("unsupported_route", `Message Batches are not available on the Vertex route (${route.id}).`);
    }
    this.route = route;
  }

  /** Creates a batch. Refuses an invalid `customId`, a repeated one, or a size over the limits before any request is sent. */
  async create(requests: readonly AnthropicBatchRequest[], options: { readonly signal?: AbortSignal } = {}): Promise<AnthropicMessageBatch> {
    const { maxRequests, maxBytes } = ANTHROPIC_MESSAGE_BATCH_LIMITS;
    if (!Array.isArray(requests) || requests.length < 1 || requests.length > maxRequests) {
      throw new AnthropicMessageBatchError("invalid_request_count", `A batch holds 1 to ${maxRequests} requests.`);
    }
    const seen = new Set<string>();
    for (const entry of requests) {
      const customId: unknown = ownField(entry, "customId");
      if (typeof customId !== "string" || !isPlainId(customId, ANTHROPIC_MESSAGE_BATCH_LIMITS.maxCustomIdLength)) {
        throw new AnthropicMessageBatchError("invalid_custom_id", "A customId is 1 to 64 characters of letters, digits, underscore and hyphen.");
      }
      if (seen.has(customId)) {
        throw new AnthropicMessageBatchError("duplicate_custom_id", "A customId is used by one request of a batch.");
      }
      seen.add(customId);
    }
    const tokens = new Set<string>();
    const built: JsonObject[] = [];
    const denials = new Map<string, BatchDenial>();
    for (const { customId, request } of requests) {
      const { params, tokens: used } = await this.route.params(request);
      for (const token of used) tokens.add(token);
      built.push({ custom_id: customId, params });
      const denied = deniedToolNameSet(request.agent);
      if (denied.size > 0) denials.set(customId, { denied, serverTools: serverToolNames(params) });
    }
    const body = wellFormedJson({ requests: built });
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw new AnthropicMessageBatchError("batch_too_large", `A batch is at most ${maxBytes / (1024 * 1024)} MB.`);
    }
    const batch = toBatch(await this.json("POST", "/v1/messages/batches", options.signal, [...tokens], body));
    if (denials.size > 0) {
      this.denials.set(batch.id, denials);
      if (this.denials.size > MAX_KEPT_DENIAL_BATCHES) this.denials.delete(this.denials.keys().next().value!);
    }
    return batch;
  }

  /** Reads one batch. */
  async get(batchId: string, options: { readonly signal?: AbortSignal } = {}): Promise<AnthropicMessageBatch> {
    return toBatch(await this.json("GET", `/v1/messages/batches/${encodeBatchId(batchId)}`, options.signal));
  }

  /** Lists batches, newest first. */
  async list(options: AnthropicBatchListOptions = {}): Promise<AnthropicBatchPage> {
    const { limit, afterId, beforeId } = options;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > ANTHROPIC_MESSAGE_BATCH_LIMITS.maxListLimit)) {
      throw new AnthropicMessageBatchError("invalid_list_options", `limit is a whole number from 1 to ${ANTHROPIC_MESSAGE_BATCH_LIMITS.maxListLimit}.`);
    }
    const query = new URLSearchParams();
    if (limit !== undefined) query.set("limit", String(limit));
    if (afterId !== undefined) query.set("after_id", encodeBatchId(afterId));
    if (beforeId !== undefined) query.set("before_id", encodeBatchId(beforeId));
    const text = query.toString();
    const raw = await this.json("GET", `/v1/messages/batches${text === "" ? "" : `?${text}`}`, options.signal);
    if (!Array.isArray(raw.data)) throw invalidResponse();
    return {
      batches: raw.data.map(toBatch),
      hasMore: raw.has_more === true,
      ...(typeof raw.first_id === "string" ? { firstId: raw.first_id } : {}),
      ...(typeof raw.last_id === "string" ? { lastId: raw.last_id } : {})
    };
  }

  /** Cancels a batch. The batch reads `canceling` until it ends. */
  async cancel(batchId: string, options: { readonly signal?: AbortSignal } = {}): Promise<AnthropicMessageBatch> {
    return toBatch(await this.json("POST", `/v1/messages/batches/${encodeBatchId(batchId)}/cancel`, options.signal));
  }

  /**
   * Streams the results of an ended batch, one item per line, in the order the file holds them (not the request order).
   * The file is read as it arrives and is not held whole.
   */
  async *results(batchId: string, options: AnthropicBatchResultsOptions = {}): AsyncGenerator<AnthropicBatchResultItem, void, undefined> {
    const id = encodeBatchId(batchId);
    const batch = await this.get(batchId, options.signal !== undefined ? { signal: options.signal } : {});
    if (batch.resultsUrl === undefined) {
      throw new AnthropicMessageBatchError("results_not_ready", "The batch has no results yet: its processing has not ended.");
    }
    // The credential goes only to the provider's own origin: a results URL elsewhere is read from the documented path.
    const path = sameOrigin(batch.resultsUrl, this.route.baseUrl) ? batch.resultsUrl : `${this.route.baseUrl}/v1/messages/batches/${id}/results`;
    const tools = new Map((options.requests ?? []).map((entry) => [entry.customId, entry.request.tools] as const));
    const denials = new Map<string, BatchDenial>();
    for (const entry of options.requests ?? []) {
      const denied = deniedToolNameSet(entry.request.agent);
      if (denied.size > 0) denials.set(entry.customId, { denied, serverTools: undefined });
    }
    for (const [customId, kept] of this.denials.get(batchId) ?? []) denials.set(customId, kept);
    const response = await this.send("GET", path, options.signal, []);
    if (response.body === null) throw invalidResponse();
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      pending += decoder.decode(chunk, { stream: true });
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line !== "") yield this.item(line, tools, denials);
        newline = pending.indexOf("\n");
      }
      if (pending.length > MAX_LINE_BYTES) throw invalidResponse();
    }
    pending += decoder.decode();
    if (pending.trim() !== "") yield this.item(pending.trim(), tools, denials);
  }

  private item(line: string, tools: ReadonlyMap<string, ModelRequest["tools"]>, denials: ReadonlyMap<string, BatchDenial>): AnthropicBatchResultItem {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw invalidResponse();
    }
    if (!isRecord(parsed) || typeof parsed.custom_id !== "string" || !isRecord(parsed.result)) throw invalidResponse();
    const { result } = parsed;
    const customId = parsed.custom_id;
    switch (result.type) {
      case "succeeded":
        if (!isRecord(result.message)) throw invalidResponse();
        {
          const denial = denials.get(customId);
          const used = denial === undefined ? undefined : deniedUseInBatchMessage(result.message, denial.denied, denial.serverTools);
          if (used !== undefined) return { customId, result: { type: "errored", errorType: "provider_override_prevented", code: "OMEGA_DENIED_TOOL_UNAVAILABLE", tool: used } };
        }
        // Counted as done by the API, but the reply missed its required format: nothing in it may be used.
        if (result.message.stop_reason === ANTHROPIC_SCHEMA_FAILURE) return { customId, result: { type: "errored", errorType: ANTHROPIC_SCHEMA_FAILURE } };
        return { customId, result: { type: "succeeded", response: this.route.parse(result.message as JsonObject, tools.get(customId) ?? []) } };
      case "errored": {
        const error = isRecord(result.error) ? result.error : {};
        const inner = isRecord(error.error) ? error.error : error;
        const type = typeof inner.type === "string" && /^[a-z_]{1,64}$/.test(inner.type) ? inner.type : "unknown_error";
        return { customId, result: { type: "errored", errorType: type } };
      }
      case "canceled":
      case "expired":
        return { customId, result: { type: result.type } };
      default:
        throw invalidResponse();
    }
  }

  private async json(method: "GET" | "POST", path: string, signal: AbortSignal | undefined, tokens: readonly string[] = [], body?: string): Promise<JsonObject> {
    const response = await this.send(method, `${this.route.baseUrl}${path}`, signal, tokens, body);
    try {
      const raw: unknown = await response.json();
      if (isRecord(raw)) return raw as JsonObject;
    } catch {
      // fall through to the typed error
    }
    throw invalidResponse();
  }

  /** One request with the provider's headers; a 401 is retried once after the credential rotates. */
  private async send(method: "GET" | "POST", url: string, signal: AbortSignal | undefined, tokens: readonly string[], body?: string): Promise<Response> {
    const call = this.route.call(signal);
    let attempt = 0;
    while (true) {
      const { headers, token } = await this.route.headers();
      const response = await call.fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(call.signal !== undefined ? { signal: call.signal } : {})
      });
      if (response.ok) return response;
      if (response.status === 401 && attempt === 0 && this.route.canRefresh) {
        attempt += 1;
        await this.route.refresh(token);
        continue;
      }
      throw this.route.redact(await httpError(this.route.id, response), tokens);
    }
  }
}

/** The batches client for an Anthropic provider; the same as `new AnthropicMessageBatches(provider)`. */
export function createAnthropicMessageBatches(provider: unknown): AnthropicMessageBatches {
  return new AnthropicMessageBatches(provider);
}

/**
 * USD for one batch result's usage: the model's standard price (`priceTable`, or the built-in prices) at the batch
 * discount of 50 percent, cache reads and writes included. `undefined` when the model has no price.
 */
export function priceAnthropicBatchUsageUsd(
  usage: ModelUsage | undefined,
  modelId: string,
  priceTable?: Readonly<Record<string, OmegaModelPrice>>
): number | undefined {
  if (usage === undefined || priceTokensUsd(0, 0, modelId, priceTable) === undefined) return undefined;
  const zero = { inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: 0 };
  return accrueSpend(zero, usage, modelId, priceTable).usd * ANTHROPIC_MESSAGE_BATCH_DISCOUNT;
}

/** 1 to `max` characters of letters, digits, underscore and hyphen (`^[a-zA-Z0-9_-]{1,max}$`). */
function isPlainId(value: string, max: number): boolean {
  if (value.length < 1 || value.length > max) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const ok = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
    if (!ok) return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(): AnthropicMessageBatchError {
  return new AnthropicMessageBatchError("invalid_response", "The batches endpoint answered with a body the client cannot read.");
}

function encodeBatchId(id: unknown): string {
  if (typeof id !== "string" || !isPlainId(id, 128)) {
    throw new AnthropicMessageBatchError("invalid_batch_id", "A batch id is 1 to 128 characters of letters, digits, underscore and hyphen.");
  }
  return id;
}

function sameOrigin(url: string, base: string): boolean {
  try {
    return new URL(url).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function optional(raw: Record<string, unknown>, key: string): string | undefined {
  return typeof raw[key] === "string" ? raw[key] : undefined;
}

function toBatch(raw: unknown): AnthropicMessageBatch {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.processing_status !== "string") throw invalidResponse();
  const status = raw.processing_status;
  if (status !== "in_progress" && status !== "canceling" && status !== "ended") throw invalidResponse();
  const counts = isRecord(raw.request_counts) ? raw.request_counts : {};
  const endedAt = optional(raw, "ended_at");
  const expiresAt = optional(raw, "expires_at");
  const cancelInitiatedAt = optional(raw, "cancel_initiated_at");
  const resultsUrl = optional(raw, "results_url");
  return {
    id: raw.id,
    processingStatus: status,
    requestCounts: {
      processing: count(counts.processing),
      succeeded: count(counts.succeeded),
      errored: count(counts.errored),
      canceled: count(counts.canceled),
      expired: count(counts.expired)
    },
    createdAt: optional(raw, "created_at") ?? "",
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(cancelInitiatedAt !== undefined ? { cancelInitiatedAt } : {}),
    ...(resultsUrl !== undefined ? { resultsUrl } : {})
  };
}

/** The provider's HTTP error for a non-2xx answer: the status, the API error type and any retry hint, no body text. */
async function httpError(providerId: string, response: Response): Promise<ModelProviderHttpError> {
  let type: string | undefined;
  try {
    const raw: unknown = JSON.parse(await response.text());
    const error = isRecord(raw) && isRecord(raw.error) ? raw.error.type : undefined;
    if (typeof error === "string" && /^[a-z_]{1,64}$/.test(error)) type = error;
  } catch {
    // no readable error type
  }
  return new ModelProviderHttpError(
    `Model provider ${providerId} batch request failed: ${response.status}${type !== undefined ? ` ${type}` : ""}`,
    response.status,
    retryAfterMsFromHeaders(response.headers),
    type
  );
}
import { wellFormedJson } from "./well-formed-json.js";
