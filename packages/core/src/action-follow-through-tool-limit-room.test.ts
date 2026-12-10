// Deterministic fixture: a tool-call-limit middleware's remaining room counts toward the send-back's tool slot (C-N1).
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, toolCallLimitMiddleware, type CallLimitStore
} from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

type Limit = Parameters<typeof toolCallLimitMiddleware>[0];

function fixture(limit: Limit) {
  let writes = 0;
  let prime: string | undefined;
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "tool-limit-room", respond: (request) => {
    const last = request.messages.at(-1);
    if (prime !== undefined && last?.role === "user") return { content: "", toolCalls: [{ id: "prior", name: prime, arguments: {} }] };
    if (prime !== undefined) return "Done earlier.";
    return last?.metadata?.runtimeContinuation === "action_follow_through"
      ? { content: "", toolCalls: [{ id: "write", name: "set_owner", arguments: {} }] } : last?.role === "tool" ? "Owner set." : "OK, I will.";
  } });
  const tools = new ToolRegistry()
    .register({ name: "set_owner", description: "Set a record's owner.", inputSchema: { type: "object" },
      mutating: true, annotations: { approval: { mode: "never" } }, execute() { writes++; return "ok"; } })
    .register({ name: "read_record", description: "Read a record.", inputSchema: { type: "object" }, execute: () => "record 12" });
  const runtime = new OmegaRuntime({ trace, maxTurns: 10, middleware: [toolCallLimitMiddleware(limit)],
    providers: new ProviderRegistry().register(model), tools });
  const spec = { id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["set_owner", "read_record"], sandbox: { mode: "none" as const } };
  /** An earlier run in session s1 that calls `tool` once. */
  const earlier = async (tool: string) => {
    prime = tool;
    await runtime.run(spec, { sessionId: "s1", input: "Handle record 12." });
    prime = undefined;
  };
  const probe = async () => {
    const before = model.requests.length, notesBefore = trace.events.length, writesBefore = writes;
    let error: string | undefined;
    try {
      await runtime.run(spec, { sessionId: "s1", input: "Sure, please do.", history: [
        { role: "user", content: "Look at record 12." }, { role: "assistant", content: "Shall I run set_owner on record 12?" }] });
    } catch (caught) { error = (caught as { code?: string }).code ?? (caught as Error).name; }
    const events = (kind: string) => trace.events.slice(notesBefore).filter((event) => event.kind === kind);
    return { requests: model.requests.length - before, notes: events("model.action_follow_through.continued").length,
      writes: writes - writesBefore, skipped: events("model.action_follow_through.skipped").map((event) => event.data),
      ...(error === undefined ? {} : { error }) };
  };
  return { earlier, probe };
}

const skip = { requests: 1, notes: 0, writes: 0, skipped: [{ turn: 0, reason: "tool_slot" }] };
const seeded = (count: number): CallLimitStore => ({ async get() { return count; }, async set() {} });

describe("C-N1: the send-back holds back when tool-call-limit middleware has no room", () => {
  it.each(["end", "continue", "error"] as const)("threadLimit 1 on set_owner, used in an earlier run (exitBehavior %s)", async (exitBehavior) => {
    const on = fixture({ threadLimit: 1, toolName: "set_owner", exitBehavior });
    await on.earlier("set_owner");
    expect(await on.probe()).toEqual(skip);
  });

  it("threadLimit 1 over all tools, used by another tool in an earlier run", async () => {
    const on = fixture({ threadLimit: 1, exitBehavior: "end" });
    await on.earlier("read_record");
    expect(await on.probe()).toEqual(skip);
  });

  it("runLimit 2 with threadLimit 1, used in an earlier run", async () => {
    const on = fixture({ runLimit: 2, threadLimit: 1, toolName: "set_owner", exitBehavior: "end" });
    await on.earlier("set_owner");
    expect(await on.probe()).toEqual(skip);
  });

  it("a custom store seeded at the limit", async () => {
    const on = fixture({ threadLimit: 1, toolName: "set_owner", exitBehavior: "end", store: seeded(1) });
    expect(await on.probe()).toEqual(skip);
  });

  it("a custom store whose count cannot be read holds back", async () => {
    const store: CallLimitStore = { async get() { throw new Error("store down"); }, async set() {} };
    const on = fixture({ threadLimit: 3, toolName: "set_owner", store });
    expect(await on.probe()).toEqual(skip);
  });

  it("a custom store this middleware has not read yet holds back", async () => {
    const on = fixture({ threadLimit: 3, toolName: "set_owner", store: seeded(0) });
    expect(await on.probe()).toEqual(skip);
  });

  it("control: a custom store below its limit, once admitted in this process, still sends back", async () => {
    const on = fixture({ threadLimit: 3, toolName: "set_owner", store: seeded(1) });
    await on.earlier("set_owner");
    expect(await on.probe()).toEqual({ requests: 3, notes: 1, writes: 1, skipped: [] });
  });

  it("control: runLimit 1 with no prior use still sends back", async () => {
    const on = fixture({ runLimit: 1, toolName: "set_owner", exitBehavior: "end" });
    expect(await on.probe()).toEqual({ requests: 3, notes: 1, writes: 1, skipped: [] });
  });

  it("control: threadLimit 2 on the default store with one prior use still sends back", async () => {
    const on = fixture({ threadLimit: 2, toolName: "set_owner", exitBehavior: "end" });
    await on.earlier("set_owner");
    expect(await on.probe()).toEqual({ requests: 3, notes: 1, writes: 1, skipped: [] });
  });

  it("control: a limit scoped to another tool sets no bound on set_owner", async () => {
    const on = fixture({ threadLimit: 1, toolName: "read_record", exitBehavior: "end" });
    await on.earlier("read_record");
    expect(await on.probe()).toEqual({ requests: 3, notes: 1, writes: 1, skipped: [] });
  });
});
