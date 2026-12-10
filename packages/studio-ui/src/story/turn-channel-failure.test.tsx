// @vitest-environment jsdom
// A failed turn that a channel message started says where its retry answers: Retrying in Studio does not post to the channel.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunStarter, StudioRunView } from "@omega/studio-protocol/client";
import type { TurnViewProps } from "./TurnView.js";
import type { ConversationRunRecord } from "./useConversation.js";

const state = vi.hoisted(() => ({ reads: [] as string[], metadata: { source: "billing-sync" } as Record<string, unknown>, channel: undefined as boolean | undefined }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = () => ({
    connection: {
      pageLink: (hash: string) => hash, info: undefined,
      call: async (request: (api: unknown) => Promise<unknown>) => request({
        getRunRequest: async (runId: string) => { state.reads.push(runId); return { metadata: state.metadata, input: { question: "hi" } }; }
      })
    },
    gate: { kind: "ready" }, epoch: 0
  });
  return { useConnection: value, useOptionalConnection: value };
});
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null, selectedRowKey: () => undefined }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: (props: { channel?: boolean }) => { state.channel = props.channel; return null; } }));

const { TurnView } = await import("./TurnView.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const at = "2026-11-16T00:00:00Z";
const view = (startedBy: StudioRunStarter | undefined, metadata?: Record<string, unknown>): StudioRunView => ({
  id: "run_2", workflowId: "agent", traceId: "", status: "failed", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  supersteps: 2, checkpoints: [], threadId: "thread_1", entryId: "support",
  steps: [{ nodeId: "input", kind: "input", status: "succeeded", input: { message: "Summarize the invoices" }, output: { message: "Summarize the invoices" } },
    { nodeId: "planner", kind: "agent", status: "failed", error: "Model call failed", attempts: 1 }],
  ...(startedBy === undefined ? {} : { startedBy }), ...(metadata === undefined ? {} : { metadata })
} as unknown as StudioRunView);
const record = (startedBy: StudioRunStarter | undefined, metadata?: Record<string, unknown>): ConversationRunRecord => ({ runId: "run_2", status: "failed", view: view(startedBy, metadata), totals: undefined, decisions: [], live: undefined });
const version = { runId: "run_2", number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
const props = (startedBy: StudioRunStarter | undefined, metadata?: Record<string, unknown>): TurnViewProps => ({ turn: { number: 2, versions: [version] }, version, record: record(startedBy, metadata),
  parent: undefined, agent: "Support", graph: undefined, selected: false, saysPageStatus: false, atRest: false, last: false,
  level: "answers", setLevel: () => undefined, canRetry: true, selectedNodeId: undefined, link: "#/t/thread_1?run=run_2",
  onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
  canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined, caller: undefined });

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; });

async function shown(startedBy: StudioRunStarter, metadata?: Record<string, unknown>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<TurnView {...props(startedBy, metadata)} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { card: host.querySelector('[data-testid="failure-card"]'), note: host.querySelector('[data-testid="failure-channel"]')?.textContent ?? null };
}

describe("a failed turn that a channel message started", () => {
  it("says the retry answers in Studio, not in the channel, and to send the message again there", async () => {
    const turn = await shown({ kind: "api", hasMetadata: true }, { channelInboxAdmission: "a", channelStartedBy: { channel: "Slack", userId: "U1" } });
    expect(turn.card).not.toBeNull();
    expect(turn.note).toBe("Sent from a channel. Retrying here answers in Studio only; to answer in the channel, send the message again there.");
  });
  it("says nothing of a channel for a failed turn an API client started", async () => {
    const turn = await shown({ kind: "api", name: "operator key" }, { a2aTask: {} });
    expect(turn.card).not.toBeNull();
    expect(turn.note).toBeNull();
  });
});

describe("a succeeded turn's answer", () => {
  // A run view publishes only the allowlisted metadata keys, so the channel flag comes from channelStartedBy.
  it("is marked as a channel turn's answer from the published channelStartedBy", async () => {
    const done = (metadata: Record<string, unknown>) => {
      const p = props({ kind: "api", channel: "Slack", name: "U1" } as StudioRunStarter, metadata);
      const v = { ...p.record.view, status: "succeeded", output: "Here is report.txt.",
        steps: [{ nodeId: "input", kind: "input", status: "succeeded", input: { message: "Send it" }, output: { message: "Send it" } }] } as unknown as StudioRunView;
      return { ...p, record: { ...p.record, status: "succeeded", view: v } } as TurnViewProps;
    };
    for (const [metadata, channel] of [[{ channelStartedBy: { channel: "Slack", userId: "U1" } }, true], [{ a2aTask: {} }, false]] as const) {
      state.channel = undefined;
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      await act(async () => { root!.render(<TurnView {...done(metadata)} />); });
      expect(state.channel).toBe(channel);
      act(() => root?.unmount()); host.remove(); root = undefined;
    }
  });
});
