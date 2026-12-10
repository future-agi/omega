import { describe, expect, it } from "vitest";

import { ContextAdmissionGate, admissionKey } from "./context-admission.js";

const prefix = "p".repeat(220);
const distinctCalls = [
  {
    label: "paths sharing more than 200 leading characters",
    first: { path: `${prefix}/A` },
    second: { path: `${prefix}/B` }
  },
  {
    label: "different fields after a long leading field",
    first: { padding: prefix, resource: "A" },
    second: { padding: prefix, resource: "B" }
  },
  {
    label: "objects below the former depth-four cutoff",
    first: { query: { filter: { group: { resource: { path: "A" } } } } },
    second: { query: { filter: { group: { resource: { path: "B" } } } } }
  },
  {
    label: "arrays below the former depth-four cutoff",
    first: { query: { filter: { group: { resources: ["A"] } } } },
    second: { query: { filter: { group: { resources: ["B"] } } } }
  }
];

describe("admissionKey complete argument identity", () => {
  it.each(distinctCalls)("distinguishes $label", ({ first, second }) => {
    expect(admissionKey("read_data", first)).not.toBe(admissionKey("read_data", second));
  });

  it("preserves readable short keys and absent-argument compatibility", () => {
    expect(admissionKey("read_table", { quarter: "Q3" })).toBe('read_table:{"quarter":"Q3"}');
    expect(admissionKey("read_data", undefined)).toBe("read_data:");
    expect(admissionKey("read_data", null)).toBe("read_data:");
  });

  it("normalizes object key order at every depth for long arguments", () => {
    const first = { query: { filter: { group: { resource: { path: prefix, limit: 5 } } } }, offset: 1 };
    const reordered = { offset: 1, query: { filter: { group: { resource: { limit: 5, path: prefix } } } } };
    expect(admissionKey("read_data", first)).toBe(admissionKey("read_data", reordered));
  });

  it("preserves array order as part of argument identity", () => {
    expect(admissionKey("read_data", { paths: ["A", "B"] }))
      .not.toBe(admissionKey("read_data", { paths: ["B", "A"] }));
  });

  it("keeps the argument component bounded for very long strings", () => {
    const key = admissionKey("read_data", { query: "synthetic-query ".repeat(10_000) });
    expect(key.startsWith("read_data:")).toBe(true);
    expect(key.length).toBeLessThanOrEqual("read_data:".length + 200);
  });

  it("treats shared acyclic objects like their duplicated JSON values", () => {
    const shared = { path: "A" };
    expect(admissionKey("read_data", { first: shared, second: shared }))
      .toBe(admissionKey("read_data", { first: { path: "A" }, second: { path: "A" } }));
  });

  it("continues to tolerate cyclic non-JSON arguments", () => {
    const cyclic: Record<string, unknown> = { path: "A" };
    cyclic["self"] = cyclic;
    expect(() => admissionKey("read_data", cyclic)).not.toThrow();
  });
});

describe("default admission promotion uses complete argument identity", () => {
  it.each(distinctCalls)("keeps first reads separate for $label", ({ first, second }) => {
    const gate = new ContextAdmissionGate();
    const firstBody = "A".repeat(10_000);
    const secondBody = "B".repeat(10_000);
    const read = (args: unknown, content: string, turn: number) => gate.admit({
      tool: "read_data",
      key: admissionKey("read_data", args),
      content,
      turn
    });

    const firstRead = read(first, firstBody, 1);
    const unrelatedRead = read(second, secondBody, 2);
    expect([firstRead.mode, unrelatedRead.mode]).toEqual(["pointer", "pointer"]);
    expect(firstRead.content.length).toBeLessThan(firstBody.length);
    expect(unrelatedRead.content.length).toBeLessThan(secondBody.length);
    expect(gate.stats().sketchKeys).toBe(2);

    const firstAgain = read(first, firstBody, 3);
    const secondAgain = read(second, secondBody, 4);
    expect([firstAgain.mode, secondAgain.mode]).toEqual(["promoted-full", "promoted-full"]);
    expect(firstAgain.content).toBe(firstBody);
    expect(secondAgain.content).toBe(secondBody);
  });

  it("still promotes a genuine long-argument re-read with reordered object keys", () => {
    const gate = new ContextAdmissionGate();
    const first = gate.admit({
      tool: "read_data",
      key: admissionKey("read_data", { path: prefix, offset: 5 }),
      content: "A".repeat(10_000),
      turn: 1
    });
    const second = gate.admit({
      tool: "read_data",
      key: admissionKey("read_data", { offset: 5, path: prefix }),
      content: "B".repeat(10_000),
      turn: 2
    });
    expect([first.mode, second.mode]).toEqual(["pointer", "promoted-full"]);
    expect(second.content).toBe("B".repeat(10_000));
  });

  it("does not share promotion between tools with identical arguments", () => {
    const gate = new ContextAdmissionGate();
    const modes = ["read_file", "read_table"].map((tool, index) => gate.admit({
      tool,
      key: admissionKey(tool, { path: prefix }),
      content: "A".repeat(10_000),
      turn: index + 1
    }).mode);
    expect(modes).toEqual(["pointer", "pointer"]);
  });

  it("expanding one long-path read does not promote another long-path read", () => {
    const gate = new ContextAdmissionGate();
    const read = (suffix: string, turn: number) => gate.admit({
      tool: "read_file",
      key: admissionKey("read_file", { path: `${prefix}/${suffix}` }),
      content: suffix.repeat(10_000),
      turn
    });
    const first = read("A", 1);
    expect(first.mode).toBe("pointer");
    expect(gate.expand({ id: first.id!, turn: 2 }))
      .toEqual({ ok: true, content: "A".repeat(10_000), truncated: false });
    expect(read("B", 3).mode).toBe("pointer");
    expect(read("A", 4).mode).toBe("promoted-full");
  });
});
