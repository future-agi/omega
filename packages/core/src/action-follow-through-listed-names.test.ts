// Deterministic fixture for lens-18073 P1-1: proposed tool names outside an alternatives list can still be reports.
import { expect, it } from "vitest";
import { actionFollowThroughProposal } from "./action-follow-through.js";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, type Message } from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

const historyFor = (question: string, planned: readonly string[] = []): Message[] => [
  { role: "user", content: "Review record 7." },
  ...planned.flatMap((tool, index): Message[] => [
    { role: "assistant", content: "", toolCalls: [{ id: `plan-${index}`, name: "omega_plan_action", arguments: { tool } }] },
    { role: "tool", name: "omega_plan_action", toolCallId: `plan-${index}`, content: "{\"ok\":true}" }
  ]),
  { role: "assistant", content: question }
];

function proposalFor(history: Message[], input: string) {
  return actionFollowThroughProposal([...history, { role: "user", content: input }])!;
}

async function run(history: Message[], input: string, names: readonly string[], pick: string) {
  const trace = new InMemoryTraceSink();
  const writes: string[] = [];
  const model = functionModel({ id: "listed-names", respond: (request) =>
    request.messages.at(-1)?.metadata?.["runtimeContinuation"] === "action_follow_through"
      ? { toolCalls: [{ id: "write", name: pick, arguments: { id: 7 } }] } : "OK." });
  const tools = new ToolRegistry();
  for (const name of names) {
    tools.register({ name, description: "Change a record.", inputSchema: { type: "object" }, mutating: true,
      annotations: { approval: { mode: "never" } }, execute() { writes.push(name); return "ok"; } });
  }
  const runtime = new OmegaRuntime({ trace, maxTurns: 8, providers: new ProviderRegistry().register(model), tools });
  await runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: [...names], sandbox: { mode: "none" } }, { history, input });
  return { requests: model.calls, notes: trace.events.filter((event) => event.kind === "model.action_follow_through.continued").length, writes };
}

async function expectBlocked(history: Message[], input: string, names: readonly string[]) {
  const proposes = proposalFor(history, input);
  expect(names.map(proposes.candidate)).toEqual([true, true]);
  expect.soft(names.map((name) => proposes(name, names))).toEqual([false, false]);
  expect(await run(history, input, names, "mark-done")).toEqual({ requests: 1, notes: 0, writes: [] });
}

it.each([
  ["already-done", "Shall I report that mark-done on record 7 is already-done?", "Yes"],
  ["already-done", "Shall I run mark-done, or is it already-done?", "Yes, it is already done"],
  ["done", "Shall I run mark-done, or is it `done`?", "Yes"],
  ["ran-earlier", "Shall I report that mark-done ran-earlier?", "Yes"],
  ["not-now", "Shall I run mark-done, or is it not-now?", "Yes"],
  ["retry-failed", "Shall I report that mark-done on record 7 is retry-failed?", "Yes"]
])("%s is still a report in %s", async (other, question, input) => {
  await expectBlocked(historyFor(question), input, ["mark-done", other]);
});

it("a report still blocks when both tools are candidates only through plan frames", async () => {
  const names = ["mark-done", "already-done"];
  await expectBlocked(historyFor("Is mark-done on record 7 already-done?", names), "Yes", names);
});

it("F-B3: update_record or mark-done still allows the selected write", async () => {
  const names = ["update_record", "mark-done"];
  const history = historyFor("Shall I run update_record or mark-done?");
  const input = "Yes, update_record.";
  const proposes = proposalFor(history, input);
  expect(names.map((name) => proposes(name, names))).toEqual([true, true]);
  expect(await run(history, input, names, "update_record")).toEqual({ requests: 3, notes: 1, writes: ["update_record"] });
});

it.each([
  "mark-done or set-done", "mark-done and set-done", "mark-done, set-done", "mark-done / set-done",
  "mark-done & set-done", "`mark-done`, or `set-done`", "`mark-done`, and `set-done`"
])("either tool can be picked from the alternatives %s", async (list) => {
  const names = ["mark-done", "set-done"];
  const history = historyFor(`Shall I run ${list}?`);
  for (const pick of names) {
    const input = `Yes, ${pick}.`;
    const proposes = proposalFor(history, input);
    expect(names.map((name) => proposes(name, names))).toEqual([true, true]);
    expect(await run(history, input, names, pick)).toEqual({ requests: 3, notes: 1, writes: [pick] });
  }
});

// Verifier probes after r6: only names in the action list right after the opener are read as names.
it.each([
  ["Shall I run update_record, or is it already-done?", "Yes, it is already done.", []],
  ["Shall I report that update_record on record 7 is already-done?", "Yes", []],
  ["Is update_record on record 7 already-done?", "Yes", ["update_record", "already-done"]]
])("a status-shaped tool name does not qualify itself: %s", async (question, input, planned) => {
  const names = ["update_record", "already-done"];
  const history = historyFor(question, planned);
  const proposes = proposalFor(history, input);
  expect(names.map((name) => proposes(name, names))).toEqual([false, false]);
  expect(await run(history, input, names, "update_record")).toEqual({ requests: 1, notes: 0, writes: [] });
});

it("a list of reported statuses is not an action list", async () => {
  const names = ["retry-failed", "already-done"];
  const history = historyFor("Shall I report whether record 7 is retry-failed or already-done?");
  const proposes = proposalFor(history, "Yes, please report it.");
  expect(names.map((name) => proposes(name, names))).toEqual([false, false]);
  expect(await run(history, "Yes, please report it.", names, "retry-failed")).toEqual({ requests: 1, notes: 0, writes: [] });
});

it.each(["Shall I run mark-done or run set-done?", "Do you want me to call the mark-done or set-done tool?",
  "Shall I go ahead with mark-done and set-done?"])("the action list may repeat the verb: %s", async (question) => {
  const names = ["mark-done", "set-done"];
  const history = historyFor(question);
  for (const pick of names) {
    const proposes = proposalFor(history, `Yes, ${pick}.`);
    expect(names.map((name) => proposes(name, names))).toEqual([true, true]);
    expect(await run(history, `Yes, ${pick}.`, names, pick)).toEqual({ requests: 3, notes: 1, writes: [pick] });
  }
});
