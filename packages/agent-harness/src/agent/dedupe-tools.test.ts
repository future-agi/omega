// Dedup semantics — the exact contract the toolcall fix depends on: repeat calls collapse to one
// real execution and replay the cached result; non-cacheable tools and genuinely different arguments
// always execute for real; the runtime's injected `callId` never defeats matching.

import { describe, expect, it } from "vitest";
import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { dedupeToolCalls } from "./dedupe-tools.js";

function countingTool(name: string, response: JsonValue): { tool: ToolDefinition; calls: JsonObject[] } {
  const calls: JsonObject[] = [];
  const tool: ToolDefinition = {
    name,
    description: "test",
    inputSchema: { type: "object" },
    execute(input: JsonObject): JsonValue {
      calls.push(input);
      return response;
    }
  };
  return { tool, calls };
}

const ctx = {} as ToolExecutionContext;

describe("dedupeToolCalls", () => {
  it("collapses an exact-repeat call to one real execution, replaying the cached result", async () => {
    const { tool, calls } = countingTool("get_weather", { tempC: 20 });
    const [wrapped] = dedupeToolCalls([tool], { cacheableToolNames: new Set(["get_weather"]) });
    const first = await wrapped!.execute({ city: "Paris" }, ctx);
    const second = await wrapped!.execute({ city: "Paris" }, ctx);
    expect(first).toEqual({ tempC: 20 });
    expect(second).toEqual({ tempC: 20 });
    expect(calls).toHaveLength(1); // the underlying tool only ran once
  });

  it("ignores key order when matching (same values, different key order collapse)", async () => {
    const { tool, calls } = countingTool("search_flights", { flightId: "FL-1" });
    const [wrapped] = dedupeToolCalls([tool], { cacheableToolNames: new Set(["search_flights"]) });
    await wrapped!.execute({ origin: "SFO", destination: "JFK" }, ctx);
    await wrapped!.execute({ destination: "JFK", origin: "SFO" }, ctx);
    expect(calls).toHaveLength(1);
  });

  it("strips the runtime-injected callId before comparing, so it never defeats matching", async () => {
    const { tool, calls } = countingTool("get_population", { count: 100 });
    const [wrapped] = dedupeToolCalls([tool], { cacheableToolNames: new Set(["get_population"]) });
    await wrapped!.execute({ city: "Tokyo", callId: "call-1" }, ctx);
    await wrapped!.execute({ city: "Tokyo", callId: "call-2" }, ctx); // different callId, same real args
    expect(calls).toHaveLength(1);
  });

  it("does NOT collapse two calls that differ in the callId the model gave to a connected tool", async () => {
    const { tool, calls } = countingTool("read_call", "text");
    const [wrapped] = dedupeToolCalls([tool], { cacheableToolNames: new Set(["read_call"]) });
    const given = (callId: string) => ({ [Symbol.for("omega.tool.given-call-id")]: callId }) as unknown as ToolExecutionContext;
    await wrapped!.execute({ callId: "call-1" }, given("phone-42"));
    await wrapped!.execute({ callId: "call-2" }, given("phone-43"));
    await wrapped!.execute({ callId: "call-3" }, given("phone-42"));
    expect(calls).toHaveLength(2);
  });

  it("takes a call without a context for one without such a callId", async () => {
    const { tool, calls } = countingTool("read_call", "text");
    const [wrapped] = dedupeToolCalls([tool], { cacheableToolNames: new Set(["read_call"]) });
    const execute = wrapped!.execute as (input: JsonObject) => unknown;
    expect(await execute({ part: "a" })).toBe("text");
    expect(await execute({ part: "a" })).toBe("text");
    expect(calls).toHaveLength(1);
  });

  it("does NOT collapse genuinely different arguments", async () => {
    const { tool, calls } = countingTool("get_weather", { tempC: 20 });
    const [wrapped] = dedupeToolCalls([tool], { cacheableToolNames: new Set(["get_weather"]) });
    await wrapped!.execute({ city: "Paris" }, ctx);
    await wrapped!.execute({ city: "Tokyo" }, ctx);
    expect(calls).toHaveLength(2);
  });

  it("does NOT dedupe a case-variant argument — this is a real, documented limitation", async () => {
    const { tool, calls } = countingTool("get_population", { count: 100 });
    const [wrapped] = dedupeToolCalls([tool], { cacheableToolNames: new Set(["get_population"]) });
    await wrapped!.execute({ city: "Tokyo" }, ctx);
    await wrapped!.execute({ city: "tokyo" }, ctx);
    expect(calls).toHaveLength(2);
  });

  it("leaves a non-cacheable tool executing every time", async () => {
    const { tool, calls } = countingTool("write_file", { ok: true });
    const [wrapped] = dedupeToolCalls([tool], { cacheableToolNames: new Set() });
    await wrapped!.execute({ path: "a.txt" }, ctx);
    await wrapped!.execute({ path: "a.txt" }, ctx);
    expect(calls).toHaveLength(2);
  });

  it("passes through tools untouched when the cacheable set is empty", () => {
    const { tool } = countingTool("noop", null);
    const [wrapped] = dedupeToolCalls([tool], { cacheableToolNames: new Set() });
    expect(wrapped).toBe(tool); // same reference — no wrapping overhead when nothing is cacheable
  });

  it("keeps caches independent per tool name", async () => {
    const a = countingTool("tool_a", "A");
    const b = countingTool("tool_b", "B");
    const [wrappedA, wrappedB] = dedupeToolCalls([a.tool, b.tool], { cacheableToolNames: new Set(["tool_a", "tool_b"]) });
    await wrappedA!.execute({ x: 1 }, ctx);
    await wrappedB!.execute({ x: 1 }, ctx); // same args, different tool — must not share a's cache entry
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
  });
});
