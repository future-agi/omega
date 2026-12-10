// Deterministic fixture: the follow-through tool-room read does no store I/O, the report check reads only proposed tool
// names, and a question that names many tools stays cheap.
import { expect, it } from "vitest";
import { actionFollowThroughProposal } from "./action-follow-through.js";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, toolCallLimitMiddleware, type CallLimitStore
} from "./index.js";
import { functionModel } from "./testing/scripted-model.js";
import type { Message } from "./types.js";

const history = (question: string): Message[] => [{ role: "user", content: "Look at record 12." }, { role: "assistant", content: question }];

it("a slow call-limit store is not read before a text-only answer, so the run ends at once", async () => {
  let reads = 0;
  const store: CallLimitStore = { get: () => { reads++; return new Promise(() => {}); }, set: () => new Promise(() => {}) };
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "slow-store", respond: () => "OK." });
  const runtime = new OmegaRuntime({ trace, maxTurns: 10, middleware: [toolCallLimitMiddleware({ threadLimit: 5, store })],
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register({ name: "set_owner", description: "Set a record's owner.", inputSchema: { type: "object" },
      mutating: true, annotations: { approval: { mode: "never" } }, execute: () => "ok" }) });
  const started = performance.now();
  const output = await runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["set_owner"], sandbox: { mode: "none" } }, { sessionId: "s", input: "Sure, please do.", history: history("Shall I run set_owner on record 12?") });
  expect({ content: output.content, requests: model.requests.length, reads,
    skipped: trace.events.filter((event) => event.kind === "model.action_follow_through.skipped").map((event) => event.data) })
    .toEqual({ content: "OK.", requests: 1, reads: 0, skipped: [{ turn: 0, reason: "tool_slot" }] });
  expect(performance.now() - started).toBeLessThan(2000);
}, 4000);

it("a report word spelled like an offered read-only tool's name still blocks the proposal", async () => {
  let writes = 0;
  const model = functionModel({ id: "report-name", respond: (request) => {
    const last = request.messages.at(-1);
    return last?.metadata?.["runtimeContinuation"] === "action_follow_through"
      ? { content: "", toolCalls: [{ id: "write", name: "update_record", arguments: {} }] } : last?.role === "tool" ? "Updated." : "OK.";
  } });
  const tools = new ToolRegistry()
    .register({ name: "update_record", description: "Update a record.", inputSchema: { type: "object" }, mutating: true,
      annotations: { approval: { mode: "never" } }, execute() { writes++; return "ok"; } })
    .register({ name: "already-done", description: "List finished records.", inputSchema: { type: "object" }, execute: () => "[]" });
  const runtime = new OmegaRuntime({ maxTurns: 10, providers: new ProviderRegistry().register(model), tools });
  await runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["update_record", "already-done"], sandbox: { mode: "none" } },
  { input: "Yes.", history: history("Shall I run update_record on the already-done record?") });
  expect({ requests: model.requests.length, writes }).toEqual({ requests: 1, writes: 0 });
});

it("a question naming 300 long tool names is checked in a quarter second", () => {
  const names = Array.from({ length: 300 }, (_, index) => `tool_${String(index).padStart(3, "0")}_${"x".repeat(92)}`);
  const proposes = actionFollowThroughProposal([...history(`Shall I run ${names.join(" or ")} or not?`),
    { role: "user", content: "Yes." }])!;
  const started = performance.now();
  const results = names.map((name) => proposes(name, names));
  expect(performance.now() - started).toBeLessThan(250);
  expect(results.every((result) => !result)).toBe(true);
});
