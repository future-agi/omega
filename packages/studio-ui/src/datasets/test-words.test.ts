import { describe, expect, it } from "vitest";
import type { StudioDatasetSummary, StudioGraphDocument } from "@omega/studio-protocol/client";
import { checkWords } from "../experiments/check-words.js";
import { agentDatasets, firstSetName, keptFromWords, newSetName, openDatasets, testAnswerWords, testInputWords } from "./test-words.js";

const graph = {
  entryId: "support",
  nodes: [
    { id: "lookup", localId: "lookup", label: "Look up order" },
    { id: "reply", localId: "reply", label: "Write the reply" },
    { id: "final", localId: "final", label: null }
  ]
} as unknown as StudioGraphDocument;

/** An agent step's record, as the run keeps it (what the verifier saw on the Tests sheet, S1-r9 #3). */
const RECORD = {
  id: "run_052704f3-0a11-4c1e-9c55-111111111111", agentId: "write-reply", sessionId: "session_1", traceId: "trace_1",
  content: "I have issued a full refund of $89.00 for order A-1001.", toolResults: [], learningItems: 0, memoriesWritten: 0
};

describe("the Tests sheet's words (verdict S1-r9 #3: no ids, no runtime record, the spec's words)", () => {
  it("a test sends the turn's message, and says how many earlier messages come with it", () => {
    expect(testInputWords({ message: "My order A-1001 never arrived" })).toBe("My order A-1001 never arrived");
    expect(testInputWords({ message: "Can you refund it instead?", messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] }))
      .toBe("Can you refund it instead? · with 2 earlier messages");
    expect(testInputWords({ question: "Which lane?" })).toBe("Which lane?");
    expect(testInputWords({ order_id: "A-1001", amount: 129 })).toBe("order_id: A-1001\namount: 129".replace(/\s+/g, " "));
    expect(testInputWords("Where is order A-1001?")).toBe("Where is order A-1001?");
  });

  it("the answer it was kept with is what the agent said, never its record or ids", () => {
    const words = testAnswerWords(RECORD);
    expect(words).toBe("I have issued a full refund of $89.00 for order A-1001.");
    expect(words).not.toMatch(/run_|agentId|sessionId|traceId|learningItems/);
    expect(testAnswerWords(null)).toBe("No answer");
    // Never cut with "…" (calm rule 15): a long answer is whole, on one line the view wraps.
    const long = "word ".repeat(80).trim();
    expect(testAnswerWords(long)).toBe(long);
  });

  it("where it was kept from: the step's name on the map, never a node id or a run id", () => {
    expect(keptFromWords({ runId: "workflow_run_05d99cdf", nodeId: "reply", superstep: 3, entryId: "support" }, graph)).toBe("Kept from Write the reply");
    expect(keptFromWords({ runId: "workflow_run_05d99cdf", nodeId: "final", superstep: 4, entryId: "support" }, graph)).toBe("Kept from Final");
    expect(keptFromWords({ runId: "workflow_run_05d99cdf", nodeId: "reply", superstep: 3, entryId: "other" }, graph)).toBe("Kept from a turn");
    expect(keptFromWords(null, graph)).toBe("Written by hand");
  });

  it("an agent's tests are the ones kept from it and the written ones in a file with its name; another agent's are never offered", () => {
    const set = (name: string, entries: string[] = []): StudioDatasetSummary => ({ name, rows: 1, updatedAt: null, entries });
    const list = [set("support-cases", ["support"]), set("by-hand"), set("research", ["research-team"]), set("support"), set("support--2"), set("support--old"), set("research-team"),
      set("support-tools"), set("a-b")];
    const own = (entryId: string) => agentDatasets(list, entryId).map((item) => item.name);
    expect(own("support")).toEqual(["support-cases", "support", "support--2"]);
    expect(own("research-team")).toEqual(["research", "research-team"]);
    expect(own("support-tools")).toEqual(["support-tools"]);
    // A file with its name in which only another agent's tests are is that one's.
    expect(own("research")).toEqual([]);
    expect(own("a.b")).toEqual(["a-b"]);
    expect(openDatasets(list, ["support", "research-team", "support-tools", "a.b"]).map((item) => item.name)).toEqual(["by-hand", "support--old"]);
    expect(openDatasets(list, []).map((item) => item.name)).toContain("support");
  });

  it("an agent's first set has its name, or the next one that is free", () => {
    const named = (...names: string[]) => names.map((name) => ({ name, rows: 1, updatedAt: null, entries: ["other"] }));
    expect(firstSetName([], "support")).toBe("support");
    expect(firstSetName(named("support"), "support")).toBe("support--2");
    expect(firstSetName(named("support", "support--2"), "support")).toBe("support--3");
    expect(newSetName("a.b")).toBe("a-b");
    const long = "a".repeat(64), next = firstSetName(named(long), long);
    expect(next).toHaveLength(61);
    expect(agentDatasets([{ name: next, rows: 1, updatedAt: null, entries: [] }], long)).toHaveLength(1);
  });

  it("each check says what it asked and how the turn did, in words (never core's 'Workflow status was …')", () => {
    const status = { kind: "workflow.status" as const, passed: false, reason: "Workflow status was failed; expected succeeded." };
    expect(checkWords(status, { kind: "workflow.status", params: { status: "succeeded" } }, graph)).toBe("Did not finish as Done: it failed");
    expect(checkWords({ ...status, passed: true }, undefined, graph)).toBe("Finished as Done");
    expect(checkWords({ kind: "workflow.no_failed_steps", passed: false, reason: "Workflow had 2 failed step(s)." }, undefined, graph)).toBe("2 steps failed");
    expect(checkWords({ kind: "output.contains", passed: true, reason: "Workflow output contained 1/1 expected text fragment(s)." },
      { kind: "output.contains", params: { text: "refund" } }, graph)).toBe("The answer mentions “refund”");
    expect(checkWords({ kind: "workflow.node.completed", passed: true, reason: "Workflow completed 2/2 expected node(s)." },
      { kind: "workflow.node.completed", params: { ids: ["lookup", "reply"] } }, graph)).toBe("Look up order, Write the reply ran");
    for (const said of [checkWords(status, undefined, graph)]) expect(said).not.toMatch(/workflow|node/i);
  });
});
