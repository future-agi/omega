import { describe, expect, it } from "vitest";
import { promoteQuerySpecificReplyRanking } from "./memory-reply-query-gate.js";
import { promoteReplyRanking, type MemoryReplyCandidate } from "./memory-reply-promotion.js";

const row = (id: string, content: string) => Object.freeze({ id, content });
const input = Object.freeze([
  row("q", "Ari: Where is the zephyr observatory?"), row("a", "Calendar ready."),
  row("b", "Dinner at seven."), row("r", "Bo: Near the coast."),
  ...["c", "d", "e", "f"].map((id) => row(id, "Train timetable."))
]);
const next = (id: string) => id === "q" ? "r" : undefined;
const query = "zephyr observatory";
const on = { enabled: true, window: 3 };
const ids = (rows: readonly MemoryReplyCandidate[]) => rows.map((entry) => entry.id);
const gate = (rows = input, text = query) => promoteQuerySpecificReplyRanking(rows, next, text, on);
// EVERY named case is RED at base: the imported helper module is missing (not executed locally).
describe("query-specific reply promotion", () => {
  it("activates only on explicit own enabled true", () => {
    for (const policy of [undefined, {}, { enabled: false }, Object.create(on),
      Object.defineProperty({}, "enabled", { get() { throw new Error("getter read"); } })]) {
      const result = promoteQuerySpecificReplyRanking(input, next, query, policy);
      expect(result.ordered).toBe(input); expect(result.promotions.size).toBe(0);
    }
    expect(gate().promotions.get("r")).toEqual({ completes: "q" });
  });
  it("promotes the rare-query reply while preserving rank one and whole-list recall", () => {
    const { ordered, promotions } = gate();
    expect(ids(ordered)).toEqual(["q", "r", "a", "b", "c", "d", "e", "f"]);
    expect([...ids(ordered)].sort()).toEqual([...ids(input)].sort());
    expect(ordered[0]).toBe(input[0]); expect(ordered[1]).toBe(input[3]);
    expect(ordered.every((entry) => input.includes(entry))).toBe(true);
    expect(promotions.size).toBe(1); expect(ids(input)).toEqual(["q", "a", "b", "r", "c", "d", "e", "f"]);
  });
  it("rejects an unrelated anchor even when its reply matches the query", () => {
    const rows = input.map((entry) => entry.id === "q" ? row("q", "Ari: Where is the violet museum?") :
      entry.id === "r" ? row("r", "Bo: The zephyr observatory is near the coast.") : entry);
    expect(promoteReplyRanking(rows, next).promotions.size).toBe(1);
    expect([...ids(gate(rows).ordered)].sort()).toEqual([...ids(rows)].sort());
    expect(gate(rows).ordered).toBe(rows); expect(gate(rows).promotions.size).toBe(0);
  });
  it("preserves query evidence at the protected window boundary", () => {
    const rows = input.map((entry) => entry.id === "b" ? row("b", "The zephyr site opens at seven.") : entry);
    const legacy = promoteReplyRanking(rows, next).ordered;
    expect([...ids(legacy)].sort()).toEqual([...ids(rows)].sort());
    expect(ids(legacy.slice(0, 3))).not.toContain("b");
    expect(gate(rows).ordered).toBe(rows); expect(gate(rows).promotions.size).toBe(0);
    expect(gate().promotions.size).toBe(1); // Same rare-term gate, neutral boundary: exercised control.
  });
  it("does not reshuffle a reply already inside the protected window", () => {
    const result = promoteQuerySpecificReplyRanking(input, next, query, { enabled: true, window: 4 });
    expect(result.ordered).toBe(input); expect(result.promotions.size).toBe(0);
  });
  it("rejects generic, speaker-only, absent and partial rare-query overlap", () => {
    for (const text of ["where is the", "Ari observatory", "zephyr nebula", "observatory"])
      expect(gate(input, text).ordered).toBe(input);
    const common = input.map((entry) => row(entry.id, `${entry.content} zephyr observatory`));
    expect(gate(common).ordered).toBe(common);
  });
  it("normalizes lexical case and accents without counting repeated terms as extra documents", () => {
    const rows = input.map((entry) => entry.id === "q" ? row("q", `${entry.content} zephyr zephyr`) : entry);
    expect(gate(rows, "ZÉPHYR OBSERVATORY").promotions.size).toBe(1);
  });
  it("requires an ASK and an admitted later successor", () => {
    const statement = input.map((entry) => entry.id === "q" ? row("q", "Ari: The zephyr observatory.") : entry);
    expect(gate(statement).ordered).toBe(statement);
    for (const target of [undefined, "foreign", "q"])
      expect(promoteQuerySpecificReplyRanking(input, () => target, query, on).ordered).toBe(input);
  });
  it("rejects inherited and accessor candidate fields without invoking getters", () => {
    for (const candidate of [Object.create(input[0]), Object.defineProperty({ id: "q" }, "content", {
      get() { throw new Error("content getter read"); }
    })]) {
      const rows = [candidate, ...input.slice(1)];
      expect(gate(rows).ordered).toBe(rows);
    }
  });
  it("rejects duplicate ids and invalid windows without changing the list", () => {
    const duplicate = [...input, input[0]!]; expect(gate(duplicate).ordered).toBe(duplicate);
    for (const window of [0, 1, -1, 2.5, NaN, Infinity])
      expect(promoteQuerySpecificReplyRanking(input, next, query, { enabled: true, window }).ordered).toBe(input);
    expect(gate([]).ordered).toEqual([]);
  });
});
