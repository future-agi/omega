// K4: on the metadata-only lane a native frame is stored only if it is on the positive content-free allowlist (mode,
// ns, node names, steps, task and message ids and statuses, byte lengths, tool names; text at most 128 bytes). A child
// that sent content anyway leaks none of it: the frame is not stored. Fake transport; the Python side is
// sdks/python/omega_bridge/test_langgraph_content_free.py.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentWorkflowStreamEvent, JsonObject } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { contentFreeFrame, executeBridgeRun } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { parseDescription } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const SENTINEL = "SENTINEL-K4-Q9Z7";
const sse = (frames: readonly [string, JsonObject][]) => frames.map(([kind, data]) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`).join("");

async function stored(frames: readonly [string, JsonObject][], contentLane: boolean): Promise<string> {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [{ id: "graph", framework: "langgraph", state: "native" }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "bridge-content-free-")); roots.push(root);
  const body = sse(frames);
  const client = new BridgeClient({ port: 1, token: "k4-test-only" }, async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const events: AgentWorkflowStreamEvent[] = [];
  await executeBridgeRun({ entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" }, bridgeWorkflow(entry), { prompt: "p" },
    { onEvent: (event) => { events.push(event); }, ...(contentLane ? {} : { studioContentLane: false }) });
  return JSON.stringify(events);
}
const META = { langgraph_node: "draft", langgraph_step: 1 };
const LEAKY: [string, JsonObject][] = [
  ["native", { mode: "values", ns: [], data: { prompt: SENTINEL } }],
  ["native", { mode: "updates", ns: [], data: { draft: { text: SENTINEL } } }],
  ["native", { mode: "custom", ns: [], data: { secret: SENTINEL } }],
  ["native", { mode: "messages", ns: [], text: SENTINEL, data: [{ type: "AIMessageChunk", id: "m1", tool_call_chunks: [{ args: SENTINEL }] }, META] }],
  ["native", { mode: "messages", ns: [], text: "", data: [{ type: "AIMessageChunk", id: "m1", additional_kwargs: { k: SENTINEL } }, META] }],
  ["native", { mode: "debug", ns: [], data: { type: "task", step: 1, timestamp: "t", payload: { id: "i", name: "n", input: SENTINEL } } }],
  ["native", { mode: "debug", ns: [], data: { type: "checkpoint", step: 1, timestamp: "t", payload: { step: 1, next: [], tasks: [], values: SENTINEL } } }],
  ["native", { mode: "values", ns: [SENTINEL.repeat(20)], data: { bytes: 3 } }],
  ["final", { output: {} }]
];

it("K4 SENTINEL: a content-bearing native frame is not stored on the metadata-only lane, in any mode", async () => {
  expect(await stored(LEAKY, false)).not.toContain("SENTINEL-K4");
  // The same frames are content on the content lane: stored whole there.
  expect(await stored(LEAKY.slice(0, 3), true)).toContain("SENTINEL-K4");
});

it("K4: content-free shape frames are stored on the metadata-only lane", async () => {
  const text = await stored([
    ["native", { mode: "values", ns: [], data: { bytes: 12 } }],
    ["native", { mode: "updates", ns: [], data: { nodes: [{ node: "draft", bytes: 4 }] } }],
    ["native", { mode: "custom", ns: ["sub:1"], data: { bytes: 2 } }],
    ["native", { mode: "messages", ns: [], text: "", data: [{ type: "AIMessageChunk", id: "m1", bytes: 5, tool_names: ["lookup"] }, META] }],
    ["native", { mode: "debug", ns: [], data: { type: "task_result", step: 1, timestamp: "t", payload: { id: "i", name: "draft", status: "ok" } } }],
    ["final", { output: {} }]], false);
  for (const kept of ["\"bytes\":12", "\"node\":\"draft\"", "lookup", "task_result", "sub:1"]) expect(text).toContain(kept);
});

it("K4: names over 128 bytes are refused by the allowlist", () => {
  const long = "n".repeat(129);
  expect(contentFreeFrame({ kind: "native", mode: "updates", ns: [], data: { nodes: [{ node: long, bytes: 1 }] } })).toBe(false);
  expect(contentFreeFrame({ kind: "native", mode: "updates", ns: [], data: { nodes: [{ node: "n".repeat(128), bytes: 1 }] } })).toBe(true);
});
