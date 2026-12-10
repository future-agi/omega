// Deterministic fixture: a session that turned follow-through off, and a per-call option that is present but undefined.
import { expect, it } from "vitest";
import { agent, createOmega, type ModelProvider } from "./index.js";

it.each([false, { maxContinuations: 0 }] as const)(
  "a per-call actionFollowThrough: undefined keeps the session policy %j", async (policy) => {
    let calls = 0, writes = 0;
    const provider: ModelProvider = { id: "session-model", supports: ["text", "tools"], async generate() {
      calls += 1;
      return calls === 2 ? { content: "", toolCalls: [{ id: "write", name: "update_record", arguments: {} }] }
        : { content: calls === 1 ? "Sure, it will be done." : "Updated." };
    } };
    const app = createOmega({ providers: [provider], streaming: "off", autoTracing: false,
      tools: [{ name: "update_record", description: "Change a record.", mutating: true, approval: "never",
        inputSchema: { type: "object" }, execute: () => { writes += 1; return { updated: true }; } }],
      agents: [agent({ id: "w", instructions: "Work.", model: provider.id, tools: ["update_record"] })] });
    const session = app.session({ agentId: "w", actionFollowThrough: policy });
    const output = await session.run("Yes, go ahead.", { actionFollowThrough: undefined, history: [
      { role: "user", content: "Check record 7." }, { role: "assistant", content: "Shall I run update_record on record 7?" }] });
    expect({ calls, writes, content: output.content }).toEqual({ calls: 1, writes: 0, content: "Sure, it will be done." });
  }
);

it("a per-call actionFollowThrough: null still throws inside a session that has a policy", async () => {
  let calls = 0;
  const provider: ModelProvider = { id: "session-model", supports: ["text", "tools"], async generate() {
    calls += 1;
    return { content: "Sure, it will be done." };
  } };
  const app = createOmega({ providers: [provider], streaming: "off", autoTracing: false,
    agents: [agent({ id: "w", instructions: "Work.", model: provider.id })] });
  const session = app.session({ agentId: "w", actionFollowThrough: false });
  await expect(session.run("Yes, go ahead.", { actionFollowThrough: null as never, history: [
    { role: "user", content: "Check record 7." }, { role: "assistant", content: "Shall I run update_record on record 7?" }] }))
    .rejects.toThrow(TypeError);
  expect(calls).toBe(0);
});
