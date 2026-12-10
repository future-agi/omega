// Deterministic demo with a scripted model, not a live-provider run.
// Run: pnpm exec tsx examples/action-follow-through/demo.ts
import { OmegaRuntime, ProviderRegistry, ToolRegistry, InMemoryTraceSink, type AgentSpec, type Message } from "../../packages/core/src/index.js";
import { functionModel } from "../../packages/core/src/testing/scripted-model.js";

const history: Message[] = [
  { role: "user", content: "Please change the record." },
  { role: "assistant", content: "I found the record. Shall I run update_record on it?" }
];

async function conversation(title: string, reply: string, confirms: boolean, option?: false) {
  const tools = new ToolRegistry({ validateInput: true });
  const updates: string[] = [];
  tools.register({
    name: "lookup_record", description: "Read a record.", inputSchema: { type: "object" },
    execute: () => ({ found: true }), annotations: { readOnly: true, approval: { mode: "never" } }
  });
  tools.register({
    name: "update_record", description: "Change a record.", inputSchema: { type: "object" }, mutating: true,
    execute: () => { updates.push("update_record"); return { updated: true }; }, annotations: { approval: { mode: "never" } }
  });
  // The model first answers in text. After the note it acts only if the user confirmed.
  const model = functionModel({
    id: "demo-model",
    respond: (request) => {
      const last = request.messages.at(-1);
      const noteSeen = request.messages.some((m) => m.metadata?.runtimeContinuation === "action_follow_through");
      if (last?.role === "tool") return "Updated the record.";
      if (!noteSeen) return confirms ? "It is updated." : "I left it as it is.";
      return confirms ? { content: "", toolCalls: [{ id: "c1", name: "update_record", arguments: {} }] } : "I left it as it is.";
    }
  });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools, trace: new InMemoryTraceSink(), maxTurns: 6 });
  const spec: AgentSpec = { id: "demo", name: "Records", instructions: "Help with records.", model: "demo-model",
    tools: ["lookup_record", "update_record"], sandbox: { mode: "none" } };
  const output = await runtime.run(spec, { input: reply, history }, option === false ? { actionFollowThrough: false } : {});
  console.log(`\n=== ${title} ===`);
  for (const m of history) console.log(`  ${m.role.padEnd(9)} ${m.content as string}`);
  console.log(`  user      ${reply}`);
  console.log(`  model calls: ${model.calls}; tool calls: ${updates.length === 0 ? "none" : updates.join(", ")}`);
  console.log(`  note shown to the model: ${model.requests.some((r) => r.messages.some((m) => m.metadata?.runtimeContinuation === "action_follow_through"))}`);
  console.log(`  final reply: ${output.content as string}`);
  console.log(`  actionFollowThrough: ${JSON.stringify(output.actionFollowThrough)}`);
}

await conversation("Confirmation, defaults", "Yes, go ahead.", true);
await conversation("Decline, defaults", "No, leave it as it is.", false);
await conversation("Confirmation, actionFollowThrough: false", "Yes, go ahead.", true, false);
