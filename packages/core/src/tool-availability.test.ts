import { describe, expect, it, vi } from "vitest";
import { presentToolNames, priorToolCallNames, resolveToolAvailability, toolWithdrawalNotice, withdrawnToolResult, type ToolWithdrawalReason } from "./tool-availability.js";
import { ToolRegistry } from "./tools.js";
import type { Message, ModelToolSchema, ToolAvailabilityContext, ToolDefinition } from "./types.js";

const schema = (name: string): ModelToolSchema => ({ name, description: name, inputSchema: {} });
const definition = (name: string, isAvailable?: ToolDefinition["isAvailable"]): ToolDefinition => ({
  ...schema(name), execute: () => null, ...(isAvailable === undefined ? {} : { isAvailable })
});
const at = { runId: "run", agentId: "agent", turn: 2 };

describe("resolveToolAvailability", () => {
  it("awaits each predicate and error callback in schema order with a fresh frozen context", async () => {
    const steps: string[] = [];
    const contexts: ToolAvailabilityContext[] = [];
    const syncError = new Error("sync");
    const asyncError = new Error("async");
    const defs = new Map([
      ["reject", definition("reject", async (context) => { contexts.push(context); steps.push("reject"); throw asyncError; })],
      ["throw", definition("throw", (context) => { contexts.push(context); steps.push("throw"); throw syncError; })],
      ["offer", definition("offer", async (context) => { contexts.push(context); steps.push("offer"); return true; })]
    ]);
    const onPredicateError = vi.fn(async (name: string) => {
      await Promise.resolve();
      steps.push(`${name} reported`);
    });
    const result = await resolveToolAvailability(["reject", "throw", "offer"].map(schema), (name) => defs.get(name), new Set(), {
      ...at, withdrawn: new Map(), onPredicateError
    });

    expect(steps).toEqual(["reject", "reject reported", "throw", "throw reported", "offer"]);
    expect(onPredicateError.mock.calls).toEqual([["reject", asyncError], ["throw", syncError]]);
    expect(contexts).toEqual([at, at, at]);
    expect(contexts.every(Object.isFrozen)).toBe(true);
    expect(new Set(contexts).size).toBe(3);
    expect(result.offered).toEqual([schema("offer")]);
    expect([...result.withheld]).toEqual([["reject", "unavailable"], ["throw", "unavailable"]]);
    expect(result.withdrawn).toEqual([]);
  });

  it("shares availability decisions across duplicate schemas without changing offer order", async () => {
    const returning = vi.fn(() => false).mockReturnValueOnce(true);
    const hidden = vi.fn(() => true).mockReturnValueOnce(false);
    const defs = new Map([["returning", definition("returning", returning)], ["hidden", definition("hidden", hidden)]]);
    const first = schema("returning");
    const last = { ...first, description: "second entry" };
    const middle = schema("middle");
    const result = await resolveToolAvailability(
      [first, schema("hidden"), middle, schema("hidden"), last], (name) => defs.get(name), new Set(["hidden"]),
      { ...at, withdrawn: new Map([["returning", "removed"]]) }
    );

    expect(returning).toHaveBeenCalledTimes(1);
    expect(hidden).toHaveBeenCalledTimes(1);
    expect(result.offered).toEqual([first, middle, last]);
    expect(result.withheld).toEqual(new Map([["hidden", "unavailable"]]));
    expect(result.withdrawn).toEqual([{ name: "hidden", reason: "unavailable" }]);
    expect(result.restored).toEqual(["returning"]);
  });

  it.each([false, true])("continues when the predicate error reporter fails (async: %s)", async (asyncReporter) => {
    const predicateError = new Error("predicate failed");
    const reportError = new Error("report failed");
    const onPredicateError = vi.fn(asyncReporter
      ? async () => { throw reportError; }
      : () => { throw reportError; });
    const result = await resolveToolAvailability([schema("broken"), schema("next")], (name) => definition(name, () => {
      if (name === "broken") throw predicateError;
      return true;
    }), new Set(["broken"]), { ...at, withdrawn: new Map(), onPredicateError });

    expect(onPredicateError.mock.calls).toEqual([["broken", predicateError]]);
    expect(result.offered).toEqual([schema("next")]);
    expect(result.withheld).toEqual(new Map([["broken", "unavailable"]]));
    expect(result.withdrawn).toEqual([{ name: "broken", reason: "unavailable" }]);
  });

  it.each([false, "true", 1, {}, undefined])("silently withholds a predicate result of %j", async (value) => {
    const onPredicateError = vi.fn();
    const evaluate = (() => value) as unknown as ToolDefinition["isAvailable"];
    const result = await resolveToolAvailability([schema("x")], () => definition("x", evaluate), new Set(), {
      ...at, withdrawn: new Map(), onPredicateError
    });
    expect(result.offered).toEqual([]);
    expect(result.withheld.get("x")).toBe("unavailable");
    expect(onPredicateError).not.toHaveBeenCalled();
  });

  it("tracks removals and transitions in offer order, skipping exempt names and inherited predicates", async () => {
    const ignored = vi.fn(() => false);
    const inherited = Object.setPrototypeOf(definition("inherited"), { isAvailable: ignored });
    const defs = vi.fn((name: string): ToolDefinition | undefined => {
      if (name === "inherited") return inherited;
      if (["later", "earlier", "newHidden", "stillHidden"].includes(name)) return definition(name, () => false);
      if (name === "reserved") return definition(name, ignored);
      return undefined;
    });
    const prevOffered = new Set(["removed", "earlier", "later", "missingReserved"]);
    const previouslyWithdrawn = new Map<string, ToolWithdrawalReason>([
      ["oldMissing", "unavailable"], ["stillHidden", "unavailable"], ["returning", "removed"]
    ]);
    const result = await resolveToolAvailability(
      ["returning", "later", "newHidden", "earlier", "stillHidden", "reserved", "inherited"].map(schema), defs, prevOffered,
      { ...at, withdrawn: previouslyWithdrawn, exempt: new Set(["reserved", "missingReserved"]) }
    );

    expect(result.offered.map(({ name }) => name)).toEqual(["returning", "reserved", "inherited"]);
    expect(result.withheld).toEqual(new Map([
      ["earlier", "unavailable"], ["later", "unavailable"], ["newHidden", "unavailable"],
      ["stillHidden", "unavailable"], ["removed", "removed"], ["oldMissing", "removed"]
    ]));
    expect(result.withdrawn).toEqual([
      { name: "removed", reason: "removed" }, { name: "earlier", reason: "unavailable" }, { name: "later", reason: "unavailable" }
    ]);
    expect(result.restored).toEqual(["returning"]);
    expect(defs).not.toHaveBeenCalledWith("reserved");
    expect(ignored).not.toHaveBeenCalled();
  });
});

describe("withdrawal outputs", () => {
  it("formats withdrawal lines before restorations and omits an empty notice", () => {
    expect(toolWithdrawalNotice({ withdrawn: [], restored: [] })).toBeUndefined();
    expect(toolWithdrawalNotice({
      withdrawn: [{ name: "x", reason: "removed" }, { name: "y", reason: "unavailable" }], restored: ["z"]
    })).toBe([
      "Tool x is no longer available (removed); it has been removed from your tools. Do not call it.",
      "Tool y is no longer available (unavailable); it has been removed from your tools. Do not call it.",
      "Tool z is available again."
    ].join("\n"));
  });

  it.each(["removed", "unavailable"] as const)("builds the refusal for reason %s", (reason) => {
    expect(withdrawnToolResult({ id: "call", name: "x" }, reason)).toEqual({
      id: "call", name: "x", ok: false, content: { error: "tool withdrawn", tool: "x", reason },
      error: "tool withdrawn", metadata: { toolWithdrawn: true }
    });
  });
});

it("uses paired results and a pending plan as fallback offer evidence", () => {
  const call = (name: string) => ({ id: name, name, arguments: {} });
  const messages: Message[] = [
    { role: "assistant", content: "", toolCalls: [call("executed")] },
    { role: "tool", toolCallId: "executed", name: "executed", content: "result" },
    { role: "assistant", content: "", toolCalls: [call("gate"), call("sibling"), call("control")] }
  ];

  expect([...priorToolCallNames(messages, new Set(["control"]), { pending: true })]).toEqual(["executed", "gate", "sibling"]);
});

it("drops only allowed missing names, preserving absent and empty allowlists", () => {
  const registry = new ToolRegistry().register(definition("y"));
  const mayBeMissing = new Set(["x", "y"]);
  expect(presentToolNames(registry, undefined, mayBeMissing)).toBeUndefined();
  expect(presentToolNames(registry, [], mayBeMissing)).toEqual([]);
  expect(presentToolNames(registry, ["x"], mayBeMissing)).toEqual([]);
  expect(presentToolNames(registry, ["x", "unknown", "y"], mayBeMissing)).toEqual(["unknown", "y"]);
  expect(() => registry.schemas(presentToolNames(registry, ["x", "unknown"], mayBeMissing)))
    .toThrow("Unknown tool requested by agent spec: unknown");
});
