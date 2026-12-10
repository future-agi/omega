// @vitest-environment jsdom
// Who started each of a chat thread's runs comes from the thread's run list (each item's startedBy), so the chat names an
// API client or a schedule for a turn Chat did not send without reading any run it would not read anyway.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage, StudioRunListItem, StudioRunListPage, StudioRunStarter } from "@omega/studio-protocol/client";
import { useGraphRuns, type GraphRuns } from "./useGraphRuns.js";

const counts = { get: 0 };
const item = (id: string, minute: number, startedBy?: StudioRunStarter): StudioRunListItem => ({
  id, workflowId: "support", traceId: "", status: "succeeded", createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  updatedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), lastCheckpointId: null, threadId: "t", entryId: "support", project: null,
  ...(startedBy === undefined ? {} : { startedBy })
});
const api = {
  threadRuns: async (): Promise<StudioRunListPage> => ({
    runs: [item("run_g", 2, { kind: "api" }), item("run_m", 1, { kind: "schedule", schedule: { id: "c", entry: "support", cron: "0 6 * * *", timezone: "UTC" } }), item("run_c", 0)],
    total: 3, nextOffset: null
  }),
  getRun: async (id: string) => {
    counts.get += 1;
    return { id, status: "succeeded", output: "ok", steps: [{ nodeId: "input", kind: "input", status: "succeeded", input: { order: "A-1" } }] };
  }
};
const context = { connection: { call: <T,>(request: (client: typeof api) => Promise<T>): Promise<T> => request(api) }, epoch: 0, gate: { kind: "ready" } };
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context }));

let shown: GraphRuns | undefined;
function Probe({ transcript }: { readonly transcript: readonly StudioChatMessage[] }) {
  shown = useGraphRuns("t", "r", transcript);
  return null;
}
let root: Root | undefined, host: HTMLElement | undefined;
beforeEach(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

describe("who started a chat thread's runs", () => {
  it("is read from the run list, for turns and for runs that are no message", async () => {
    const transcript: StudioChatMessage[] = [
      { role: "user", turn: "chat_turn_0", text: "hi" }, { role: "agent", turn: "chat_turn_0", runId: "run_c", status: "succeeded", text: "ok", error: null, toolCalls: [] },
      { role: "user", turn: "graph:run_m", text: "hi" }, { role: "agent", turn: "graph:run_m", runId: "run_m", status: "succeeded", text: "ok", error: null, toolCalls: [] }
    ] as unknown as StudioChatMessage[];
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => { root!.render(<Probe transcript={transcript} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(shown?.startedBy?.get("run_m")).toEqual({ kind: "schedule", schedule: { id: "c", entry: "support", cron: "0 6 * * *", timezone: "UTC" } });
    expect(shown?.startedBy?.has("run_c")).toBe(false);
    expect(shown?.graphRuns.map((run) => [run.id, run.startedBy])).toEqual([["run_g", { kind: "api" }]]);
    // Only the run that is no chat turn is read, as before.
    expect(counts.get).toBe(1);
  });
});
