// omega-bridge/1 as the validator reads it: what describe and each frame must hold, what is ignored, and that a line
// the process wrote is shown as one bounded line with the values it was given hidden.
import { describe, expect, it } from "vitest";
import { eventStream } from "./client.js";
import * as protocol from "./protocol.js";
import {
  BRIDGE_LINE_MAX, BRIDGE_PROTOCOL, BridgeProtocolError, boundedLine, isEntryName, isVariableName, lastBoundedLine, parseDescription, parseFrame
} from "./protocol.js";

const describeBody = (entries: unknown[], extra: Record<string, unknown> = {}) => ({ protocol: BRIDGE_PROTOCOL, agent: { language: "python", version: "3.11.2" }, entries, ...extra });

it("R23D-ROUTES-ENCODED exposes history/replay routes and the history parser through the package", async () => {
  const routes = protocol as unknown as { bridgeHistoryRoute?: (threadId: string) => string; bridgeReplayRoute?: (threadId: string) => string; parseHistory?: unknown };
  expect(routes.bridgeHistoryRoute, "R23D-ROUTES-ENCODED: expose an encoded history route").toBeTypeOf("function");
  expect(routes.bridgeReplayRoute, "R23D-ROUTES-ENCODED: expose an encoded replay route").toBeTypeOf("function");
  for (const threadId of ["plain", "thread /?#雪", "%2F"]) {
    expect(routes.bridgeHistoryRoute!(threadId)).toBe(`/omega-bridge/v1/threads/${encodeURIComponent(threadId)}/history`);
    expect(routes.bridgeReplayRoute!(threadId)).toBe(`/omega-bridge/v1/threads/${encodeURIComponent(threadId)}/replay`);
  }
  const exported = await import("./index.js") as unknown as typeof routes;
  expect(exported.bridgeHistoryRoute).toBe(routes.bridgeHistoryRoute);
  expect(exported.bridgeReplayRoute).toBe(routes.bridgeReplayRoute);
  expect(routes.parseHistory, "R23D-ROUTES-ENCODED: expose the strict history parser").toBeTypeOf("function");
  expect(exported.parseHistory).toBe(routes.parseHistory);
}, 30_000); // Importing the package index cold takes longer than the default 5 s.

describe("describe", () => {
  it("reads a minimal entry with the protocol's defaults and ignores unknown fields", () => {
    const parsed = parseDescription(describeBody([{ id: "agent", future: true }], { later: { x: 1 } }));
    expect(parsed.agent).toEqual({ language: "python", version: "3.11.2" });
    expect(parsed.entries).toEqual([{ id: "agent", label: "agent", framework: null, state: "replay", streams: [], interrupts: false, requiredEnv: [] }]);
  });

  it("keeps what an entry declares, and only the stream kinds it knows", () => {
    const [entry] = parseDescription(describeBody([{
      id: "triage", label: "Triage", framework: "pydantic-ai-slim", inputSchema: { type: "string" }, state: "save",
      streams: ["message", "update", "telepathy"], interrupts: true, requiredEnv: ["ANTHROPIC_API_KEY"]
    }])).entries;
    expect(entry).toMatchObject({ id: "triage", label: "Triage", framework: "pydantic-ai-slim", inputSchema: { type: "string" }, state: "save", interrupts: true });
    expect(entry!.streams).toEqual(["message", "update"]);
    expect(entry!.requiredEnv).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("R17B-PARSER-PRESERVES-CAPABILITY: keeps the exact capability through reconstruction", () => {
    const parsed = parseDescription(describeBody([{ id: "agent", threadCopy: "idle-full-history-v1" }]));
    expect(parsed.entries[0]).toHaveProperty("threadCopy", "idle-full-history-v1");
    expect(parseDescription(parsed)).toEqual(parsed);
  });

  it("R17B-PARSER-EXACT-VALUE: rejects every present value other than the supported literal", () => {
    for (const threadCopy of [undefined, null, true, 1, "", "idle-full-history-v2", [], {}]) {
      expect(() => parseDescription(describeBody([{ id: "agent", threadCopy }]))).toThrow(BridgeProtocolError);
    }
  });

  it("F2-PROTOCOL parses threadFork as its own capability and rejects every other value", () => {
    const parsed = parseDescription(describeBody([{ id: "agent", threadFork: "idle-root-checkpoint-v1" }]));
    expect(parsed.entries[0]).toHaveProperty("threadFork", "idle-root-checkpoint-v1");
    expect(Object.hasOwn(parsed.entries[0]!, "threadCopy")).toBe(false);
    expect(parseDescription(parsed)).toEqual(parsed);
    const both = parseDescription(describeBody([{ id: "agent", threadCopy: "idle-full-history-v1", threadFork: "idle-root-checkpoint-v1" }]));
    expect(both.entries[0]).toMatchObject({ threadCopy: "idle-full-history-v1", threadFork: "idle-root-checkpoint-v1" });
    for (const threadFork of [undefined, null, true, 1, "", "idle-root-checkpoint-v2", "idle-full-history-v1", [], {}]) {
      expect(() => parseDescription(describeBody([{ id: "agent", threadFork }]))).toThrow(BridgeProtocolError);
    }
    const inherited = Object.assign(Object.create({ threadFork: "idle-root-checkpoint-v1" }) as object, { id: "agent" });
    expect(Object.hasOwn(parseDescription(describeBody([inherited])).entries[0]!, "threadFork")).toBe(false);
  });

  it("R17B-PARSER-OWN-FIELD: absence and inherited capability both mean unsupported", () => {
    const inherited = Object.assign(Object.create({ threadCopy: "idle-full-history-v1" }) as object, { id: "agent" });
    for (const value of [{ id: "agent" }, inherited]) {
      const parsed = parseDescription(describeBody([value]));
      expect(Object.hasOwn(parsed.entries[0]!, "threadCopy")).toBe(false);
      expect(parseDescription(parsed)).toEqual(parsed);
    }
  });

  it("R23C-PARSER-OWN-EXACT: preserves only the exact own native replay capability", () => {
    const parsed = parseDescription(describeBody([{ id: "agent", checkpointReplay: "idle-root-sdk-v1" }]));
    expect(parsed.entries[0], "native replay capability must survive reconstruction")
      .toHaveProperty("checkpointReplay", "idle-root-sdk-v1");
    expect(parseDescription(parsed)).toEqual(parsed);
    for (const checkpointReplay of [undefined, null, true, false, 1, "", "idle-root-sdk-v2", "idle-full-history-v1", [], {}]) {
      expect(() => parseDescription(describeBody([{ id: "agent", checkpointReplay }]))).toThrow(BridgeProtocolError);
    }
    for (const inherited of ["idle-root-sdk-v1", "invalid", undefined]) {
      const entry = Object.assign(Object.create({ checkpointReplay: inherited }) as object, { id: "agent" });
      const result = parseDescription(describeBody([entry]));
      expect(Object.hasOwn(result.entries[0]!, "checkpointReplay")).toBe(false);
      expect(parseDescription(result)).toEqual(result);
    }
    expect(Object.hasOwn(parseDescription(describeBody([{ id: "agent" }])).entries[0]!, "checkpointReplay")).toBe(false);
  });

  it("lists an entry the process could not load with its error as one bounded line", () => {
    const long = `ModuleNotFoundError: No module named 'missing_pkg' ${"x".repeat(1000)}\nTraceback (most recent call last):\n  File "agent.py"`;
    const [entry] = parseDescription(describeBody([{ id: "broken", loadError: { code: "missing_dependency", message: long } }])).entries;
    expect(entry!.loadError!.code).toBe("missing_dependency");
    expect(entry!.loadError!.message.startsWith("ModuleNotFoundError: No module named 'missing_pkg'")).toBe(true);
    expect(entry!.loadError!.message).not.toContain("\n");
    expect(entry!.loadError!.message.length).toBe(BRIDGE_LINE_MAX);
    expect(entry!.loadError!.hint).toBeNull();
  });

  it("refuses what is not omega-bridge/1, naming the problem", () => {
    const refusal = (value: unknown): string => {
      try { parseDescription(value); } catch (error) { expect(error).toBeInstanceOf(BridgeProtocolError); return (error as Error).message; }
      throw new Error("expected a refusal");
    };
    expect(refusal([])).toContain("not answer with a JSON object");
    expect(refusal({ protocol: "omega-bridge/2", entries: [] })).toContain("this omega speaks omega-bridge/1");
    expect(refusal(describeBody([{ id: "has space" }]))).toContain("needs an id");
    expect(refusal(describeBody([{ id: "a" }, { id: "a" }]))).toContain("entry a twice");
    expect(refusal(describeBody([{ id: "a", state: "magic" }]))).toContain("native, save or replay");
    expect(refusal(describeBody([{ id: "a", requiredEnv: ["NOT-A-NAME"] }]))).toContain("requiredEnv");
    expect(refusal(describeBody([{ id: "a", loadError: { code: "x" } }]))).toContain("loadError without a message");
    expect(refusal(describeBody(Array.from({ length: 65 }, (_, index) => ({ id: `e${index}` }))))).toContain("at most 64");
  });

  it("never reads a field through Object.prototype", () => {
    const polluted = Object.create({ protocol: BRIDGE_PROTOCOL, entries: [] }) as object;
    expect(() => parseDescription(polluted)).toThrow(BridgeProtocolError);
  });
});

describe("frames", () => {
  it("maps each known kind and ignores an unknown one", () => {
    expect(parseFrame("message", { text: "hi", extra: 1 })).toEqual({ kind: "message", text: "hi" });
    expect(parseFrame("update", { data: { a: 1 } })).toEqual({ kind: "update", node: "agent", data: { a: 1 } });
    expect(parseFrame("update", { node: "plan", data: 2 })).toEqual({ kind: "update", node: "plan", data: 2 });
    expect(parseFrame("custom", { name: "progress", data: { step: 1 } })).toEqual({ kind: "custom", name: "progress", data: { step: 1 } });
    expect(parseFrame("interrupt", { value: { question: "?" } })).toEqual({ kind: "interrupt", value: { question: "?" } });
    expect(parseFrame("final", { output: "done" })).toEqual({ kind: "final", output: "done" });
    expect(parseFrame("final", { output: "done", save: { n: 1 } })).toEqual({ kind: "final", output: "done", save: { n: 1 } });
    expect(parseFrame("error", { message: "boom\nline two", code: "x" })).toEqual({ kind: "error", message: "boom", code: "x" });
    expect(parseFrame("telepathy", { anything: true })).toBeUndefined();
  });

  it("refuses a known kind without its fields", () => {
    expect(() => parseFrame("message", {})).toThrow(BridgeProtocolError);
    expect(() => parseFrame("update", { node: "../x", data: 1 })).toThrow("plain name");
    expect(() => parseFrame("custom", { data: 1 })).toThrow("no name");
    expect(() => parseFrame("error", { code: "x" })).toThrow("no message");
    expect(() => parseFrame("final", "done")).toThrow("not an object");
  });

  it("R23E-FRAME-STRICT: a checkpoint frame is a root SDK checkpoint id and its next nodes, own fields only", () => {
    expect(parseFrame("checkpoint", { checkpointId: "sdk-1", next: ["tools"] })).toEqual({ kind: "checkpoint", checkpointId: "sdk-1", next: ["tools"] });
    expect(parseFrame("checkpoint", { checkpointId: "sdk-2", next: [] })).toEqual({ kind: "checkpoint", checkpointId: "sdk-2", next: [] });
    // Native node names are kept verbatim (any bounded printable text), with no count cap.
    const wide = Array.from({ length: 65 }, (_, index) => `fetch data ${index}`);
    expect(parseFrame("checkpoint", { checkpointId: "sdk-4", next: [...wide, "__start__"] })).toEqual({ kind: "checkpoint", checkpointId: "sdk-4", next: [...wide, "__start__"] });
    const inherited = Object.assign(Object.create({ checkpointId: "sdk-3", next: [] }) as object, {});
    for (const bad of [{}, { checkpointId: "", next: [] }, { checkpointId: 7, next: [] }, { checkpointId: "x", next: "tools" },
      { checkpointId: "x", next: [7] }, { checkpointId: "x".repeat(201), next: [] }, { checkpointId: "x", next: [""] },
      { checkpointId: "x", next: ["a\nb"] }, { checkpointId: "x", next: ["x".repeat(201)] }, { checkpointId: "x", next: [], checkpointNs: "child" },
      { checkpointId: "x", next: [], threadId: "t" }, { checkpointId: "x", next: [], extra: 1 }, inherited]) {
      expect(() => parseFrame("checkpoint", bad), JSON.stringify(bad)).toThrow(BridgeProtocolError);
    }
  });

  it("reads an event stream split anywhere, skipping comments and other fields", async () => {
    const text = ": hello\r\nevent: message\r\ndata: {\"text\":\"a\"}\r\n\r\nid: 7\nevent: final\ndata: {\"output\":\ndata: 1}\n\nevent: message\ndata: {\"text\":\"tail\"}";
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) { for (let at = 0; at < bytes.length; at += 5) controller.enqueue(bytes.slice(at, at + 5)); controller.close(); }
    });
    const seen: { event: string; data: string }[] = [];
    for await (const item of eventStream(body)) seen.push({ ...item });
    expect(seen).toEqual([
      { event: "message", data: "{\"text\":\"a\"}" },
      { event: "final", data: "{\"output\":\n1}" },
      { event: "message", data: "{\"text\":\"tail\"}" }
    ]);
  });
});

describe("lines shown from the process", () => {
  it("is one line: control characters become spaces, values it was given are hidden, long text is cut", () => {
    expect(boundedLine("\n\n  first\tline \u001b[31mred\u001b[0m  \nsecond")).toBe("first line [31mred [0m");
    expect(boundedLine("key sk-test-value-123 leaked", ["sk-test-value-123", "abc"])).toBe("key [hidden] leaked");
    expect(boundedLine("y".repeat(400)).length).toBe(BRIDGE_LINE_MAX);
    expect(boundedLine("y".repeat(400)).endsWith("…")).toBe(true);
    expect(lastBoundedLine("one\ntwo\n\nPermissionError: denied\n\n")).toBe("PermissionError: denied");
    expect(lastBoundedLine("")).toBe("");
  });

  it("names entries and variables as the protocol allows", () => {
    expect(isEntryName("triage")).toBe(true);
    expect(isEntryName("a.b-c_9")).toBe(true);
    expect(isEntryName("-a")).toBe(false);
    expect(isEntryName("..")).toBe(false);
    expect(isEntryName("x".repeat(65))).toBe(false);
    expect(isVariableName("ANTHROPIC_API_KEY")).toBe(true);
    expect(isVariableName("_X1")).toBe(true);
    expect(isVariableName("1X")).toBe(false);
    expect(isVariableName("A-B")).toBe(false);
  });
});
