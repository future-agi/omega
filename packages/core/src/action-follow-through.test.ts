// Deterministic runtime tests with a scripted model, not live-provider or external benchmark evidence.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type Message, type ModelRequest, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { functionModel, type ScriptedReply } from "./testing/scripted-model.js";

const NOTE = "If the user confirmed, carry out the action now with the tool; if they declined or changed the request, respond accordingly without acting.";

type Option = { maxContinuations: number } | false;
const withOption = (actionFollowThrough?: Option): OmegaRuntimeRunOptions =>
  (actionFollowThrough === undefined ? {} : { actionFollowThrough }) as OmegaRuntimeRunOptions;

const asked: Message[] = [
  { role: "user", content: "Please change the record." },
  { role: "assistant", content: "I found the record. Shall I run update_record on it?" }
];
const statement: Message[] = [
  { role: "user", content: "Please change the record." },
  { role: "assistant", content: "I found the record." }
];

function fixture(options: {
  respond: (call: number, request: ModelRequest) => ScriptedReply | string;
  tools?: "both" | "read-only";
  maxTurns?: number;
}) {
  const updates: unknown[] = [];
  const registry = new ToolRegistry({ validateInput: true });
  const lookup: ToolDefinition = {
    name: "lookup_record", description: "Read a record.", inputSchema: { type: "object" },
    execute: () => ({ found: true }), annotations: { readOnly: true, approval: { mode: "never" } }
  };
  const update: ToolDefinition = {
    name: "update_record", description: "Change a record.", inputSchema: { type: "object" }, mutating: true,
    execute: (args) => { updates.push(args); return { updated: true }; }, annotations: { approval: { mode: "never" } }
  };
  registry.register(lookup);
  if (options.tools !== "read-only") registry.register(update);
  const model = functionModel({ id: "scripted-aft", respond: (request, { call }) => options.respond(call, request) });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: registry, trace, maxTurns: options.maxTurns ?? 8
  });
  const spec: AgentSpec = {
    id: "aft", name: "Records", instructions: "Help with records.", model: model.id,
    tools: registry.list().map((tool) => tool.name), sandbox: { mode: "none" }
  };
  return {
    model, updates, trace,
    run: (history: Message[], reply: string, option?: Option) =>
      runtime.run(spec, { input: reply, history, sessionId: "aft" }, withOption(option)),
    events: () => trace.events.filter((event) => event.kind === ("model.action_follow_through.continued" as string))
  };
}

const call = (name: string) => ({ content: "", toolCalls: [{ id: `${name}-1`, name, arguments: {} }] });
const lastContent = (request: ModelRequest) => request.messages.at(-1)?.content;

describe("actionFollowThrough", () => {
  it("SENDS_BACK_ONCE_WITH_THE_NOTE", async () => {
    const f = fixture({ respond: (n) => n === 1 ? "It is updated." : n === 2 ? call("update_record") : "Updated." });
    const output = await f.run(asked, "Yes, go ahead.", { maxContinuations: 1 });
    expect(f.updates).toHaveLength(1);
    expect(output.content).toBe("Updated.");
    const last = f.model.requests[1]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(last.content).toBe(NOTE);
    expect(last.metadata?.runtimeContinuation).toBe("action_follow_through");
    expect((output as { actionFollowThrough?: unknown }).actionFollowThrough).toEqual({ continued: 1 });
    expect(f.events()).toHaveLength(1);
    expect(f.events()[0]!.data).toMatchObject({ turn: 0, count: 1 });
  });

  it("NO_FORCED_TOOL_CHOICE", async () => {
    const f = fixture({ respond: (n) => n === 1 ? "It is updated." : n === 2 ? call("update_record") : "Updated." });
    await f.run(asked, "Yes, go ahead.", { maxContinuations: 1 });
    const [first, second] = f.model.requests;
    expect(second!.toolChoice).toEqual(first!.toolChoice);
    expect(second!.toolChoice).toBeUndefined();
    expect(second!.tools).toEqual(first!.tools);
    // Every other request setting is what it was without the note.
    const { messages: _a, ...restFirst } = first!;
    const { messages: _b, ...restSecond } = second!;
    expect(JSON.parse(JSON.stringify(restSecond))).toEqual(JSON.parse(JSON.stringify(restFirst)));
  });

  it("DECLINE_ENDS_WITHOUT_A_TOOL_CALL", async () => {
    const f = fixture({ respond: () => "I left it as it is." });
    const output = await f.run(asked, "No, leave it as it is.", { maxContinuations: 1 });
    expect(f.model.calls).toBe(1);
    expect(f.updates).toHaveLength(0);
    expect(output.content).toBe("I left it as it is.");
    expect(String(output.content)).not.toContain(NOTE);
    expect(output.actionFollowThrough).toBeUndefined();
  });

  it("AT_MOST_ONE_SEND_BACK", async () => {
    const f = fixture({ respond: () => "Done." });
    const output = await f.run(asked, "Yes.", { maxContinuations: 5 });
    expect(f.model.calls).toBe(2);
    expect((output as { actionFollowThrough?: unknown }).actionFollowThrough).toEqual({ continued: 1 });
  });

  it("NO_QUESTION_NO_NOTE", async () => {
    const f = fixture({ respond: () => "Done." });
    const output = await f.run(statement, "Yes.", { maxContinuations: 1 });
    expect(f.model.calls).toBe(1);
    expect("actionFollowThrough" in output).toBe(false);
    expect(f.events()).toHaveLength(0);
  });

  it("READ_ONLY_TOOLS_NO_NOTE", async () => {
    const f = fixture({ tools: "read-only", respond: () => "Done." });
    const output = await f.run(asked, "Yes.", { maxContinuations: 1 });
    expect(f.model.calls).toBe(1);
    expect("actionFollowThrough" in output).toBe(false);
  });

  it("TOOL_ALREADY_CALLED_NO_NOTE", async () => {
    const f = fixture({ respond: (n) => n === 1 ? call("lookup_record") : "Done." });
    const output = await f.run(asked, "Yes.", { maxContinuations: 1 });
    expect(f.model.calls).toBe(2);
    expect(lastContent(f.model.requests[1]!)).not.toBe(NOTE);
    expect(f.model.requests.flatMap((r) => r.messages).some((m) => m.content === NOTE)).toBe(false);
    expect("actionFollowThrough" in output).toBe(false);
  });

  it("OFF_IS_UNCHANGED", async () => {
    const f = fixture({ respond: () => "Done." });
    const output = await f.run(asked, "Yes.", false);
    expect(f.model.calls).toBe(1);
    expect(f.model.requests[0]!.messages.some((m) => m.content === NOTE)).toBe(false);
    expect(output.content).toBe("Done.");
    expect("actionFollowThrough" in output).toBe(false);
    expect(f.events()).toHaveLength(0);
  });

  it("NO_TURN_LEFT_NO_NOTE", async () => {
    const f = fixture({ maxTurns: 1, respond: () => "Done." });
    const output = await f.run(asked, "Yes.", { maxContinuations: 1 });
    expect(f.model.calls).toBe(1);
    expect("actionFollowThrough" in output).toBe(false);
  });

  it("BAD_OPTION", async () => {
    const f = fixture({ respond: () => "Done." });
    await expect(f.run(asked, "Yes.", { maxContinuations: -1 })).rejects.toThrow(RangeError);
    await expect(f.run(asked, "Yes.", { maxContinuations: -1 })).rejects.toThrow("actionFollowThrough.maxContinuations");
    await expect(f.run(asked, "Yes.", { maxContinuations: 1.5 })).rejects.toThrow(RangeError);
    await expect(f.run(asked, "Yes.", { maxContinuations: 1.5 })).rejects.toThrow("actionFollowThrough.maxContinuations");
  });
});
