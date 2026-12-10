// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioRunView, StudioTraceModelCall, StudioTraceStep, StudioTraceToolCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { RunLineView } from "../story/RunLineView.js";
import { runLine } from "../story/run-line.js";
import { TurnView } from "../story/TurnView.js";
import { TimingBody } from "./TimingView.js";
import { filterTraceRows, traceTreeRows } from "./trace-rows.js";

vi.mock("../failure/FailureCard.js", () => ({ FailureCard: () => null }));

const start = "2026-11-16T00:00:00Z";
const end = "2026-11-16T00:00:01Z";
const tokens = { input: 20, output: 7, total: 27, reasoning: 0, reportedCalls: 1 };
const cost = { usd: null, pricedCalls: 0, unpriced: [] };
const callBase = { nodeId: "lead", occurrence: 1, status: "succeeded", startedAt: start, endedAt: end, offsetMs: 0, durationMs: 1000 } as const;
const lead: StudioTraceStep = { ...callBase, kind: "step", id: "step:lead:1", parentId: null, nodeKind: "agent",
  input: null, output: null, error: null, agentMs: 1000, humanWaitMs: 0, modelCalls: 1, toolCalls: 1, tokens, cost };
const researcher: StudioTraceToolCall = { ...callBase, kind: "tool", id: "tool:research", parentId: lead.id,
  call: { callId: "research", toolName: "ask_researcher", source: "model", tag: "read-only", status: "succeeded", startedAt: start,
    durationMs: 1000, progress: [], error: null, arguments: null } };
const child: StudioTraceModelCall = { ...callBase, kind: "model", id: "model_child_0", parentId: researcher.id, tokens, cost,
  call: { callId: "model_child_0", model: "cheap-model", turn: 0, startedAt: start, durationMs: 1000, usage: null, costUsd: null, toolCalls: [], content: null } };
const tree: StudioTraceTree = { runId: "run", status: "succeeded", live: false, contentLane: "local", throughSeq: 10,
  startedAt: start, endedAt: end, wallMs: 1000, agentMs: 1000, humanWaitMs: 0, idleMs: 0, modelCalls: 1, toolCalls: 1, tokens, cost,
  nodes: [lead, researcher, child] };
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

const picked = "openai:gpt-parent-only";
const childError = `Unknown model "${picked}". The agent tool's child run has no provider for this subagent model: createAgentTool options.providers do not register "${picked}"; registering it only on the parent app is not enough.`;
const parentFailure = "The parent provider rejected the request.";

function graphSubagentLabel(error?: string, options: {
  subagentModel?: StudioRunView["subagentModel"];
  metadata?: StudioRunView["steps"][number]["metadata"];
} = {}): string | null | undefined {
  const status = error === undefined ? "succeeded" : "failed";
  const view: StudioRunView = {
    id: "run", workflowId: "lead", traceId: "trace", threadId: null, entryId: "lead", status,
    createdAt: start, updatedAt: end, startedAt: start, endedAt: end, output: null, supersteps: 1, checkpoints: [],
    steps: [{ kind: "agent", nodeId: "lead", status, superstep: 1, startedAt: start, endedAt: end,
      input: "Ask the researcher.", ...(error === undefined ? {} : { error }), ...(options.metadata === undefined ? {} : { metadata: options.metadata }) }],
    subagentModel: options.subagentModel ?? { policy: { mode: "fixed" }, requested: picked, effective: picked }
  };
  const version = { runId: view.id, number: 1, createdMs: Date.parse(start), relation: "as-written", parentNumber: undefined } as const;
  const noop = () => undefined;
  const markup = renderToStaticMarkup(<ConnectionProvider connection={connection}>
    <TurnView turn={{ number: 1, versions: [version] }} version={version}
      record={{ runId: view.id, view, status, totals: undefined, decisions: [], live: undefined }}
      agent="Lead" selected saysPageStatus atRest last level="answers" setLevel={noop} graph={undefined} parent={undefined}
      canRetry={false} selectedNodeId={undefined} link="#/run" onSelectNode={noop} onWhy={noop} onPickVersion={noop}
      onRetried={noop} onDecided={noop} canOpenRecord={false} primary={{ kind: "composer" }} activeDecision={undefined}
      onChooseDecision={noop} onRetryPlan={noop} />
  </ConnectionProvider>);
  return new DOMParser().parseFromString(markup, "text/html").querySelector('[data-testid="run-subagent-model"]')?.textContent;
}

describe("the agent tool's model in Studio", () => {
  it("says the effective subagent model on the run line, without the run's raw model id", () => {
    const selection = { subagentModel: { policy: { mode: "fixed" }, requested: "cheap-model", effective: "cheap-model" } } satisfies Pick<StudioRunView, "subagentModel">;
    const line = runLine({ status: "succeeded", totals: undefined });
    const html = renderToStaticMarkup(<RunLineView line={line} selected {...selection} />);
    expect(html).toContain("subagents: cheap-model");
    expect(html).not.toContain("model: lead-model");
    expect(renderToStaticMarkup(<RunLineView line={line} selected subagentModel={{ policy: { mode: "inherit" } }} />)).not.toContain("subagents:");
  });

  it("leads with the tool provider registration fix without repeating the model or showing the stack", () => {
    const metadata = { subagentModelFailure: { model: picked, registration: "tool-providers" } };
    expect(graphSubagentLabel(`${childError}\n    at child (fixture.ts:1)`, { metadata })).toBe(
      `subagents: ${picked} (chosen; child run failed: Register the model in createAgentTool options.providers.)`
    );
  });

  it("shows the failing child's model on a team inherit run without a run-wide effective model", () => {
    const metadata = { subagentModelFailure: { model: picked, registration: "child-app" } };
    expect(graphSubagentLabel(childError, { metadata, subagentModel: { policy: { mode: "inherit" } } })).toBe(
      `subagents: inherit (child run failed: Register ${picked} on the child app.)`
    );
  });

  it("keeps the plain Graph label for a successful turn or a parent failure, including one quoting the child refusal", () => {
    expect(graphSubagentLabel()).toBe(`subagents: ${picked}`);
    expect(graphSubagentLabel(parentFailure)).toBe(`subagents: ${picked}`);
    expect(graphSubagentLabel(`Parent failed; see diagnostic example: ${childError}`)).toBe(`subagents: ${picked}`);
    expect(graphSubagentLabel(childError)).toBe(`subagents: ${picked}`);
  });

  it("lists the child's model call beneath its agent tool in Timing", () => {
    const html = renderToStaticMarkup(<ConnectionProvider connection={connection}>
      <TimingBody loaded={{ state: "ready", tree }} run={undefined} runId={tree.runId} title={() => "Lead"} />
    </ConnectionProvider>);
    expect(html).toMatch(/aria-level="3"[^>]+data-kind="model" data-name="cheap-model"/);
    expect(html).toContain("Model call 1 · cheap-model");
    const { rows } = traceTreeRows(tree, () => "Lead");
    expect(filterTraceRows(rows, { text: "cheap-model", problemsOnly: false }).map(({ id }) => id))
      .toEqual(["turn", lead.id, researcher.id, child.id]);
  });
});
