// Deterministic fixture: lens-18073 P2-4 (refit admission) and P3-5 (throwing room getters).
import { expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool, modelCallLimitMiddleware } from "./index.js";
import { middlewareModelCallRoom, MODEL_CALL_ROOM } from "./model-call-room.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import { functionModel, type FunctionModelOptions } from "./testing/scripted-model.js";
import { middlewareToolCallRoomsFit, TOOL_CALL_ROOM } from "./tool-call-room.js";
import type { AgentSpec } from "./types.js";

const toolName = "set_owner";
const agent: AgentSpec = { id: "records", name: "Records", instructions: "Help with records.", model: "refit-fixture",
  tools: [toolName], sandbox: { mode: "none" } };
const draft = "I set the owner.";
const write = { content: draft, toolCalls: [{ id: "write", name: toolName, arguments: {} }] };
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function fixture(middleware: RuntimeMiddleware, respond: FunctionModelOptions["respond"], media = false) {
  let writes = 0;
  const model = functionModel({ id: agent.model, respond, ...(media ? { supports: ["text", "image"], toolResultMedia: ["image"] } : {}) });
  const trace = new InMemoryTraceSink();
  const tools = new ToolRegistry().register(defineTool({
    name: toolName, description: "Set a record's owner.", inputSchema: { type: "object" }, mutating: true,
    annotations: { approval: { mode: "never" }, ...(media ? { resultMedia: ["image"] } : {}) },
    execute(_input, context) {
      writes++;
      if (media) context.emitMedia?.([{ type: "image", mimeType: "image/png", data: pixel }]);
      return "Owner set.";
    }
  }));
  const runtime = new OmegaRuntime({ trace, maxTurns: 10, middleware: [middleware], providers: new ProviderRegistry().register(model), tools });
  const run = (actionFollowThrough = true) => runtime.run(agent, { input: "Sure, please do.", history: [
    { role: "user", content: "Look at record 12." }, { role: "assistant", content: "Shall I run set_owner on record 12?" }
  ] }, actionFollowThrough ? {} : { actionFollowThrough: false });
  const events = (kind: string) => trace.events.filter((event) => event.kind === kind).map((event) => event.data);
  const counts = () => ({ requests: model.requests.length, notes: events("model.action_follow_through.continued").length, writes });
  return { run, events, counts };
}

it.each([
  { refit: "tool_result_media", followThrough: true, runLimit: 3 },
  { refit: "tool_result_media", followThrough: false, runLimit: 2 },
  { refit: "context_overflow", followThrough: true, runLimit: 3 },
  { refit: "context_overflow", followThrough: false, runLimit: 3 }
])("refuses a $refit refit at runLimit $runLimit (follow-through $followThrough)", async ({ refit, followThrough, runLimit }) => {
  const media = refit === "tool_result_media";
  const f = fixture(modelCallLimitMiddleware({ runLimit, exitBehavior: "finish" }), (request, { call }) => {
    if (call === runLimit) return new ModelProviderHttpError(media ? "request refused" : "This model's maximum context length is 2048 tokens.", 400);
    if (call > runLimit) return "Refit answer.";
    if (followThrough && request.messages.at(-1)?.metadata?.runtimeContinuation === "action_follow_through") return write;
    // For a context refit, an earlier assistant turn must be large enough to trim. Without a
    // follow-through note, a pause adds that turn before the direct write.
    if (!media && call === 1) {
      const content = "Working on the record. ".repeat(400);
      return followThrough ? content : { content, metadata: { omegaPausedTurn: [{ type: "text", text: content }] } };
    }
    return followThrough ? "OK, I will." : write;
  }, media);
  const output = await f.run(followThrough);
  const turn = runLimit - 1;
  expect(f.counts()).toEqual({ requests: runLimit, notes: followThrough ? 1 : 0, writes: 1 });
  if (media) expect(f.events("model.tool_result_media.degraded")).toMatchObject([{ turn, status: 400, replaced: 1 }]);
  else expect(f.events("model.context_overflow.trimmed")).toMatchObject([{ turn, trigger: "provider_rejection" }]);
  expect(f.events("model.requested")).toHaveLength(runLimit);
  expect(f.events("run.model_call_limit")).toEqual([{ turn, limit: runLimit, modelCalls: runLimit, behavior: "finish" }]);
  expect(output).toMatchObject({ content: draft, stopReason: "model_call_limit" });
});

function throwingRoom(key: symbol): RuntimeMiddleware {
  // beforeTool makes the runtime consult the tool room; it does not refuse actual tool calls.
  return Object.defineProperty({ name: "throwing-room", beforeTool() {} }, key, {
    get() { throw new Error("Room could not be read."); }
  });
}

const context: RuntimeMiddlewareContext = { agent, runId: "run", traceId: "trace", sessionId: "session", turn: 0, state: new Map() };

it("counts a throwing own model-room getter as zero room", () => {
  expect(middlewareModelCallRoom([throwingRoom(MODEL_CALL_ROOM)], context)).toBe(0);
});

it("counts a throwing own tool-room getter as no slot", () => {
  expect(middlewareToolCallRoomsFit([throwingRoom(TOOL_CALL_ROOM)], context, [toolName])).toBe(false);
});

it.each([
  { key: MODEL_CALL_ROOM, reason: "model_call_room" }, { key: TOOL_CALL_ROOM, reason: "tool_slot" }
])("skips the send-back for a throwing room getter ($reason)", async ({ key, reason }) => {
  const f = fixture(throwingRoom(key), (request) => request.messages.at(-1)?.metadata?.runtimeContinuation === "action_follow_through"
    ? write : "OK, I will.");
  expect((await f.run()).content).toBe("OK, I will.");
  expect(f.counts()).toEqual({ requests: 1, notes: 0, writes: 0 });
  expect(f.events("model.action_follow_through.skipped")).toEqual([{ turn: 0, reason }]);
});
