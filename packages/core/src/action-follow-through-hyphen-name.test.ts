// Deterministic runtime fixtures: the scripted model calls the tool only in response to the continuation note.
// A report token inside a hyphenated or underscored tool name does not disqualify a proposal (Bv-N3).
import { expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, type Message } from "./index.js";
import { actionFollowThroughProposal } from "./action-follow-through.js";
import { functionModel } from "./testing/scripted-model.js";

async function probe(tool: string, ask: string, reply = "Yes.") {
  const write = vi.fn(() => ({ ok: true }));
  const tools = new ToolRegistry();
  tools.register({ name: tool, description: "Change a task.", inputSchema: { type: "object" },
    mutating: true, annotations: { approval: { mode: "never" } }, execute: write });
  const model = functionModel({ id: "aft-hyphen", respond: (request) =>
    request.messages.at(-1)?.metadata?.runtimeContinuation === "action_follow_through"
      ? { content: "", toolCalls: [{ id: "w", name: tool, arguments: { task: 4 } }] } : "Answer." });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools });
  const result = await runtime.run({ id: "tasks", name: "Tasks", instructions: "Help with tasks.", model: model.id,
    tools: [tool], sandbox: { mode: "none" } }, { input: reply, history: [
      { role: "user", content: "Review task 4." }, { role: "assistant", content: ask }
    ] });
  return { calls: model.calls, notes: result.actionFollowThrough?.continued ?? 0, writes: write.mock.calls.length };
}

it.each([
  ["mark-done", "Shall I run mark-done on task 4?"], ["mark_done", "Shall I run mark_done on task 4?"],
  ["not-started-reset", "Shall I run not-started-reset on task 4?"], ["retry-failed", "Can I run retry-failed on task 4?"],
  ["sync-already-seen", "Should I run sync-already-seen on task 4?"]
])("Bv-N3: a report token inside the tool name %s does not block the proposal", async (tool, ask) => {
  expect(await probe(tool, ask)).toMatchObject({ calls: 3, notes: 1, writes: 1 });
});

it.each([
  "Shall I run mark-done, or is it done?", "Shall I run mark-done, not lookup?", "Shall I mark it done with mark-done?",
  "Shall I run mark-done, or did I already?"
])("Bv-N3: a plain report or negation word still blocks: %s", async (ask) => {
  expect(await probe("mark-done", ask)).toMatchObject({ calls: 1, notes: 0, writes: 0 });
});

// Only the proposed tool's own name is read as a name: a report token inside any other hyphenated word still blocks.
it.each([
  ["mark-done", "Shall I run mark-done again, or is it already-done?"], ["mark-done", "Shall I run mark-done, or is it half-done?"],
  ["update_record", "Shall I run update_record on the not-yet-synced rows?"],
  ["update_record", "Shall I run update_record on the failed-sync records?"],
  ["update_record", "Shall I run update_record on the rows which I ran-earlier?"]
])("Bv-N3: a report token inside another hyphenated word still blocks %s: %s", async (tool, ask) => {
  expect(await probe(tool, ask)).toMatchObject({ calls: 1, notes: 0, writes: 0 });
});

it("Bv-N3: on the plan path, a report token inside another hyphenated word still blocks", () => {
  const ask = (content: string, tool = "mark-done"): Message[] => [
    { role: "user", content: "Change task 4." },
    { role: "assistant", content: "", toolCalls: [{ id: "p", name: "omega_plan_action", arguments: { tool } }] },
    { role: "tool", name: "omega_plan_action", toolCallId: "p", content: "{\"ok\":true}" },
    { role: "assistant", content }, { role: "user", content: "Yes." }
  ];
  expect(actionFollowThroughProposal(ask("Shall I go ahead with mark-done?"))?.("mark-done")).toBe(true);
  expect(actionFollowThroughProposal(ask("Shall I go ahead, or is it already-done?"))?.("mark-done")).toBe(false);
  expect(actionFollowThroughProposal(ask("Shall I go ahead with mark-done on the not-yet-synced rows?"))?.("mark-done")).toBe(false);
  // The exemption covers only the tool being asked about, not another tool's hyphenated name.
  expect(actionFollowThroughProposal(ask("Shall I go ahead with update_record?", "update_record"))?.("update_record")).toBe(true);
  expect(actionFollowThroughProposal(ask("Shall I go ahead with update_record after mark-done?", "update_record"))?.("update_record")).toBe(false);
});
