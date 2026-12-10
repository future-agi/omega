/**
 * Vendor replies in each vendor's own wire format, for replay fixtures and tests.
 *
 * `vendorReply(modelId, { text, toolCalls })` returns the HTTP response a vendor sends for one model
 * turn, twice over: `json` (the non-streaming body) and `sse` (the event stream). Omega's providers parse
 * these exactly as they parse the vendor's real responses, so a test exercises the real provider code
 * with no key and no network.
 *
 * Three wire formats cover every `vendor:` prefix that speaks HTTP: `responses` (OpenAI's Responses API),
 * `chat-completions` (OpenAI-compatible Chat Completions) and `anthropic-messages` (Anthropic's Messages
 * API). The URL and the wire come from `describeModelRoute`, as `createProviderFromModel` uses them. A
 * loopback URL (`lmstudio:`) is never replayed: replays pass loopback requests to the real `fetch`.
 */
import { AZURE_OPENAI_ENDPOINT_ENV } from "../azure-openai-provider.js";
import { describeModelRoute, type ModelRouteWire } from "../model-route-description.js";
import { findModelsDevProvider, modelsDevRoute } from "../model-registry/index.js";
import type { ReplayExchange, ReplayExpectation, ReplayResponse, SseEvent } from "./replay-fetch.js";

/** The wire formats a reply can be built in. */
export type Wire = ModelRouteWire;

/** One tool call in a reply. */
export interface ToolCallReply {
  /** The call id the model gives the call. */
  readonly id: string;
  /** The tool name. */
  readonly name: string;
  /** The call's arguments. */
  readonly arguments: Readonly<Record<string, unknown>>;
  /** Chat Completions only: provider passthrough, such as Gemini's thought signature. */
  readonly extraContent?: unknown;
}

/** One model turn. */
export interface ReplyOptions {
  /** The answer text. Leave it out for a turn that only calls tools. */
  readonly text?: string;
  /** The tool calls the model makes in this turn. */
  readonly toolCalls?: readonly ToolCallReply[];
  /**
   * The suffix of the response ids, so two turns in one fixture differ.
   *
   * @default "01"
   */
  readonly id?: string;
  /**
   * The token usage the vendor reports.
   *
   * @default { input: 50, output: 10 }
   */
  readonly usage?: { readonly input: number; readonly output: number };
}

/** Options for {@link vendorEndpoint}, {@link vendorReply} and {@link replyExchange}. */
export interface VendorEndpointOptions {
  /**
   * Where route variables are read from (Azure's `AZURE_OPENAI_ENDPOINT`, a models.dev base-URL variable).
   *
   * @default process.env
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Where a `vendor:model` id sends its calls. */
export interface VendorEndpoint {
  /** The URL one call posts to. */
  readonly url: string;
  /** The wire format the vendor speaks. */
  readonly wire: Wire;
  /** The model name the vendor receives. */
  readonly model: string;
}

/**
 * The URL, wire format and bare model a `vendor:model` id calls, from `describeModelRoute`. Throws for a
 * vendor with no HTTP wire Omega speaks (Bedrock, the native-protocol vendors) and for a route whose URL
 * needs a variable `env` does not set.
 */
export function vendorEndpoint(modelId: string, options: VendorEndpointOptions = {}): VendorEndpoint {
  const route = describeModelRoute(modelId, options.env !== undefined ? { env: options.env } : {});
  if (route.wire === undefined) {
    throw new Error(`No replay endpoint for '${modelId}': '${route.vendor}:' does not speak the Responses, Chat Completions or Anthropic Messages wire.`);
  }
  if (route.requestUrl === undefined) {
    throw new Error(`No replay endpoint for '${modelId}': its URL needs ${urlVariables(route.vendor).join(" and ")} set (pass options.env).`);
  }
  return { url: route.requestUrl, wire: route.wire, model: route.model };
}

/** The variables a route's URL is built from: Azure's endpoint, or a models.dev route's base-URL variables. */
function urlVariables(vendor: string): readonly string[] {
  if (vendor === "azure") return [AZURE_OPENAI_ENDPOINT_ENV];
  const entry = findModelsDevProvider(vendor);
  const route = entry === undefined ? undefined : modelsDevRoute(entry);
  return route?.ok === true ? route.urlEnv : [];
}

const CREATED = 1758700000;

/** One model turn from the vendor behind `modelId`, as both a JSON body and an event stream. */
export function vendorReply(modelId: string, reply: ReplyOptions, options: VendorEndpointOptions = {}): ReplayResponse {
  const { wire, model } = vendorEndpoint(modelId, options);
  const filled = { id: "01", usage: { input: 50, output: 10 }, ...reply };
  if (wire === "responses") return responsesReply(model, filled);
  if (wire === "anthropic-messages") return anthropicReply(model, filled);
  return chatCompletionsReply(model, filled);
}

/** A whole replay exchange: the vendor's URL, what the request must show, and the reply. */
export function replyExchange(modelId: string, reply: ReplyOptions, expect?: ReplayExpectation, options: VendorEndpointOptions = {}): ReplayExchange {
  const { url } = vendorEndpoint(modelId, options);
  return { request: { method: "POST", url, ...(expect !== undefined ? { expect } : {}) }, response: vendorReply(modelId, reply, options) };
}

type Reply = ReplyOptions & { readonly id: string; readonly usage: { readonly input: number; readonly output: number } };

function halves(text: string): string[] {
  const cut = text.indexOf(" ", Math.floor(text.length / 2));
  return cut <= 0 ? [text] : [text.slice(0, cut), text.slice(cut)];
}

function responsesReply(model: string, reply: Reply): ReplayResponse {
  const items: Record<string, unknown>[] = [];
  if (reply.text !== undefined) {
    items.push({
      id: `msg_${reply.id}`, type: "message", status: "completed", role: "assistant",
      content: [{ type: "output_text", text: reply.text, annotations: [] }]
    });
  }
  for (const call of reply.toolCalls ?? []) {
    items.push({
      id: `fc_${call.id}`, type: "function_call", status: "completed",
      call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments)
    });
  }
  const usage = { input_tokens: reply.usage.input, output_tokens: reply.usage.output, total_tokens: reply.usage.input + reply.usage.output };
  const response = { id: `resp_${reply.id}`, object: "response", created_at: CREATED, status: "completed", model, output: items, usage };
  const events: Record<string, unknown>[] = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } }
  ];
  items.forEach((item, outputIndex) => {
    const itemId = item.id;
    if (item.type === "message") {
      const text = reply.text ?? "";
      events.push({ type: "response.output_item.added", output_index: outputIndex, item: { ...item, status: "in_progress", content: [] } });
      events.push({ type: "response.content_part.added", item_id: itemId, output_index: outputIndex, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      for (const delta of halves(text)) {
        events.push({ type: "response.output_text.delta", item_id: itemId, output_index: outputIndex, content_index: 0, delta });
      }
      events.push({ type: "response.output_text.done", item_id: itemId, output_index: outputIndex, content_index: 0, text });
      events.push({ type: "response.content_part.done", item_id: itemId, output_index: outputIndex, content_index: 0, part: { type: "output_text", text, annotations: [] } });
    } else {
      events.push({ type: "response.output_item.added", output_index: outputIndex, item: { ...item, status: "in_progress", arguments: "" } });
      events.push({ type: "response.function_call_arguments.delta", item_id: itemId, output_index: outputIndex, delta: Object.hasOwn(item, "arguments") ? item.arguments : "" });
      events.push({ type: "response.function_call_arguments.done", item_id: itemId, output_index: outputIndex, arguments: Object.hasOwn(item, "arguments") ? item.arguments : "" });
    }
    events.push({ type: "response.output_item.done", output_index: outputIndex, item });
  });
  events.push({ type: "response.completed", response });
  const sse: SseEvent[] = events.map((data, sequence) => ({ event: String(data.type), data: { ...data, sequence_number: sequence } }));
  return { status: 200, json: response, sse };
}

function chatCompletionsReply(model: string, reply: Reply): ReplayResponse {
  const calls = (reply.toolCalls ?? []).map((call) => ({
    id: call.id, type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    ...(call.extraContent !== undefined ? { extra_content: call.extraContent } : {})
  }));
  const finishReason = calls.length > 0 ? "tool_calls" : "stop";
  const usage = { prompt_tokens: reply.usage.input, completion_tokens: reply.usage.output, total_tokens: reply.usage.input + reply.usage.output };
  const id = `chatcmpl-${reply.id}`;
  const json = {
    id, object: "chat.completion", created: CREATED, model,
    choices: [{
      index: 0,
      message: { role: "assistant", content: reply.text ?? null, ...(calls.length > 0 ? { tool_calls: calls } : {}) },
      finish_reason: finishReason
    }],
    usage
  };
  const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
    ({ data: { id, object: "chat.completion.chunk", created: CREATED, model, choices, ...extra } });
  const sse: SseEvent[] = [chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }])];
  for (const delta of reply.text === undefined ? [] : halves(reply.text)) {
    sse.push(chunk([{ index: 0, delta: { content: delta }, finish_reason: null }]));
  }
  calls.forEach((call, index) => sse.push(chunk([{ index: 0, delta: { tool_calls: [{ index, ...call }] }, finish_reason: null }])));
  sse.push(chunk([{ index: 0, delta: {}, finish_reason: finishReason }]));
  sse.push(chunk([], { usage }));
  sse.push({ data: "[DONE]" });
  return { status: 200, json, sse };
}

function anthropicReply(model: string, reply: Reply): ReplayResponse {
  const blocks: Record<string, unknown>[] = [];
  if (reply.text !== undefined) blocks.push({ type: "text", text: reply.text });
  for (const call of reply.toolCalls ?? []) blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
  const stopReason = (reply.toolCalls ?? []).length > 0 ? "tool_use" : "end_turn";
  const id = `msg_${reply.id}`;
  const json = {
    id, type: "message", role: "assistant", model, content: blocks, stop_reason: stopReason, stop_sequence: null,
    usage: { input_tokens: reply.usage.input, output_tokens: reply.usage.output }
  };
  const event = (type: string, data: Record<string, unknown>): SseEvent => ({ event: type, data: { type, ...data } });
  const sse: SseEvent[] = [event("message_start", {
    message: { ...json, content: [], stop_reason: null, usage: { input_tokens: reply.usage.input, output_tokens: 1 } }
  })];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      sse.push(event("content_block_start", { index, content_block: { type: "text", text: "" } }));
      for (const text of halves(String(block.text))) {
        sse.push(event("content_block_delta", { index, delta: { type: "text_delta", text } }));
      }
    } else {
      sse.push(event("content_block_start", { index, content_block: { ...block, input: {} } }));
      sse.push(event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }));
    }
    sse.push(event("content_block_stop", { index }));
  });
  sse.push(event("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: reply.usage.output } }));
  sse.push(event("message_stop", {}));
  return { status: 200, json, sse };
}
