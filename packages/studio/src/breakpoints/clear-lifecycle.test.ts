import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind } from "@omega/studio-adapter-bridge";
import { StudioClient, studioOpenApiDocument } from "@omega/studio-protocol";
import { setRunBreakpoints } from "@omega/studio-protocol/client";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioLiveBreakpoints } from "./live-breakpoints.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const cleared = { before: [], after: [] };
const ended = { status: 409, code: "invalid_run", details: { status: "succeeded" } };

// Real adapter and routes, injected SSE only. The first run waits on an interrupt. Its resume
// emits an update so Studio publishes the live attempt, then waits for the test to send the final frame.
async function waitingBridge() {
  const root = mkdtempSync(path.join(tmpdir(), "studio-breakpoint-clear-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const headers = { "content-type": "text/event-stream" };
  let finish!: () => void;
  const final = new Promise<void>((resolve) => { finish = resolve; });
  const transport = new BridgeClient({ port: 1, token: "fixture-only" }, async (_url, init) => {
    if (JSON.parse(String(init.body)).resume === null) {
      return new Response('event: interrupt\ndata: {"value":{"question":"Continue?"}}\n\n', { headers });
    }
    const encode = new TextEncoder();
    return new Response(new ReadableStream<Uint8Array>({ async start(stream) {
      stream.enqueue(encode.encode('event: update\ndata: {"node":"last","data":{"event":"graph_update"}}\n\n'));
      await final;
      stream.enqueue(encode.encode('event: final\ndata: {"output":{"done":true}}\n\n'));
      stream.close();
    } }), { headers });
  });
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, client: transport,
    entry: { id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true, requiredEnv: [] },
    threads: new BridgeThreadStore(path.join(root, "bridge"), "graph"), hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: ":memory:" });
  cleanup.push(() => devStore.close());
  const server = await startStudioServer({ devStore, project: { root, name: "clear", source: "manifest", secretValues: [], entries: [
    { id: "graph", kind: "bridge", label: "Graph", framework: "langgraph", state: "native", source: { module: "bridge", export: null }, body }
  ] } });
  cleanup.push(async () => { finish(); await server.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "graph" });
  const input = { note: "start" };
  const run = await client.runOnThread(thread.id, { input });
  expect(run.status).toBe("waiting");
  const resume = () => client.resume(run.id, { checkpointId: run.checkpoints.at(-1)!.id, command: { resume: "yes" } }, { background: true });
  return { client, runId: run.id, resume, finish, stored: () => new StudioLiveBreakpoints(devStore.sqlite).get(run.id) };
}

it("accepts a clear on a waiting or live bridge run, but an ended run refuses both clear and nonempty PUTs", async () => {
  const { client, runId, resume, finish } = await waitingBridge();
  expect(await setRunBreakpoints(client, runId, { after: [] })).toMatchObject({ live: false, breakpoints: cleared });
  expect((await resume()).status).toBe("running");
  expect(await setRunBreakpoints(client, runId, { after: [] })).toMatchObject({ live: true, breakpoints: cleared });
  finish();
  expect((await client.join(runId)).status).toBe("succeeded");
  for (const after of [[], ["agent"]]) await expect(setRunBreakpoints(client, runId, { after })).rejects.toMatchObject(ended);
});

it("a clear racing the bridge run's end records a live clear or returns ended 409 without writing", async () => {
  const { client, runId, resume, finish, stored } = await waitingBridge();
  expect((await resume()).status).toBe("running");
  expect(stored()).toBeUndefined();
  const clearing = Promise.allSettled([setRunBreakpoints(client, runId, { after: [] })]);
  finish();
  const [result] = await clearing;
  expect((await client.join(runId)).status).toBe("succeeded");
  if (result.status === "fulfilled") {
    expect(result.value).toMatchObject({ live: true, breakpoints: cleared });
    expect(stored()).toEqual(cleared);
  } else {
    expect(result.reason).toMatchObject(ended);
    expect(stored()).toBeUndefined();
  }
});

it("the published breakpoint PUT explicitly includes clears in the ended-run 409", () => {
  const paths = studioOpenApiDocument().paths as Record<string, { put: { responses: Record<string, { description: string }> } }>;
  const refusal = paths["/studio/v1/runs/{runId}/breakpoints"]!.put.responses["409"]!.description;
  expect(refusal).toMatch(/ended|finished|terminal/i);
  expect(refusal).toMatch(/clear|empty/i);
});
