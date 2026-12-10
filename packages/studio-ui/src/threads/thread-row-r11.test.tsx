// @vitest-environment jsdom
// Round 11, the conversation list: the thread row's own status line (under the conversation's name) carries the running
// count ("Done · 1 subagent running", then "Done"), and the turn row's label fits the rail instead of being cut off.
// Component test with the trace tree mocked (CSS read from the stylesheets): not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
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
let sheet: HTMLStyleElement | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2026-11-24T10:00:31.000Z"));
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); sheet?.remove(); root = undefined; host = undefined; sheet = undefined; held.subagents = [];
  vi.useRealTimers();
});
async function flush(): Promise<void> {
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
}
async function mount(): Promise<void> {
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
}

describe("the thread row in the conversation list", () => {
  it("THREAD-ROW-STATUS-RUNNING reads Done · 1 subagent running on the thread's own status line while a child runs, then Done", async () => {
    held.subagents = [child({})];
    await mount();
    const status = () => host!.querySelector('[data-testid="thread-status"]')!.textContent ?? "";
    expect(status()).toContain("Done · 1 subagent running");
    held.subagents = [child({ status: "finished", endedAt: "2026-11-24T10:02:51.000Z", durationMs: 170_000, exitCode: 0 })];
    await act(async () => { vi.advanceTimersByTime(2_000); });
    await flush();
    expect(status()).toContain("Done");
    expect(status()).not.toContain("subagent running");
  });

  it("THREAD-ROW-TURN-LABEL-FITS lets the turn row's status label wrap or shortens it, so it is not cut off", async () => {
    held.subagents = [child({})];
    await mount();
    sheet = document.createElement("style");
    sheet.textContent = ["theme/studio.css", "threads/threads.css"].map((file) => readFileSync(`${process.cwd()}/src/${file}`, "utf8")).join("\n");
    document.head.append(sheet);
    const mark = host!.querySelector('[data-testid="thread-run"] .status-mark')!;
    const text = mark.textContent ?? "";
    expect(text).toContain("subagent");
    const chain: Element[] = [];
    for (let element: Element | null = mark; element !== null && element !== host; element = element.parentElement) chain.push(element);
    const noWrap = chain.some((element) => getComputedStyle(element).whiteSpace === "nowrap");
    const clipped = chain.some((element) => getComputedStyle(element).textOverflow === "ellipsis");
    // A label that wraps (no nowrap on it or its parents) fits at any width; a short form (up to 16 characters) fits the 390 px rail.
    expect(!noWrap || (!clipped && text.length <= 16)).toBe(true);
  });
});
