// @vitest-environment jsdom
// What reading a chat thread's other runs costs: the thread's run list gives each run's status, so a run is read on its own
// only when its detail is needed (an unseen run that is no chat turn, or a live one whose listed status changed), never a
// turn the chat already shows, and at most four at once.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage, StudioRunListItem, StudioRunListPage } from "@omega/studio-protocol/client";
import { useGraphRuns, type GraphRuns } from "./useGraphRuns.js";

interface Run { readonly id: string; status: string; readonly input: unknown; output?: unknown }
let runs: Run[] = [];
let nextOffset: number | null = null;
const counts = { list: 0, get: 0, inFlight: 0, maxInFlight: 0 };
const row = (run: Run, index: number): StudioRunListItem => ({
  id: run.id, workflowId: "support", traceId: "", status: run.status as StudioRunListItem["status"], createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(), lastCheckpointId: null, threadId: "t", entryId: "support", project: null
});
const api = {
  threadRuns: async (): Promise<StudioRunListPage> => {
    counts.list += 1;
    // Newest first, as the server lists them.
    return { runs: runs.map(row).reverse(), total: runs.length + (nextOffset === null ? 0 : 1), nextOffset };
  },
  getRun: async (id: string) => {
    counts.get += 1;
    counts.inFlight += 1;
    counts.maxInFlight = Math.max(counts.maxInFlight, counts.inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    counts.inFlight -= 1;
    const run = runs.find((item) => item.id === id)!;
    return { id, status: run.status, output: run.output, steps: [{ nodeId: "input", kind: "input", status: "succeeded", input: run.input }] };
  }
};
const connection = { call: <T,>(request: (client: typeof api) => Promise<T>): Promise<T> => request(api) };
const context = { connection, epoch: 0, gate: { kind: "ready" } };
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context }));

let shown: GraphRuns | undefined;
function Probe({ threadId, refresh, transcript }: { readonly threadId: string; readonly refresh: string; readonly transcript: readonly StudioChatMessage[] | undefined }) {
  shown = useGraphRuns(threadId, refresh, transcript);
  return null;
}

let root: Root | undefined, host: HTMLElement | undefined;
beforeEach(() => { vi.useFakeTimers(); (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.useRealTimers(); });

// One pass: what starts within `ms` (a render flushed at the end of it), then what those reads still need to finish.
const pass = async (ms: number, start: () => void = () => undefined) => {
  counts.list = 0; counts.get = 0;
  act(start);
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  return { list: counts.list, get: counts.get };
};
const reply = (runId: string, turn: string): StudioChatMessage[] => [
  { role: "user", turn, text: "hi" },
  { role: "agent", turn, runId, status: "succeeded", text: "hello", error: null, toolCalls: [] }
];

describe("reading a chat thread's other runs", () => {
  it("reads a 40-run thread with one list call and a run read only for Graph runs, rechecks a live one from the list, and reads at most four at once", async () => {
    // 36 chat turns, one message started in Graph, and three Graph runs that are no message (the newest still running).
    runs = [];
    const transcript: StudioChatMessage[] = [];
    for (let index = 0; index < 36; index += 1) {
      runs.push({ id: `chat-${index}`, status: "succeeded", input: { message: `m${index}`, chat: { turn: `chat_turn_${index}`, after: null } } });
      transcript.push(...reply(`chat-${index}`, `chat_turn_${index}`));
    }
    runs.push({ id: "graph-message", status: "succeeded", input: { message: "from graph" } });
    transcript.push(...reply("graph-message", "graph:graph-message"));
    runs.push({ id: "graph-a", status: "succeeded", input: { order: 1 }, output: "a done" });
    runs.push({ id: "graph-b", status: "failed", input: { order: 2 } });
    runs.push({ id: "graph-live", status: "running", input: { order: 3 } });
    nextOffset = null;
    counts.maxInFlight = 0;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const initial = await pass(0, () => root!.render(<Probe threadId="t" refresh="leaf" transcript={transcript} />));
    expect(shown!.graphRuns.map((run) => [run.id, run.result])).toEqual([["graph-live", "Still running"], ["graph-b", "Failed before its first step"], ["graph-a", "Result: “a done”"]]);
    expect([...shown!.startedInGraph]).toEqual(["graph-message"]);
    expect(shown!.runTimes.size).toBe(40);
    // A recheck while the live run's listed status is the same, then one after it finished.
    const recheck = await pass(2000);
    const live = runs.find((run) => run.id === "graph-live")!;
    live.status = "succeeded"; live.output = "live done";
    const finished = await pass(2000);
    expect(shown!.graphRuns[0]!.result).toBe("Result: “live done”");
    const after = await pass(4000);

    // A thread whose 40 runs are all unseen Graph runs, with older runs the list did not give.
    runs = Array.from({ length: 40 }, (_, index) => ({ id: `other-${index}`, status: "succeeded", input: { n: index } }));
    nextOffset = 40;
    counts.maxInFlight = 0;
    const unseen = await pass(0, () => root!.render(<Probe threadId="t2" refresh="" transcript={[]} />));
    expect(shown!.graphRuns).toHaveLength(40);

    expect({ initial, recheck, finished, after, unseen, maxInFlight: counts.maxInFlight }).toEqual({
      initial: { list: 1, get: 3 }, recheck: { list: 1, get: 0 }, finished: { list: 1, get: 1 }, after: { list: 0, get: 0 },
      unseen: { list: 1, get: 40 }, maxInFlight: 4
    });
    // The list said there are older runs than it gave: the chat says those are not shown.
    expect(shown!.older).toBe(true);
  });
});
