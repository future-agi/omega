import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner, agentWorkflowStreamEventToJson, claimWaitingWorkflowRun, InMemoryWorkflowRunStore,
  type AgentWorkflow, type JsonObject
} from "@omega/core";
import { ActiveStudioRun, sendStoredEvents, StudioRunRegistry } from "./active-runs.js";
import { studioRequestForbiddenReason, startStudioServer } from "./server.js";
import { createDeterministicStudioFixture } from "./fixture.js";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";

const event = { kind: "workflow.started", timestamp: "2026-10-12T00:00:00Z", workflowRunId: "run", workflowId: "flow", traceId: "trace" } as const;
class Response extends EventEmitter {
  writableLength = 0;
  writableEnded = false;
  destroyed = false;
  frames: string[] = [];
  writeHead() { return this; }
  flushHeaders() {}
  write(value: string) { this.frames.push(value); this.writableLength += Buffer.byteLength(value); return false; }
  end() { this.writableEnded = true; this.emit("close"); }
  destroy() { this.destroyed = true; this.emit("close"); }
  response() { return this as unknown as ServerResponse; }
}

describe("bounded live subscriptions", () => {
  it("removes disconnected subscribers and preserves replay-to-live event order", () => {
    const active = new ActiveStudioRun(event);
    active.emit(event);
    const res = new Response(); active.subscribe(res.response());
    expect(res.listenerCount("close")).toBe(1);
    active.emit({ ...event, kind: "workflow.step.started", nodeId: "n" });
    expect(res.frames.map((frame) => frame.match(/^id: (\d+)/)?.[1])).toEqual(["1", "2"]);
    res.destroy();
    expect(res.listenerCount("close")).toBe(0);
    expect(res.listenerCount("error")).toBe(0);
    active.emit({ ...event, kind: "workflow.finished" });
    expect(res.frames).toHaveLength(2);
  });

  it("hides only the record-level claim in snapshots; live and stored SSE frames keep user keys verbatim (deterministic, no model)", async () => {
    const echo: AgentWorkflow = { id: "echo", name: "Echo", nodes: [
      { id: "review", kind: "approval", config: { approvalId: "release" } },
      { id: "out", kind: "output", config: { inputFrom: "input" } }
    ], edges: [{ id: "go", source: "review", target: "out" }], outputNodeId: "out" };
    const userInput = { workflowRunClaim: "user-value", keep: 1 };
    const events: JsonObject[] = [];
    const run = await new AgentWorkflowRunner({ onEvent: (item) => { events.push(agentWorkflowStreamEventToJson(item)); } }).run(echo, { input: userInput });
    const store = new InMemoryWorkflowRunStore();
    await store.save({ workflow: echo, input: { input: userInput }, run, streamEvents: events, metadata: { visible: "keep" } });
    const { record } = await claimWaitingWorkflowRun(store, run.id);
    expect(record.metadata?.workflowRunClaim).toBeDefined();
    const before = JSON.stringify(record);
    const live = { ...event, workflowRunId: "execution-2", output: { nested: [{ workflowRunClaim: "user", keep: "public" }] } };
    const active = new ActiveStudioRun(live, record);
    expect(active.snapshot.metadata).toEqual({ visible: "keep" });
    expect(active.snapshot.checkpoints).toEqual(record.run.checkpoints);
    expect(JSON.stringify(active.snapshot.checkpoints)).toContain("user-value");
    const res = new Response(); active.subscribe(res.response());
    active.emit(live);
    active.finish();
    const data = (frames: string[]) => frames.filter((frame) => frame.startsWith("id: ")).map((frame) => JSON.parse(frame.slice(frame.indexOf("data: ") + 6)));
    expect(data(res.frames)).toEqual([...record.streamEvents, live]);
    expect(active.snapshot.output).toEqual(live.output);
    const stored = new Response(); sendStoredEvents(stored.response(), record.streamEvents);
    expect(data(stored.frames)).toEqual(record.streamEvents);
    expect(JSON.stringify(record)).toBe(before);
  });

  it("invalidates every overlapping read of the changed run, not unrelated or closed reads", () => {
    const registry = new StudioRunRegistry();
    const first = registry.observeRead("run");
    const second = registry.observeRead("run");
    const unrelated = registry.observeRead("other");
    const closed = registry.observeRead("run"); closed.close();
    registry.touch("run");
    expect(first.changed).toBe(true); expect(second.changed).toBe(true);
    expect(unrelated.changed).toBe(false); expect(closed.changed).toBe(false);
    first.close(); first.close(); second.close(); unrelated.close();
    const fresh = registry.observeRead("run");
    expect(fresh.changed).toBe(false);
    fresh.close(); registry.touch("run");
    expect(fresh.changed).toBe(false);
  });

  it("disconnects before buffered bytes or a single event exceed the 1 MB limit", () => {
    const active = new ActiveStudioRun(event);
    const res = new Response(); active.subscribe(res.response());
    for (let i = 0; i < 20; i++) active.emit({ ...event, output: "x".repeat(100_000) });
    expect(res.destroyed).toBe(true);
    expect(res.writableLength).toBeLessThanOrEqual(1_000_000);
    expect(res.listenerCount("close")).toBe(0);
    const huge = new ActiveStudioRun(event); const res2 = new Response(); huge.subscribe(res2.response());
    huge.emit({ ...event, output: "x".repeat(1_000_001) });
    expect(res2.frames).toHaveLength(0); expect(res2.destroyed).toBe(true);
  });
});

it("compares complete origins with normalized IPv6 and effective ports", () => {
  const reason = (host: string, origin: string) => studioRequestForbiddenReason({ bindHost: "::1", host, origin });
  expect(reason("[::1]:8080", "http://[0:0:0:0:0:0:0:1]:8080")).toBeUndefined();
  expect(reason("[::1]", "http://[::1]:80")).toBeUndefined();
  expect(reason("[::1]:8080", "http://[::1]:8081")?.code).toBe("origin_forbidden");
  expect(reason("[::1]:8080", "https://[::1]:8080")?.code).toBe("origin_forbidden");
  expect(reason("[::1]:8080", "http://[::1]:8080/path")?.code).toBe("origin_forbidden");
  expect(reason("[::1]:8080", "[::1]:8080")?.code).toBe("origin_forbidden");
});

it("rejects invalid manifest before binding a server", async () => {
  const fixture = createDeterministicStudioFixture();
  await expect(startStudioServer({ token: TOKEN, store: fixture.store, fixture: { ...fixture.fixture, manifest: { workflowVersion: 123 as unknown as string } } })).rejects.toThrow("workflowVersion must be a string");
  await expect(startStudioServer({ token: TOKEN, store: fixture.store, fixture: { ...fixture.fixture, workflow: { ...fixture.fixture.workflow, nodes: [{ id: "input", kind: "input", label: 123 as unknown as string }] } } })).rejects.toThrow();
});
