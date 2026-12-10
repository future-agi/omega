// durability and streamModes from a run's metadata reach the bridge's run AND replay requests (LangGraph entries only);
// a state edit and its recovery take none. Real bridge runner/client/store over a fake transport; the Python side is
// test_langgraph_durability_streams.py and test_langgraph_replay_options.py.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentWorkflowCheckpoint, JsonObject, JsonValue, OmegaWorkflowResumeOptions } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { executeBridgeRun } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { parseDescription } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const FINAL = `event: final\ndata: ${JSON.stringify({ output: { ok: true } })}\n\n`;

function harness(framework: "langgraph" | "pydantic-ai" = "langgraph") {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework, state: "native", interrupts: true, checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1" }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "bridge-run-options-")); roots.push(root);
  const requests: { readonly url: string; readonly body: Record<string, unknown> }[] = [];
  const client = new BridgeClient({ port: 1, token: "run-options-test-only" }, async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return new Response(FINAL, { headers: { "content-type": "text/event-stream" } });
  });
  const context = { entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" };
  return { requests,
    run: (metadata: JsonObject, from?: OmegaWorkflowResumeOptions, input: JsonValue = { prompt: "p" }) => executeBridgeRun(
      context, bridgeWorkflow(entry), input, { metadata, ...(from === undefined ? {} : { sessionId: "t-1" }) }, from) };
}

function mappedFrom(): OmegaWorkflowResumeOptions {
  const checkpoint: AgentWorkflowCheckpoint = {
    id: "omega-cp-1", phase: "after_superstep", superstep: 0, createdAt: new Date(0).toISOString(), completedNodeIds: [],
    scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["draft"],
    state: { input: { prompt: "p" }, bridge: { entryId: "graph", state: "native", sdkCheckpoint: { threadId: "t-1", checkpointNs: "", checkpointId: "sdk-1" } } }
  };
  return { checkpoint, previousSteps: [], previousCheckpoints: [checkpoint], sessionId: "t-1" } as OmegaWorkflowResumeOptions;
}

it("sends metadata.durability and metadata.streamModes on a run, and nothing when the metadata has neither", async () => {
  const h = harness();
  await h.run({ durability: "exit", streamModes: ["debug", "events"] });
  expect(h.requests[0]!.body).toMatchObject({ durability: "exit", streamModes: ["debug", "events"] });
  await h.run({});
  expect(h.requests[1]!.body).not.toHaveProperty("durability");
  expect(h.requests[1]!.body).not.toHaveProperty("streamModes");
});

it("sends them on a checkpoint replay too", async () => {
  const h = harness();
  await h.run({ durability: "async", streamModes: ["tasks"] }, mappedFrom(), null);
  expect(h.requests[0]!.url).toContain("/replay");
  expect(h.requests[0]!.body).toMatchObject({ checkpointId: "sdk-1", durability: "async", streamModes: ["tasks"] });
});

it("sends them on no state edit", async () => {
  const h = harness();
  const command = { __omega_command__: { update: { draft: "edited" }, checkpoint_id: "omega-cp-1" } };
  await h.run({ durability: "exit", streamModes: ["debug"], studioBridgeStateEdit: { checkpointId: "omega-cp-1" } }, mappedFrom(), command);
  expect(h.requests[0]!.body).not.toHaveProperty("durability");
  expect(h.requests[0]!.body).not.toHaveProperty("streamModes");
});

it("refuses a bad value, and refuses either key for an entry that is not LangGraph, before sending anything", async () => {
  const h = harness();
  for (const metadata of [{ durability: "later" }, { streamModes: ["values"] }, { streamModes: ["debug", "debug"] }, { streamModes: "debug" }]) {
    await expect(h.run(metadata)).rejects.toMatchObject({ status: 422 });
  }
  const other = harness("pydantic-ai");
  await expect(other.run({ durability: "exit" })).rejects.toMatchObject({ status: 409 });
  expect(h.requests).toEqual([]);
  expect(other.requests).toEqual([]);
});
