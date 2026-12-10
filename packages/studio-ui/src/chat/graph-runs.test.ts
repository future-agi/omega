// A run started in Graph with an input that is not one message sits in Chat's transcript at its place in thread order, as one
// compact row with a plain summary of what it was started with. These read the pure rules: what an input is, how it is
// summed up in words, and where the row goes among the messages.
import { describe, expect, it } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { chatItems, inputKind, inputSummary, runResult, type GraphRun } from "./graph-runs.js";

const user = (turn: string, text: string) => ({ role: "user", turn, text }) as unknown as StudioChatMessage;
const agent = (turn: string, runId: string) => ({ role: "agent", turn, runId, status: "succeeded", text: "ok", toolCalls: [], error: null }) as unknown as StudioChatMessage;
const graph = (id: string, createdAt: string): GraphRun => ({ id, createdAt, summary: "order_id and priority", result: "Finished with no output" });

describe("inputKind", () => {
  it("tells Chat's own turn, one message, and anything else apart", () => {
    expect(inputKind({ message: "hi", history: [], chat: { turn: "t1", after: null } })).toBe("chat");
    expect(inputKind("Where is order 42?")).toBe("message");
    expect(inputKind({ message: "Hello" })).toBe("message");
    expect(inputKind({ order_id: "A-1", priority: "high" })).toBe("other");
    expect(inputKind({ message: "Hello", extra: 1 })).toBe("other");
    expect(inputKind(undefined)).toBe("other");
    expect(inputKind(7)).toBe("other");
  });
});

describe("inputSummary", () => {
  it("shows an object's fields with their values, short, never ids or JSON", () => {
    expect(inputSummary({ order_id: "A-1003", priority: "high" })).toBe("order_id A-1003 · priority high");
    expect(inputSummary({ a: 1 })).toBe("a 1");
    expect(inputSummary({ a: 1, b: 2, c: 3 })).toBe("a 1 · b 2 · c 3");
    expect(inputSummary({ a: 1, b: 2, c: 3, d: 4, e: 5 })).toBe("a 1 · b 2 · c 3 · 2 more");
  });
  it("cuts a long value, and says what a nested value is rather than printing it", () => {
    expect(inputSummary({ note: "x".repeat(60) })).toBe(`note ${"x".repeat(23)}…`);
    expect(inputSummary({ lines: [1, 2, 3], who: { name: "Ada" }, ok: true })).toBe("lines 3 items · who {…} · ok true");
    expect(inputSummary({ lines: [1] })).toBe("lines 1 item");
  });
  it("says what a list, a number, an empty input or a long text is", () => {
    expect(inputSummary([1, 2, 3])).toBe("a list of 3 items");
    expect(inputSummary([1])).toBe("a list of 1 item");
    expect(inputSummary(42)).toBe("42");
    expect(inputSummary(true)).toBe("true");
    expect(inputSummary({})).toBe("no fields");
    expect(inputSummary(null)).toBe("no input");
    expect(inputSummary(undefined)).toBe("no input");
    expect(inputSummary("x".repeat(100))).toBe(`“${"x".repeat(59)}…”`);
  });
});

describe("chatItems", () => {
  const messages = [user("t1", "one"), agent("t1", "run_1"), user("t2", "two"), agent("t2", "run_2")];
  const times = new Map([["run_1", "2026-11-24T10:00:00Z"], ["run_2", "2026-11-24T10:10:00Z"]]);
  const kinds = (items: ReturnType<typeof chatItems>) => items.map((item) => (item.kind === "graph" ? `graph:${item.run.id}` : `${item.message.role}:${item.index}`));

  it("is the messages alone when no Graph run was made", () => {
    expect(kinds(chatItems(messages, times, []))).toEqual(["user:0", "agent:1", "user:2", "agent:3"]);
  });
  it("puts a run between the turns it was started between", () => {
    expect(kinds(chatItems(messages, times, [graph("g1", "2026-11-24T10:05:00Z")]))).toEqual(["user:0", "agent:1", "graph:g1", "user:2", "agent:3"]);
  });
  it("puts a run made before the first turn first, and after the last at the end", () => {
    expect(kinds(chatItems(messages, times, [graph("g0", "2026-11-24T09:00:00Z"), graph("g9", "2026-11-24T11:00:00Z")])))
      .toEqual(["graph:g0", "user:0", "agent:1", "user:2", "agent:3", "graph:g9"]);
  });
  it("keeps runs of one gap in the order they were made", () => {
    expect(kinds(chatItems(messages, times, [graph("b", "2026-11-24T10:06:00Z"), graph("a", "2026-11-24T10:05:00Z")])))
      .toEqual(["user:0", "agent:1", "graph:a", "graph:b", "user:2", "agent:3"]);
  });
  it("takes a reply that is not timed yet as the latest, so a run made after the earlier turns sits before it", () => {
    const live = [user("t1", "one"), agent("t1", "run_1"), user("t2", "two"), agent("t2", "run_live")];
    expect(kinds(chatItems(live, times, [graph("g", "2026-11-24T10:05:00Z")]))).toEqual(["user:0", "agent:1", "graph:g", "user:2", "agent:3"]);
  });
});

describe("runResult", () => {
  const view = (over: Record<string, unknown>) => ({ status: "succeeded", output: null, steps: [], ...over }) as Parameters<typeof runResult>[0];
  it("shows the output of a finished run: text as text, fields with short values", () => {
    expect(runResult(view({ output: "Order A-1 ships Friday" }))).toBe("Result: “Order A-1 ships Friday”");
    expect(runResult(view({ output: { status: "shipped", eta: "Friday" } }))).toBe("Result: status shipped · eta Friday");
    expect(runResult(view({ output: null }))).toBe("Finished with no output");
  });
  it("says the step a run stopped at, in words, never an id or JSON", () => {
    const steps = [{ nodeId: "lookup_order", status: "succeeded" }, { nodeId: "charge_card", status: "failed", error: "declined" }];
    expect(runResult(view({ status: "failed", steps }))).toBe("Failed at Charge card");
    expect(runResult(view({ status: "waiting", steps: [{ nodeId: "approve_refund", status: "waiting" }] }))).toBe("Waiting for you at Approve refund");
    expect(runResult(view({ status: "paused", steps: [{ nodeId: "lookup", status: "succeeded" }] }))).toBe("Paused after Lookup");
    expect(runResult(view({ status: "cancelled", steps: [] }))).toBe("Stopped before its first step");
  });
  it("says a run still going is still going", () => {
    expect(runResult(view({ status: "running" }))).toBe("Still running");
    expect(runResult(view({ status: "queued" }))).toBe("Waiting for its turn to start");
  });
});
