import { createElement, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioModeFrame } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, type ControlProps } from "../presets/actions.test-helpers.js";
import { EventsDrawer } from "./EventsDrawer.js";
import { EventStream } from "./EventStream.js";
import { MAX_EVENT_ROWS } from "./events-model.js";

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
let sequence: number;

beforeEach(() => {
  streams = []; sequence = 0; streamRunModes.mockClear();
  connection = {
    api: { streamRunModes }, epoch: 0, gate: { kind: "ready" }, call: vi.fn(), report: vi.fn(),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

function mount(view: "drawer" | "inline"): void {
  host = new ActionHost(() => view === "drawer" ? createElement(EventsDrawer, {
    runId: "run", close: () => undefined, entryId: "entry", run: undefined, threadId: undefined, focus: undefined
  }) : createElement(EventStream, { runId: "run" }));
  streams.at(-1)![2].onFrame({ id: undefined, event: "studio.replayed", data: "{}" });
  host.render();
}
function publish(count: number): void {
  for (let index = 0; index < count; index++) {
    const seq = ++sequence;
    const frame: StudioModeFrame = {
      mode: "events", runId: "run", seq, ns: seq % 2 === 0 ? [] : ["child"],
      data: { kind: seq % 2 === 0 ? "workflow.step.started" : "workflow.step.finished" }
    };
    streams.at(-1)![2].onFrame({ id: String(seq), event: "events", data: JSON.stringify(frame) });
  }
  host!.render();
}
function notice(): ReactElement<ControlProps> | undefined {
  return controls(host!.tree, "events-dropped")[0] as ReturnType<typeof notice>;
}
function expectNotice(dropped: number): void {
  const line = notice();
  expect(line, "the view explains which earlier events are not shown").toBeDefined();
  expect(line!.props.children).toBe(`Showing the newest ${MAX_EVENT_ROWS.toLocaleString("en-US")} events; ${dropped.toLocaleString("en-US")} earlier ${dropped === 1 ? "event is" : "events are"} not shown.`);
  const region = controls(host!.tree, "events-retention-status")[0];
  expect(region!.props).toMatchObject({ role: "status", "aria-live": "polite" });
}

describe.each(["drawer", "inline"] as const)("event retention in the %s view", (view) => {
  it("omits the retention notice until the display bound is exceeded", () => {
    mount(view);
    expect(notice()).toBeUndefined();
    publish(MAX_EVENT_ROWS);
    expect(controls(host!.tree, "event-row")).toHaveLength(MAX_EVENT_ROWS);
    expect(notice()).toBeUndefined();
  });

  it("prepares a polite region before the first retention message", () => {
    mount(view);
    const region = controls(host!.tree, "events-retention-status")[0];
    expect(region, "the live region exists before its message arrives").toBeDefined();
    expect(region!.props).toMatchObject({ role: "status", "aria-live": "polite", children: false });
    expect(notice()).toBeUndefined();
    publish(MAX_EVENT_ROWS + 1);
    const populated = controls(host!.tree, "events-retention-status")[0];
    expect(populated!.type).toBe(region!.type);
    expect(populated!.props.children).toBeDefined();
    expectNotice(1);
  });

  it("politely states the exact display bound and earlier event count", () => {
    mount(view); publish(MAX_EVENT_ROWS + 345);
    expect(controls(host!.tree, "event-row")).toHaveLength(MAX_EVENT_ROWS);
    expectNotice(345);
  });

  it("changes the count as more frames arrive without reopening the stream", () => {
    mount(view); publish(MAX_EVENT_ROWS);
    expect(notice()).toBeUndefined();
    publish(1); expectNotice(1);
    publish(1_234); expectNotice(1_235);
    expect(controls(host!.tree, "event-row")).toHaveLength(MAX_EVENT_ROWS);
    expect(streamRunModes).toHaveBeenCalledOnce();
  });

  it("keeps the retention wording when Parent only hides nested events", () => {
    mount(view); publish(MAX_EVENT_ROWS + 12);
    if (view === "inline") click(host!, "events-options");
    change(host!, "events-parent-only", "", true);
    expect(controls(host!.tree, "event-row")).toHaveLength(MAX_EVENT_ROWS / 2);
    expectNotice(12);
    change(host!, "events-parent-only", "", false);
    expect(controls(host!.tree, "event-row")).toHaveLength(MAX_EVENT_ROWS);
    expectNotice(12);
    expect(streamRunModes).toHaveBeenCalledOnce();
  });
});

it("keeps the retention wording while Find narrows or hides all rows", () => {
  mount("drawer"); publish(MAX_EVENT_ROWS + 12);
  change(host!, "events-find", "step.started");
  expect(controls(host!.tree, "event-row")).toHaveLength(MAX_EVENT_ROWS / 2);
  expectNotice(12);
  change(host!, "events-find", "absent");
  expect(controls(host!.tree, "event-row")).toHaveLength(0);
  expect(controls(host!.tree, "events-no-match")[0]!.props.children).toBe("No events match Find.");
  expectNotice(12);
  change(host!, "events-find", "");
  expect(controls(host!.tree, "event-row")).toHaveLength(MAX_EVENT_ROWS);
  expectNotice(12);
  expect(streamRunModes).toHaveBeenCalledOnce();
});
