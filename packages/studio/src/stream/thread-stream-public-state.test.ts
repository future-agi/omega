// The thread stream serves public checkpoint state: a stored checkpoint whose state holds the scheduling fields `gotoRuns` and `gotoRun`
// reaches the stream without them, in the raw events and in every mode that carries a checkpoint, while the graph's own state keys stay.
// Real server, real SQLite store and a real run; only the stored checkpoint states are seeded with the private keys.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentWorkflow, JsonObject } from "@omega/core";
import { StudioClient, withStudioToken } from "@omega/studio-protocol";
import { startStudioServer, type StudioWorkflowFixture } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const workflow: AgentWorkflow = {
  id: "public-state", name: "Public state", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "review", kind: "approval", config: { approvalId: "release", reason: "Review it" } },
    { id: "final", kind: "output", config: { inputFrom: "input" } }
  ],
  edges: [{ id: "input-review", source: "input", target: "review" }, { id: "review-final", source: "review", target: "final" }]
};
const PRIVATE = /gotoRuns?\b/;

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-thread-public-state-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const fixture: StudioWorkflowFixture = { workflow, runnerOptions: {} };
  const server = await startStudioServer({ fixture, devStore });
  return {
    server, devStore, client: new StudioClient({ baseUrl: server.url, token: server.token }),
    close: async () => { try { await server.close(); } finally { try { devStore.close(); } finally { await rm(dir, { recursive: true, force: true }); } } }
  };
}

/** Writes the private scheduling keys into every checkpoint state a stored event of the run carries. */
function seedPrivateKeys(devStore: StudioDevStore, runId: string): number {
  const mark = (checkpoint: unknown): unknown => {
    const state = (checkpoint as { state?: unknown } | null)?.state;
    return typeof state === "object" && state !== null && !Array.isArray(state)
      ? { ...(checkpoint as JsonObject), state: { ...(state as JsonObject), gotoRuns: ["d"], gotoRun: { arrived: {} } } } : checkpoint;
  };
  const marked = devStore.events.list(runId).map(({ seq, event }) => ({
    seq,
    event: {
      ...event, ...(event.checkpoint === undefined ? {} : { checkpoint: mark(event.checkpoint) }),
      ...(Array.isArray(event.checkpoints) ? { checkpoints: event.checkpoints.map(mark) } : {})
    } as JsonObject
  }));
  devStore.events.completeUnsaved(runId, marked, () => undefined);
  return devStore.events.list(runId).filter((item) => PRIVATE.test(JSON.stringify(item.event))).length;
}

describe("the thread stream serves public checkpoint state", () => {
  it("leaves gotoRuns and gotoRun out of the raw events and the checkpoint carrying modes, and keeps the graph's own state keys", async () => {
    const h = await start();
    try {
      const thread = await h.client.createThread({ entryId: workflow.id });
      const waiting = await h.client.runOnThread(thread.id, { input: "go" });
      expect(waiting.status).toBe("waiting");
      expect(seedPrivateKeys(h.devStore, waiting.id)).toBeGreaterThan(0); // The stored events do hold the private keys.
      const read = async (query: string) => {
        const response = await fetch(`${h.server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/stream?untilIdle=true${query}`, withStudioToken(h.server.token));
        expect(response.status).toBe(200);
        return response.text();
      };
      const raw = await read("");
      expect(raw).toContain('"checkpoint"');
      expect(raw).toContain('"nodes"'); // The graph's own state keys (input, nodes, steps) are served.
      expect(raw).not.toMatch(PRIVATE);
      for (const mode of ["checkpoints", "values", "debug"]) {
        const text = await read(`&streamMode=${mode}`);
        expect(text, mode).toContain(`event: ${mode === "debug" ? "debug" : mode}`);
        expect(text, mode).toContain('"nodes"');
        expect(text, mode).not.toMatch(PRIVATE);
      }
      expect(await read("&streamMode=checkpoints,values,debug,updates,tasks")).not.toMatch(PRIVATE);
    } finally { await h.close(); }
  }, 60_000);
});
