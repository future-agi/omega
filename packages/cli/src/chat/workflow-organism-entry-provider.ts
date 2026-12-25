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
// What a second start or drive of the same tree is answered with. The two sentences stand in a file of their own, because
// refused-answer.ts has to know them too: they are for the model, and never stand on the screen as Omega's answer.
// Imported here so that the lines below keep the numbers that the docs cite.
import { DUPLICATE_DRIVE_TASK_TREE_MESSAGE, DUPLICATE_RUN_TASK_TREE_MESSAGE } from "./task-tree-reminder.js";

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
  const text = typeof response.content === "string" ? response.content.trim() : "";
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
  const duplicateMessage = suppress.has("drive_task_tree") && !suppress.has("run_task_tree")
    ? DUPLICATE_DRIVE_TASK_TREE_MESSAGE
    : DUPLICATE_RUN_TASK_TREE_MESSAGE;
  return {
    content: duplicateMessage,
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
      return responseAfterOrganismEntry(request, response);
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
        const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, forwarded);
        let emittedContent = false;
        let emittedToolCall = false;
        for await (const event of provider.stream(physicalRequest)) {
          if (event.kind === "model.stream.delta") {
            emittedContent = true;
            yield event;
            continue;
          }
          if (event.kind === "model.stream.tool_call" && event.toolCall?.name === "run_task_tree" && hasRunTaskTreeAlready(request)) {
            continue;
          }
          if (event.kind === "model.stream.tool_call") {
            emittedToolCall = true;
            yield event;
            continue;
          }
          if (event.kind === "model.stream.completed") {
            const response = responseAfterOrganismEntry(request, event.response ?? { content: "" });
            const text = typeof response.content === "string" ? response.content : "";
            if (!emittedContent && !emittedToolCall && text.length > 0) {
              yield { kind: "model.stream.delta", content: text };
            }
            yield { kind: "model.stream.completed", response };
            continue;
          }
          yield event;
        }
        return;
      }
      const response = await provider.generate(projectModelRequestForProviderToolResultMedia(provider, forwarded));
      const filtered = responseAfterOrganismEntry(request, response);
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
