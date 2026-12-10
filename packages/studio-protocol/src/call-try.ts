// Try this call (STUDIO-10X §6.13): one concern, the shapes. `POST /studio/v1/runs/{runId}/calls/{callId}/try` sends one
// model call again, as recorded or changed (its prompt, model, temperature or the tools offered), through the project's
// own providers, and answers what came back beside nothing else: no run is created, no step runs again, and a tool call
// the model asks for is shown, never run. It is not applied to the agent: nothing the agent runs with changes until a
// person puts the settings in a setting or reruns from the step. Each try writes a run-record entry (no content in it),
// named by the response's `studio-receipt-id` header. What is not changed is what the turn ran with: the recorded call's
// model, and the temperature and tools of the setting the turn ran with, else the agent's own. `GET` on the same path
// says that starting point, and the setting itself (its configuration), so a setting made from a try keeps the rest of
// what the turn ran with and changes only what was tried.
// The prompt it starts from is the one the content lane kept, so it needs the local lane. Nothing here imports Node or core.

import { refuseMcpServers } from "./mcp-refusal.js";
import type { StudioClient } from "./client/client.js";
import { refuseProviderFileId } from "./provider-file-id.js";
import type { StudioJsonSchema } from "./conformance/json-schema.js";
import type { StudioOperation, StudioOperationResponse } from "./conformance/openapi.js";
import type { StudioModelUsage, StudioPlannedToolCall } from "./calls.js";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject, type JsonObject } from "./json.js";
import type { StudioPresetAgentOverride, StudioPresetConfig, StudioRunPreset } from "./presets.js";
import type { StudioPriceRates } from "./prices.js";

/** `info.capabilities` carries it when this server can try a call (it runs entries and keeps content locally). */
export const STUDIO_CALL_TRY_CAPABILITY = "call-try";
/** How long one try may take before it is given up. */
export const STUDIO_CALL_TRY_TIMEOUT_MS = 120_000;
/** The most messages one try sends, and the longest text one message may hold. */
export const STUDIO_CALL_TRY_MESSAGE_LIMIT = 200;
/** Maximum characters in one message sent when retrying a recorded model call. */
export const STUDIO_CALL_TRY_TEXT_LIMIT = 64_000;

/** The roles a try may send. */
export type StudioCallTryRole = "system" | "user" | "assistant" | "tool";
/** Message roles accepted by the recorded-call retry request parser. */
export const STUDIO_CALL_TRY_ROLES: readonly StudioCallTryRole[] = ["system", "user", "assistant", "tool"];

/** One message a try sends: the kept prompt's, as text, or the person's edit of it. */
export interface StudioCallTryMessage {
  readonly role: StudioCallTryRole;
  readonly content: string;
  /** A tool message: the call it answers. */
  readonly toolCallId?: string;
  /** An assistant message: the tool calls it made (the server adds their arguments from the run's record). */
  readonly toolCalls?: readonly StudioPlannedToolCall[];
}

/** What to change; every field absent sends the call as it was recorded. */
export interface StudioCallTryRequest {
  /** The model to call (`vendor:model`, or a model the project provides); absent: the recorded call's. */
  readonly model?: string;
  /** The sampling temperature; null sends none (the provider's default); absent: what the turn ran with (its setting's, else the agent's). */
  readonly temperature?: number | null;
  /** The whole prompt, oldest first; absent: the prompt the content lane kept. */
  readonly messages?: readonly StudioCallTryMessage[];
  /** The tools offered, by name: some of the agent's; absent: the ones the turn offered. The model may ask for them; none runs. */
  readonly tools?: readonly string[];
}

/** The setting a turn ran with, as a setting made from a try of one of its calls starts from it. */
export interface StudioCallTrySetting {
  /** The setting (id, name, version); null: the turn ran the entry as written. */
  readonly preset: StudioRunPreset | null;
  /** Its configuration ({} as written): its version's, or, when that version is no longer kept, what the turn recorded it changed per agent. */
  readonly config: StudioPresetConfig;
  /** The version is no longer kept: `config` holds the agent settings the turn recorded, and no context or node fields. */
  readonly rebuilt: boolean;
}

/** `GET /studio/v1/runs/{runId}/calls/{callId}/try`: what a try of the call starts from, as the turn ran it. */
export interface StudioCallTryStart {
  readonly runId: string;
  readonly callId: string;
  readonly nodeId: string;
  /** The recorded call's model. */
  readonly model: string;
  /** The temperature the turn ran the agent at (its setting's, else the agent's own); null: none was set. */
  readonly temperature: number | null;
  /** The tools the turn offered the agent (its setting's, else the agent's own). */
  readonly tools: readonly string[];
  /** The tools a try may offer: the agent's own. */
  readonly allowedTools: readonly string[];
  readonly setting: StudioCallTrySetting;
}

/** What a try changed against the recorded call. */
export type StudioCallTryChange = "model" | "temperature" | "messages" | "tools";
/** Fields a retry result can report as changed from the recorded call. */
export const STUDIO_CALL_TRY_CHANGES: readonly StudioCallTryChange[] = ["model", "temperature", "messages", "tools"];

/** A tool call the tried reply asks for: shown with its arguments, never run. */
export interface StudioCallTryPlannedTool {
  readonly id: string;
  readonly name: string;
  readonly arguments: JsonObject;
}

/** One try's answer. */
export interface StudioCallTryResult {
  readonly runId: string;
  readonly callId: string;
  readonly nodeId: string;
  readonly model: string;
  /** Who served this try; absent in older results or when a Studio-built route could not be described. */
  readonly route?:
    | { readonly kind: "project-provider"; readonly providerId: string }
    | { readonly kind: "studio-direct"; readonly vendor: string; readonly host?: string }
    | { readonly kind: "one-key" };
  /** Null: none was sent (the provider's default). */
  readonly temperature: number | null;
  /** The tools offered to the model. */
  readonly tools: readonly string[];
  /** How many messages it sent. */
  readonly messages: number;
  readonly changed: readonly StudioCallTryChange[];
  readonly startedAt: string;
  readonly durationMs: number;
  /** Null: the model did not report usage. */
  readonly usage: StudioModelUsage | null;
  /** Its tokens × the model's price now; null without a price or token counts. */
  readonly costUsd: number | null;
  readonly price?: StudioPriceRates;
  /** The model's text (empty when it only asked for tools). */
  readonly reply: string;
  readonly plannedToolCalls: readonly StudioCallTryPlannedTool[];
}

/**
 * The configuration of a setting made from a try (Rerun from this step, Use for new turns): the setting the turn ran
 * with (`StudioCallTryStart.setting.config`, {} as written), with the tried agent settings put on the tried node, so
 * everything the try did not change stays as the turn ran it. A setting gives one agent one value per field, so another
 * node of the same agent (`sameAgent`) that sets a tried field gets the tried value too.
 */
export function studioTriedSettingConfig(
  base: StudioPresetConfig, nodeId: string, tried: StudioPresetAgentOverride, sameAgent: readonly string[] = []
): StudioPresetConfig {
  const fields = Object.fromEntries(Object.entries(tried).filter(([, value]) => value !== undefined)) as JsonObject;
  const nodes: Record<string, JsonObject> = { ...(base.nodes ?? {}) };
  for (const other of sameAgent) {
    const values = nodes[other];
    if (other === nodeId || values === undefined) continue;
    const shared = Object.keys(fields).filter((field) => Object.hasOwn(values, field));
    if (shared.length > 0) nodes[other] = { ...values, ...Object.fromEntries(shared.map((field) => [field, fields[field]!])) };
  }
  nodes[nodeId] = { ...(nodes[nodeId] ?? {}), ...fields };
  return { ...base, nodes };
}

/**
 * `operationId status` pairs the shape suite does not produce: a try's answer, a tool the agent lacks or a model no
 * provider serves, and a provider's failure all need a real model call, and the suite never calls a provider. A try's
 * starting point needs a model call the server recorded, which a server whose entries run no agent never has (the
 * suite reads it when the run it made has one).
 */
export const STUDIO_CALL_TRY_SHAPE_SKIPPED_STATUSES: readonly string[] = ["tryRunCall 200", "tryRunCall 422", "tryRunCall 502", "getRunCallTry 200"];

const invalid = (message: string, field: string) => new StudioProtocolError("invalid_request", message, 400, { field });

/** The request's shape; whether its model, tools and messages fit the call is the server's check. */
export function parseStudioCallTryRequest(value: unknown): StudioCallTryRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  if (!isJsonObject(value)) throw invalid("a try is a JSON object: { model?, temperature?, messages?, tools? }", "body");
  const unknown = Object.keys(value).find((key) => !["model", "temperature", "messages", "tools"].includes(key));
  if (unknown !== undefined) throw invalid(`a try cannot set ${unknown}`, unknown);
  if (value.model !== undefined && (typeof value.model !== "string" || value.model.trim() === "" || value.model.length > 200 || /\s/.test(value.model))) {
    throw invalid("model is a model id of 1 to 200 characters with no spaces, such as vertex:gemini-3.5-flash", "model");
  }
  if (value.temperature !== undefined && value.temperature !== null &&
    (typeof value.temperature !== "number" || !Number.isFinite(value.temperature) || value.temperature < 0 || value.temperature > 2)) {
    throw invalid("temperature is a number from 0 to 2, or null for the provider's default", "temperature");
  }
  if (value.tools !== undefined && (!Array.isArray(value.tools) || !value.tools.every((name) => typeof name === "string" && name !== ""))) {
    throw invalid("tools is a list of tool names", "tools");
  }
  if (value.messages !== undefined) {
    if (!Array.isArray(value.messages) || value.messages.length === 0 || value.messages.length > STUDIO_CALL_TRY_MESSAGE_LIMIT) {
      throw invalid(`messages is a list of 1 to ${STUDIO_CALL_TRY_MESSAGE_LIMIT} messages`, "messages");
    }
    value.messages.forEach((message, index) => checkMessage(message, `messages[${index}]`));
  }
  return value as unknown as StudioCallTryRequest;
}

function checkMessage(value: unknown, field: string): void {
  if (!isJsonObject(value)) throw invalid(`${field} is a message object`, field);
  const unknown = Object.keys(value).find((key) => !["role", "content", "toolCallId", "toolCalls"].includes(key));
  if (unknown !== undefined) throw invalid(`${field} cannot set ${unknown}`, `${field}.${unknown}`);
  if (!(STUDIO_CALL_TRY_ROLES as readonly unknown[]).includes(value.role)) throw invalid(`${field}.role is system, user, assistant or tool`, `${field}.role`);
  if (typeof value.content !== "string" || value.content.length > STUDIO_CALL_TRY_TEXT_LIMIT) {
    throw invalid(`${field}.content is text of at most ${STUDIO_CALL_TRY_TEXT_LIMIT} characters`, `${field}.content`);
  }
  if (value.toolCallId !== undefined && (typeof value.toolCallId !== "string" || value.toolCallId === "")) {
    throw invalid(`${field}.toolCallId is the id of the call it answers`, `${field}.toolCallId`);
  }
  if (value.role === "tool" && value.toolCallId === undefined) throw invalid(`${field} is a tool message: it needs toolCallId`, `${field}.toolCallId`);
  if (value.toolCalls !== undefined && (!Array.isArray(value.toolCalls) ||
    !value.toolCalls.every((call) => isJsonObject(call) && typeof call.id === "string" && typeof call.name === "string"))) {
    throw invalid(`${field}.toolCalls is a list of { id, name }`, `${field}.toolCalls`);
  }
}

const text: StudioJsonSchema = { type: "string", minLength: 1 };
const planned: StudioJsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } }
};

/** JSON Schemas of the try shapes, merged into the OpenAPI components. */
export const STUDIO_CALL_TRY_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioCallTryMessage: {
    type: "object", additionalProperties: false, required: ["role", "content"],
    properties: {
      role: { enum: [...STUDIO_CALL_TRY_ROLES] }, content: { type: "string", description: `At most ${STUDIO_CALL_TRY_TEXT_LIMIT} characters.` }, toolCallId: text,
      toolCalls: { type: "array", items: planned }
    }
  },
  StudioCallTryRequest: {
    type: "object", additionalProperties: false,
    properties: {
      model: { type: "string", minLength: 1, description: "At most 200 characters, no spaces." },
      temperature: { type: ["number", "null"], minimum: 0, description: "From 0 to 2; null sends none." },
      messages: {
        type: "array", minItems: 1, description: `At most ${STUDIO_CALL_TRY_MESSAGE_LIMIT} messages.`, items: { $ref: "#/components/schemas/StudioCallTryMessage" }
      },
      tools: { type: "array", items: text }
    }
  },
  StudioCallTrySetting: {
    type: "object", additionalProperties: false, required: ["preset", "config", "rebuilt"],
    properties: {
      preset: {
        anyOf: [{ type: "null" }, {
          type: "object", additionalProperties: false, required: ["id", "name", "version"],
          properties: { id: text, name: { type: "string" }, version: { type: "integer", minimum: 1 } }
        }]
      },
      config: { type: "object" }, rebuilt: { type: "boolean" }
    }
  },
  StudioCallTryStart: {
    type: "object", additionalProperties: false, required: ["runId", "callId", "nodeId", "model", "temperature", "tools", "allowedTools", "setting"],
    properties: {
      runId: text, callId: text, nodeId: text, model: text, temperature: { type: ["number", "null"] },
      tools: { type: "array", items: { type: "string" } }, allowedTools: { type: "array", items: { type: "string" } },
      setting: { $ref: "#/components/schemas/StudioCallTrySetting" }
    }
  },
  StudioCallTryResult: {
    type: "object", additionalProperties: false,
    required: ["runId", "callId", "nodeId", "model", "temperature", "tools", "messages", "changed", "startedAt", "durationMs", "usage",
      "costUsd", "reply", "plannedToolCalls"],
    properties: {
      runId: text, callId: text, nodeId: text, model: text, temperature: { type: ["number", "null"] },
      route: {
        anyOf: [
          {
            type: "object", additionalProperties: false, required: ["kind", "providerId"],
            properties: { kind: { enum: ["project-provider"] }, providerId: { type: "string" } }
          },
          {
            type: "object", additionalProperties: false, required: ["kind", "vendor"],
            properties: { kind: { enum: ["studio-direct"] }, vendor: { type: "string" }, host: { type: "string" } }
          },
          {
            type: "object", additionalProperties: false, required: ["kind"],
            properties: { kind: { enum: ["one-key"] } }
          }
        ]
      },
      tools: { type: "array", items: { type: "string" } }, messages: { type: "integer", minimum: 0 },
      changed: { type: "array", items: { enum: [...STUDIO_CALL_TRY_CHANGES] } }, startedAt: text, durationMs: { type: "number", minimum: 0 },
      usage: {
        anyOf: [{ type: "null" }, {
          type: "object", additionalProperties: false, required: ["inputTokens", "outputTokens", "totalTokens"],
          properties: {
            inputTokens: { type: ["integer", "null"], minimum: 0 }, outputTokens: { type: ["integer", "null"], minimum: 0 },
            reasoningTokens: { type: "integer", minimum: 0 }, totalTokens: { type: ["integer", "null"], minimum: 0 }
          }
        }]
      },
      costUsd: { type: ["number", "null"], minimum: 0 }, price: { $ref: "#/components/schemas/StudioPriceRates" }, reply: { type: "string" },
      plannedToolCalls: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["id", "name", "arguments"],
          properties: { id: { type: "string" }, name: { type: "string" }, arguments: { type: "object" } }
        }
      }
    }
  }
};

const failure = (description: string): StudioOperationResponse => ({ description, body: "StudioErrorBody" });

const pathParameters: StudioOperation["parameters"] = [
  { name: "runId", in: "path", description: "The run id.", schema: { type: "string", minLength: 1 } },
  { name: "callId", in: "path", description: "A model call of the run (its callId).", schema: { type: "string", minLength: 1 } }
];

/** The try operations in the OpenAPI table. */
export const STUDIO_CALL_TRY_OPERATIONS: readonly StudioOperation[] = [
  {
    operationId: "getRunCallTry", method: "get", path: "/studio/v1/runs/{runId}/calls/{callId}/try", tag: "Runs", parameters: pathParameters,
    summary: "What a try of one model call of the run starts from, as the turn ran it: the recorded call's model, the temperature and " +
      "tools of the setting the turn ran with (else the agent's own), the tools a try may offer, and that setting's configuration, which " +
      "a setting made from the try keeps. Reads only.",
    responses: {
      200: { description: "The try's starting point.", body: "StudioCallTryStart" },
      401: failure("No valid token: open Studio from the link omega dev printed."),
      403: failure("The Host or Origin is not this local server or an allowed origin."),
      404: failure("No run has this id, or the run has no model call with this id."),
      409: failure("The prompt was not kept (content lane off), or the entry cannot run here.")
    }
  },
  {
    operationId: "tryRunCall", method: "post", path: "/studio/v1/runs/{runId}/calls/{callId}/try", tag: "Runs", parameters: pathParameters,
    requestBody: "StudioCallTryRequest",
    summary: "Sends one model call of the run again, as recorded or with another prompt, model, temperature or tool list, through the " +
      "project's providers, and answers the reply, its tokens, latency and cost. What is not changed is what the turn ran with. No run is " +
      "created and nothing else runs again: a tool " +
      "call the model asks for is listed, never run. Nothing is applied to the agent. Writes a run-record entry without content.",
    responses: {
      200: { description: "The try's reply.", body: "StudioCallTryResult" },
      400: failure("The body is not a try, or a message, model or tool list is malformed."),
      401: failure("No valid token: open Studio from the link omega dev printed."),
      403: failure("The Host or Origin is not this local server or an allowed origin."),
      404: failure("No run has this id, or the run has no model call with this id."),
      409: failure("The prompt was not kept (content lane off), or the entry cannot run here."),
      422: failure("A tool the agent does not have, or a model no provider here serves."),
      502: failure("The model call failed: the provider's error, in words.")
    }
  }
];

/** What a try of one model call of a run starts from (browser-safe: through the page's client and token). */
export function getRunCallTry(api: Pick<StudioClient, "send">, runId: string, callId: string): Promise<StudioCallTryStart> {
  return api.send("GET", `/studio/v1/runs/${encodeURIComponent(runId)}/calls/${encodeURIComponent(callId)}/try`);
}

/** Tries one model call of a run (browser-safe: through the page's client and token). */
export function tryRunCall(api: Pick<StudioClient, "send">, runId: string, callId: string, request: StudioCallTryRequest): Promise<StudioCallTryResult> {
  return api.send("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/calls/${encodeURIComponent(callId)}/try`, request);
}
