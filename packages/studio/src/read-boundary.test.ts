import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow, type WorkflowRunStore } from "@omega/core";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioSseParser, withStudioToken, type StudioSseFrame } from "@omega/studio-protocol";
import { STUDIO_SSE_NUDGE_MS } from "./stream/sse-writer.js";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const handles: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });
const post = (server: StudioServerHandle, route: string, body: unknown) => fetch(server.url + route, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
});

function eventFrames(text: string): StudioSseFrame[] {
  const frames: StudioSseFrame[] = [];
  new StudioSseParser((frame) => { if (frame.id !== undefined) frames.push(frame); }).push(text);
  return frames;
}

describe("linearizable Studio store reads and replay", () => {
  it.each(["run", "events"] as const)("discards a delayed waiting read after a completed continuation (%s)", async (kind) => {
    const base = new InMemoryWorkflowRunStore();
    const captured = deferred(); const release = deferred();
    let delayNextRead = false;
    let reads = 0;
    const store: WorkflowRunStore = {
      save: base.save.bind(base), list: base.list.bind(base), saveIf: base.saveIf.bind(base),
      get: async (id) => {
        reads += 1;
        const record = await base.get(id);
        if (delayNextRead) { delayNextRead = false; captured.resolve(); await release.promise; }
        return record;
      }
    };
    const workflow: AgentWorkflow = { id: "wait", name: "Wait", nodes: [{ id: "reply", kind: "wait", config: { resumeKey: "answer" } }], edges: [] };
    const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow } }); handles.push(server);
    try {
      const parked = await post(server, "/studio/v1/runs", { input: "hello" }).then((r) => r.json());
      const route = `/studio/v1/runs/${parked.id}`;
      delayNextRead = true;
      const staleRequest = fetch(server.url + route + (kind === "events" ? "/stream" : ""));
      await captured.promise;
      // Keep the stale read in flight past the writer's blank-line nudge. The first continuation
      // frame must survive that legal SSE padding, not depend on whether resume takes <20 ms.
      if (kind === "events") await new Promise<void>((resolve) => { setTimeout(resolve, 2 * STUDIO_SSE_NUDGE_MS); });
      const resumed = await post(server, route + "/resume", { checkpointId: parked.checkpoints.at(-1).id, metadata: { workflowResumes: { answer: "fresh" } } });
      expect(resumed.status).toBe(200);
      expect((await resumed.json()).status).toBe("succeeded");
      // Both registry insertion and deletion occurred while get() held the old snapshot.
      release.resolve();
      const observed = await staleRequest;
      expect(observed.status).toBe(200);
      if (kind === "run") expect(await observed.json()).toMatchObject({ status: "succeeded", output: { value: "fresh" } });
      else {
        const events = await observed.text();
        expect(events).toContain('"value":"fresh"');
        expect(events.match(/event: studio.end/g)).toHaveLength(1);
        const ids = [...events.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
        expect(ids).toEqual(ids.map((_, index) => index + 1));
        // The same ids, kinds and data as a full replay afterwards (where the stored part ends differs).
        // Splitting on exactly two newlines drops the first frame after the writer's extra blank line.
        const frames = eventFrames(events);
        expect(frames.map((frame) => frame.id)).toEqual(ids.map(String));
        expect(frames).toEqual(eventFrames(await fetch(server.url + route + "/stream").then((r) => r.text())));
      }
      expect(reads).toBeGreaterThanOrEqual(2);
    } finally { release.resolve(); }
  });

  it.each(["run", "events"] as const)("rejects a delayed waiting read after continuation persistence failure (%s)", async (kind) => {
    const base = new InMemoryWorkflowRunStore();
    const captured = deferred(); const release = deferred();
    let delayNextRead = false;
    const store: WorkflowRunStore = {
      save: base.save.bind(base), list: base.list.bind(base),
      saveIf: (id, build) => base.saveIf(id, (record) => {
        const next = build(record);
        if (next?.metadata?.resumedFromCheckpointId) throw new Error("final save failed");
        return next;
      }),
      get: async (id) => {
        const record = await base.get(id);
        if (delayNextRead) { delayNextRead = false; captured.resolve(); await release.promise; }
        return record;
      }
    };
    const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow: { id: "wait", name: "Wait", nodes: [{ id: "reply", kind: "wait" }], edges: [] } } }); handles.push(server);
    try {
      const parked = await post(server, "/studio/v1/runs", { input: "hello" }).then((r) => r.json());
      const route = `/studio/v1/runs/${parked.id}`;
      delayNextRead = true;
      const staleRequest = fetch(server.url + route + (kind === "events" ? "/stream" : ""));
      await captured.promise;
      expect((await post(server, route + "/resume", { checkpointId: parked.checkpoints.at(-1).id })).status).toBe(503);
      release.resolve();
      const observed = await staleRequest;
      if (kind === "run") {
        expect(observed.status).toBe(500);
        expect(await observed.json()).toMatchObject({ error: { code: "run_failed" } });
      } else {
        // A stream is already open (200) when the continuation fails: it ends with that failure, never with the
        // stale waiting snapshot as the run's end.
        expect(observed.status).toBe(200);
        const events = await observed.text();
        expect(events).toMatch(/event: studio\.error\ndata: \{"kind":"studio\.error"[^\n]*Continuation could not be finalized/);
        expect(events).not.toContain("event: studio.end");
      }
    } finally { release.resolve(); }
  });
});
