// Conversations that start with the same words read apart: a long name keeps its start and its tail, names that would still
// read the same get the time each changed and then a short mark of the id, and each carries how long ago it changed.

import { describe, expect, it } from "vitest";
import { cutThreadName, threadLabels, THREAD_LABEL_LIMIT } from "./thread-words.js";

const NOW = Date.parse("2026-11-22T10:00:00.000Z");
const thread = (id: string, name: string, updatedAt: string) => ({ id, name, updatedAt });

describe("thread labels", () => {
  it("keeps a short name as it is and a long one at its start and its tail", () => {
    expect(cutThreadName("Where is my order A-1001?")).toBe("Where is my order A-1001?");
    const long = "Where is my order A-1042 and why has the courier not delivered it to the right address yet";
    const cut = cutThreadName(long);
    expect(cut.length).toBeLessThanOrEqual(THREAD_LABEL_LIMIT);
    expect(cut.startsWith("Where is my order A-1042")).toBe(true);
    expect(cut.endsWith("address yet")).toBe(true);
  });
  it("tells same-prefix conversations apart by their tails", () => {
    const a = "Where is my order A-1001 and when will the parcel arrive at the depot nearest me";
    const b = "Where is my order A-1001 and when will the parcel arrive at the depot in Leeds";
    const labels = threadLabels([thread("thread_a", a, "2026-11-22T09:55:00.000Z"), thread("thread_b", b, "2026-11-22T09:00:00.000Z")], NOW);
    expect(new Set([...labels.values()].map((item) => item.label)).size).toBe(2);
  });
  it("gives two conversations that read the same the time each changed, then a mark of the id", () => {
    const same = [thread("thread_aaaa1111", "Order help", "2026-11-22T09:55:00.000Z"), thread("thread_bbbb2222", "Order help", "2026-11-22T08:10:00.000Z")];
    const labels = threadLabels(same, NOW);
    const [first, second] = [labels.get("thread_aaaa1111")!, labels.get("thread_bbbb2222")!];
    expect(first.label).not.toBe(second.label);
    expect(first.label.startsWith("Order help · ")).toBe(true);
    const twins = threadLabels([thread("thread_aaaa1111", "Order help", "2026-11-22T09:55:00.000Z"), thread("thread_bbbb2222", "Order help", "2026-11-22T09:55:00.000Z")], NOW);
    expect(twins.get("thread_aaaa1111")!.label).not.toBe(twins.get("thread_bbbb2222")!.label);
    expect(twins.get("thread_aaaa1111")!.label).toContain("#1111");
  });
  it("says how long ago each changed, and leaves a lone name unmarked", () => {
    const labels = threadLabels([thread("thread_a", "Only one", "2026-11-22T09:56:00.000Z")], NOW);
    expect(labels.get("thread_a")).toEqual({ label: "Only one", when: "4 min ago" });
  });
  it("never gives two conversations one label, even with the same second and the same end of the id", () => {
    const at = "2026-11-22T09:55:00.000Z";
    const labels = threadLabels([thread("thread_a1-ab12", "hello there", at), thread("thread_b2-ab12", "hello there", at), thread("thread_c3-ab12", "hello there", at)], NOW);
    expect(new Set([...labels.values()].map((item) => item.label)).size).toBe(3);
    const none = threadLabels([thread("thread_a1-ab12", "hello there", "x"), thread("thread_b2-ab12", "hello there", "x")], NOW);
    expect(new Set([...none.values()].map((item) => item.label)).size).toBe(2);
  });
});
