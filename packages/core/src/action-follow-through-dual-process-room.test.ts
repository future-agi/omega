// Deterministic fixture: dual-process executors answer by turn; a write runs only if the runtime sends its note.
import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry } from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

type Mode = "escalate" | "pass" | "plain";

function fixture(maxModelCalls: number, mode: Mode, onModelCallLimit?: "throw" | "finish") {
  let writes = 0;
  let fast = 0;
  let slow = 0;
  let turn = 0;
  const byTurn = () => turn === 0 ? { content: "I can do that for record 12." }
    : turn === 1 ? { content: "", toolCalls: [{ id: "write", name: "set_owner", arguments: { record: 12 } }] } : { content: "Owner set." };
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "dp-room", respond: () => ({ content: "provider unused" }) });
  const runtime = new OmegaRuntime({
    trace, maxModelCalls, ...(onModelCallLimit === undefined ? {} : { onModelCallLimit }),
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register({ name: "set_owner", description: "Set a record owner.", inputSchema: { type: "object" },
      mutating: true, annotations: { approval: { mode: "never" } }, execute() { writes++; return "ok"; } }),
    dualProcess: {
      // "escalate": every fast answer fails verify, so each turn sends a fast and a slow request.
      fast: () => { fast++; return mode === "escalate" ? { content: "fast draft" } : byTurn(); },
      slow: () => { slow++; return byTurn(); },
      ...(mode === "plain" ? {} : { verify: () => mode === "pass" }),
      deriveSignal: (_messages, index) => { turn = index; return { novelty: 0, confidence: 1, risk: "low" as const, metacognitiveCheckAvailable: true }; }
    }
  });
  const run = async (off = false) => {
    let error: unknown;
    const output = await runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
      tools: ["set_owner"], sandbox: { mode: "none" } }, { input: "Sure, please do.", history: [
      { role: "user", content: "Who owns record 12?" }, { role: "assistant", content: "Shall I run set_owner on record 12?" }] },
    off ? { actionFollowThrough: false } : {}).catch((caught: unknown) => { error = caught; return undefined; });
    return {
      requests: fast + slow, provider: model.requests.length, writes,
      notes: trace.events.filter(e => e.kind === "model.action_follow_through.continued").length,
      skipped: trace.events.filter(e => e.kind === "model.action_follow_through.skipped").map(e => e.data),
      content: output?.content, stopReason: output?.stopReason, code: (error as { code?: string } | undefined)?.code
    };
  };
  return { run };
}

describe("action follow-through call room with dualProcess", () => {
  it.each(["throw", "finish"] as const)("maxModelCalls 4 with every turn escalated keeps the answer (onModelCallLimit %s)", async (limitMode) => {
    const on = await fixture(4, "escalate", limitMode).run();
    expect(on).toMatchObject({ requests: 2, provider: 0, notes: 0, writes: 0, code: undefined,
      content: "I can do that for record 12.", skipped: [{ turn: 0, reason: "model_call_room" }] });
    const off = await fixture(4, "escalate", limitMode).run(true);
    expect(off).toMatchObject({ requests: 2, notes: 0, writes: 0, skipped: [], content: on.content, stopReason: on.stopReason });
  });

  it("maxModelCalls 6 with every turn escalated still sends back once", async () => {
    expect(await fixture(6, "escalate").run()).toMatchObject({ requests: 6, provider: 0, notes: 1, writes: 1,
      content: "Owner set.", code: undefined, skipped: [] });
  });

  it("a dualProcess without verify takes one request per turn, so maxModelCalls 3 still sends back", async () => {
    expect(await fixture(3, "plain").run()).toMatchObject({ requests: 3, notes: 1, writes: 1, content: "Owner set.", code: undefined });
  });

  it("a verify that could escalate later turns holds back at maxModelCalls 3 even when it passes", async () => {
    expect(await fixture(3, "pass").run()).toMatchObject({ requests: 1, notes: 0, writes: 0,
      content: "I can do that for record 12.", skipped: [{ turn: 0, reason: "model_call_room" }] });
    expect(await fixture(5, "pass").run()).toMatchObject({ requests: 3, notes: 1, writes: 1, content: "Owner set." });
  });
});
