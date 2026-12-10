// Context-only contract seams: real parser, bridge runner/client and thread store; no SDK or provider claim.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, JsonValue } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { executeBridgeRun } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { BRIDGE_PROTOCOL, BridgeProtocolError, parseDescription, type BridgeDescribedEntry } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const schema: JsonObject = {
  type: "object", properties: { label: { $ref: "#/$defs/Label" }, optional: { type: "string" }, thread_id: { type: "string" } },
  required: ["label"], additionalProperties: false, $defs: { Label: { type: "string", enum: ["A", "B"] } }
};
const wire = (extra: object = {}) => ({ protocol: BRIDGE_PROTOCOL, agent: { language: "python", version: "3.12.3" },
  entries: [{ id: "graph", framework: "langgraph", state: "native", ...extra }] });
const preset = { id: "context-preset", name: "Context", version: 1, agents: {} };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// Deliberately supplies the advertised extension at an existing structural boundary. Parser proof is separate above.
function harness(extra: object = { contextSchema: schema }) {
  const entry: BridgeDescribedEntry = { ...parseDescription(wire()).entries[0]!, ...extra };
  const root = mkdtempSync(path.join(tmpdir(), "preset-context-")); roots.push(root);
  const requests: Record<string, unknown>[] = [];
  const client = new BridgeClient({ port: 1, token: "context-test-only" }, async (_url, init) => {
    requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response('event: final\ndata: {"output":"ok"}\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const threads = new BridgeThreadStore(root, entry.id);
  return { requests, threads, run: (metadata?: JsonObject) => executeBridgeRun(
    { entry, client, threads, hidden: [], lastLine: () => "" }, bridgeWorkflow(entry), { untouched: true },
    { sessionId: "host-thread", ...(metadata === undefined ? {} : { metadata }) }
  ), entry, client };
}

it("parity16 describe preserves the whole context schema including local definitions", () => {
  expect(parseDescription(wire({ contextSchema: schema })).entries[0]).toHaveProperty("contextSchema", schema);
});
it("parity16 describe rejects malformed present context schemas", () => {
  for (const contextSchema of [null, [], "object", 1, false]) {
    expect(() => parseDescription(wire({ contextSchema }))).toThrow(BridgeProtocolError);
  }
});
it("parity16 describe keeps absent context schema absent", () => {
  expect(parseDescription(wire()).entries[0]).not.toHaveProperty("contextSchema");
});
it("parity16 capable preset forwards only context without bookkeeping or thread replacement", async () => {
  const h = harness(); const context = { label: "A", thread_id: "business-id" };
  await expect(h.run({ studioPreset: preset, context, unrelated: { privateNote: "not-wire" } })).resolves.toMatchObject({ status: "succeeded" });
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]).toMatchObject({ context, input: { untouched: true }, threadId: "host-thread", entryId: "graph" });
  expect(Object.keys(h.requests[0]!).sort()).toEqual([
    // nativeStreams: a LangGraph entry on the content lane also asks for LangGraph's own stream parts (native-streams.test.ts).
    "runId", "entryId", "threadId", "input", "previous", "history", "resume", "traceparent", "contentLane", "nativeStreams", "context"
  ].sort());
  expect(h.threads.read("host-thread")?.revision).toBe(1);
  expect(h.threads.read("business-id")).toBeUndefined();
});
it("parity16 request context is forwarded without requiring a preset", async () => {
  const h = harness(); await h.run({ context: { label: "B" } });
  expect(h.requests[0]).toHaveProperty("context", { label: "B" });
});
it("parity16 explicit empty context is preserved when its schema allows empty", async () => {
  const h = harness({ contextSchema: { type: "object", additionalProperties: false } });
  await h.run({ context: {} }); expect(h.requests[0]).toHaveProperty("context", {});
});
it("parity16 invalid provided context is refused before transport or thread mutation", async () => {
  for (const context of [null, [], {}, { label: 1 }, { label: "C" }, { label: "A", extra: true }] as JsonValue[]) {
    const h = harness();
    await expect(h.run({ context })).rejects.toMatchObject({ status: 422 });
    expect(h.requests).toEqual([]); expect(h.threads.read("host-thread")).toBeUndefined();
  }
});
it("context-passthrough a schema-free LangGraph entry forwards context as given, without schema checks", async () => {
  const h = harness({});
  const context = { label: "anything", nested: { token: "ctx-planted-7f3c9a", list: [1, null, true] } };
  await expect(h.run({ context })).resolves.toSatisfy(() => true); expect(h.requests[0]).toHaveProperty("context", context);
});
it("context-passthrough schema-free context is refused like configurable before transport or thread mutation", async () => {
  const sized = (bytes: number) => ({ value: "x".repeat(bytes - JSON.stringify({ value: "" }).length) });
  const ok = harness({}); await expect(ok.run({ context: sized(65536) })).resolves.toSatisfy(() => true); expect(ok.requests).toHaveLength(1);
  for (const context of [{ thread_id: "x" }, { checkpoint_ns: "x" }, { __internal: 1 }, sized(65537)] as JsonValue[]) {
    const h = harness({});
    await expect(h.run({ context })).rejects.toMatchObject({ status: 422, code: "invalid_context",
      message: "$.metadata.context must be a JSON object of at most 64 KiB with paired Unicode surrogates and without reserved keys" });
    expect(h.requests).toEqual([]); expect(h.threads.read("host-thread")).toBeUndefined();
  }
  for (const context of [null, [], "text"] as JsonValue[]) {
    const h = harness({});
    await expect(h.run({ context })).rejects.toMatchObject({ status: 422, code: "invalid_context" });
    expect(h.requests).toEqual([]);
  }
});
it("recursionLimit reaches the replay body only when given", async () => {
  const h = harness({});
  const replay = { entryId: "graph", runId: "replay", checkpointId: "owned-checkpoint", traceparent: "", contentLane: true };
  for await (const frame of h.client.replay("host-thread", { ...replay, recursionLimit: 9 }, undefined)) {
    expect(frame).toEqual({ kind: "final", output: "ok" });
  }
  expect(h.requests[0]).toEqual({ ...replay, recursionLimit: 9 });
  for await (const frame of h.client.replay("host-thread", replay, undefined)) {
    expect(frame).toEqual({ kind: "final", output: "ok" });
  }
  expect(h.requests[1]).toEqual(replay);
});
it("parity16 other frameworks do not gain LangGraph context support", async () => {
  const h = harness({ framework: "other", contextSchema: schema });
  await expect(h.run({ context: { label: "A" } })).rejects.toMatchObject({ status: 409 });
  expect(h.requests).toEqual([]);
});
it("parity16 unsupported presets and native agent overrides remain refused", async () => {
  const unsupported = harness({ framework: "other" });
  await expect(unsupported.run({ studioPreset: preset })).rejects.toMatchObject({ status: 409 });
  const capable = harness();
  await expect(capable.run({ studioPreset: { ...preset, agents: { agent: { instructions: "not-native" } } }, context: { label: "A" } }))
    .rejects.toMatchObject({ status: 409 });
  expect([...unsupported.requests, ...capable.requests]).toEqual([]);
});
it("G7 configurable reaches run and replay bodies without becoming context or thread controls", async () => {
  const h = harness({});
  const configurable = { user_id: "fixture-user", model: "fixture-model", options: [true, null, { label: "雪" }] };
  await expect(h.run({ configurable, unrelated: "not-wire" })).resolves.toMatchObject({ status: "succeeded" });
  expect(h.requests[0]).toMatchObject({ configurable, threadId: "host-thread", input: { untouched: true } });
  expect(h.requests[0]).not.toHaveProperty("context");
  expect(h.requests[0]).not.toHaveProperty("unrelated");
  const replay = { entryId: "graph", runId: "replay", checkpointId: "owned-checkpoint", traceparent: "", contentLane: true };
  for await (const frame of h.client.replay("host-thread", { ...replay, ...{ configurable } }, undefined)) {
    expect(frame).toEqual({ kind: "final", output: "ok" });
  }
  expect(h.requests[1]).toEqual({ ...replay, configurable });
  for await (const frame of h.client.replay("host-thread", replay, undefined)) {
    expect(frame).toEqual({ kind: "final", output: "ok" });
  }
  expect(h.requests[2]).toEqual(replay);
  await h.run();
  expect(h.requests[3]).not.toHaveProperty("configurable");
});
it("parity16 other frameworks still refuse configurable rather than treating it as context", async () => {
  for (const configurable of [{ agent: { label: "A" } }, { thread_id: "foreign-thread" }] as JsonValue[]) {
    const h = harness({ framework: "other" });
    await expect(h.run({ configurable })).rejects.toMatchObject({ status: 409 });
    expect(h.requests).toEqual([]);
  }
});
it("parity16 settings-free runs retain the old request shape", async () => {
  const h = harness({}); expect((await h.run()).status).toBe("succeeded");
  expect(Object.keys(h.requests[0]!).sort()).toEqual([
    "runId", "entryId", "threadId", "input", "previous", "history", "resume", "traceparent", "contentLane", "nativeStreams"
  ].sort());
});
it("parity16 bridge breakpoints remain refused on context-capable entries", async () => {
  const h = harness();
  await expect(executeBridgeRun({ entry: h.entry, client: h.client, threads: h.threads, hidden: [], lastLine: () => "" },
    bridgeWorkflow(h.entry), "x", { breakpoints: { before: ["agent"] } })).rejects.toMatchObject({ status: 409 });
  expect(h.requests).toEqual([]);
});
it("recursion-forward metadata.recursionLimit reaches the run body only when given", async () => {
  const h = harness({});
  await expect(h.run({ recursionLimit: 7, unrelated: "not-wire" })).resolves.toMatchObject({ status: "succeeded" });
  expect(h.requests[0]).toMatchObject({ recursionLimit: 7, threadId: "host-thread" });
  expect(h.requests[0]).not.toHaveProperty("configurable");
  await h.run();
  expect(h.requests[1]).not.toHaveProperty("recursionLimit");
});
it("recursion-forward invalid limits are refused with 422 and no transport", async () => {
  for (const recursionLimit of [0, -1, 2147483648, 1.5, true, "7", null] as JsonValue[]) {
    const h = harness({});
    await expect(h.run({ recursionLimit })).rejects.toMatchObject({ status: 422, code: "invalid_run" });
    expect(h.requests).toEqual([]); expect(h.threads.read("host-thread")).toBeUndefined();
  }
  const edge = harness({}); await edge.run({ recursionLimit: 2147483647 });
  expect(edge.requests[0]).toHaveProperty("recursionLimit", 2147483647);
});
it("recursion-forward other frameworks refuse the limit with 409 and no transport", async () => {
  const h = harness({ framework: "other" });
  await expect(h.run({ recursionLimit: 7 })).rejects.toMatchObject({ status: 409 });
  expect(h.requests).toEqual([]);
});
it("recursion-forward adds only the one key to a request", async () => {
  const h = harness({}); await h.run({ recursionLimit: 3 });
  expect(Object.keys(h.requests[0]!).sort()).toEqual([
    "runId", "entryId", "threadId", "input", "previous", "history", "resume", "traceparent", "contentLane", "nativeStreams", "recursionLimit"
  ].sort());
});
it("context-passthrough schema-free context refuses the langgraph_auth_ prefix before transport or thread mutation", async () => {
  for (const context of [{ langgraph_auth_user: 1 }, { langgraph_auth_: "x" }, { ok: 1, langgraph_auth_permissions: [] }] as JsonValue[]) {
    const h = harness({});
    await expect(h.run({ context })).rejects.toMatchObject({ status: 422, code: "invalid_context",
      message: "$.metadata.context must be a JSON object of at most 64 KiB with paired Unicode surrogates and without reserved keys" });
    expect(h.requests).toEqual([]); expect(h.threads.read("host-thread")).toBeUndefined();
  }
  const near = harness({});
  await expect(near.run({ context: { langgraph_author: 1, "x_langgraph_auth_user": 2 } })).resolves.toSatisfy(() => true);
  expect(near.requests).toHaveLength(1);
});
