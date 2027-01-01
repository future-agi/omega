// @vitest-environment jsdom
// S8: run and checkpoint labels read as turn, input and local time (the full timestamp in a <time> element's title), the
// raw run id sits behind Copy reference, repeated checkpoint labels are numbered, an expanded value has Hide, the value
// columns stack at 390 px, and the turn's ⋯ is at least 24 px (44 px with its hit area) to hit.
import { readFileSync } from "node:fs";
import type { StudioCheckpoint, StudioCheckpointState, StudioRunListItem } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkpointOptions, whenWords } from "./checkpoint-compare.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const cp = (id: string, superstep: number, createdAt: string, state: StudioCheckpoint["state"] = {}): StudioCheckpoint => ({
  id, superstep, createdAt, state, phase: "after_superstep", completedNodeIds: ["agent"], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
});

describe("time words", () => {
  const now = new Date(2026, 10, 28, 15, 30);
  it("says the local time for today and the day and time for another day", () => {
    expect(whenWords(new Date(2026, 10, 28, 11, 4).toISOString(), now)).toMatch(/^11:04\sAM$/);
    expect(whenWords(new Date(2026, 10, 20, 10, 0).toISOString(), now)).toMatch(/^Nov 20, 10:00\sAM$/);
  });
});

describe("checkpoint labels", () => {
  it("numbers a repeated label and keeps raw times out of the words", () => {
    const at = "2026-11-16T10:00:00Z";
    const options = checkpointOptions([cp("x", -1, at), cp("y", -2, at), cp("z", 0, at)], undefined);
    expect(options[0]!.label).not.toBe(options[1]!.label);
    expect(options[1]!.label).toMatch(/ \(2\)$/);
    for (const option of options) expect(option.label).not.toContain(at);
  });
});

describe("the drawer", () => {
  const today = new Date(); today.setHours(11, 4, 0, 0);
  const at = today.toISOString();
  const run = (id: string, minute: number): StudioRunListItem => ({ id, threadId: "thread-one", createdAt: new Date(today.getTime() + minute * 60_000).toISOString(),
    updatedAt: at, workflowId: "entry", traceId: `trace-${id}`, entryId: "entry", project: null, lastCheckpointId: null, status: "succeeded" });
  const runs = [run("run-b", 1), run("run-a", 0)];
  const big = "y".repeat(2500);
  const saved: Record<string, StudioCheckpointState> = {
    "run-a": { runId: "run-a", threadId: "thread-one", checkpoint: cp("a1", 0, at, { input: "alpha one", big }) },
    "run-b": { runId: "run-b", threadId: "thread-one", checkpoint: cp("b1", 0, at, { input: "bravo two", big: `${big}!` }) }
  };
  let host: HTMLDivElement, root: Root;
  const control = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
  const writeText = vi.fn(async (_text: string) => undefined);

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    window.history.replaceState(null, "", "#/e/entry?run=run-a&cmp=run-a%2Ca1%2Crun-b%2Cb1");
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const api = {
      checkpoint: async (runId: string) => saved[runId]!,
      checkpoints: async (runId: string) => ({ items: [saved[runId]!] }),
      getRun: async () => undefined,
      listRuns: async () => ({ runs, nextOffset: null }),
      listThreads: async () => ({ threads: [{ id: "thread-one", name: "Forecast", runs: [{ id: "run-a" }, { id: "run-b" }] }] }),
      send: async (_method: string, path: string) => ({ request: { input: { message: path.includes("run-a") ? "alpha one" : "bravo two" } } })
    };
    session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
    await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="run-a" threadId="thread-one" run={undefined} focus={undefined} />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  const Drawer = checkpointCompareDrawer.Drawer;

  it("labels the picked run by turn, input and local time, in a <time> with the full timestamp", () => {
    const label = control("compare-left-run-label")!;
    expect(label.textContent).toMatch(/^Turn 1 · alpha one · 11:04\sAM/);
    expect(label.textContent).not.toContain("run-a");
    const time = label.querySelector("time")!;
    expect(time.getAttribute("datetime")).toBe(runs[1]!.createdAt);
    expect(time.title).not.toBe("");
    expect(time.title).toContain(String(today.getFullYear()));
    expect(control("compare-right-run-label")?.textContent).toMatch(/^Turn 2 · bravo two · 11:05\sAM/);
    const option = Array.from(control<HTMLSelectElement>("compare-left-run")!.options).find((item) => item.value === "run-a")!;
    expect(option.text).toMatch(/^Turn 1 · alpha one · 11:04\sAM$/);
  });

  it("copies the raw run id from Copy reference", async () => {
    const copy = control<HTMLButtonElement>("compare-left-copy-reference")!;
    expect(copy.textContent).toBe("Copy reference");
    await act(async () => { copy.click(); });
    expect(writeText).toHaveBeenCalledWith("run-a");
    expect(host.textContent).toContain("Reference copied");
  });

  it("writes the checkpoint's time as local words in a <time> element", () => {
    const writer = control("compare-left-writer")!;
    expect(writer.textContent).not.toContain(at);
    expect(writer.querySelector("time")?.getAttribute("datetime")).toBe(at);
  });

  it("folds an expanded value again from Hide", async () => {
    await act(async () => { control<HTMLButtonElement>("compare-value-toggle")!.click(); });
    expect(host.textContent).toContain("y".repeat(100));
    const hide = control<HTMLButtonElement>("compare-value-hide")!;
    expect(hide.textContent).toBe("Hide");
    await act(async () => { hide.click(); });
    expect(control("compare-value-hide")).toBeNull();
    expect(host.querySelectorAll('[data-testid="compare-value-toggle"]')).toHaveLength(2);
  });

  it("stacks the value columns at 390 px", () => {
    expect(control("checkpoint-compare-row")?.querySelector(".checkpoint-compare-values")).not.toBeNull();
    const css = readFileSync(`${process.cwd()}/src/compare/checkpoint-compare.css`, "utf8").replace(/\s+/g, " ");
    const narrow = /@media \(max-width: (\d+)px\) \{([^@]*)\}/.exec(css);
    expect(Number(narrow?.[1])).toBeGreaterThanOrEqual(390);
    expect(narrow?.[2]).toMatch(/\.checkpoint-compare-values[^{]*\{ grid-template-columns: minmax\(0, 1fr\); \}/);
  });
});

describe("the turn's ⋯", () => {
  it("is at least 24 px to hit, with a 44 px hit area", () => {
    const css = readFileSync(`${process.cwd()}/src/story/story.css`, "utf8").replace(/\s+/g, " ");
    const rule = (selector: string) => new RegExp(`(?:^|\\}) ?${selector.replace(/[.:]/g, "\\$&")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    expect(rule(".turn-more")).toMatch(/min-width: 24px/);
    expect(rule(".turn-more")).toMatch(/min-height: 24px/);
    expect(rule(".turn-more::after")).toMatch(/width: 44px/);
    expect(rule(".turn-more::after")).toMatch(/height: 44px/);
  });
});
