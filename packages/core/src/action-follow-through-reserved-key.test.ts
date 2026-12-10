// Deterministic fixture: `omegaInputContinuation` is reserved; session metadata cannot carry it and unknown values mark nothing.
import { expect, it } from "vitest";
import { agent, createOmega, type JsonObject, type ModelProvider } from "./index.js";

function fixture() {
  const counts = { calls: 0, writes: 0 };
  const provider: ModelProvider = { id: "reserved-model", supports: ["text", "tools"], async generate() {
    counts.calls += 1;
    return counts.calls === 2 ? { content: "", toolCalls: [{ id: "write", name: "update_record", arguments: {} }] }
      : { content: counts.calls === 1 ? "Sure, it will be done." : "Updated." };
  } };
  const app = createOmega({ providers: [provider], streaming: "off", autoTracing: false,
    tools: [{ name: "update_record", description: "Change a record.", mutating: true, approval: "never",
      inputSchema: { type: "object" }, execute: () => { counts.writes += 1; return { updated: true }; } }],
    agents: [agent({ id: "w", instructions: "Work.", model: provider.id, tools: ["update_record"] })] });
  const history = [{ role: "user" as const, content: "Check record 7." },
    { role: "assistant" as const, content: "Shall I run update_record on record 7?" }];
  return { app, counts, history };
}

it.each(["handoff", "task_check", "structured_output_repair", "delegation"])(
  "session metadata omegaInputContinuation %s is stripped, so the user's reply still sends back", async (origin) => {
    const { app, counts, history } = fixture();
    const session = app.session({ agentId: "w", metadata: { tenant: "acme", omegaInputContinuation: origin } });
    await session.run("Yes, go ahead.", { history });
    expect(counts).toEqual({ calls: 3, writes: 1 });
    expect(session.metadata).toEqual({ tenant: "acme" });
  }
);

it.each<JsonObject>([{ omegaInputContinuation: "custom" }, { omegaInputContinuation: 1 }, { omegaInputContinuation: "action_follow_through" }])(
  "an unknown omegaInputContinuation %j marks nothing", async (metadata) => {
    const { app, counts, history } = fixture();
    await app.run("w", "Yes, go ahead.", { history, metadata });
    expect(counts).toEqual({ calls: 3, writes: 1 });
  }
);
