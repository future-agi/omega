// @vitest-environment jsdom
// The "Started by" line of a turn in Graph, from the run's own stamp (startedBy): the person at this Studio ("You"), an API
// client with the userId and metadata it sent (labelled as the caller's, read only when the stamp says there is metadata), or
// a schedule by its cron expression and entry. An API or schedule start never says "You", "Started in Graph" or "local".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunStarter, StudioRunView } from "@omega/studio-protocol/client";
import type { TurnViewProps } from "./TurnView.js";
import type { ConversationRunRecord } from "./useConversation.js";

const state = vi.hoisted(() => ({ reads: [] as string[], metadata: { source: "billing-sync" } as Record<string, unknown> }));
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
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));

const { TurnView } = await import("./TurnView.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const at = "2026-11-16T00:00:00Z";
const view = (startedBy: StudioRunStarter | undefined): StudioRunView => ({
  id: "run_2", workflowId: "agent", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  output: "Done", supersteps: 1, checkpoints: [], threadId: "thread_1", entryId: "support",
  steps: [{ nodeId: "input", kind: "input", status: "succeeded", input: { message: "Summarize the invoices" }, output: { message: "Summarize the invoices" } }],
  ...(startedBy === undefined ? {} : { startedBy })
} as unknown as StudioRunView);
const record = (startedBy: StudioRunStarter | undefined): ConversationRunRecord => ({ runId: "run_2", status: "succeeded", view: view(startedBy), totals: undefined, decisions: [], live: undefined });
const version = { runId: "run_2", number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
const props = (startedBy: StudioRunStarter | undefined): TurnViewProps => ({ turn: { number: 2, versions: [version] }, version, record: record(startedBy),
  parent: undefined, agent: "Support", graph: undefined, selected: false, saysPageStatus: false, atRest: false, last: false,
  level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "#/t/thread_1?run=run_2",
  onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
  canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined, caller: undefined });

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; state.reads = []; });

async function shown(startedBy: StudioRunStarter | undefined) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<TurnView {...props(startedBy)} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const label = host.querySelector(".turn-label");
  const line = host.querySelector('[data-testid="turn-started-by"]');
  const input = host.querySelector('[data-testid="turn-input"]');
  return {
    who: label?.querySelector(".turn-who")?.textContent ?? null, label: (label?.textContent ?? "").trim(), line: line?.textContent ?? null,
    lineAfterInput: line !== null && input !== null && (input.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    text: host.textContent ?? ""
  };
}

describe("a turn's Started by line in Graph", () => {
  it("names an API client after the input, with the userId and metadata it sent, labelled as the caller's", async () => {
    const turn = await shown({ kind: "api", userId: "api-client-7", hasMetadata: true });
    expect(turn.who).toBe("API client");
    expect(turn.lineAfterInput).toBe(true);
    expect(turn.line).toContain("Started by API client");
    expect(turn.line).toContain("User ID (sent by the caller): api-client-7");
    expect(turn.line).toContain("Metadata (sent by the caller): source = billing-sync");
    expect(state.reads).toEqual(["run_2"]);
    for (const word of [/\bYou\b/, /Started in Graph/, /\blocal\b/]) expect(turn.text).not.toMatch(word);
  });

  it("reads no metadata when the stamp says the caller sent none", async () => {
    const turn = await shown({ kind: "api" });
    expect(turn.line).toContain("Started by API client");
    expect(turn.line).not.toContain("Metadata");
    expect(turn.line).not.toContain("User ID");
    expect(state.reads).toEqual([]);
  });

  it("names a schedule by its cron expression and its entry, never You", async () => {
    const turn = await shown({ kind: "schedule", schedule: { id: "cron_1", entry: "summarizer", cron: "0 6 * * *", timezone: "Europe/Berlin", scheduledAt: "2026-11-16T05:00:00.000Z" } });
    expect(turn.who).toBe("Schedule");
    expect(turn.line).toContain("Started by schedule 0 6 * * *");
    expect(turn.line).toContain("Schedule: summarizer");
    expect(turn.text).not.toMatch(/\bYou\b/);
    expect(turn.text).not.toContain("2026-11-16T05:00:00.000Z");
  });

  it("says You, started in Graph, for the person at this Studio", async () => {
    const turn = await shown({ kind: "person", via: "graph" });
    expect(turn.who).toBe("You");
    expect(turn.label).toMatch(/^You · Turn 2/);
    expect(turn.line).toBe("Started by you in Graph");
  });

  it("keeps the label as it was and adds no line for a run with no stamp", async () => {
    const turn = await shown(undefined);
    expect(turn.who).toBe("You");
    expect(turn.line).toBeNull();
  });
});
