import { agent, createOmega, type JsonObject } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { StudioRunView } from "@omega/studio-protocol";
import { expect, it } from "vitest";
import { executeWorkerAttempt } from "../worker/exec.js";
import { loadChatAgentEntry } from "./agent-kind.js";
import { replyOf } from "./attempts.js";

it("keeps the actual scoped ask wait in a worker chat reply before and after collection", async () => {
  const timeoutMs = 25;
  const maxPerRun = 2;
  const askWait = { timeoutMs, limit: maxPerRun };
  const { promise: childCanAnswer, resolve: releaseChild } = Promise.withResolvers<void>();
  const model = functionModel({
    id: "chat-r6c-rows-scripted",
    respond: async ({ agent, messages }) => {
      if (agent.id === "travel-desk") {
        await childCanAnswer;
        return "Hotel Aurora.";
      }
      const results = messages.filter((message) => message.role === "tool");
      if (results.length === 0) return { content: "", toolCalls: [
        { id: "ask-1", name: "ask_agent", arguments: { agent: "travel-desk", request: "Where did Rowan stay?" } }
      ] };
      if (results.length === 1) {
        const content = results[0]!.content;
        const result = typeof content === "string" ? JSON.parse(content) as JsonObject : content as JsonObject;
        return { content: "", toolCalls: [
          { id: "collect-1", name: "ask_agent_result", arguments: { askId: String(result.askId), timeoutMs: 2_000 } }
        ] };
      }
      return "Rowan stayed at Hotel Aurora.";
    }
  });
  const planner = agent({ id: "trip-planner", name: "Trip Planner", model: model.id, instructions: "Plan trips.", memory: false });
  const desk = agent({ id: "travel-desk", name: "Travel Desk", model: model.id, instructions: "Answer from the notes.", memory: false,
    askPolicy: { from: ["trip-planner"] } });
  const app = createOmega({ providers: [model], agents: [planner, desk], askAgents: { timeoutMs, maxPerRun } });
  const fixture = loadChatAgentEntry(planner, { module: { app }, where: "./agents.mjs#planner" }).fixture!;
  const events: JsonObject[] = [];
  let pending: ReturnType<typeof replyOf> | undefined;
  const run = await executeWorkerAttempt({
    fixtures: new Map([["trip-planner", fixture]]),
    askTool: async () => ({ approved: false }),
    sendEvent: async ({ event }) => {
      events.push(event);
      const call = (event.metadata as { toolCall?: { callId?: string } } | undefined)?.toolCall;
      if (event.kind === "studio.tool.finished" && call?.callId === "ask-1") {
        pending = replyOf({ status: "running", steps: [] } as unknown as StudioRunView, events);
        releaseChild();
      }
      return {};
    }
  }, {
    attempt: "chat-r6c-rows", entryId: "trip-planner", input: "Find Rowan's hotel.", context: {}, liveBreakpoints: false,
    askHandles: { workspaceId: "workspace-r6c", userId: "operator", threadId: "thread-r6c" }
  });
  expect(run.status).toBe("succeeded");
  const collected = replyOf({ status: run.status, steps: run.steps } as unknown as StudioRunView, events);
  expect(pending?.toolCalls.find(({ id }) => id === "ask-1")?.ask).toMatchObject({ status: "timed_out", open: true });
  expect(collected.toolCalls.find(({ id }) => id === "ask-1")?.ask).toMatchObject({
    status: "timed_out", open: false, collectedBy: { callId: "collect-1", status: "done" }
  });
  expect(events.find((event) => event.kind === "studio.tool.started")).toMatchObject({
    metadata: { toolCall: { callId: "ask-1", askWait } }
  });
  expect(pending?.toolCalls.find(({ id }) => id === "ask-1")?.askWait).toEqual(askWait);
  expect(collected.toolCalls.find(({ id }) => id === "ask-1")?.askWait).toEqual(askWait);
  expect(collected.toolCalls.find(({ id }) => id === "collect-1")?.askWait).toBeUndefined();
});
