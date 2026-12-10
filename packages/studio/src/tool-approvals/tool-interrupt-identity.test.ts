import { expect, it } from "vitest";
import { setupInterruptSchema } from "../interrupts/interrupt-store.js";
import { StudioInterrupts } from "../interrupts/interrupts.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioToolAnswer, StudioToolAsk } from "./attempt-scope.js";
import { StudioToolApprovals } from "./registry.js";

const source = { runId: "run-1", workflowId: "flow", attempt: "attempt-1" };
const firstAsk: StudioToolAsk = {
  approvalId: "approval-1", toolName: "roll_die", callId: "provider-call-1", arguments: { sides: 6 },
  reason: "Ask first", risk: null, tag: null, inputSchema: null, nodeId: "agent"
};
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

it.each([
  { change: "approval request and arguments", ask: { approvalId: "approval-2", arguments: { sides: 12 } } },
  { change: "approval request alone", ask: { approvalId: "approval-2" } },
  { change: "arguments alone", ask: { arguments: { sides: 12 } } },
  { change: "attempt alone", attempt: "attempt-2" }
])("keeps decisions separate when a provider call id is reused with a different $change", async ({ ask, attempt = source.attempt }) => {
  const devStore = await StudioDevStore.open({ location: ":memory:" });
  setupInterruptSchema(devStore.sqlite);
  const clock = () => new Date("2026-11-18T00:00:00.000Z");
  const index = devStore.runStore.index;
  const interrupts = new StudioInterrupts({ db: devStore.sqlite, runs: devStore.runs, index, clock, link: () => ({ threadId: null, entryId: null }) });
  const approvals = new StudioToolApprovals(interrupts, index, clock);
  const outcomes: Array<{ call: string; answer: StudioToolAnswer }> = [];
  const secondAsk = { ...firstAsk, ...ask };
  try {
    void approvals.ask(source, firstAsk).then((answer) => outcomes.push({ call: "first", answer }), () => undefined);
    await settle();
    const reviewed = interrupts.view(interrupts.store.list(["pending"])[0]!);
    expect(reviewed.input).toEqual({ sides: 6 });

    void approvals.ask({ ...source, attempt }, secondAsk).then((answer) => outcomes.push({ call: "second", answer }), () => undefined);
    await settle();
    expect(approvals.answer(reviewed.id, { approved: true })).toBe(true);
    await settle();
    expect(outcomes).toEqual([{ call: "first", answer: { approved: true } }]);

    const rows = interrupts.store.list(["pending"]);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === reviewed.id)?.input).toEqual(reviewed.input);
    const second = rows.find((row) => row.id !== reviewed.id)!;
    expect(interrupts.view(second)).toMatchObject({ key: reviewed.key, input: secondAsk.arguments, tool: { callId: firstAsk.callId } });
    expect(approvals.answer(second.id, { approved: false })).toBe(true);
    await settle();
    expect(outcomes).toEqual([{ call: "first", answer: { approved: true } }, { call: "second", answer: { approved: false } }]);
  } finally {
    approvals.ended(source.attempt);
    if (attempt !== source.attempt) approvals.ended(attempt);
    approvals.close();
    devStore.close();
  }
});
