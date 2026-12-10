import { describe, expect, it } from "vitest";
import { changeLines } from "./change-words.js";

const draft = { id: "run_2568d752-07f9", agentId: "draft-agent", sessionId: "thread_3d53", traceId: "trace_e196", content: "First note from the draft step.", toolResults: [], memoriesWritten: 0 };

describe("a comparison in words", () => {
  it("says a step ran, by its fields, and shows no internal id", () => {
    const before = { nodes: { input: { question: "Q" } }, steps: [{ nodeId: "input" }], state: { title: "Original title" } };
    const after = { nodes: { input: { question: "Q" }, draft }, steps: [{ nodeId: "input" }, { nodeId: "draft", output: draft }], state: { title: "Original title" } };
    const { lines } = changeLines(before, after, "checkpoint");
    const text = lines.map((line) => line.text).join("\n");
    expect(text).toContain("Step 'Draft' ran: content is \"First note from the draft step.\"");
    expect(text).not.toMatch(/run_2568|trace_e196|thread_3d53|draft-agent|steps\[|nodes\./);
  });

  it("says what changed in a step's output as from and to", () => {
    const { lines } = changeLines({ nodes: { decide: { answer: "no" } } }, { nodes: { decide: { answer: "yes" } } }, "checkpoint");
    expect(lines.map((line) => line.text)).toEqual(["Step 'Decide': answer changed from \"no\" to \"yes\""]);
  });

  it("says a run's step output changed from X to Y", () => {
    const { lines } = changeLines({ Decide: { output: "no" } }, { Decide: { output: "yes" } }, "runs");
    expect(lines.map((line) => line.text)).toEqual(["Step 'Decide': output changed from \"no\" to \"yes\""]);
  });

  it("names state keys plainly, and added or removed ones", () => {
    const { lines } = changeLines({ state: { title: "A", old: 1 } }, { state: { title: "B", fresh: [1, 2] } }, "checkpoint");
    expect(lines.map((line) => line.text)).toEqual(["title changed from \"A\" to \"B\"", "old was removed (it was 1)", "fresh added: [1,2]"]);
  });

  it("hides changes to ids only and says so", () => {
    const result = changeLines({ nodes: { a: { id: "x1", traceId: "t1" } } }, { nodes: { a: { id: "x2", traceId: "t2" } } }, "checkpoint");
    expect(result.lines).toEqual([]);
    expect(result.hidden).toBe(2);
  });

  it("leaves out the engine's own bookkeeping keys", () => {
    const { lines, hidden } = changeLines({ state: { title: "A" }, nodes: { stateBarrier: { contributions: [{ order: 0 }] } } }, { state: { title: "A" }, nodes: { stateBarrier: { contributions: [{ order: 2 }] } } }, "checkpoint");
    expect(lines).toEqual([]);
    expect(hidden).toBe(1);
  });

  it("clips a long value", () => {
    const long = "word ".repeat(60);
    const { lines } = changeLines({ state: { a: "" } }, { state: { a: long } }, "checkpoint");
    expect(lines[0]!.text.length).toBeLessThan(160);
    expect(lines[0]!.text).toContain("…");
  });

  it("keeps a user's own keys named like ids in the words", () => {
    const { lines } = changeLines({ state: { userId: "a1", trace: "x" } }, { state: { userId: "b2", trace: "y" } }, "checkpoint");
    expect(lines.map((line) => line.text)).toEqual(["userId changed from \"a1\" to \"b2\"", "trace changed from \"x\" to \"y\""]);
  });
});
