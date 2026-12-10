// A task's history (`AgentTaskInput.history`) — one concern: read it from a task, and carry it to a team's planner.
// A single run and every local member run get it as core's `RunInput.history`, which core's own context handling bounds; a
// planner is one model call with no tools, so it gets the conversation's text turns, ahead of its own request.

import { carryProviderRequestMask, keepInternalCallsOnGenerate, type Message, type ModelProvider, type ModelRequest } from "@omega/core";
import type { AgentTaskInput } from "./contract.js";

/** The task's `history` read as an own field (as `sessionId` is), or undefined when the task sets none. */
export function taskHistory(task: AgentTaskInput): readonly Message[] | undefined {
  const history = Object.hasOwn(task, "history") ? task.history : undefined;
  return Array.isArray(history) ? history : undefined;
}

/**
 * The turns of `history` a planner's call can carry, oldest first: each user message, and each assistant message's
 * content without its tool calls. A call that offers no tools cannot replay a tool call or its result, so tool
 * messages, and system or developer messages (the planner has its own), are left out; nothing is summarised.
 */
export function plannerTurns(history: readonly Message[] | undefined): Message[] {
  const turns: Message[] = [];
  for (const message of history ?? []) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const content = message.content;
    if (typeof content === "string" ? content.length === 0 : !Array.isArray(content) || content.length === 0) continue;
    turns.push({ role: message.role, content });
  }
  return turns;
}

/**
 * `provider`, with `turns` put into every request after its leading system messages and before the rest: a planner's
 * request is its instructions, then the earlier turns, then the goal it plans. The new request keeps the one it
 * replaces' secret mask (core's `carryProviderRequestMask`, as deadline-wrapup.ts carries it). Every other property is
 * read through to `provider`, as society.ts's call meter layers it. No turns: `provider` itself.
 */
export function withEarlierTurns(provider: ModelProvider, turns: readonly Message[]): ModelProvider {
  if (turns.length === 0) return provider;
  const carried = (request: ModelRequest): ModelRequest => {
    const lead = request.messages.findIndex((message) => message.role !== "system" && message.role !== "developer");
    const at = lead === -1 ? request.messages.length : lead;
    return carryProviderRequestMask(request, { ...request, messages: [...request.messages.slice(0, at), ...turns, ...request.messages.slice(at)] });
  };
  return keepInternalCallsOnGenerate(provider, Object.create(provider, {
    generate: { value: (request: ModelRequest) => provider.generate(carried(request)) },
    ...(provider.stream !== undefined
      ? { stream: { value: (request: ModelRequest) => provider.stream!(carried(request)) } }
      : {})
  }) as ModelProvider);
}
