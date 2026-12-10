import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import { StudioProtocolError, type StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import type { LoggedEvent } from "./node-calls.js";
import { readEarlierAskSends } from "./read-ask-collections.js";

const T0 = Date.UTC(2026, 9, 22, 10, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1_000).toISOString();
const ms = (seconds: number) => T0 + seconds * 1_000;

interface Row { id: string; startedAt: string; workflowId: string; workflow: JsonObject; input: JsonObject }
const row = (id: string, seconds: number, options: { userId?: string; workflowId?: string } = {}): Row => ({
  id, startedAt: at(seconds), workflowId: options.workflowId ?? "w", workflow: { metadata: { studioAdapter: "omega-agent" } },
  input: { sessionId: "shared", userId: options.userId ?? "reader" }
});

const ASK = { status: "open", open: true, code: null, agentId: "travel-desk", agentName: "Travel Desk", runId: null, sent: 1, limit: 2 };

function workflowStarted(workflowRunId: string, seconds = 0): JsonObject {
  return { kind: "workflow.started", timestamp: at(seconds), workflowId: "w", workflowRunId };
}
function toolEvent(kind: "studio.tool.started" | "studio.tool.finished", seconds: number, workflowRunId: string, toolCall: JsonObject): JsonObject {
  return { kind, timestamp: at(seconds), workflowId: "w", workflowRunId, nodeId: "agent", metadata: { toolCall: { source: "model", tag: null, ...toolCall } } };
}
/** An ask_agent send left open under `handle`; its finish keeps the handle on the call (either lane). */
function send(seconds: number, callId: string, handle: string, options: { workflowRunId?: string; durationMs?: number; agentName?: string | null; nodeId?: string } = {}): JsonObject {
  const event = toolEvent("studio.tool.finished", seconds, options.workflowRunId ?? "wf", {
    callId, toolName: "ask_agent", ok: true, askId: handle,
    ask: { ...ASK, agentName: options.agentName === undefined ? ASK.agentName : options.agentName },
    ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs })
  });
  return options.nodeId === undefined ? event : { ...event, nodeId: options.nodeId };
}
function sendStarted(seconds: number, callId: string, options: { workflowRunId?: string; nodeId?: string } = {}): JsonObject {
  const event = toolEvent("studio.tool.started", seconds, options.workflowRunId ?? "wf", { callId, toolName: "ask_agent" });
  return options.nodeId === undefined ? event : { ...event, nodeId: options.nodeId };
}
/** A collect of `handle` in the collecting run: started with the handle in its arguments, finished `done` with it on the call. */
function collect(callId: string, handle: string, options: { workflowRunId?: string; offLane?: boolean } = {}): JsonObject[] {
  const workflowRunId = options.workflowRunId ?? "wf-collecting";
  return [
    toolEvent("studio.tool.started", 20, workflowRunId, { callId, toolName: "ask_agent_result", ...(options.offLane === true ? {} : { arguments: { askId: handle } }) }),
    toolEvent("studio.tool.finished", 22, workflowRunId, {
      callId, toolName: "ask_agent_result", ok: true, askId: handle, ...(options.offLane === true ? {} : { result: { askId: handle, answer: "ok" } }),
      ask: { ...ASK, status: "done", open: false }
    })
  ];
}
const log = (...events: JsonObject[]): LoggedEvent[] => events.map((event, i) => ({ seq: i + 1, event }));
const collectingLog = (...events: JsonObject[]) => log(workflowStarted("wf-collecting", 10), ...events);

const COLLECTING = "collecting";
const view = (threadId: string | null = "thread") => ({ id: COLLECTING, threadId, startedAt: at(10) }) as StudioRunView;

interface Options {
  readonly masks?: { checkRun: (id: string, active: boolean) => Promise<void> };
  readonly policies?: { get: (id: string) => { askPrincipal: string } | undefined };
}
function fixture(rows: readonly Row[], linked: readonly string[], logs: Record<string, LoggedEvent[]> = {}, options: Options = {}) {
  const get = vi.fn(async (id: string) => rows.find((item) => item.id === id));
  const runsOf = vi.fn(() => [...linked]);
  const list = vi.fn(async (id: string) => logs[id] ?? []);
  const state = {
    devStore: {
      runStore: { index: { get }, events: { list } }, threads: { runsOf }, runStoreExternal: false,
      ...(options.policies === undefined ? {} : { policies: options.policies })
    },
    reads: { registry: { active: new Map() } },
    ...(options.masks === undefined ? {} : { masks: options.masks })
  } as unknown as StudioServerState;
  return { state, get, runsOf, list };
}

describe("reading the earlier send of a handle a run collects", () => {
  it("finds the send in the nearest earlier run of the same thread, workflow and session, skipping every other run", async () => {
    const rows = [
      row("sender", 2), row("other-user", 5, { userId: "someone-else" }), row("other-workflow", 6, { workflowId: "w2" }),
      row("other-thread", 7), row("same-start", 10), row(COLLECTING, 10), row("after", 12)
    ];
    const linked = ["sender", "other-user", "other-workflow", "same-start", COLLECTING, "after"];
    const f = fixture(rows, linked, {
      sender: log(workflowStarted("wf", 2), sendStarted(3, "ask-1"), send(4, "ask-1", "handle")),
      "other-user": log(workflowStarted("wf", 5), send(5, "user-ask", "handle")),
      "other-workflow": log(workflowStarted("wf", 6), send(6, "workflow-ask", "handle")),
      "other-thread": log(workflowStarted("wf", 7), send(7, "thread-ask", "handle")),
      "same-start": log(workflowStarted("wf", 10), send(10, "same-start-ask", "handle")),
      after: log(workflowStarted("wf", 12), send(12, "after-ask", "handle"))
    });
    const sends = await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "handle")));
    expect(sends).toEqual(new Map([["handle", { callId: "ask-1", agentName: "Travel Desk", began: ms(3) }]]));
    expect(f.list.mock.calls).toEqual([["sender"]]);
  });

  it("takes the start from the finish less its duration with no started event, and leaves it null with neither", async () => {
    const rows = [row("sender", 2), row(COLLECTING, 10)];
    const f = fixture(rows, ["sender", COLLECTING], {
      sender: log(workflowStarted("wf", 2), send(4, "ask-timed", "timed", { durationMs: 1_500 }), send(5, "ask-untimed", "untimed", { agentName: null }))
    });
    const sends = await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "timed"), ...collect("collect-2", "untimed")));
    expect(sends).toEqual(new Map([
      ["timed", { callId: "ask-timed", agentName: "Travel Desk", began: ms(4) - 1_500 }],
      ["untimed", { callId: "ask-untimed", agentName: "travel-desk", began: null }]
    ]));
  });

  it("passes over a start of the sending call whose time cannot be read", async () => {
    const rows = [row("sender", 2), row(COLLECTING, 10)];
    const unreadable = { ...sendStarted(3, "ask-1"), timestamp: "not a time" };
    const f = fixture(rows, ["sender", COLLECTING], { sender: log(workflowStarted("wf", 2), sendStarted(3, "ask-1"), unreadable, send(4, "ask-1", "handle")) });
    expect(await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "handle"))))
      .toEqual(new Map([["handle", { callId: "ask-1", agentName: "Travel Desk", began: ms(3) }]]));
  });

  it.each([
    ["the run collects nothing", () => collectingLog(send(12, "ask-own", "handle")), view()],
    ["the run sent every handle it collects", () => collectingLog(send(12, "ask-own", "handle", { workflowRunId: "wf-other" }), ...collect("collect-1", "handle")), view()],
    ["the run has no thread", () => collectingLog(...collect("collect-1", "handle")), view(null)],
    ["the run's only collect is in a nested child run", () => collectingLog(...collect("collect-1", "handle", { workflowRunId: "wf-child" })), view()]
  ] as const)("reads no index, thread or event log when %s", async (_, events, run) => {
    const rows = [row("sender", 2), row(COLLECTING, 10)];
    const f = fixture(rows, ["sender", COLLECTING], { sender: log(workflowStarted("wf", 2), send(4, "ask-1", "handle")) });
    expect(await readEarlierAskSends(f.state, run, events())).toBeUndefined();
    expect(f.get).not.toHaveBeenCalled();
    expect(f.runsOf).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
  });

  it("lets the nearest run with a send decide, without reading farther runs once every handle is decided", async () => {
    const rows = [row("farthest", 1), row("far", 2), row("between", 3), row("near", 4), row(COLLECTING, 10)];
    const f = fixture(rows, rows.map(({ id }) => id), {
      farthest: log(workflowStarted("wf", 1), send(1, "ask-farthest", "other")),
      far: log(workflowStarted("wf", 2), send(2, "ask-far", "handle"), send(2, "ask-far-other", "other")),
      between: log(workflowStarted("wf", 3)),
      near: log(workflowStarted("wf", 4), sendStarted(4, "ask-near"), send(5, "ask-near", "handle"))
    });
    const sends = await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "handle"), ...collect("collect-2", "other")));
    expect(sends).toEqual(new Map([
      ["handle", { callId: "ask-near", agentName: "Travel Desk", began: ms(4) }],
      ["other", { callId: "ask-far-other", agentName: "Travel Desk", began: null }]
    ]));
    expect(f.list.mock.calls).toEqual([["near"], ["between"], ["far"]]);
  });

  it.each([
    ["two calls", [send(4, "ask-a", "handle"), send(5, "ask-b", "handle")]],
    ["one call recorded twice", [sendStarted(3, "ask-a"), send(4, "ask-a", "handle"), send(5, "ask-a", "handle")]]
  ] as const)("gives null when the nearest run sent the handle in %s, without reading farther runs", async (_, events) => {
    const rows = [row("far", 1), row("near", 2), row(COLLECTING, 10)];
    const f = fixture(rows, rows.map(({ id }) => id), {
      far: log(workflowStarted("wf", 1), send(1, "ask-far", "handle")),
      near: log(workflowStarted("wf", 2), ...events)
    });
    expect(await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "handle")))).toEqual(new Map([["handle", null]]));
    expect(f.list.mock.calls).toEqual([["near"]]);
  });

  it("skips a run whose storage is unavailable and rejects on any other mask error", async () => {
    const rows = [row("far", 1), row("near", 2), row(COLLECTING, 10)];
    const logs = { far: log(workflowStarted("wf", 1), send(1, "ask-far", "handle")), near: log(workflowStarted("wf", 2), send(2, "ask-near", "handle")) };
    const unavailable = vi.fn(async (id: string) => {
      if (id === "near") throw new StudioProtocolError("storage_unavailable", "the run's storage is not mounted", 409);
    });
    const skipped = fixture(rows, rows.map(({ id }) => id), logs, { masks: { checkRun: unavailable } });
    expect(await readEarlierAskSends(skipped.state, view(), collectingLog(...collect("collect-1", "handle"))))
      .toEqual(new Map([["handle", { callId: "ask-far", agentName: "Travel Desk", began: null }]]));
    expect(unavailable.mock.calls).toEqual([["near", false], ["far", false]]);
    expect(skipped.list.mock.calls).toEqual([["far"]]);

    const broken = fixture(rows, rows.map(({ id }) => id), logs, { masks: { checkRun: async () => { throw new Error("mask read failed"); } } });
    await expect(readEarlierAskSends(broken.state, view(), collectingLog(...collect("collect-1", "handle")))).rejects.toThrow("mask read failed");
    expect(broken.list).not.toHaveBeenCalled();
  });

  it("reads at most 20 earlier logs, nearest first", async () => {
    const peers = Array.from({ length: 25 }, (_, i) => row(`peer-${i}`, i % 9));
    const rows = [...peers, row(COLLECTING, 10)];
    const f = fixture(rows, rows.map(({ id }) => id));
    expect(await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "handle")))).toEqual(new Map());
    expect(f.list.mock.calls).toEqual(peers.slice(5).reverse().map(({ id }) => [id]));
  });

  it("skips a native earlier run recorded for another principal", async () => {
    const native = (id: string, seconds: number) => ({ ...row(id, seconds), workflow: {}, input: { userId: "body" } });
    const rows = [native("own", 1), native("foreign", 2), native(COLLECTING, 10)];
    const f = fixture(rows, rows.map(({ id }) => id), {
      own: log(workflowStarted("wf", 1), send(1, "ask-own", "handle")),
      foreign: log(workflowStarted("wf", 2), send(2, "ask-foreign", "handle"))
    }, { policies: { get: (id: string) => ({ askPrincipal: (id === "foreign" ? "b" : "a").repeat(64) }) } });
    expect(await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "handle"))))
      .toEqual(new Map([["handle", { callId: "ask-own", agentName: "Travel Desk", began: null }]]));
    expect(f.list.mock.calls).toEqual([["own"]]);
  });

  it("finds the handle of an off-lane collect that keeps it on the call only", async () => {
    const rows = [row("sender", 2), row(COLLECTING, 10)];
    const f = fixture(rows, ["sender", COLLECTING], { sender: log(workflowStarted("wf", 2), send(4, "ask-1", "handle", { durationMs: 1_000 })) });
    expect(await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "handle", { offLane: true }))))
      .toEqual(new Map([["handle", { callId: "ask-1", agentName: "Travel Desk", began: ms(3) }]]));
  });

  it("takes only a send made at the top level of its own run's log", async () => {
    const rows = [row("far", 1), row("near", 2), row(COLLECTING, 10)];
    const f = fixture(rows, rows.map(({ id }) => id), {
      far: log(workflowStarted("wf-far", 1), sendStarted(1, "ask-top", { workflowRunId: "wf-far" }), send(2, "ask-top", "handle", { workflowRunId: "wf-far" })),
      near: log(workflowStarted("wf-near", 2), send(3, "ask-nested", "handle", { workflowRunId: "wf-near-child" }))
    });
    expect(await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "handle"))))
      .toEqual(new Map([["handle", { callId: "ask-top", agentName: "Travel Desk", began: ms(1) }]]));
    expect(f.list.mock.calls).toEqual([["near"], ["far"]]);
  });

  it("returns an empty map, not undefined, when no earlier run of the thread is eligible", async () => {
    const rows = [row("other-user", 2, { userId: "someone-else" }), row("other-workflow", 3, { workflowId: "w2" }), row(COLLECTING, 10)];
    const f = fixture(rows, rows.map(({ id }) => id), {
      "other-user": log(workflowStarted("wf", 2), send(2, "ask-user", "handle")),
      "other-workflow": log(workflowStarted("wf", 3), send(3, "ask-workflow", "handle"))
    });
    expect(await readEarlierAskSends(f.state, view(), collectingLog(...collect("collect-1", "handle")))).toEqual(new Map());
    expect(f.list).not.toHaveBeenCalled();
  });
});
