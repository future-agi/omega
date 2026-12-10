// Deterministic fixture: follow-through uses shared call-limit store room, including after refusal (lens-18073 P2-1/P2-5).
import { expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, modelCallLimitMiddleware, toolCallLimitMiddleware,
  type CallLimitStore, type RuntimeMiddleware
} from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

function recordingStore() {
  const counts = new Map<string, number>();
  const store: CallLimitStore = {
    async get(key) { return counts.get(key); },
    async set(key, count) { counts.set(key, count); }
  };
  return { store, counts };
}

function fixture(middleware: RuntimeMiddleware, duringReply?: () => Promise<unknown>) {
  let writes = 0;
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "shared-store-room", respond: async (request) => {
    const last = request.messages.at(-1);
    if (last?.metadata?.runtimeContinuation === "action_follow_through") {
      return { toolCalls: [{ id: "write", name: "set_owner", arguments: {} }] };
    }
    if (last?.role === "tool") return "Record handled.";
    if (last?.content === "Read the record.") return { toolCalls: [{ id: "read", name: "read_record", arguments: {} }] };
    if (last?.content === "Yes.") await duringReply?.();
    return "OK.";
  } });
  const tools = new ToolRegistry()
    .register({ name: "read_record", description: "Read a record.", inputSchema: { type: "object" }, execute: () => "record 12" })
    .register({ name: "set_owner", description: "Set a record's owner.", inputSchema: { type: "object" }, mutating: true,
      annotations: { approval: { mode: "never" } }, execute() { writes++; return "ok"; } });
  const runtime = new OmegaRuntime({ trace, middleware: [middleware], providers: new ProviderRegistry().register(model), tools });
  const spec = { id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["read_record", "set_owner"], sandbox: { mode: "none" as const } };
  const sessionId = "shared-session";
  return {
    read: () => runtime.run(spec, { sessionId, input: "Read the record." }),
    reply: () => runtime.run(spec, { sessionId, input: "Look at the record." }),
    async probe() {
      const before = { requests: model.calls, events: trace.events.length, writes };
      let code: string | undefined;
      const output = await runtime.run(spec, { sessionId, input: "Yes.", history: [
        { role: "user", content: "Look at record 12." }, { role: "assistant", content: "Shall I run set_owner on record 12?" }
      ] }).catch((error: { code?: string; name?: string }) => { code = error.code ?? error.name; });
      const events = trace.events.slice(before.events);
      return { requests: model.calls - before.requests, writes: writes - before.writes,
        notes: events.filter((event) => event.kind === "model.action_follow_through.continued").length,
        skipped: events.filter((event) => event.kind === "model.action_follow_through.skipped").map((event) => event.data),
        content: output?.content, code };
    }
  };
}

const skip = (reason: string) => ({ requests: 1, notes: 0, writes: 0, skipped: [{ turn: 0, reason }], content: "OK.", code: undefined });
const continued = { requests: 3, notes: 1, writes: 1, skipped: [], content: "Record handled.", code: undefined };
const toolFixture = (store: CallLimitStore, threadLimit: number) =>
  fixture(toolCallLimitMiddleware({ store, threadLimit, exitBehavior: "end" }));

it.each([2, 3])("uses the other tool limiter's admissions with threadLimit %i", async (threadLimit) => {
  const { store } = recordingStore();
  const first = toolFixture(store, threadLimit), other = toolFixture(store, threadLimit);
  await first.read(); // Prime the first limiter's local observation before the other admits a tool.
  await other.read();
  expect(await first.probe()).toEqual(threadLimit === 2 ? skip("tool_slot") : continued);
});

it("skips in a fresh run of a second runtime after the first spends the last tool slot", async () => {
  const { store } = recordingStore();
  const first = toolFixture(store, 3);
  await first.read();
  const second = toolFixture(store, 3);
  await second.read();
  await first.read();
  expect(await second.probe()).toEqual(skip("tool_slot"));
});

it("refreshes the shared tool room when another runtime reads a full store and refuses", async () => {
  const { store, counts } = recordingStore();
  const first = toolFixture(store, 2), second = toolFixture(store, 2);
  await second.read();
  // Simulate a store update outside this process, before either middleware can observe it.
  for (const key of counts.keys()) counts.set(key, 2);
  await expect(first.read()).rejects.toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT", limit: 2, attempted: 3 });
  expect(await second.probe()).toEqual(skip("tool_slot"));
});

it.each([3, 4])("uses the other model limiter's admission during the first reply with threadLimit %i", async (threadLimit) => {
  const { store } = recordingStore();
  const options = { store, threadLimit, exitBehavior: "end" as const };
  const other = fixture(modelCallLimitMiddleware(options));
  // The other call runs after the first admission, so it changes the room available for the send-back.
  const first = fixture(modelCallLimitMiddleware(options), other.reply);
  expect(await first.probe()).toEqual(threadLimit === 3 ? skip("model_call_room") : continued);
});
