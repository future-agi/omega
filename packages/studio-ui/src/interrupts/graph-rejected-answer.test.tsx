// An answered LangGraph wait whose run then failed says "The graph rejected this answer: <error>" on its folded card:
// the failed step's own error, one line, at most 200 characters; nothing for an Omega workflow wait, a run that did not
// fail, or a failure with no error. Real DecisionCard, server-rendered.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { DecisionCard } from "./DecisionCard.js";

const base: StudioInterrupt = {
  id: "run-a:wait:cp", runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: "agent", label: null,
  key: "cp", checkpointId: "cp", reason: "The graph called interrupt() and waits for the value to resume with.",
  input: { question: "ok?" }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"], status: "pending",
  createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:00.000Z", expiresAt: null, resolution: null
};
const langGraph = { key: "langgraph:cp" };
describe("a LangGraph run the answer made fail says the graph rejected it", () => {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  const answered: StudioInterrupt = {
    ...base, ...langGraph, status: "resolved", decisions: ["answer"],
    resolution: { decision: "answer", reason: null, answer: { reply: 3 }, actor: "local", resolvedAt: "2026-11-19T10:00:04.000Z", receiptId: "rc" }
  };
  const card = (item: StudioInterrupt, error: string | undefined, turnStatus: "failed" | "running" = "failed") => renderToStaticMarkup(
    <ConnectionProvider connection={connection}>
      <DecisionCard interrupt={item} asker="Agent" turnStatus={turnStatus} title={(nodeId) => nodeId} onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false}
        view={{ status: turnStatus, steps: [{ nodeId: "agent", kind: "agent", status: "failed", ...(error === undefined ? {} : { error }) }] } as unknown as StudioRunView} />
    </ConnectionProvider>
  );

  it("an answered LangGraph run that fails shows \"The graph rejected this answer: ...\"", () => {
    const out = card(answered, "ValidationError: reply must be a string");
    expect(out).toContain('data-testid="graph-rejected"');
    expect(out.replace(/<[^>]+>/g, "")).toContain("The graph rejected this answer: ValidationError: reply must be a string");
  });

  it("bounds the error to one line of at most 200 characters", () => {
    const out = card(answered, `first line\nsecond ${"x".repeat(400)}`).replace(/<[^>]+>/g, "");
    const line = out.slice(out.indexOf("The graph rejected this answer: ") + "The graph rejected this answer: ".length);
    expect(line).not.toContain("second");
    const long = card(answered, "y".repeat(400)).replace(/<[^>]+>/g, "");
    const said = long.slice(long.indexOf("The graph rejected this answer: ") + "The graph rejected this answer: ".length).match(/^y+…?/)![0];
    expect(Array.from(said).length).toBeLessThanOrEqual(200);
  });

  it("a later tool error in the node after a successful answer shows no graph-rejected line", () => {
    const stepsOf = (steps: unknown[]) => renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <DecisionCard interrupt={answered} asker="Agent" turnStatus="failed" title={(nodeId) => nodeId} onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false}
          view={{ status: "failed", steps } as unknown as StudioRunView} />
      </ConnectionProvider>
    );
    const after = (second: number) => `2026-11-19T10:00:0${second}.000Z`;
    // The answered attempt (started after the answer at :04) succeeded; the node failed later, in a tool call of its own.
    const later = stepsOf([
      { nodeId: "agent", kind: "agent", status: "completed", startedAt: after(5), endedAt: after(6) },
      { nodeId: "agent", kind: "agent", status: "failed", error: "ToolError: search unavailable", startedAt: after(7), endedAt: after(8) }
    ]);
    expect(later).not.toContain("graph-rejected");
    // The attempt that followed this answer is the one that failed: its error is said, not a later one's.
    const first = stepsOf([
      { nodeId: "agent", kind: "agent", status: "failed", error: "ValidationError: reply must be a string", startedAt: after(5), endedAt: after(6) },
      { nodeId: "agent", kind: "agent", status: "failed", error: "ToolError: later", startedAt: after(7), endedAt: after(8) }
    ]).replace(/<[^>]+>/g, "");
    expect(first).toContain("The graph rejected this answer: ValidationError: reply must be a string");
    expect(first).not.toContain("ToolError: later");
    // A failure of the asking attempt itself, before the answer, is not the answer's.
    expect(stepsOf([{ nodeId: "agent", kind: "agent", status: "failed", error: "earlier", startedAt: after(1), endedAt: after(2) }])).not.toContain("graph-rejected");
  });

  it("says nothing for an Omega workflow wait, a run that did not fail, or a failure with no error", () => {
    expect(card({ ...answered, key: "cp" }, "boom")).not.toContain("graph-rejected");
    expect(card(answered, "boom", "running")).not.toContain("graph-rejected");
    expect(card(answered, undefined)).not.toContain("graph-rejected");
  });
});
