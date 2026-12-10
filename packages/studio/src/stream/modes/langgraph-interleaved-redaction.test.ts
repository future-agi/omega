// A Python LangGraph bridge run whose model messages interleave (parallel nodes or a Send fan-out), through the real
// bridge run mapping (adapter-bridge events.ts, over a fake transport) and the content lane's cross-piece redaction:
// a manifest env value split across two chunks of one message, with another message between them, never reaches a
// served or logged event, or any mode frame, in whole or in part.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentWorkflowStreamEvent, JsonObject } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeWorkflow, executeBridgeRun, parseDescription } from "@omega/studio-adapter-bridge";
import { StudioSecretValues } from "../../http/redaction.js";
import { createLaneRedaction } from "./lane-redaction.js";
import { studioModeFrames } from "./frames.js";

const SECRET = "QF4X-abcd1234efgh5678";
const HALVES = ["QF4X-abcd1234", "abcd1234", "efgh5678"];
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const sse = (frames: readonly [string, JsonObject][]) => frames.map(([kind, data]) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const chunk = (id: string) => ({ type: "AIMessageChunk", id, tool_call_chunks: [] });
const metadata = (node: string) => ({ langgraph_node: node, langgraph_step: 1, tags: [] });

async function served(frames: readonly [string, JsonObject][]): Promise<JsonObject[]> {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework: "langgraph", state: "native" }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "langgraph-interleaved-")); roots.push(root);
  const body = sse(frames);
  const client = new BridgeClient({ port: 1, token: "interleaved-test-only" },
    async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const events: AgentWorkflowStreamEvent[] = [];
  const output = await executeBridgeRun({ entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" },
    bridgeWorkflow(entry), { prompt: "p" }, { onEvent: (event) => { events.push(event); } });
  expect(output.status).toBe("succeeded");
  const redact = createLaneRedaction(new StudioSecretValues([SECRET]));
  return events.map((event) => redact(event) as unknown as JsonObject);
}

it("never releases part of a value split across two chunks of a message while another message interleaves", async () => {
  const out = await served([
    ["native", { mode: "messages", ns: [], text: "first QF4X-abcd1234", data: [chunk("a"), metadata("left")] }],
    ["native", { mode: "messages", ns: [], text: "other words", data: [chunk("b"), metadata("right")] }],
    ["native", { mode: "messages", ns: [], text: "efgh5678 done", data: [chunk("a"), metadata("left")] }],
    ["native", { mode: "values", ns: [], data: { left: "x", right: "y" } }],
    ["final", { output: { left: "x", right: "y" } }]
  ]);
  const frames = out.flatMap((event, seq) => studioModeFrames("run", seq, event,
    { modes: ["messages", "messages-tuple", "values", "updates", "events", "debug"], subgraphs: true }));
  for (const text of [JSON.stringify(out), JSON.stringify(frames)]) {
    for (const half of HALVES) expect(text).not.toContain(half);
  }
  // The message's text, in order across its pieces, is whole and masked; the interleaved one is untouched.
  const textOf = (id: string) => out.filter((event) => event.runtimeRunId === `langgraph:${id}`)
    .map((event) => (event.modelStream as { text?: string }).text ?? "").join("");
  expect(textOf("a")).not.toContain("QF4X");
  expect(textOf("a")).toMatch(/^first .+ done$/);
  expect(textOf("b")).toBe("other words");
  expect(out.filter((event) => (event.modelStream as { kind?: string } | undefined)?.kind === "model.stream.completed")
    .map((event) => event.runtimeRunId)).toEqual(["langgraph:a", "langgraph:b"]);
});
