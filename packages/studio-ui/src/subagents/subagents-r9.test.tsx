// @vitest-environment jsdom
// Round 9 of the subagent tree. A child that ends after its turn reads "Finished after the turn" with its recorded
// duration, live (the follow reads the tree every 2 s, paused in a hidden tab, read again when the tab shows) and on
// reload. The follow is timed from the child's own recorded start, not from page load; past 30 minutes with no end the
// row reads "Status unknown since <time>". The chip and the conversation's panel use the same words.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ trees: {} as Record<string, unknown[]>, hidden: false }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({
    runId, status: "succeeded", live: false, endedAt: "2026-11-24T10:00:09.000Z", subagents: held.trees[runId] ?? [], nodes: []
  }))
}));

const view = await import("./SubagentsView.js");
const chip = await import("./subagent-chip.js");
const client = await import("@omega/studio-protocol/client");

const START = "2026-11-24T10:00:01.000Z";
const START_MS = Date.parse(START);
const END = "2026-11-24T10:02:51.000Z";
function node(status: StudioSubagent["status"], extra: Partial<StudioSubagent> = {}): StudioSubagent {
  return { id: "s_1", sessionId: "s_1", parentSessionId: null, task: "Task of s_1", profileName: "Reviewer", runtime: "shell", status,
    startedAt: START, endedAt: null, durationMs: null, exitCode: null, code: null, message: null, childRunId: null,
    outputPreview: null, outputRecorded: false, startedByTool: true, children: [], ...extra };
}
const running = () => node("interrupted");
const ended = () => node("finished", { endedAt: END, durationMs: 170_000, exitCode: 0 });
const reads = () => vi.mocked(client.getRunTraceTree);

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  held.hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => held.hidden });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  reads().mockClear();
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.trees = {};
  vi.useRealTimers();
  document.body.innerHTML = "";
});

async function flush(): Promise<void> {
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
}
async function render(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  await flush();
  return host;
}
async function later(ms: number): Promise<void> {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await flush();
}
/** Advances in steps so each read settles before the next timer is set, as real time does. */
async function laterBy(ms: number, step = 1_000): Promise<void> {
  for (let spent = 0; spent < ms; spent += step) await later(step);
}
function at(ms: number): void { vi.setSystemTime(new Date(ms)); }

const drawer = <view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_1" run={undefined} threadId="thread_1" focus={undefined} />;
const status = (page: HTMLElement) => page.querySelector('[data-testid="subagent-row"] .subagent-status')!.textContent;
const took = (page: HTMLElement) => page.querySelector('[data-testid="subagent-row"] .subagent-took')!.textContent;

describe("a child that finishes after its turn", () => {
  it("the panel's row reads Finished after the turn, with its duration, within one follow", async () => {
    at(START_MS + 30_000);
    held.trees = { run_1: [running()] };
    const page = await render(drawer);
    expect(status(page)).toBe("Running after the turn ended");
    expect(took(page)).toBe("30 s so far");
    await later(2_000);
    expect(took(page)).toBe("32 s so far");
    held.trees = { run_1: [ended()] };
    await later(2_000);
    expect(status(page)).toBe("Finished after the turn");
    expect(took(page)).toBe("170 s");
    expect(page.textContent).not.toContain("so far");
  });

  it("a reload mid-run, past the old 120 s window, still reads running with the time since its start, and keeps following", async () => {
    at(START_MS + 600_000);
    held.trees = { run_1: [running()] };
    const page = await render(drawer);
    expect(status(page)).toBe("Running after the turn ended");
    expect(took(page)).toBe("600 s so far");
    reads().mockClear();
    await later(2_000);
    expect(reads().mock.calls.length).toBeGreaterThanOrEqual(1);
    held.trees = { run_1: [ended()] };
    await later(2_000);
    expect(status(page)).toBe("Finished after the turn");
    expect(took(page)).toBe("170 s");
  });

  it("a reload after the end reads Finished after the turn with its duration, no so far, no by the turn's end", async () => {
    at(START_MS + 3_600_000);
    held.trees = { run_1: [ended()] };
    const page = await render(drawer);
    expect(status(page)).toBe("Finished after the turn");
    expect(took(page)).toBe("170 s");
    expect(page.textContent).not.toContain("so far");
    expect(page.textContent).not.toContain("by the turn's end");
  });

  it("a failed child reads Failed after the turn with its exit code", async () => {
    at(START_MS + 3_600_000);
    held.trees = { run_1: [node("failed", { endedAt: END, durationMs: 170_000, exitCode: 2 })] };
    const page = await render(drawer);
    expect(status(page)).toBe("Failed after the turn: exit code 2");
  });

  it("a timed out child and a cancelled child read Timed out after the turn and Cancelled after the turn", async () => {
    at(START_MS + 3_600_000);
    held.trees = { run_1: [node("timed_out", { endedAt: END, durationMs: 170_000 })] };
    const page = await render(drawer);
    expect(status(page)).toBe("Timed out after the turn");
    await act(async () => { root!.unmount(); });
    host!.remove();
    held.trees = { run_1: [node("cancelled", { endedAt: END, durationMs: 170_000 })] };
    const again = await render(drawer);
    expect(status(again)).toBe("Stopped after the turn");
  });
});

describe("the follow", () => {
  it("reads the tree every 2 s while a child runs after its turn", async () => {
    at(START_MS + 30_000);
    held.trees = { run_1: [running()] };
    await render(drawer);
    reads().mockClear();
    await laterBy(6_000);
    expect(reads().mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(reads().mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("pauses in a hidden tab, and reads at once when the tab shows again", async () => {
    at(START_MS + 30_000);
    held.trees = { run_1: [running()] };
    const page = await render(drawer);
    held.hidden = true;
    await later(500);
    reads().mockClear();
    await laterBy(20_000);
    expect(reads().mock.calls.length).toBe(0);
    held.trees = { run_1: [ended()] };
    held.hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    await later(500);
    expect(status(page)).toBe("Finished after the turn");
    expect(took(page)).toBe("170 s");
  });

  it("is timed from the child's recorded start: 31 minutes after it, no read is made and the status is unknown", async () => {
    at(START_MS + 31 * 60_000);
    held.trees = { run_1: [running()] };
    const page = await render(drawer);
    reads().mockClear();
    await laterBy(10_000);
    expect(reads().mock.calls.length).toBe(0);
    expect(status(page)).toMatch(/^Status unknown since /);
    expect(took(page)).toBe("No end recorded");
    expect(page.textContent).not.toContain("so far");
    expect(page.textContent).not.toContain("by the turn's end");
  });

  it("is not timed from page load: a page opened a minute after the start reads on past 2 minutes of page time", async () => {
    at(START_MS + 60_000);
    held.trees = { run_1: [running()] };
    const page = await render(drawer);
    reads().mockClear();
    await laterBy(150_000, 2_000);
    expect(reads().mock.calls.length).toBeGreaterThanOrEqual(50);
    expect(status(page)).toBe("Running after the turn ended");
    expect(took(page)).toBe("210 s so far");
  });
});

describe("the chip and the conversation's panel", () => {
  it("the chip reads Done · 1 subagent running, then 1 subagent once the child ended", async () => {
    at(START_MS + 30_000);
    held.trees = { run_1: [running()] };
    const page = await render(<chip.SubagentChip runId="run_1" status="succeeded" onOpen={() => undefined} />);
    const text = () => page.querySelector('[data-testid="subagent-chip"]')!.textContent;
    expect(text()).toBe("Done · 1 subagent running");
    held.trees = { run_1: [ended()] };
    await later(2_000);
    expect(text()).toBe("1 subagent");
  });

  it("a row of an earlier turn reads Finished after the turn too", async () => {
    at(START_MS + 30_000);
    held.trees = { run_1: [running()], run_2: [] };
    const turns = [{ runId: "run_2", label: "Turn 2", status: "succeeded" }, { runId: "run_1", label: "Turn 1", status: "succeeded" }];
    const page = await render(<view.ConversationSubagentsDrawer close={() => undefined} entryId="lead" threadId="thread_1" turns={turns} />);
    expect(status(page)).toBe("Running after the turn ended");
    held.trees = { run_1: [ended()], run_2: [] };
    await later(2_000);
    expect(status(page)).toBe("Finished after the turn");
    expect(took(page)).toBe("170 s");
  });
});
