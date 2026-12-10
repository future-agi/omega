import { createElement, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioModeFrame } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, type ControlProps } from "../presets/actions.test-helpers.js";
import { EventsDrawer } from "./EventsDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));

type StreamArgs = Parameters<StudioClient["streamRunModes"]>;
let streams: StreamArgs[];
const streamRunModes = vi.fn((...args: StreamArgs): ReturnType<StudioClient["streamRunModes"]> => {
  streams.push(args);
  return { done: new Promise<void>(() => undefined), close: () => undefined, lastEventId: () => undefined };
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
  { mode: "values", runId: "run", seq: 1, ns: [], data: { checkpointId: "checkpoint", superstep: 2,
    values: { customer: { tags: ["priority", "returning"], enabled: false, count: 0, note: null } } } },
  { mode: "updates", runId: "run", seq: 2, ns: ["child"], data: { support: { result: { text: "Nested answer", items: [1, 2] } } } },
  { mode: "events", runId: "run", seq: 3, ns: [], data: { kind: "workflow.step.started", nodeId: "support" } }
];

beforeEach(() => {
  streams = []; streamRunModes.mockClear();
  const listeners = new Set<() => void>(), identityListeners = new Set<() => void>();
  connection = {
    api: { streamRunModes }, epoch: 0, gate: { kind: "ready" }, call: vi.fn(), report: vi.fn(),
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeIdentity: (listener) => { identityListeners.add(listener); return () => { identityListeners.delete(listener); }; }
  };
});
afterEach(() => { host?.unmount(); host = undefined; });

function mount(): void {
  host = new ActionHost(() => createElement(EventsDrawer, {
    runId: "run", close: () => undefined, entryId: "entry", run: undefined, threadId: undefined, focus: undefined
  }));
  click(host, "mode-values"); click(host, "mode-updates");
  const handlers = streams.at(-1)![2];
  for (const frame of frames) handlers.onFrame({ id: String(frame.seq), event: frame.mode, data: JSON.stringify(frame) });
  handlers.onFrame({ id: undefined, event: "studio.replayed", data: "{}" });
  host.render();
}
function expanded(index: number): boolean | undefined {
  const button = controls(host!.tree, "event-payload-toggle")[index] as ReactElement<ControlProps & { "aria-expanded"?: boolean }> | undefined;
  return button?.props["aria-expanded"];
}
function payload(index = 0) { return controls(host!.tree, "event-payload")[index]?.props.children; }

describe("event payload inspection", () => {
  it("offers collapsed Payload buttons only for values and updates and mounts no JSON content", () => {
    mount();
    const buttons = controls(host!.tree, "event-payload-toggle");
    expect(buttons.map((button) => button.props.children)).toEqual(["Payload", "Payload"]);
    expect([expanded(0), expanded(1)]).toEqual([false, false]);
    expect(controls(host!.tree, "event-payload")).toHaveLength(0);
  });

  it.each([0, 1])("shows the complete nested data of payload row %i only while expanded", (index) => {
    mount();
    click(host!, "event-payload-toggle", index);
    expect(expanded(index)).toBe(true);
    expect(expanded(1 - index)).toBe(false);
    expect(payload()).toBe(JSON.stringify(frames[index]!.data, null, 2));
    click(host!, "event-payload-toggle", index);
    expect(expanded(index)).toBe(false);
    expect(controls(host!.tree, "event-payload")).toHaveLength(0);
  });

  it("keeps parent-only filtering local and hides an expanded nested row", () => {
    mount();
    click(host!, "event-payload-toggle", 1);
    const reads = streamRunModes.mock.calls.length;
    change(host!, "events-parent-only", "", true);
    expect(controls(host!.tree, "event-row")).toHaveLength(2);
    expect(controls(host!.tree, "event-payload-toggle")).toHaveLength(1);
    expect(controls(host!.tree, "event-payload")).toHaveLength(0);
    change(host!, "events-parent-only", "", false);
    expect(controls(host!.tree, "event-row")).toHaveLength(3);
    expect(controls(host!.tree, "event-payload-toggle")).toHaveLength(2);
    expect(streamRunModes).toHaveBeenCalledTimes(reads);
  });

  it("expands and collapses both payloads without a stream or client call", () => {
    mount();
    const reads = streamRunModes.mock.calls.length;
    click(host!, "event-payload-toggle", 0); click(host!, "event-payload-toggle", 1);
    expect(controls(host!.tree, "event-payload")).toHaveLength(2);
    click(host!, "event-payload-toggle", 0); click(host!, "event-payload-toggle", 1);
    expect(streamRunModes).toHaveBeenCalledTimes(reads);
    expect(connection.call).not.toHaveBeenCalled();
    expect(connection.report).not.toHaveBeenCalled();
  });

  it("keeps mode selection working after inspecting a payload", () => {
    mount();
    click(host!, "event-payload-toggle", 1);
    const reads = streamRunModes.mock.calls.length;
    click(host!, "mode-updates");
    expect(streamRunModes).toHaveBeenCalledTimes(reads + 1);
    expect(streams.at(-1)![1]).toEqual(["events", "values"]);
    const handlers = streams.at(-1)![2];
    handlers.onFrame({ id: "1", event: "values", data: JSON.stringify(frames[0]) });
    handlers.onFrame({ id: undefined, event: "studio.replayed", data: "{}" }); host!.render();
    expect(controls(host!.tree, "event-row")).toHaveLength(1);
    expect(controls(host!.tree, "event-payload-toggle")).toHaveLength(1);
    expect(expanded(0)).toBe(false);
  });
});
