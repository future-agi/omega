// RED: a LangGraph `messages` part's tool-call content as the bridge stores it (events.ts `storedPiece`). Native
// LangGraph carries these fields on the chunk; today the host strips them as a deliberate redaction, so each parity
// case fails until fi-security approves a tiering. The guard case passes now and after a fix. Fixture frames only
// (no Python process, no provider): the Python side is test_langgraph_messages_tool_calls.py.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentWorkflowStreamEvent, JsonObject } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { executeBridgeRun } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { parseDescription } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const sse = (frames: readonly [string, JsonObject][]) => frames.map(([kind, data]) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const METADATA = { langgraph_node: "draft", langgraph_step: 1, tags: [] };

async function stored(chunk: JsonObject): Promise<JsonObject> {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework: "langgraph", state: "native" }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "bridge-native-tool-calls-")); roots.push(root);
  const body = sse([["native", { mode: "messages", ns: [], text: "t", data: [chunk, METADATA] }], ["final", { output: {} }]]);
  const client = new BridgeClient({ port: 1, token: "tool-calls-test-only" },
    async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const events: AgentWorkflowStreamEvent[] = [];
  await executeBridgeRun({ entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" },
    bridgeWorkflow(entry), { prompt: "p" }, { onEvent: (event) => { events.push(event); } });
  const piece = events.find((event) => event.kind === "workflow.model.stream")!;
  return (piece.metadata as { langgraph: { message: JsonObject } }).langgraph.message;
}

const AI = { type: "AIMessageChunk", id: "m1" };

it("keeps tool_call_chunks[].args as the native chunk carries them", async () => {
  const calls = [{ type: "tool_call_chunk", id: "c1", name: "lookup", index: 0, args: "{\"q\": \"A" }];
  expect((await stored({ ...AI, tool_call_chunks: calls })).tool_call_chunks).toEqual(calls);
});

it("keeps tool_calls and invalid_tool_calls", async () => {
  const toolCalls = [{ name: "lookup", args: { q: "A" }, id: "c1", type: "tool_call" }];
  const invalid = [{ name: "lookup", args: "{\"q\":", id: "c2", error: "bad json", type: "invalid_tool_call" }];
  const message = await stored({ ...AI, tool_calls: toolCalls, invalid_tool_calls: invalid, tool_call_chunks: [] });
  expect(message.tool_calls).toEqual(toolCalls);
  expect(message.invalid_tool_calls).toEqual(invalid);
});

it("keeps reasoning kwargs and text blocks; an unknown block carries its type and id only", async () => {
  const content = [{ type: "text", text: "ne", index: 0 }, { type: "thinking", thinking: "T", index: 1 }, { type: "weird", id: "w1", payload: "P" }];
  const message = await stored({ ...AI, content, additional_kwargs: { reasoning_content: "R" }, tool_call_chunks: [] });
  expect(message.additional_kwargs).toEqual({ reasoning_content: "R" });
  expect(message.content).toEqual([{ type: "text", text: "ne", index: 0 }, { type: "thinking" }, { type: "weird", id: "w1" }]);
});

it("ROW 3: an unknown additional_kwargs key is its name and JSON type only", async () => {
  const message = await stored({ ...AI, additional_kwargs: { reasoning_content: "R", blob: "VALUE-1", n: 3, obj: { a: "VALUE-2" }, list: [1], tool_calls: [{ id: "x" }] }, tool_call_chunks: [] });
  expect(message.additional_kwargs).toEqual({ reasoning_content: "R", blob: { redacted: true, type: "string" }, n: { redacted: true, type: "number" },
    obj: { redacted: true, type: "object" }, list: { redacted: true, type: "array" }, tool_calls: [{ id: "x" }] });
  expect(JSON.stringify(message)).not.toContain("VALUE-");
});

it("ROW 5: a ToolMessage status outside LangGraph's enum is dropped", async () => {
  expect(await stored({ type: "tool", id: "t1", name: "lookup", tool_call_id: "c1", status: "bogus", tool_call_chunks: [] })).not.toHaveProperty("status");
  expect(await stored({ type: "tool", id: "t1", name: "lookup", tool_call_id: "c1", status: "error", tool_call_chunks: [] })).toMatchObject({ status: "error", tool_call_id: "c1", name: "lookup" });
});

it("ROW 6: an oversize ToolMessage artifact is replaced by a truncation marker, the rest of the piece kept", async () => {
  const message = await stored({ type: "tool", id: "t1", tool_call_id: "c1", status: "success", artifact: { blob: "x".repeat(20 * 1024) }, tool_call_chunks: [] });
  expect(message).toMatchObject({ tool_call_id: "c1", status: "success", artifact: { truncated: true } });
});

it("ROW 7: logprobs keep values and positions, token strings for the lane to mask, and never bytes", async () => {
  const lp = { content: [{ token: "a", logprob: -0.5, bytes: [97], top_logprobs: [{ token: "a", logprob: -0.5, bytes: [97] }, { token: "b", logprob: -1.5, bytes: [98] }] }] };
  const message = await stored({ ...AI, response_metadata: { model_name: "m", logprobs: lp }, tool_call_chunks: [] });
  expect(message.response_metadata).toEqual({ model_name: "m", logprobs: { content: [{ token: "a", logprob: -0.5,
    top_logprobs: [{ token: "a", logprob: -0.5 }, { token: "b", logprob: -1.5 }] }] } });
});

it("keeps a ToolMessage's tool_call_id, status and artifact", async () => {
  const message = await stored({ type: "tool", id: "t1", name: "lookup", tool_call_id: "c1", status: "success", artifact: { rows: [1] }, tool_call_chunks: [] });
  expect(message).toMatchObject({ tool_call_id: "c1", status: "success", artifact: { rows: [1] } });
});
