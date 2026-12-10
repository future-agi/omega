// A replay from a checkpoint while a run waits to start on the same thread (grade B S7): it is refused with 409
// thread_busy, as a state-edit fork on that thread is, instead of starting at once ahead of the waiting run. Both
// refusals say which runs hold the thread and that they wait to start (details.busy "waiting"), so the page can say
// "Another run on this chat is waiting to start" without showing ids. In process, real /studio/v1 routes, a file-backed
// dev store and a deterministic function model; the waiting run is a real queued run (afterSeconds), cancelled after.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function echoEntry(): StudioProjectEntry {
  const model = functionModel({ id: "replay-queued-echo-deterministic", respond: async () => "echo" });
  const answer = agent({ id: "answer-agent", name: "Answer", model: model.id, instructions: "Answer.", memory: false });
  const definition = defineWorkflow({
    id: "echo", name: "Echo",
    steps: [inputStep("input"), agentStep("answer", answer), outputStep("final")],
    edges: [workflowEdge("input", "answer"), workflowEdge("answer", "final")]
  });
  const workflow: AgentWorkflow = definition.workflow;
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  return {
    id: "echo", kind: "workflow", label: "echo", source: { module: "./entries/echo.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-replay-queued-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "replay-queued", root: dir, source: "manifest", secretValues: [], entries: [echoEntry()] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), server };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("replay while a run waits to start on the thread", () => {
  it("REPLAY-QUEUED-REFUSED: the replay is refused 409 thread_busy like the state-edit fork, starts nothing, and both say the run waits", async () => {
    const { client, server } = await start();
    const thread = await client.createThread({ entryId: "echo" });
    const parent = await client.runOnThread(thread.id, { input: "Where is order 42?" });
    expect(parent.status).toBe("succeeded");
    const queued = await client.runOnThread(thread.id, { input: "later", afterSeconds: 900 }, { background: true });
    try {
      expect((await client.getRun(queued.id)).status).toBe("queued");
      const checkpoint = parent.checkpoints.find((item) => item.phase === "after_superstep")!;

      // The dry run (the replay preview) and the replay itself say the same refusal.
      const previewed = await refusal(client.previewFork(parent.id, { checkpointId: checkpoint.id }));
      expect([previewed.status, previewed.code]).toEqual([409, "thread_busy"]);
      expect(previewed.details).toMatchObject({ threadId: thread.id, runIds: [queued.id], busy: "waiting" });

      const response = await fetch(`${server.url}/studio/v1/runs/${parent.id}/fork`, {
        method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", prefer: "respond-async" },
        body: JSON.stringify({ checkpointId: checkpoint.id })
      });
      expect(response.status).toBe(409);
      const body = await response.json() as { error: { code: string; details: Record<string, unknown> } };
      expect(body.error.code).toBe("thread_busy");
      expect(body.error.details).toMatchObject({ threadId: thread.id, runIds: [queued.id], busy: "waiting" });

      // The state-edit fork on the same thread: the same rule, the same details.
      const write = await fetch(`${server.url}/studio/v1/threads/${thread.id}/state`, {
        method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({ checkpointId: checkpoint.id, asNode: "answer", values: { content: "edited" } })
      });
      expect(write.status).toBe(409);
      const written = await write.json() as { error: { code: string; details: Record<string, unknown> } };
      expect(written.error.code).toBe("thread_busy");
      expect(written.error.details).toMatchObject({ threadId: thread.id, runIds: [queued.id], busy: "waiting" });

      // Nothing started: the thread holds the parent and the waiting run only, and the waiting run still waits.
      expect((await client.getThread(thread.id)).runCount).toBe(2);
      expect((await client.getRun(queued.id)).status).toBe("queued");
    } finally {
      await client.cancel(queued.id).catch(() => undefined);
    }
  });
});
