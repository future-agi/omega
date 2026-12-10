// @vitest-environment jsdom
// Round 10 of the subagent tree, the conversation list: the conversation's own status line adds up the children still
// running after every succeeded turn (an earlier turn's child keeps "Done · 1 subagent running" after a later turn
// ends), and while one runs the line has the in-progress look (the running dot, info tone), not the green done check.
// Component test with the trace tree mocked per turn: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent, StudioThread } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ byRun: {} as Record<string, unknown[]>, reads: [] as string[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => {
    held.reads.push(runId);
    return { runId, status: "succeeded", live: false, endedAt: "2026-11-24T10:00:09.000Z", subagents: held.byRun[runId] ?? [], nodes: [] };
  })
}));

const { ThreadRow } = await import("./ThreadRow.js");
const { railThread } = await import("./shown-thread.js");
const { Icon } = await import("../icons/icons.js");

const START = "2026-11-24T10:00:01.000Z";
function child(extra: Partial<StudioSubagent>): StudioSubagent {
  return { id: "s_1", sessionId: "s_1", parentSessionId: null, task: "Task", profileName: "Reviewer", runtime: "shell", status: "interrupted",
    startedAt: START, endedAt: null, durationMs: null, exitCode: null, code: null, message: null, childRunId: null,
    outputPreview: null, outputRecorded: false, startedByTool: true, children: [], ...extra };
}
const ended = () => child({ status: "finished", endedAt: "2026-11-24T10:02:51.000Z", durationMs: 170_000, exitCode: 0 });
function threadOf(runs: readonly { readonly id: string; readonly status: string }[]): StudioThread {
  const last = runs.at(-1)!;
  return {
    id: "thread_1", name: "Refunds", entryId: "lead", metadata: {}, status: last.status === "running" ? "busy" : "idle",
    runs: runs.map((run) => ({ ...run, toolCallWaiting: false })), runCount: runs.length, lastRunId: last.id, lastRunStatus: last.status,
    createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:09.000Z"
  } as unknown as StudioThread;
}

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2026-11-24T10:00:31.000Z"));
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; held.byRun = {}; held.reads = [];
  vi.useRealTimers();
});
async function flush(): Promise<void> {
  for (let tick = 0; tick < 6; tick += 1) await act(async () => { await Promise.resolve(); });
}
async function render(thread: StudioThread, currentRunId: string): Promise<void> {
  if (host === undefined) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  const noop = vi.fn();
  await act(async () => {
    root!.render(
      <ul>
        <ThreadRow shown={railThread(thread, new Set())} current currentRunId={currentRunId} showEntry={false} openThread={noop} openRun={noop}
          rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} />
      </ul>
    );
  });
  await flush();
}
const status = () => host!.querySelector<HTMLElement>('[data-testid="thread-status"]')!;
const turn = (runId: string) => host!.querySelector<HTMLElement>(`[data-testid="thread-run"][data-run-id="${runId}"]`)!;
function iconMarkup(name: "dot" | "check"): string {
  const box = document.createElement("div");
  const iconRoot = createRoot(box);
  act(() => { iconRoot.render(<Icon name={name} size={12} />); });
  const markup = box.innerHTML;
  act(() => { iconRoot.unmount(); });
  return markup;
}

describe("the conversation row adds up the subagents running after every turn", () => {
  it("TR10-AGGREGATE-LATER-TURN keeps Done · 1 subagent running on the row after a later turn ends, then Done once the child ends", async () => {
    held.byRun = { run_1: [child({})], run_2: [] };
    await render(threadOf([{ id: "run_1", status: "succeeded" }, { id: "run_2", status: "running" }]), "run_2");
    await render(threadOf([{ id: "run_1", status: "succeeded" }, { id: "run_2", status: "succeeded" }]), "run_2");
    expect(status().textContent).toContain("Done · 1 subagent running");
    expect(turn("run_1").textContent).toContain("Done · 1 subagent running");
    expect(turn("run_2").textContent).not.toContain("subagent running");
    held.byRun = { run_1: [ended()], run_2: [] };
    await act(async () => { vi.advanceTimersByTime(2_000); });
    await flush();
    expect(status().textContent).toContain("Done");
    expect(status().textContent).not.toContain("subagent running");
  });

  it("TR10-AGGREGATE-ALL-TURNS counts a child of the first of seven turns, and adds children of two turns", async () => {
    held.byRun = { run_1: [child({})], run_6: [child({ id: "s_2", sessionId: "s_2" })] };
    const runs = Array.from({ length: 7 }, (_, index) => ({ id: `run_${index + 1}`, status: "succeeded" }));
    await render(threadOf(runs), "run_7");
    expect(status().textContent).toContain("Done · 2 subagents running");
    expect(turn("run_1").textContent).toContain("Done · 1 subagent running");
  });

  it("TR10-AGGREGATE-READS-ONCE reads a turn with no running child once, and follows only the turn whose child runs", async () => {
    held.byRun = { run_1: [child({})], run_2: [] };
    await render(threadOf([{ id: "run_1", status: "succeeded" }, { id: "run_2", status: "succeeded" }]), "run_2");
    held.reads = [];
    await act(async () => { vi.advanceTimersByTime(2_000); });
    await flush();
    expect(held.reads).toEqual(["run_1"]);
  });
});

describe("the conversation row's look while a subagent runs", () => {
  it("TR10-IN-PROGRESS-LOOK shows the running dot and info tone with data-subagents-running, not the green done check", async () => {
    held.byRun = { run_1: [child({})], run_2: [] };
    await render(threadOf([{ id: "run_1", status: "succeeded" }, { id: "run_2", status: "succeeded" }]), "run_2");
    for (const line of [status(), turn("run_1")]) {
      expect(line.getAttribute("data-subagents-running")).toBe("1");
      const mark = line.querySelector(".status-mark")!;
      expect(mark.classList.contains("tone-info")).toBe(true);
      expect(mark.classList.contains("tone-success")).toBe(false);
      expect(mark.querySelector("svg")!.outerHTML).toBe(iconMarkup("dot"));
    }
    held.byRun = { run_1: [ended()], run_2: [] };
    await act(async () => { vi.advanceTimersByTime(2_000); });
    await flush();
    expect(status().hasAttribute("data-subagents-running")).toBe(false);
    const mark = status().querySelector(".status-mark")!;
    expect(mark.classList.contains("tone-success")).toBe(true);
    expect(mark.querySelector("svg")!.outerHTML).toBe(iconMarkup("check"));
  });
});
