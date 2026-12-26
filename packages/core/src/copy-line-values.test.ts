/** The commands that core shows for copying hold a value only when a shell reads it back as it is written. */
import { expect, it } from "vitest";
import { assertAgentMailboxSessionAcceptsDeliveries } from "./agent-mailbox-guards.js";
import type { AgentMailboxSession } from "./agent-mailbox.js";
import { askTraceLines } from "./ask-agent-trace.js";
import { type ContextRepairPolicyRecord, contextRepairPolicyRepromoteCommand } from "./contexts.js";
import type { TraceEvent } from "./types.js";

const odd = (word: string): string => `${word};odd`;

it("a session of the mailbox", () => {
  const said = (id: string): string => {
    try {
      assertAgentMailboxSessionAcceptsDeliveries({ id, status: "closed" } as AgentMailboxSession);
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  };
  expect(said("desk-1")).toContain("with omega agent-mailbox close desk-1 --status open");
  expect(said(odd("desk"))).toContain("with omega agent-mailbox close SESSION --status open");
});

it("the promotion of a repair policy, with stores in a folder with a space", () => {
  const command = (id: string, store: string): string =>
    contextRepairPolicyRepromoteCommand(
      { applicationId: id, policyId: id } as ContextRepairPolicyRecord,
      { contextStore: store },
    );
  expect(command("p1", ".omega/contexts.json")).toBe(
    "omega context repair-policy-promote p1 --status promoted --policy-id p1 --store .omega/contexts.json",
  );
  expect(command(odd("p"), "my desk/contexts.json")).toBe(
    'omega context repair-policy-promote APPLICATION --status promoted --policy-id POLICY --store "my desk/contexts.json"',
  );
});

it("the trace of a run that asked another agent", () => {
  const opens = (traceId: string, traceFile: string): string => {
    const event = {
      id: "e1",
      kind: "agent.ask.offered",
      timestamp: "2026-01-01T00:00:00.000Z",
      traceId,
      runId: "r",
      data: { peers: [{ id: "b", name: "B" }] },
    };
    const lines = askTraceLines([event as unknown as TraceEvent], { runId: "r", traceFile });
    return lines.find((line) => line.includes("omega trace get"))!.replace(/^.*run: /u, "");
  };
  expect(opens("trace_1", "/tmp/trace.json")).toBe(
    "omega trace get trace_1 --trace-file /tmp/trace.json",
  );
  expect(opens(odd("trace"), "my desk/trace.json")).toBe(
    'omega trace get TRACE --trace-file "my desk/trace.json"',
  );
});
