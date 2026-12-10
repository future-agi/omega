// A LangGraph entry's own JSON schemas (input, output, state, config) as describe carries them: each kept exactly when it
// is a JSON object within the size bound, dropped otherwise (the others kept), a non-object `schemas` refused by name,
// and never put on the run envelope (it is descriptive, not part of a run's workflow identity).
import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import * as bridge from "./index.js";
import { bridgeWorkflow } from "./kind.js";
import { BRIDGE_PROTOCOL, BridgeProtocolError, parseDescription, type BridgeDescribedEntry } from "./protocol.js";

type Schemas = { readonly input?: JsonObject; readonly output?: JsonObject; readonly state?: JsonObject; readonly config?: JsonObject };
const exported = bridge as unknown as { BRIDGE_SCHEMA_BYTES_MAX?: number; bridgeSchemas?: (value: unknown) => Schemas | undefined };
const describeBody = (entry: Record<string, unknown>) => ({ protocol: BRIDGE_PROTOCOL, agent: { language: "python", version: "3.12.3" }, entries: [entry] });
const schemasOf = (value: unknown) =>
  (parseDescription(describeBody({ id: "graph", framework: "langgraph", schemas: value })).entries[0] as BridgeDescribedEntry & { schemas?: Schemas }).schemas;
const schemas: Schemas = {
  input: { type: "object", title: "Start", properties: { total: { type: "integer" } }, required: ["total"] },
  output: { type: "object", title: "Finish", properties: { notes: { type: "array", items: { type: "string" } } } },
  state: { type: "object", title: "LangGraphState", properties: { total: { type: "integer", default: null } } },
  config: { type: "object", title: "LangGraphConfig", properties: {} }
};

describe("describe schemas", () => {
  it("keeps each declared schema exactly and ignores unknown members", () => {
    expect(schemasOf({ ...schemas, later: { x: 1 } })).toEqual(schemas);
    expect(schemasOf({ output: schemas.output })).toEqual({ output: schemas.output });
  });

  it("refuses a schemas value that is not an object, by name", () => {
    for (const value of [[], "{}", null, 5]) {
      expect(() => schemasOf(value)).toThrow(BridgeProtocolError);
      expect(() => schemasOf(value)).toThrow("schemas");
    }
  });

  it("drops a member that is not a JSON object and keeps the others", () => {
    expect(schemasOf({ input: [], state: "x", config: null, output: schemas.output })).toEqual({ output: schemas.output });
  });

  it("drops a schema above the size bound and keeps the others", () => {
    expect(exported.BRIDGE_SCHEMA_BYTES_MAX).toBe(1_048_576);
    const big = { type: "object", description: "x".repeat(1_048_576) };
    const fits = { type: "object", description: "x".repeat(1_000_000) };
    expect(schemasOf({ output: big, input: fits })).toEqual({ input: fits });
  });

  it("names each dropped schema on stderr and nothing for a kept one", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      schemasOf({ input: [], output: { type: "object", description: "x".repeat(1_048_576) }, state: schemas.state });
      expect(write.mock.calls.map((call) => String(call[0]))).toEqual([
        "input schema not served: not a JSON object\n",
        "output schema not served: larger than 1048576 bytes\n"
      ]);
    } finally {
      write.mockRestore();
    }
  });

  it("reads only own members", () => {
    expect(exported.bridgeSchemas).toBeTypeOf("function");
    expect(exported.bridgeSchemas!(undefined)).toBeUndefined();
    expect(exported.bridgeSchemas!(Object.create({ input: { type: "object" } }))).toEqual({});
  });
});

it("never carries the schemas on the run envelope", () => {
  const entry = (extra: Record<string, unknown>): BridgeDescribedEntry => ({
    id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true, requiredEnv: [], ...extra
  }) as BridgeDescribedEntry;
  expect(bridgeWorkflow(entry({ schemas }))).toEqual(bridgeWorkflow(entry({})));
});
