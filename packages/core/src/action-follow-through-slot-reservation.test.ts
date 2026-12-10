// Deterministic fixture: a scripted model answers in text, then calls a tool only in response to the continuation note.
// The send-back reserves a call slot for every named or planned offered mutating tool (F-B2), and another offered
// tool's name is read as a name, not as a report (F-B3).
import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, type Message } from "./index.js";
import { actionFollowThroughProposal } from "./action-follow-through.js";
import { functionModel } from "./testing/scripted-model.js";

type Options = Partial<ConstructorParameters<typeof OmegaRuntime>[0]>;
const start: Message = { role: "user", content: "Review record 7." };
const ask = (content: string): Message => ({ role: "assistant", content });
const planFrame = (id: string, tool: string): Message[] => [
  { role: "assistant", content: "", toolCalls: [{ id, name: "omega_plan_action", arguments: { tool } }] },
  { role: "tool", name: "omega_plan_action", toolCallId: id, content: "{\"ok\":true}" }
];

async function probe(history: Message[], input: string, pick: string, options: Options = {}, readOnly: readonly string[] = []) {
  const writes: string[] = [];
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "aft-slot", respond: (request) =>
    request.messages.at(-1)?.metadata?.runtimeContinuation === "action_follow_through"
      ? { content: "", toolCalls: [{ id: "w", name: pick, arguments: { id: 7 } }] } : "OK." });
  const tools = new ToolRegistry();
  for (const name of ["update_record", "mark-done"]) {
    tools.register({ name, description: "Change a record.", inputSchema: { type: "object" }, mutating: !readOnly.includes(name),
      annotations: { approval: { mode: "never" } }, execute() { writes.push(name); return "ok"; } });
  }
  const runtime = new OmegaRuntime({ trace, maxTurns: 8, ...options, providers: new ProviderRegistry().register(model), tools } as ConstructorParameters<typeof OmegaRuntime>[0]);
  let error: string | undefined;
  try {
    await runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
      tools: ["update_record", "mark-done"], sandbox: { mode: "none" } }, { input, history });
  } catch (caught) { error = (caught as { code?: string }).code ?? (caught as Error).name; }
  const events = (kind: string) => trace.events.filter((event) => event.kind === kind);
  return { requests: model.requests.length, notes: events("model.action_follow_through.continued").length, writes: writes.length,
    skipped: events("model.action_follow_through.skipped").map((event) => event.data), ...(error === undefined ? {} : { error }) };
}

const named = [start, ask("Shall I run update_record or mark-done?")];
const noRoom = { toolCallLimits: { update_record: 0 } };
const skip = { requests: 1, notes: 0, writes: 0, skipped: [{ turn: 0, reason: "tool_slot" }] };

describe("F-B2: a slot for whichever named or planned tool the user may pick", () => {
  it("skips when one of two named tools has no call room", async () => {
    expect(await probe(named, "Yes, update_record.", "update_record", noRoom)).toEqual(skip);
  });

  it("skips when the planned tool has no call room and the question names another tool", async () => {
    const history = [start, ...planFrame("p", "update_record"), ask("Shall I go ahead with mark-done as well?")];
    expect(await probe(history, "Yes, both.", "update_record", noRoom)).toEqual(skip);
  });

  it("skips when one of two planned tools has no call room", async () => {
    const history = [start, ...planFrame("p1", "update_record"), ...planFrame("p2", "mark-done"), ask("Shall I go ahead?")];
    expect(await probe(history, "Yes.", "update_record", noRoom)).toEqual(skip);
  });

  it("control: a single named tool with room still sends back once", async () => {
    expect(await probe([start, ask("Shall I run update_record on record 7?")], "Yes.", "update_record"))
      .toEqual({ requests: 3, notes: 1, writes: 1, skipped: [] });
  });
});

describe("F-B3: another offered tool's name is not a report", () => {
  it("both tools with room: the send-back goes out once and the picked tool writes", async () => {
    expect(await probe(named, "Yes, update_record.", "update_record")).toEqual({ requests: 3, notes: 1, writes: 1, skipped: [] });
  });

  it("a read-only tool's name is not proposed, so its `done` still blocks (fail-safe, as at a8e5ea64)", async () => {
    expect(await probe(named, "Yes, update_record.", "update_record", {}, ["mark-done"]))
      .toEqual({ requests: 1, notes: 0, writes: 0, skipped: [] });
  });

  it("the predicate reads only the proposed tool names given to it as names", () => {
    const proposes = actionFollowThroughProposal([...named, { role: "user", content: "Yes, update_record." }])!;
    expect(proposes("update_record")).toBe(false);
  });

  it("the predicate reads offered tool names as names", () => {
    const proposes = actionFollowThroughProposal([...named, { role: "user", content: "Yes, update_record." }])!;
    expect(proposes("update_record", ["update_record", "mark-done"])).toBe(true);
    expect(proposes("mark-done", ["update_record", "mark-done"])).toBe(true);
  });

  it.each([
    "Shall I run mark-done since update_record already ran?",
    "Shall I run update_record or mark-done on the not-yet-synced rows?",
    "Shall I run update_record or mark-done on the failed-sync records?",
    "Shall I run update_record or mark-done on the rows which I ran-earlier?",
    "Shall I run update_record or mark-done, or is it already-done?",
    "Shall I run update_record or mark-done, or is it half-done?"
  ])("a report in the sentence still blocks: %s", async (question) => {
    expect(await probe([start, ask(question)], "Yes.", "update_record")).toEqual({ requests: 1, notes: 0, writes: 0, skipped: [] });
  });

  it("a report in an earlier sentence does not block the question", async () => {
    expect(await probe([start, ask("I already ran update_record. Shall I run mark-done?")], "Yes.", "mark-done"))
      .toEqual({ requests: 3, notes: 1, writes: 1, skipped: [] });
  });
});
