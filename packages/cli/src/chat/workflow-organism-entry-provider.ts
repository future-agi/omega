import {
  keepInternalCallsOnGenerate,
  modelProviderDeclaration,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  projectModelRequestForProviderToolResultMedia,
  type ContentPart,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { parseChatWorkflowTurnRouteControl } from "./workflow-turn-route.js";
import {
  parseChatWorkflowTaskTreeContinuationControl,
  TASK_TREE_CONTINUATION_TOOL_CALL_ID,
  taskTreeContinuationDriveInput,
} from "./workflow-task-tree-continuation-control.js";
import { workflowOrganismPlanningSnapshot } from "./workflow-organism-environment.js";

export const ORGANISM_ENTRY_TOOL_CALL_ID = "omega-workflow-run-task-tree" as const;
export const ORGANISM_ENTRY_STATUS_TOOL_CALL_ID = "omega-workflow-organism-status" as const;
export const ORGANISM_ENTRY_WAIT_MS = 1500 as const;
export const ORGANISM_ENTRY_MAX_STEPS = 6 as const;
// What a second start or drive of the same tree is answered with. The sentences stand in a file of their own, because
// refused-answer.ts has to know them too. Imported here so that the lines below keep the numbers that the docs cite.
import { DUPLICATE_DRIVE_TASK_TREE_MESSAGE, DUPLICATE_RUN_TASK_TREE_MESSAGE, TEAM_FOUND, TEAM_WITHOUT_ANSWER } from "./task-tree-reminder.js";
import { teamAnswer } from "./team-results.js";

function textOf(content: string | readonly ContentPart[]): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .map((part) => part.type === "text" ? part.text : "")
    .filter((text) => text.length > 0)
    .join("\n")
    .trim();
}

// Message metadata alone is replayable input, not host authority. Only the current Core
// run-loop discriminator allows its marked repair messages to preserve the submitted turn.
function entryMessages(request: ModelRequest): readonly Message[] {
  return request.runtimeContinuation === "adversarial_verify"
    ? request.messages.filter((message) => !(message.role === "user" && message.metadata?.runtimeContinuation === "adversarial_verify"))
    : request.messages;
}

function latestUserText(request: ModelRequest): string | undefined {
  const message = [...entryMessages(request)].reverse().find((candidate) => candidate.role === "user");
  if (message === undefined) {
    return undefined;
  }
  const text = textOf(message.content);
  return text.length > 0 ? text : undefined;
}

function latestUserMessageIndex(messages: readonly Message[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      return index;
    }
  }
  return -1;
}

function hasToolAlready(request: ModelRequest, name: "run_task_tree" | "drive_task_tree" | "organism_status"): boolean {
  const messages = entryMessages(request);
  const latestUserIndex = latestUserMessageIndex(messages);
  const currentTurnMessages = latestUserIndex >= 0 ? messages.slice(latestUserIndex + 1) : messages;
  return currentTurnMessages.some((message) =>
    (message.role === "assistant" && message.toolCalls?.some((call) => call.name === name) === true) ||
    (message.role === "tool" && message.name === name)
  );
}

function hasRunTaskTreeAlready(request: ModelRequest): boolean {
  return hasToolAlready(request, "run_task_tree");
}

function hasOrganismStatusAlready(request: ModelRequest): boolean {
  return hasToolAlready(request, "organism_status");
}

function isWorkflowControlMessageReadyToStrip(message: Message, request: ModelRequest): boolean {
  if (message.role !== "developer" || typeof message.content !== "string") {
    return false;
  }
  if (parseChatWorkflowTurnRouteControl(message.content) !== undefined) {
    return request.runtimeContinuation === "adversarial_verify" || hasToolAlready(request, "run_task_tree");
  }
  if (parseChatWorkflowTaskTreeContinuationControl(message.content) !== undefined) {
    return request.runtimeContinuation === "adversarial_verify" || hasToolAlready(request, "drive_task_tree");
  }
  return false;
}

function requestAfterOrganismEntry(request: ModelRequest): ModelRequest {
  if (request.runtimeContinuation !== "adversarial_verify" && !hasToolAlready(request, "run_task_tree") && !hasToolAlready(request, "drive_task_tree")) {
    return request;
  }
  const messages = request.messages.filter((message) => !isWorkflowControlMessageReadyToStrip(message, request));
  return messages.length === request.messages.length ? request : { ...request, messages };
}

function responseAfterOrganismEntry(request: ModelRequest, response: ModelResponse): ModelResponse {
  if (response.toolCalls === undefined) {
    return response;
  }
  const suppress = new Set<"run_task_tree" | "drive_task_tree">();
  if (hasToolAlready(request, "run_task_tree")) {
    suppress.add("run_task_tree");
  }
  if (hasToolAlready(request, "drive_task_tree")) {
    suppress.add("drive_task_tree");
  }
  if (suppress.size === 0) {
    return response;
  }
  const toolCalls = response.toolCalls.filter((call) =>
    !((call.name === "run_task_tree" && suppress.has("run_task_tree")) ||
      (call.name === "drive_task_tree" && suppress.has("drive_task_tree")))
  );
  if (toolCalls.length === response.toolCalls.length) {
    return response;
  }
  const text = textOf(response.content).trim();
  if (toolCalls.length > 0) {
    return {
      ...response,
      toolCalls,
    };
  }
  if (text.length > 0) {
    return {
      ...response,
      toolCalls: [],
    };
  }
  // Nothing is left in it: there is no answer for anybody. The model is asked once more, without the tool that already
  // ran (requestWithoutSecondStart below), and answers from the result that stands in the conversation.
  return {
    ...response,
    content: "",
    toolCalls: [],
  };
}

function taskTreeContinuationToolCall(request: ModelRequest): ToolCall | undefined {
  if (!request.tools.some((tool) => tool.name === "drive_task_tree")) {
    return undefined;
  }
  if (hasToolAlready(request, "drive_task_tree")) {
    return undefined;
  }
  const control = [...request.messages]
    .reverse()
    .filter((message) => message.role === "developer" && typeof message.content === "string")
    .map((message) => parseChatWorkflowTaskTreeContinuationControl(message.content as string))
    .find((parsed) => parsed !== undefined);
  if (control === undefined) {
    return undefined;
  }
  return {
    id: TASK_TREE_CONTINUATION_TOOL_CALL_ID,
    name: "drive_task_tree",
    arguments: taskTreeContinuationDriveInput(control),
  };
}

function organismStatusPreflightToolCall(request: ModelRequest): ToolCall | undefined {
  if (!request.tools.some((tool) => tool.name === "organism_status")) {
    return undefined;
  }
  if (hasOrganismStatusAlready(request) || hasRunTaskTreeAlready(request)) {
    return undefined;
  }
  const control = [...request.messages]
    .reverse()
    .filter((message) => message.role === "developer" && typeof message.content === "string")
    .map((message) => parseChatWorkflowTurnRouteControl(message.content as string))
    .find((parsed) => parsed !== undefined);
  if (control?.workstreamContract === undefined) { // the status preflight belongs to a turn about Omega itself
    return undefined;
  }
  return {
    id: ORGANISM_ENTRY_STATUS_TOOL_CALL_ID,
    name: "organism_status",
    arguments: {},
  };
}

function organismEntryToolCall(request: ModelRequest): ToolCall | undefined {
  if (!request.tools.some((tool) => tool.name === "run_task_tree")) {
    return undefined;
  }
  if (hasRunTaskTreeAlready(request)) {
    return undefined;
  }
  const control = [...request.messages]
    .reverse()
    .filter((message) => message.role === "developer" && typeof message.content === "string")
    .map((message) => parseChatWorkflowTurnRouteControl(message.content as string))
    .find((parsed) => parsed !== undefined);
  if (control === undefined) {
    return undefined;
  }
  const task = latestUserText(request);
  if (task === undefined) {
    return undefined;
  }
  const environmentSnapshot = workflowOrganismPlanningSnapshot({
    tools: request.tools,
    messages: request.messages,
  });
  const args: JsonObject = {
    task,
    route: control.taskTreeRoute,
    waitMs: ORGANISM_ENTRY_WAIT_MS,
    maxSteps: ORGANISM_ENTRY_MAX_STEPS,
    planningIntent: "organism_entry",
    ...(environmentSnapshot !== undefined && control.workstreamContract !== undefined ? { environmentSnapshot } : {}),
    ...(control.complexitySignals.length > 0 ? { complexitySignals: [...control.complexitySignals] } : {}),
    ...(control.workstreamContract !== undefined ? { workstreamContract: control.workstreamContract as unknown as JsonObject } : {}),
  };
  return {
    id: ORGANISM_ENTRY_TOOL_CALL_ID,
    name: "run_task_tree",
    arguments: args,
  };
}

export function createWorkflowOrganismEntryProvider(provider: ModelProvider): ModelProvider {
  const spendBinding = provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING];
  const wrapped: ModelProvider = {
    get id() {
      return provider.id;
    },
    get supports() {
      return provider.supports;
    },
    ...(provider.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens } : {}),
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    ...modelProviderDeclaration(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    ...(spendBinding !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendBinding } : {}),
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const forced = request.runtimeContinuation === "adversarial_verify" ? undefined
        : taskTreeContinuationToolCall(request) ?? organismStatusPreflightToolCall(request) ?? organismEntryToolCall(request);
      if (forced !== undefined) {
        return { content: "", toolCalls: [forced] };
      }
      const forwarded = requestAfterOrganismEntry(request);
      const response = await provider.generate(projectModelRequestForProviderToolResultMedia(provider, forwarded));
      const passed = responseAfterOrganismEntry(request, response);
      if (!isOnlySecondStart(response, passed)) return passed;
      const again = projectModelRequestForProviderToolResultMedia(provider, requestWithoutSecondStart(forwarded));
      try {
        return withBoth(request, response, responseAfterOrganismEntry(request, await provider.generate(again)));
      } catch (error) {
        return insteadOfFailing(request, response, error);
      }
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const forced = request.runtimeContinuation === "adversarial_verify" ? undefined
        : taskTreeContinuationToolCall(request) ?? organismStatusPreflightToolCall(request) ?? organismEntryToolCall(request);
      if (forced !== undefined) {
        yield { kind: "model.stream.tool_call", toolCall: forced };
        yield { kind: "model.stream.completed", response: { content: "", toolCalls: [forced] } };
        return;
      }
      const forwarded = requestAfterOrganismEntry(request);
      if (provider.stream !== undefined) {
        let said = "";
        let emittedToolCall = false;
        /** The response that only started the same tree again. The model is asked once more after it. */
        let first: ModelResponse | undefined;
        for (let next: ModelRequest | undefined = forwarded; next !== undefined;) {
          const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, next);
          next = undefined;
          const events = provider.stream(physicalRequest);
          for await (const event of first === undefined ? events : orWhatTheTeamFound(events, request, first, () => said === "" && !emittedToolCall)) {
            if (event.kind === "model.stream.delta") {
              said += textOf(event.content ?? "");
              yield event;
              continue;
            }
            if (event.kind === "model.stream.tool_call" && isSecondStart(request, event.toolCall?.name)) {
              continue;
            }
            if (event.kind === "model.stream.tool_call") {
              emittedToolCall = true;
              yield event;
              continue;
            }
            if (event.kind === "model.stream.completed") {
              const given = event.response ?? { content: "" };
              const passed = responseAfterOrganismEntry(request, given);
              if (first === undefined && said === "" && !emittedToolCall && isOnlySecondStart(given, passed)) {
                first = given;
                next = requestWithoutSecondStart(forwarded);
                continue;
              }
              // Words that came in pieces before a second start are the answer.
              const whole = passed !== given && textOf(passed.content) === "" ? { ...passed, content: said } : passed;
              const response = first === undefined ? whole : withBoth(request, first, whole);
              const text = textOf(response.content);
              if (said === "" && !emittedToolCall && text.length > 0) {
                yield { kind: "model.stream.delta", content: text };
              }
              yield { kind: "model.stream.completed", response };
              continue;
            }
            yield event;
          }
        }
        return;
      }
      const filtered = await wrapped.generate(request);
      if (typeof filtered.content === "string" && filtered.content.length > 0) {
        yield { kind: "model.stream.delta", content: filtered.content };
      }
      yield { kind: "model.stream.completed", response: filtered };
    },
  };
  Object.defineProperties(wrapped, {
    toolResultMedia: { enumerable: true, configurable: true, get: () => provider.toolResultMedia },
    limits: { enumerable: true, configurable: true, get: () => provider.limits },
    keepsTurnHints: { enumerable: true, configurable: true, get: () => provider.keepsTurnHints },
    route: { enumerable: true, configurable: true, get: () => provider.route },
  });
  return keepInternalCallsOnGenerate(provider, wrapped);
}

/** Whether a call starts or drives a tree that already ran in this turn. */
function isSecondStart(request: ModelRequest, name: string | undefined): boolean {
  return (name === "run_task_tree" || name === "drive_task_tree") && hasToolAlready(request, name);
}

/** The response starts the same tree again and says nothing else: there is no answer in it for anybody. */
function isOnlySecondStart(response: ModelResponse, passed: ModelResponse): boolean {
  return (response.toolCalls?.length ?? 0) > 0 && passed.toolCalls?.length === 0 && textOf(passed.content).trim() === "";
}

/**
 * The same request once more, without the tools that already ran and with one line that says so. The line stands in this
 * request only, at the end of the tool result that the model has just read: a message of its own behind a tool result is
 * refused by some providers, and behind a user message this turn would begin anew (`hasToolAlready`).
 */
function requestWithoutSecondStart(request: ModelRequest): ModelRequest {
  const tools = request.tools.filter((tool) => !isSecondStart(request, tool.name));
  const line = hasRunTaskTreeAlready(request) ? DUPLICATE_RUN_TASK_TREE_MESSAGE : DUPLICATE_DRIVE_TASK_TREE_MESSAGE;
  const last = request.messages.at(-1);
  const messages: Message[] = last?.role === "tool"
    ? [...request.messages.slice(0, -1), { ...last, content: typeof last.content === "string" ? `${last.content}\n\n[${line}]` : [...last.content, { type: "text", text: `[${line}]` }] }]
    : [...request.messages, { role: "developer", content: line }];
  return {
    ...request,
    tools: tools.length > 0 ? tools : request.tools, // some providers refuse tool results in a request without tools
    messages,
  };
}

/** The second request failed. The team's result is there, so the person gets it, unless they stopped the turn themselves. */
function insteadOfFailing(request: ModelRequest, first: ModelResponse, error: unknown): ModelResponse {
  const response = withBoth(request, first, { content: "" });
  if (request.signal?.aborted === true || response.content === TEAM_WITHOUT_ANSWER) throw error;
  return response;
}

/** The events of the second request; when it fails before it said anything, what the team found in their place. */
async function* orWhatTheTeamFound(
  events: AsyncIterable<ModelStreamEvent>,
  request: ModelRequest,
  first: ModelResponse,
  isSilent: () => boolean,
): AsyncIterable<ModelStreamEvent> {
  try {
    yield* events;
  } catch (error) {
    if (!isSilent()) throw error;
    // `withBoth` adds the tokens of the first request to what comes here.
    yield { kind: "model.stream.completed", response: { content: insteadOfFailing(request, first, error).content } };
  }
}

/** The answer to the second request, with the tokens of both. Without one, the person gets what the team found. */
function withBoth(request: ModelRequest, first: ModelResponse, second: ModelResponse): ModelResponse {
  const isEmpty = (second.toolCalls?.length ?? 0) === 0 && textOf(second.content).trim() === "";
  const found = isEmpty ? teamAnswer(request.messages.slice(latestUserMessageIndex(request.messages) + 1)) : undefined;
  return {
    ...second,
    ...(isEmpty ? { content: found === undefined ? TEAM_WITHOUT_ANSWER : `${TEAM_FOUND}\n\n${found}` } : {}),
    ...(first.usage === undefined && second.usage === undefined ? {} : { usage: added(first.usage, second.usage) as ModelResponse["usage"] & object }),
  };
}

/** Two reports of tokens as one: numbers are added up, also inside of details. */
function added(first: unknown, second: unknown): unknown {
  if (typeof first === "number" && typeof second === "number") return first + second;
  if (first === undefined || second === undefined || typeof first !== "object" || typeof second !== "object" || first === null || second === null) return second ?? first;
  const [a, b] = [new Map(Object.entries(first)), new Map(Object.entries(second))];
  return Object.fromEntries([...new Set([...a.keys(), ...b.keys()])].map((key) => [key, added(a.get(key), b.get(key))]));
}
