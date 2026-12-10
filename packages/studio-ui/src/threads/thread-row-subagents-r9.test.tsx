// @vitest-environment jsdom
// The conversation list's turn rows: a succeeded turn of the opened conversation with a child still running after the
// turn reads "Done · 1 subagent running", and "Done" once the child ended (the row reads the turn's trace tree every
// 2 s where omega dev serves it). Component test with the trace tree mocked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent, StudioThread } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ subagents: [] as unknown[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({
    runId, status: "succeeded", live: false, endedAt: "2026-11-24T10:00:09.000Z", subagents: held.subagents, nodes: []
  }))
}));

const { ThreadRow } = await import("./ThreadRow.js");
const { railThread } = await import("./shown-thread.js");

const START = "2026-11-24T10:00:01.000Z";
function child(extra: Partial<StudioSubagent>): StudioSubagent {
  return { id: "s_1", sessionId: "s_1", parentSessionId: null, task: "Task", profileName: "Reviewer", runtime: "shell", status: "interrupted",
    startedAt: START, endedAt: null, durationMs: null, exitCode: null, code: null, message: null, childRunId: null,
    outputPreview: null, outputRecorded: false, startedByTool: true, children: [], ...extra };
}
const thread = {
  id: "thread_1", name: "Refunds", entryId: "lead", metadata: {}, status: "idle", runs: [{ id: "run_1", status: "succeeded", toolCallWaiting: false }],
  runCount: 1, lastRunId: "run_1", lastRunStatus: "succeeded", createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:09.000Z"
} as unknown as StudioThread;

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2026-11-24T10:00:31.000Z"));
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; held.subagents = [];
  vi.useRealTimers();
});
async function flush(): Promise<void> {
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
}

describe("a succeeded turn's row in the conversation list", () => {
  it("reads Done · 1 subagent running while a child runs after the turn, and Done once it ended", async () => {
    held.subagents = [child({})];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const noop = vi.fn();
    await act(async () => {
      root!.render(
        <ul>
          <ThreadRow shown={railThread(thread, new Set())} current currentRunId="run_1" showEntry={false} openThread={noop} openRun={noop}
            rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} />
        </ul>
      );
    });
    await flush();
    const row = () => host!.querySelector('[data-testid="thread-run"]')!.textContent ?? "";
    expect(row()).toContain("Done · 1 subagent running");
    held.subagents = [child({ status: "finished", endedAt: "2026-11-24T10:02:51.000Z", durationMs: 170_000, exitCode: 0 })];
    await act(async () => { vi.advanceTimersByTime(2_000); });
    await flush();
    expect(row()).toContain("Done");
    expect(row()).not.toContain("subagent running");
  });
});
