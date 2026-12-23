// `POST /studio/v1/runs/{runId}/calls/{callId}/try` (STUDIO-10X §6.13): one route module. It finds the recorded model
// call in the run's event log, builds what to send from it and the person's changes (the prompt the content lane kept,
// the agent's tools as schemas, its model and temperature), sends it once where the entry's code lives (try-model.ts:
// the worker under `omega dev`), and answers the reply priced from the price table now. What the person does not
// change is what the turn ran with (ran-with.ts): the recorded call's model, and the temperature and tools of the
// setting the turn ran with, else the agent's own; `changed` is measured against that. It creates no run, writes no
// event to the run's log and runs no tool: a tool call the reply asks for is listed with its arguments. The write
// receipt (receipts/write-receipts.ts) records that a call was tried and that nothing was applied, with no content.
// `GET` on the same path answers that starting point and the setting the turn ran with, reading only.

import type { AgentSpec, AgentWorkflowNode, JsonObject, Message, ModelToolSchema } from "@omega/core";
import {
  parseStudioCallTryRequest, STUDIO_CALL_TRY_TIMEOUT_MS, STUDIO_MODEL_CALL_EVENT_KIND, studioCallCostUsd, studioPresetRunOf, StudioProtocolError,
  type StudioCallTryChange, type StudioCallTryMessage, type StudioCallTryResult, type StudioCallTryStart, type StudioModelCall, type StudioToolCall
} from "@omega/studio-protocol";
import { assertRunPresetCurrent } from "../presets/incarnation.js";
import { studioPresetOptions } from "../presets/options.js";
import { usageOf } from "../calls/model-calls.js";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import type { StudioEntryBody } from "../project/types.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { runIdOf } from "../routes/runs.js";
import { StudioCallSteps } from "../summary/call-steps.js";
import { readRunView } from "../threads/run-views.js";
import { studioCallRanWith, studioTurnSetting, type StudioCallRanWith } from "./ran-with.js";
import { studioTryModel, type StudioTryCallApp, type StudioTryModelRequest } from "./try-model.js";

/**
 * The recorded call, the node whose step made it, whether that step was in a child workflow (summary/call-steps.ts, the
 * path the trace tree places calls by), and the arguments of every tool call the run recorded (by call id).
 */
interface Recorded {
  readonly call: StudioModelCall;
  readonly nodeId: string;
  readonly nested: boolean;
  readonly toolArguments: ReadonlyMap<string, JsonObject>;
}

function recordedCall(events: ReadonlyArray<{ readonly event: JsonObject }>, callId: string): Recorded | undefined {
  let found: { call: StudioModelCall; nodeId: string; nested: boolean } | undefined;
  const toolArguments = new Map<string, JsonObject>();
  const placed = new StudioCallSteps<never>();
  for (const { event } of events) {
    placed.see(event);
    const metadata = event.metadata as { modelCall?: StudioModelCall; toolCall?: StudioToolCall } | undefined;
    if (event.kind === STUDIO_MODEL_CALL_EVENT_KIND && metadata?.modelCall?.callId === callId && typeof event.nodeId === "string") {
      found = { call: metadata.modelCall, nodeId: event.nodeId, nested: placed.nested(event) };
    }
    const tool = metadata?.toolCall;
    if (event.kind === "studio.tool.started" && tool !== undefined && Object.hasOwn(tool, "arguments") && tool.arguments !== undefined) {
      toolArguments.set(tool.callId, tool.arguments);
    }
  }
  return found === undefined ? undefined : { ...found, toolArguments };
}

/** The agent a node runs, as core's runner resolves it: an inline spec, its agentId, or the entry's only agent. */
export function nodeAgent(body: StudioEntryBody, nodeId: string): AgentSpec | undefined {
  const node = body.workflow?.nodes.find((item: AgentWorkflowNode) => item.id === nodeId);
  const config = (node?.config ?? {}) as Record<string, unknown>;
  const inline = config.agent;
  if (typeof inline === "object" && inline !== null && typeof (inline as AgentSpec).id === "string" && typeof (inline as AgentSpec).model === "string") {
    return inline as AgentSpec;
  }
  const known = body.agent === undefined ? body.agents : [body.agent, ...body.agents.filter((item) => item.id !== body.agent!.id)];
  const agentId = Object.hasOwn(config, "agentId") ? config.agentId : undefined;
  if (typeof agentId === "string") return known.find((item) => item.id === agentId);
  return known.length === 1 ? known[0] : undefined;
}

/** The tools the agent may be offered: the ones its spec names, or (when it names none) the entry's. */
function agentTools(body: StudioEntryBody, agent: AgentSpec): readonly string[] {
  const denied = new Set(agent.deniedTools ?? []); // `deniedTools` wins over the spec's list and over the entry's tools
  return (Array.isArray(agent.tools) ? agent.tools.map(String) : body.tools.map((tool) => tool.name)).filter((name) => !denied.has(name));
}

/** The kept prompt as a try sends it: Studio's own notes ("3 earlier messages are not kept") are not messages. */
export function keptMessages(call: StudioModelCall): StudioCallTryMessage[] {
  return (call.content?.prompt ?? []).flatMap((message) => {
    if (!["system", "user", "assistant", "tool"].includes(message.role)) return [];
    return [{
      role: message.role as StudioCallTryMessage["role"], content: message.content,
      ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
      ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls })
    }];
  });
}

/** Core messages from a try's: an assistant's tool calls get the arguments the run recorded for them. */
function coreMessages(messages: readonly StudioCallTryMessage[], toolArguments: ReadonlyMap<string, JsonObject>): Message[] {
  return messages.map((message) => ({
    role: message.role, content: message.content,
    ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
    ...(message.toolCalls === undefined || message.toolCalls.length === 0 ? {} : {
      toolCalls: message.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: toolArguments.get(call.id) ?? {} }))
    })
  }));
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sameSet = (a: readonly string[], b: readonly string[]) => same([...a].sort(), [...b].sort());

/** The call a try starts from: refused (404, 409) unless the run recorded it, kept its prompt and its agent can run here. */
interface TryBase {
  readonly runId: string;
  readonly callId: string;
  readonly recorded: Recorded;
  readonly entryId: string;
  readonly body: StudioEntryBody;
  readonly agent: AgentSpec;
  /** The tools the agent may be offered (its own). */
  readonly allowed: readonly string[];
  /** The run's input metadata: the setting it ran with. */
  readonly metadata: JsonObject | undefined;
  readonly ran: StudioCallRanWith;
}

async function tryBase(context: StudioRouteContext, runId: string, callId: string): Promise<TryBase> {
  const { state } = context;
  const view = await readRunView(state, runId);
  if (state.calls.contentLane !== "local") {
    throw new StudioProtocolError("content_lane_off",
      "Try this call starts from the prompt Studio kept, and omega dev keeps none with --content-lane=off. Restart it without the flag.", 409);
  }
  const recorded = recordedCall(await state.devStore.runStore.events.list(runId), callId);
  if (recorded === undefined) throw new StudioProtocolError("call_not_found", `This turn has no model call ${JSON.stringify(callId)}`, 404, { runId, callId });
  // A child workflow's agent is declared in the child's graph, not this entry's: trying it here would send another agent.
  if (recorded.nested) {
    throw new StudioProtocolError("entry_unavailable",
      "This call was made inside a child workflow. Try this call tries the calls of this turn's own steps.", 409, { callId, nested: true });
  }
  if (recorded.call.content === null) {
    throw new StudioProtocolError("content_not_kept", "Studio did not keep the prompt for this call, so there is nothing to send again.", 409,
      { callId });
  }
  const entryId = view.entryId;
  const entry = entryId === null ? undefined : state.entries.get(entryId);
  const execution = entryId === null ? undefined : state.executions.get(entryId);
  if (entry?.body === undefined || execution === undefined) {
    throw new StudioProtocolError("entry_unavailable", "The agent this turn ran cannot run here now, so its calls cannot be tried.", 409, { entryId });
  }
  const agent = nodeAgent(entry.body, recorded.nodeId);
  if (agent === undefined) {
    throw new StudioProtocolError("entry_unavailable", `Studio cannot tell which agent made this call (step ${recorded.nodeId}).`, 409, { nodeId: recorded.nodeId });
  }
  const allowed = agentTools(entry.body, agent);
  const metadata = (await state.devStore.runStore.index.get(runId))?.input?.metadata ?? (await state.devStore.runs.get(runId))?.input?.metadata;
  return { runId, callId, recorded, entryId: entry.id, body: entry.body, agent, allowed, metadata, ran: studioCallRanWith(agent, allowed, metadata) };
}

async function tryStart(context: StudioRouteContext): Promise<void> {
  const { reply, state } = context;
  const base = await tryBase(context, runIdOf(context), decodePathSegment(context.params.callId ?? "", "call id"));
  const entry = state.entries.get(base.entryId)!;
  await assertRunPresetCurrent(state, base.runId);
  const ran = studioPresetRunOf(base.metadata);
  const kept = ran === undefined ? undefined : state.devStore.presets.get(ran.id)?.versions.find((item) => item.version === ran.version)?.config;
  const start: StudioCallTryStart = {
    runId: base.runId, callId: base.callId, nodeId: base.recorded.nodeId, model: base.recorded.call.model, temperature: base.ran.temperature ?? null,
    tools: [...base.ran.tools], allowedTools: [...base.allowed], setting: studioTurnSetting(base.metadata, kept, studioPresetOptions(entry, base.body).agents)
  };
  reply.json(200, start);
}

async function tryCall(context: StudioRouteContext): Promise<void> {
  const { req, reply, state } = context;
  const runId = runIdOf(context);
  const callId = decodePathSegment(context.params.callId ?? "", "call id");
  const request = parseStudioCallTryRequest(parseJsonBody(await readBody(req, state.maxBodyBytes)));
  const { recorded, entryId, body, agent, allowed, ran } = await tryBase(context, runId, callId);
  const execution = state.executions.get(entryId)!;
  const tools = request.tools ?? ran.tools;
  const unknown = tools.find((name) => !allowed.includes(name));
  if (unknown !== undefined) {
    throw new StudioProtocolError("unknown_tool", `${agent.id} has no tool ${JSON.stringify(unknown)}; it may be offered ${allowed.join(", ") || "none"}.`, 422,
      { field: "tools", tool: unknown });
  }
  const schemas: ModelToolSchema[] = tools.map((name) => {
    const declared = body.tools.find((tool) => tool.name === name);
    if (declared === undefined) throw new StudioProtocolError("unknown_tool", `Studio has no schema for the tool ${JSON.stringify(name)}.`, 422, { field: "tools", tool: name });
    return { name: declared.name, description: declared.description, inputSchema: declared.inputSchema };
  });
  const kept = keptMessages(recorded.call);
  const messages = request.messages ?? kept;
  const model = request.model ?? recorded.call.model;
  const temperature = request.temperature === undefined ? ran.temperature : request.temperature ?? undefined;
  const changed: StudioCallTryChange[] = [
    ...(model !== recorded.call.model ? ["model" as const] : []),
    ...((temperature ?? null) !== (ran.temperature ?? null) ? ["temperature" as const] : []),
    ...(request.messages !== undefined && !same(request.messages, kept) ? ["messages" as const] : []),
    ...(!sameSet(tools, ran.tools) ? ["tools" as const] : [])
  ];
  const send: StudioTryModelRequest = {
    entryId, model, agent, messages: coreMessages(messages, recorded.toolArguments), tools: schemas,
    ...(temperature === undefined ? {} : { temperature }), timeoutMs: STUDIO_CALL_TRY_TIMEOUT_MS
  };
  const app = execution.fixture.app as StudioTryCallApp | undefined;
  const answer = typeof app?.tryModelCall === "function" ? await app.tryModelCall(send) : await studioTryModel(execution.fixture, send);
  if (!answer.ok) {
    throw answer.reason === "no-provider"
      ? new StudioProtocolError("model_unavailable", answer.message, 422, { field: "model", model })
      : new StudioProtocolError("call_try_failed", `${model} answered with an error: ${answer.message}`, 502, { model });
  }
  const usage = usageOf(answer.usage ?? undefined);
  const price = state.calls.prices.priceOf(model, { serviceTier: answer.serviceTier, inputTokens: usage?.inputTokens ?? undefined });
  // A model that runs on this machine bills no provider: the try costs $0 unless you set a price for it (that wins).
  const costUsd = studioCallCostUsd(usage, price) ?? (price === undefined && answer.runsHere === true ? 0 : null);
  const result: StudioCallTryResult = {
    runId, callId, nodeId: recorded.nodeId, model, temperature: temperature ?? null, tools, messages: messages.length, changed,
    startedAt: answer.startedAt, durationMs: answer.durationMs, usage, costUsd, ...(costUsd === null || price === undefined ? {} : { price }),
    ...(answer.route === undefined ? {} : { route: answer.route }),
    reply: answer.content, plannedToolCalls: answer.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments as JsonObject }))
  };
  reply.json(200, result);
}

export const callTryRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/runs/{runId}/calls/{callId}/try", group: "api", operationId: "getRunCallTry", handle: tryStart },
  { method: "POST", path: "/studio/v1/runs/{runId}/calls/{callId}/try", group: "api", operationId: "tryRunCall", handle: tryCall }
];
