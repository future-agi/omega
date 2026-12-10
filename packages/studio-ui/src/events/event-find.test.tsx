import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioModeFrame } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, type ControlProps } from "../presets/actions.test-helpers.js";
import { EventsDrawer } from "./EventsDrawer.js";
import { MAX_EVENT_ROWS } from "./events-model.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));

type StreamArgs = Parameters<StudioClient["streamRunModes"]>;
let streams: StreamArgs[];
let failures: Array<(error: Error) => void>;
const streamRunModes = vi.fn((...args: StreamArgs): ReturnType<StudioClient["streamRunModes"]> => {
  streams.push(args);
  return { done: new Promise<void>((_resolve, reject) => { failures.push(reject); }), close: () => undefined, lastEventId: () => undefined };
});
let connection: {
  api: Pick<StudioClient, "streamRunModes">;
  epoch: number;
  gate: { kind: "ready" };
  call: ReturnType<typeof vi.fn>;
  report: ReturnType<typeof vi.fn>;
  subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void;
};
let host: ActionHost | undefined;
const frames: readonly StudioModeFrame[] = [
  { mode: "values", runId: "run", seq: 1, ns: [], data: { checkpointId: "first", superstep: 1,
    values: { nested: { note: "HiddenNeedle", shared: "Common" } } } },
  { mode: "updates", runId: "run", seq: 2, ns: ["Outer", "Inner"], data: { worker: { result: "Common" } } },
  { mode: "events", runId: "run", seq: 3, ns: [], data: { kind: "workflow.step.started", nodeId: "worker" } },
  { mode: "messages", runId: "run", seq: 4, ns: [], data: { nodeId: "worker", text: null, model: "m", turn: 0, callId: "c", retracted: true } },
  { mode: "events", runId: "run", seq: 5, ns: [], data: { kind: "workflow.step.finished", nodeId: "worker" } }
];

beforeEach(() => {
  streams = []; failures = []; streamRunModes.mockClear();
  connection = {
    api: { streamRunModes }, epoch: 0, gate: { kind: "ready" }, call: vi.fn(), report: vi.fn(),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

function publish(frame: StudioModeFrame): void {
  streams.at(-1)![2].onFrame({ id: String(frame.seq), event: frame.mode, data: JSON.stringify(frame) });
}
function mount(input: readonly StudioModeFrame[] = frames): void {
  host = new ActionHost(() => createElement(EventsDrawer, {
    runId: "run", close: () => undefined, entryId: "entry", run: undefined, threadId: undefined, focus: undefined
  }));
  click(host, "mode-values"); click(host, "mode-updates"); click(host, "mode-messages");
  for (const frame of input) publish(frame);
  streams.at(-1)![2].onFrame({ id: undefined, event: "studio.replayed", data: "{}" });
  host.render();
}
function find(text: string): void { change(host!, "events-find", text); }
function sequences(): unknown[] {
  return controls(host!.tree, "event-row").map((row) => (row.props.children as ReactElement<ControlProps>[])[0]!.props.children);
}
function expectCount(text: string): void {
  const status = controls(host!.tree, "events-find-count")[0] as ReactElement<ControlProps & { role: string }> | undefined;
  expect(status?.props.role).toBe("status");
  expect([status?.props.children].flat().join("")).toBe(text);
}
function expanded(): boolean | undefined {
  return (controls(host!.tree, "event-payload-toggle")[0] as ReactElement<ControlProps & { "aria-expanded": boolean }> | undefined)?.props["aria-expanded"];
}

describe("finding event rows", () => {
  it.each([
    ["summary", "STEP.STARTED", [3]],
    ["detail", "EARLIER PIECES", [4]],
    ["namespace", "OUTER › INNER", [2]],
    ["retained payload", "hiddenneedle", [1]],
    ["absent text", "not present", []]
  ] as const)("matches %s without case sensitivity and hides other rows", (_field, text, expected) => {
    mount(); find(text);
    expect(sequences()).toEqual(expected);
    expectCount(`${expected.length} of 5 rows`);
  });

  it("labels Find and clears it with Escape without closing the drawer", () => {
    mount(); find("HiddenNeedle");
    const input = controls(host!.tree, "events-find")[0] as ReactElement<ControlProps & {
      "aria-label": string; onKeyDown(event: { key: string; preventDefault(): void; stopPropagation(): void }): void;
    }>;
    expect(input.props["aria-label"]).toBe("Find");
    const preventDefault = vi.fn(), stopPropagation = vi.fn();
    input.props.onKeyDown({ key: "Escape", preventDefault, stopPropagation }); host!.render();
    expect(controls(host!.tree, "events-find")[0]!.props.value).toBe("");
    expectCount("5 of 5 rows");
    expect(sequences()).toEqual([1, 2, 3, 4, 5]);
    expect(preventDefault).toHaveBeenCalledOnce(); expect(stopPropagation).toHaveBeenCalledOnce();
  });

  it("does not prevent or stop Escape when Find is initially empty", () => {
    mount();
    const input = controls(host!.tree, "events-find")[0] as ReactElement<ControlProps & {
      onKeyDown(event: { key: string; preventDefault(): void; stopPropagation(): void }): void;
    }>;
    expect(input.props.value).toBe("");
    const preventDefault = vi.fn(), stopPropagation = vi.fn();
    input.props.onKeyDown({ key: "Escape", preventDefault, stopPropagation }); host!.render();
    expect(controls(host!.tree, "events-find")[0]!.props.value).toBe("");
    expectCount("5 of 5 rows");
    expect(sequences()).toEqual([1, 2, 3, 4, 5]);
    expect.soft(preventDefault).not.toHaveBeenCalled(); expect.soft(stopPropagation).not.toHaveBeenCalled();
  });

  it("consumes Escape to clear Find but does not prevent or stop a second Escape", () => {
    mount(); find("HiddenNeedle");
    const input = controls(host!.tree, "events-find")[0] as ReactElement<ControlProps & {
      onKeyDown(event: { key: string; preventDefault(): void; stopPropagation(): void }): void;
    }>;
    expect(input.props.value).toBe("HiddenNeedle");
    expectCount("1 of 5 rows");
    const firstPreventDefault = vi.fn(), firstStopPropagation = vi.fn();
    input.props.onKeyDown({ key: "Escape", preventDefault: firstPreventDefault, stopPropagation: firstStopPropagation }); host!.render();
    expect(firstPreventDefault).toHaveBeenCalledOnce(); expect(firstStopPropagation).toHaveBeenCalledOnce();
    const clearedInput = controls(host!.tree, "events-find")[0] as typeof input;
    expect(clearedInput.props.value).toBe("");
    expectCount("5 of 5 rows");
    expect(sequences()).toEqual([1, 2, 3, 4, 5]);
    const preventDefault = vi.fn(), stopPropagation = vi.fn();
    clearedInput.props.onKeyDown({ key: "Escape", preventDefault, stopPropagation }); host!.render();
    expect(controls(host!.tree, "events-find")[0]!.props.value).toBe("");
    expectCount("5 of 5 rows");
    expect(sequences()).toEqual([1, 2, 3, 4, 5]);
    expect.soft(preventDefault).not.toHaveBeenCalled(); expect.soft(stopPropagation).not.toHaveBeenCalled();
  });

  it("combines Find with Parent only and leaves streams and client calls unchanged", () => {
    mount(); const reads = streamRunModes.mock.calls.length;
    find("COMMON"); expect(sequences()).toEqual([1, 2]); expectCount("2 of 5 rows");
    change(host!, "events-parent-only", "", true);
    expect(sequences()).toEqual([1]); expectCount("1 of 5 rows");
    find(""); expect(sequences()).toEqual([1, 3, 4, 5]); expectCount("4 of 5 rows");
    expect(streamRunModes).toHaveBeenCalledTimes(reads);
    expect(connection.call).not.toHaveBeenCalled(); expect(connection.report).not.toHaveBeenCalled();
  });

  it("keeps matching payloads collapsed and preserves an expanded matching payload", () => {
    mount(); find("hiddenneedle");
    expect(expanded()).toBe(false); expect(controls(host!.tree, "event-payload")).toHaveLength(0);
    click(host!, "event-payload-toggle"); expect(expanded()).toBe(true);
    find("HIDDEN"); expect(expanded()).toBe(true);
    find(""); expect(expanded()).toBe(true);
    click(host!, "event-payload-toggle"); find("hiddenneedle"); expect(expanded()).toBe(false);
  });

  it("updates the matching count as frames arrive and keeps mode selection working", () => {
    mount(); find("common");
    publish({ mode: "updates", runId: "run", seq: 6, ns: [], data: { worker: { result: "COMMON" } } }); host!.render();
    expectCount("3 of 6 rows"); expect(sequences()).toEqual([1, 2, 6]);
    const reads = streamRunModes.mock.calls.length;
    click(host!, "mode-updates");
    expect(streamRunModes).toHaveBeenCalledTimes(reads + 1);
    expect(streams.at(-1)![1]).toEqual(["events", "values", "messages"]);
    publish(frames[0]!);
    streams.at(-1)![2].onFrame({ id: undefined, event: "studio.replayed", data: "{}" }); host!.render();
    expectCount("1 of 1 rows");
  });

  it("reuses each retained row's search text across typing and arriving frames without serializing payloads", () => {
    const lowercase = vi.spyOn(String.prototype, "toLowerCase");
    mount();
    const serializations = vi.spyOn(JSON, "stringify");
    find("hidden"); find("needle"); find("");
    expect(serializations.mock.calls.filter(([value]) => !Array.isArray(value))).toHaveLength(0);
    publish({ mode: "events", runId: "run", seq: 6, ns: [], data: { kind: "workflow.step.finished", nodeId: "worker" } }); host!.render();
    find("hidden");
    expect(lowercase.mock.contexts.filter((text) => typeof text === "string" && text.includes("HiddenNeedle"))).toHaveLength(1);
  });

  it("keeps expanded payload text cached while typing", () => {
    mount(); find("hidden"); click(host!, "event-payload-toggle");
    const parses = vi.spyOn(JSON, "parse"), serializations = vi.spyOn(JSON, "stringify");
    find("hiddenneedle"); find("HIDDEN"); find("");
    expect(expanded()).toBe(true);
    expect(parses).not.toHaveBeenCalled();
    expect(serializations.mock.calls.filter(([value]) => !Array.isArray(value))).toHaveLength(0);
    expect(controls(host!.tree, "event-payload")[0]!.props.children).toContain("HiddenNeedle");
  });

  it("distinguishes no matches while retaining loading and stream failure messages", async () => {
    mount(); find("absent");
    expectCount("0 of 5 rows");
    expect(controls(host!.tree, "events-no-match")[0]!.props.children).toBe("No events match Find.");
    expect(renderToStaticMarkup(host!.tree as ReactElement)).not.toContain("No events in these modes yet.");
    click(host!, "mode-values");
    expect(renderToStaticMarkup(host!.tree as ReactElement)).toContain("Reading events");
    failures.at(-1)!(new Error("Stream stopped")); await host!.settle();
    expect(controls(host!.tree, "events-stopped")).toHaveLength(1);
    expect(controls(host!.tree, "events-retry")).toHaveLength(1);
  });

  it("searches only retained rows and leaves the row cap unchanged", () => {
    const input: StudioModeFrame[] = Array.from({ length: MAX_EVENT_ROWS + 1 }, (_, index) => ({
      mode: "events", runId: "run", seq: index + 1, ns: [], data: { kind: index === 0 ? "discarded" : "kept" }
    }));
    mount(input); find("discarded"); expectCount(`0 of ${MAX_EVENT_ROWS} rows`);
    find("kept"); expectCount(`${MAX_EVENT_ROWS} of ${MAX_EVENT_ROWS} rows`);
    expect(sequences()).toHaveLength(MAX_EVENT_ROWS); expect(sequences()[0]).toBe(2);
  });
});
