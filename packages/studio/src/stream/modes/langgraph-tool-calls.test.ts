// RED: the `messages` and `messages-tuple` frames of a LangGraph model piece that carries tool-call content. The
// served pair must equal the native `(chunk, metadata)` pair; today `langgraphMessage` (frames.ts) forces `content` to
// the redacted text and the stored chunk has no tool-call args, so the parity cases fail until fi-security approves a
// tiering. The split-secret guard goes through the real bridge run mapping and the lane redaction and passes now and
// after a fix. Fixture frames only; no Python process, provider or live Studio.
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
const metadata = { langgraph_node: "draft", langgraph_step: 1, tags: [] };

async function served(frames: readonly [string, JsonObject][], secrets: readonly string[] = []): Promise<JsonObject[]> {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework: "langgraph", state: "native" }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "langgraph-tool-calls-")); roots.push(root);
  const body = sse(frames);
  const client = new BridgeClient({ port: 1, token: "tool-calls-test-only" },
    async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const events: AgentWorkflowStreamEvent[] = [];
  const output = await executeBridgeRun({ entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" },
    bridgeWorkflow(entry), { prompt: "p" }, { onEvent: (event) => { events.push(event); } });
  expect(output.status).toBe("succeeded");
  const redact = createLaneRedaction(secrets.length === 0 ? undefined : new StudioSecretValues([...secrets]));
  return events.map((event) => redact(event) as unknown as JsonObject);
}

const modeFrames = (events: readonly JsonObject[], mode: "messages" | "messages-tuple") =>
  events.flatMap((event, seq) => studioModeFrames("run", seq, event, { modes: [mode], subgraphs: true }));

const NATIVE_CHUNK = { type: "AIMessageChunk", id: "m1",
  content: [{ type: "text", text: "ne", index: 0 }, { type: "thinking", thinking: "T", index: 1 }],
  additional_kwargs: { reasoning_content: "R" },
  tool_call_chunks: [{ type: "tool_call_chunk", id: "c1", name: "lookup", index: 0, args: "{\"q\": \"A" }] };

it("messages-tuple carries the native (chunk, metadata) pair for a tool-calling chunk", async () => {
  const events = await served([["native", { mode: "messages", ns: [], text: "ne", data: [NATIVE_CHUNK, metadata] }], ["final", { output: {} }]]);
  const pairs = modeFrames(events, "messages-tuple").map((frame) => (frame as unknown as { data: unknown }).data);
  // The native chunk, with the ruling's tiering: an unknown block type (thinking) carries its type only.
  const expected = { ...NATIVE_CHUNK, content: [{ type: "text", text: "ne", index: 0 }, { type: "thinking" }] };
  expect(pairs).toContainEqual([expected, expect.objectContaining(metadata)]);
});

it("messages carries the native chunk's tool-call fields", async () => {
  const events = await served([["native", { mode: "messages", ns: [], text: "ne", data: [NATIVE_CHUNK, metadata] }], ["final", { output: {} }]]);
  const text = JSON.stringify(modeFrames(events, "messages"));
  expect(text).toContain("\\\"q\\\": \\\"A");
  expect(text).toContain("reasoning_content");
});

it("GUARD (passes now and after a fix): a manifest secret split across two tool_call_chunks args never reaches a served frame or log", async () => {
  const chunk = (args: string) => ({ type: "AIMessageChunk", id: "m1", tool_call_chunks: [{ type: "tool_call_chunk", id: "c1", name: "lookup", index: 0, args }] });
  const events = await served([
    ["native", { mode: "messages", ns: [], text: "", data: [chunk("{\"q\": \"QF4X-abcd1234"), metadata] }],
    ["native", { mode: "messages", ns: [], text: "", data: [chunk("efgh5678\"}"), metadata] }],
    ["final", { output: {} }]
  ], [SECRET]);
  const text = JSON.stringify(events) + JSON.stringify(modeFrames(events, "messages")) + JSON.stringify(modeFrames(events, "messages-tuple"));
  for (const half of HALVES) expect(text).not.toContain(half);
});

// ---- Rows of fi-security's ruling (r2). Each served assertion is positive (the masked value is present) so it cannot
// pass because a field is dropped. ----
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { StudioStreamRedactor } from "../../http/redaction.js";

const ai = (extra: JsonObject) => ({ type: "AIMessageChunk", id: "m1", ...extra });
const piece = (message: JsonObject, text = ""): [string, JsonObject] => ["native", { mode: "messages", ns: [], text, data: [message, metadata] }];
const servedMessages = (events: readonly JsonObject[]): JsonObject[] =>
  modeFrames(events, "messages-tuple").map((frame) => (frame as unknown as { data: [JsonObject, JsonObject] }).data[0]);
const argText = (events: readonly JsonObject[]) =>
  servedMessages(events).flatMap((message) => (message.tool_call_chunks as JsonObject[] | undefined) ?? []).map((call) => String(call.args ?? "")).join("");
const everyFrame = (events: readonly JsonObject[]) => JSON.stringify(events) + JSON.stringify(modeFrames(events, "messages")) + JSON.stringify(modeFrames(events, "messages-tuple"));
const call = (args: string) => ({ tool_call_chunks: [{ type: "tool_call_chunk", id: "c1", name: "lookup", index: 0, args }] });

it("ROW 1: a secret split across 2 tool_call_chunks args is masked in the served args", async () => {
  const events = await served([piece(ai(call("{\"q\": \"QF4X-abcd1234"))), piece(ai(call("efgh5678\"}"))), ["final", { output: {} }]], [SECRET]);
  const args = argText(events);
  expect(args).toContain("{\"q\": \"");
  expect(args).toContain(REDACTED_PLACEHOLDER);
  for (const half of HALVES) expect(everyFrame(events)).not.toContain(half);
});

it("ROW 1: a secret split across 3 tool_call_chunks args is masked in the served args", async () => {
  const events = await served([piece(ai(call("{\"q\": \"QF4X-"))), piece(ai(call("abcd1234"))), piece(ai(call("efgh5678\"}"))), ["final", { output: {} }]], [SECRET]);
  expect(argText(events)).toContain(REDACTED_PLACEHOLDER);
  for (const half of [...HALVES, "QF4X-"]) expect(everyFrame(events)).not.toContain(half);
});

it("ROW 1: a failed message leaves no held tail, and sends no more args", () => {
  const redact = createLaneRedaction(new StudioSecretValues([SECRET]));
  const event = (modelStream: JsonObject, message: JsonObject) => ({ kind: "workflow.model.stream", nodeId: "agent", runtimeRunId: "langgraph:m1", modelStream,
    metadata: { langgraph: { ns: [], message, metadata } } }) as unknown as AgentWorkflowStreamEvent;
  const out = [
    redact(event({ kind: "model.stream.delta", text: "" }, ai(call("{\"q\": \"QF4X-abcd1234")))),
    redact(event({ kind: "model.stream.failed" }, ai({}))),
    redact(event({ kind: "model.stream.delta", text: "" }, ai(call("efgh5678\"}")))),
    redact(event({ kind: "model.stream.completed" }, ai(call("efgh5678\"}"))))
  ];
  const text = JSON.stringify(out);
  for (const half of HALVES) expect(text).not.toContain(half);
  expect(text).toContain("{\\\"q\\\": \\\"");
});

it("ROW 1: the held buffer is byte-capped; past the cap the tail is hidden, never released", () => {
  const redactor = new (StudioStreamRedactor as unknown as new (secrets: StudioSecretValues, cap: number) => StudioStreamRedactor)(new StudioSecretValues([SECRET]), 4);
  expect(redactor.push("{\"q\": \"QF4X-abcd1234")).toBe("{\"q\": \"");
  expect(redactor.push("efgh5678\"}")).toBe("");
  expect(redactor.flush()).toBe("");
});

it("ROW 2: tool_calls args and invalid_tool_calls args are body-redacted", async () => {
  const events = await served([piece(ai({ tool_calls: [{ name: "lookup", args: { q: SECRET }, id: "c1", type: "tool_call" }],
    invalid_tool_calls: [{ name: "lookup", args: `{"q": "${SECRET}`, id: "c2", error: "bad", type: "invalid_tool_call" }], tool_call_chunks: [] })), ["final", { output: {} }]], [SECRET]);
  const [message] = servedMessages(events);
  expect((message!.tool_calls as JsonObject[])[0]!.args).toEqual({ q: REDACTED_PLACEHOLDER });
  expect(String((message!.invalid_tool_calls as JsonObject[])[0]!.args)).toContain(REDACTED_PLACEHOLDER);
  expect(everyFrame(events)).not.toContain(SECRET);
});

it("ROW 3: a secret split across reasoning_content is masked; an unknown additional_kwargs key shows its name and type only", async () => {
  const events = await served([
    piece(ai({ additional_kwargs: { reasoning_content: "think QF4X-abcd1234", provider_blob: "UNKNOWNVAL-XYZ" }, tool_call_chunks: [] })),
    piece(ai({ additional_kwargs: { reasoning_content: "efgh5678 done" }, tool_call_chunks: [] })), ["final", { output: {} }]], [SECRET]);
  const kwargs = servedMessages(events).map((message) => message.additional_kwargs as JsonObject);
  expect(kwargs.map((item) => String(item.reasoning_content ?? "")).join("")).toContain(REDACTED_PLACEHOLDER);
  expect(kwargs[0]!.provider_blob).toEqual({ redacted: true, type: "string" });
  expect(everyFrame(events)).not.toContain("UNKNOWNVAL-XYZ");
  for (const half of HALVES) expect(everyFrame(events)).not.toContain(half);
});

it("ROW 4: text blocks are masked across pieces, tool_use input is body-redacted, other blocks keep type and id only", async () => {
  const events = await served([
    piece(ai({ content: [{ type: "text", text: "say QF4X-abcd1234", index: 0 }], tool_call_chunks: [] }), "say QF4X-abcd1234"),
    piece(ai({ content: [{ type: "text", text: "efgh5678 ok", index: 0 }, { type: "tool_use", id: "tu1", name: "lookup", input: { q: SECRET }, index: 1 },
      { type: "weird", id: "w1", payload: "WEIRDVAL-123" }], tool_call_chunks: [] }), "efgh5678 ok"), ["final", { output: {} }]], [SECRET]);
  const blocks = servedMessages(events).flatMap((message) => Array.isArray(message.content) ? message.content as JsonObject[] : []);
  expect(blocks.filter((block) => block.type === "text").map((block) => String(block.text)).join("")).toContain(REDACTED_PLACEHOLDER);
  expect(blocks.find((block) => block.type === "tool_use")).toMatchObject({ id: "tu1", name: "lookup", input: { q: REDACTED_PLACEHOLDER } });
  expect(blocks.find((block) => block.type === "weird")).toEqual({ type: "weird", id: "w1" });
  expect(everyFrame(events)).not.toContain("WEIRDVAL-123");
  for (const half of HALVES) expect(everyFrame(events)).not.toContain(half);
});

it("ROW 6: a ToolMessage's artifact and content are masked", async () => {
  const events = await served([piece({ type: "tool", id: "t1", name: "lookup", tool_call_id: "c1", status: "success", artifact: { rows: [SECRET] }, tool_call_chunks: [] }, `found ${SECRET}`),
    ["final", { output: {} }]], [SECRET]);
  const [message] = servedMessages(events);
  expect(message).toMatchObject({ tool_call_id: "c1", name: "lookup", status: "success", artifact: { rows: [REDACTED_PLACEHOLDER] } });
  expect(String(message!.content)).toContain(REDACTED_PLACEHOLDER);
  expect(everyFrame(events)).not.toContain(SECRET);
});

it("ROW 7: logprobs pass numbers and positions; token text is the redacted lane's, and bytes are dropped", async () => {
  const lp = (token: string, logprob: number) => ({ token, logprob, bytes: [81, 70], top_logprobs: [{ token, logprob, bytes: [1] }, { token: "alt", logprob: -2, bytes: [2] }] });
  const events = await served([
    piece(ai({ response_metadata: { model_name: "m", logprobs: { content: [lp("QF4X-abcd1234", -0.1)] } }, tool_call_chunks: [] }), "QF4X-abcd1234"),
    piece(ai({ response_metadata: { model_name: "m", logprobs: { content: [lp("efgh5678", -0.2)] } }, tool_call_chunks: [] }), "efgh5678"), ["final", { output: {} }]], [SECRET]);
  const text = everyFrame(events);
  for (const half of HALVES) expect(text).not.toContain(half);
  expect(text).not.toContain("\"bytes\"");
  const tokens = servedMessages(events).flatMap((message) => ((message.response_metadata as JsonObject | undefined)?.logprobs as JsonObject | undefined)?.content as JsonObject[] ?? []);
  expect(tokens.map((token) => token.logprob)).toEqual([-0.1, -0.2]);
  expect(tokens.map((token) => String(token.token)).join("")).toContain(REDACTED_PLACEHOLDER);
});
