// Deterministic fixture: lens-18073 P2-2 requires one shared slot per proposed write.
import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, toolCallLimitMiddleware } from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

const names = ["update_record", "mark-done"];
const sharedLimits = ["wildcard", "middleware", "maxToolCalls"] as const;
type Limit = typeof sharedLimits[number] | "scoped middleware";

async function probe(limit: Limit, room: number) {
  const writes: string[] = [];
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "shared-slot", respond: (request) =>
    request.messages.at(-1)?.metadata?.runtimeContinuation === "action_follow_through"
      ? { content: "", toolCalls: names.map((name) => ({ id: name, name, arguments: {} })) }
      : "OK." });
  const tools = new ToolRegistry();
  for (const name of names) {
    tools.register({ name, description: "Change a record.", inputSchema: { type: "object" },
      mutating: true, annotations: { approval: { mode: "never" } }, execute() { writes.push(name); return "ok"; } });
  }
  const runtime = new OmegaRuntime({ trace, maxTurns: 8, providers: new ProviderRegistry().register(model), tools,
    ...(limit === "wildcard" ? { toolCallLimits: { "*": room } } : {}),
    ...(limit === "middleware" || limit === "scoped middleware" ? { middleware: [toolCallLimitMiddleware({
      runLimit: room, exitBehavior: "end", ...(limit === "scoped middleware" ? { toolName: "update_record" } : {})
    })] } : {}) });
  await runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: names, sandbox: { mode: "none" } }, {
    input: "Yes, run both", history: [
      { role: "user", content: "Review record 7." },
      { role: "assistant", content: "Shall I run update_record and mark-done?" }
    ]
  }, limit === "maxToolCalls" ? { maxToolCalls: room } : {});
  return { requests: model.requests.length,
    notes: trace.events.filter((event) => event.kind === "model.action_follow_through.continued").length,
    writes: writes.sort(),
    skipped: trace.events.filter((event) => event.kind === "model.action_follow_through.skipped").map((event) => event.data) };
}

const ranBoth = { requests: 3, notes: 1, writes: ["mark-done", "update_record"], skipped: [] };

describe("follow-through room for two proposed writes", () => {
  it.each(sharedLimits)("skips when %s leaves only one shared slot", async (limit) => {
    expect(await probe(limit, 1)).toEqual({ requests: 1, notes: 0, writes: [],
      skipped: [{ turn: 0, reason: "tool_slot" }] });
  });

  it.each(sharedLimits)("sends back when %s leaves two shared slots", async (limit) => {
    expect(await probe(limit, 2)).toEqual(ranBoth);
  });

  it("sends back with one slot scoped to only one of the two tools", async () => {
    expect(await probe("scoped middleware", 1)).toEqual(ranBoth);
  });
});
