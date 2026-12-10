// Deterministic fixture: one text answer, then a write only if the runtime sends its note.
import { expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry } from "./index.js";
import { estimateHardRequestInputTokens } from "./spend-budget.js";
import { functionModel } from "./testing/scripted-model.js";

type Options = Partial<ConstructorParameters<typeof OmegaRuntime>[0]>;

function fixture(options: Options, firstCall?: "update_record" | "read_record") {
  let writes = 0;
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "skip-trace", billing: "free", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: (request) => estimateHardRequestInputTokens(request.messages, request.tools) },
    respond: (request, { call }) => ({
      ...(firstCall !== undefined && call === 1 ? { toolCalls: [{ id: `call-${call}`, name: firstCall, arguments: {} }] }
        : firstCall === undefined && call === 2 ? { toolCalls: [{ id: `write-${call}`, name: "update_record", arguments: {} }] }
        : { content: call === 1 ? "Sure, it will be done." : "Updated." }),
      usage: { inputTokens: estimateHardRequestInputTokens(request.messages, request.tools), outputTokens: 1 }
    }) });
  const runtime = new OmegaRuntime({ trace, maxTurns: 8, ...options, providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register({ name: "update_record", description: "Change a record.", inputSchema: { type: "object" },
      mutating: true, annotations: { approval: { mode: "never" } }, execute() { writes++; return "ok"; } })
      .register({ name: "read_record", description: "Read a record.", inputSchema: { type: "object" }, execute: () => "record 7" }) } as ConstructorParameters<typeof OmegaRuntime>[0]);
  const run = () => runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["update_record", "read_record"], sandbox: { mode: "none" } }, { input: "Yes, go ahead.", history: [
    { role: "user", content: "Check record 7." }, { role: "assistant", content: "Shall I run update_record on record 7?" }] });
  const events = (kind: string) => trace.events.filter((event) => event.kind === kind);
  return { model, run, writes: () => writes,
    continued: () => events("model.action_follow_through.continued").length,
    skipped: () => events("model.action_follow_through.skipped").map((event) => event.data) };
}

it("a warn-mode spend budget does not skip the send-back", async () => {
  const on = fixture({ spendBudget: { mode: "warn", maxRunTokens: 1 } });
  await on.run();
  expect({ calls: on.model.requests.length, writes: on.writes(), continued: on.continued(), skipped: on.skipped() })
    .toEqual({ calls: 3, writes: 1, continued: 1, skipped: [] });
});

it.each([
  ["turn_room", { maxTurns: 2 }],
  ["model_call_room", { maxModelCalls: 1 }],
  ["spend_budget", { spendBudget: { maxRunTokens: 10_000_000 } }],
  ["tool_slot", { toolCallLimits: { update_record: 0 } }]
] as const)("records one %s skip when a gate holds back a qualified send-back", async (reason, options) => {
  const on = fixture(options as Options);
  await on.run();
  expect({ calls: on.model.requests.length, writes: on.writes(), continued: on.continued(), skipped: on.skipped() })
    .toEqual({ calls: 1, writes: 0, continued: 0, skipped: [{ turn: 0, reason }] });
});

it("records no skip when the model called the proposed tool before answering", async () => {
  const on = fixture({}, "update_record");
  await on.run();
  expect({ calls: on.model.requests.length, writes: on.writes(), continued: on.continued(), skipped: on.skipped() })
    .toEqual({ calls: 2, writes: 1, continued: 0, skipped: [] });
});

it("records a tool_called skip when the model called only another tool before answering", async () => {
  const on = fixture({}, "read_record");
  await on.run();
  expect({ calls: on.model.requests.length, writes: on.writes(), continued: on.continued(), skipped: on.skipped() })
    .toEqual({ calls: 2, writes: 0, continued: 0, skipped: [{ turn: 1, reason: "tool_called" }] });
});

it("records nothing after a send-back or without a qualified proposal", async () => {
  const on = fixture({});
  await on.run();
  expect({ continued: on.continued(), skipped: on.skipped() }).toEqual({ continued: 1, skipped: [] });
});
