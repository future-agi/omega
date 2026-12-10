import { describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ToolExecutionContext, ToolResult } from "./types.js";

const context = {} as ToolExecutionContext;
const discountSchema: JsonObject = {
  type: "object",
  properties: { percent: { type: "integer", minimum: 0, maximum: 50 } },
  additionalProperties: false
};

function discountRegistry(inputSchema: JsonObject = discountSchema, validateInput = true) {
  const execute = vi.fn((input: JsonObject) => ({ percent: input.percent ?? null }));
  const registry = new ToolRegistry({ validateInput }).register({
    name: "set_discount",
    description: "Apply a bounded discount.",
    inputSchema,
    execute
  });
  return { registry, execute };
}

describe("ToolRegistry validates the snapshot that its body receives", () => {
  it.each([-1, 80, 1.5, "25"])("omits an optional inherited percent of %s from validation and execution", async (percent) => {
    const { registry, execute } = discountRegistry();
    const input: JsonObject = Object.assign(Object.create({ percent }), { callId: "discount-call" });

    expect(registry.validateExecution("set_discount", input)).toBeUndefined();
    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      id: "discount-call", ok: true, content: { percent: null }
    });
    expect(execute.mock.calls[0]?.[0]).toEqual({ callId: "discount-call" });
    expect(execute.mock.calls[0]?.[0]).not.toBe(input);
    expect(execute.mock.calls[0]?.[0]?.percent).toBeUndefined();
    expect(Object.hasOwn(input, "percent")).toBe(false);
    expect(input.percent).toBe(percent);
  });

  it("rejects a required field held only by a base object", async () => {
    const { registry, execute } = discountRegistry({ ...discountSchema, required: ["percent"] });
    const input: JsonObject = Object.assign(Object.create({ percent: 25 }), { callId: "base-call" });
    const invalid = registry.validateExecution("set_discount", input);

    expect(invalid).toMatchObject({
      id: "base-call", ok: false, error: expect.stringContaining("input.percent is required")
    });
    expect(await registry.execute("set_discount", input, context)).toEqual(invalid);
    expect(execute).not.toHaveBeenCalled();
    expect(Object.hasOwn(input, "percent")).toBe(false);
  });

  it("does not evaluate an inherited class getter", async () => {
    const getter = vi.fn(() => 25);
    class DiscountInput {
      [key: string]: number | string;
      readonly callId = "class-call";
      get percent(): number { return getter(); }
    }
    const input = new DiscountInput();
    const { registry, execute } = discountRegistry({ ...discountSchema, required: ["percent"] });

    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      id: "class-call", ok: false, error: expect.stringContaining("input.percent is required")
    });
    expect(execute).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled();
  });

  it("omits a non-enumerable own argument", async () => {
    const input: JsonObject = { callId: "hidden-field-call" };
    Object.defineProperty(input, "percent", { value: 80, enumerable: false });
    const { registry, execute } = discountRegistry();

    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      ok: true, content: { percent: null }
    });
    expect(execute.mock.calls[0]?.[0]).toEqual({ callId: "hidden-field-call" });
    expect(execute.mock.calls[0]?.[0]?.percent).toBeUndefined();
    expect(input.percent).toBe(80);
  });

  it("omits an inherited optional argument through a root local reference", async () => {
    const { registry, execute } = discountRegistry({
      $defs: { discount: discountSchema },
      $ref: "#/$defs/discount"
    });
    const input: JsonObject = Object.assign(Object.create({ percent: 80 }), { callId: "ref-call" });

    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      ok: true, content: { percent: null }
    });
    expect(execute.mock.calls[0]?.[0]?.percent).toBeUndefined();
  });

  it("rejects an inherited required argument through root composition", async () => {
    const { registry, execute } = discountRegistry({
      allOf: [discountSchema, { required: ["percent"] }]
    });
    const input: JsonObject = Object.assign(Object.create({ percent: 25 }), { callId: "all-of-call" });

    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      id: "all-of-call", ok: false, error: expect.stringContaining("input.percent is required")
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([0, 25, 50])("continues accepting an own percent of %s with a transport callId", async (percent) => {
    const { registry, execute } = discountRegistry();
    const input = { percent, callId: "own-field-call" };

    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      id: "own-field-call", ok: true, content: { percent }
    });
    expect(execute.mock.calls[0]?.[0]).toEqual(input);
    expect(execute.mock.calls[0]?.[0]).not.toBe(input);
  });

  it("still rejects an out-of-range own argument", async () => {
    const { registry, execute } = discountRegistry();
    expect(await registry.execute("set_discount", { percent: 80, callId: "own-bad-call" }, context)).toMatchObject({
      ok: false,
      error: expect.stringContaining("input.percent must be <= 50")
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("uses an own argument instead of a shadowed base value", async () => {
    const input: JsonObject = Object.assign(Object.create({ percent: 80 }), { percent: 25, callId: "shadow-call" });
    const { registry, execute } = discountRegistry();
    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      ok: true, content: { percent: 25 }
    });
    expect(execute.mock.calls[0]?.[0]).toEqual({ percent: 25, callId: "shadow-call" });
    expect(execute.mock.calls[0]?.[0]).not.toBe(input);
  });

  it("a getter that changes after validation cannot reach the tool: execute receives the validated snapshot", async () => {
    let reads = 0;
    const getter = vi.fn(() => ++reads === 1 ? 25 : 30);
    const input = { callId: "accessor-call", get percent(): number { return getter(); } };
    const { registry, execute } = discountRegistry();

    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      ok: true, content: { percent: null }
    });
    const snapshot = execute.mock.calls[0]?.[0];
    expect(Object.is(snapshot, input)).toBe(false);
    expect(snapshot).toEqual({ callId: "accessor-call" });
    expect(Object.getOwnPropertyDescriptor(snapshot!, "percent")).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
  });

  it("a Proxy get flip cannot change the own data snapshot used by the tool", async () => {
    let reads = 0;
    const get = vi.fn((target: JsonObject, key: string | symbol) =>
      key === "percent" ? (++reads === 1 ? 25 : 30) : Reflect.get(target, key));
    const descriptor = vi.fn((target: JsonObject, key: string | symbol) => Object.getOwnPropertyDescriptor(target, key));
    const input = new Proxy({ percent: 25, callId: "proxy-call" }, { get, getOwnPropertyDescriptor: descriptor });
    const { registry, execute } = discountRegistry({ ...discountSchema, required: ["percent"] });

    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      id: "proxy-call", ok: true, content: { percent: 25 }
    });
    expect(Object.is(execute.mock.calls[0]?.[0], input)).toBe(false);
    expect(execute.mock.calls[0]?.[0]).toEqual({ percent: 25, callId: "proxy-call" });
    expect(get).not.toHaveBeenCalled();
    expect(descriptor.mock.calls.filter(([, key]) => key === "percent")).toHaveLength(1);
  });

  it("inherited properties and accessors are not present in the executed input", async () => {
    const inheritedGetter = vi.fn(() => 25);
    const ownGetter = vi.fn(() => 30);
    const prototype = { percent: 25, get inheritedAccessor(): number { return inheritedGetter(); } };
    const input: JsonObject = Object.assign(Object.create(prototype), { callId: "prototype-call" });
    Object.defineProperty(input, "ownAccessor", { get: ownGetter, enumerable: true });
    const { registry, execute } = discountRegistry();

    expect(await registry.execute("set_discount", input, context)).toMatchObject({ ok: true, content: { percent: null } });
    const snapshot = execute.mock.calls[0]?.[0];
    expect(snapshot).toEqual({ callId: "prototype-call" });
    expect(Object.getPrototypeOf(snapshot)).toBeNull();
    expect("percent" in snapshot!).toBe(false);
    expect("inheritedAccessor" in snapshot!).toBe(false);
    expect("ownAccessor" in snapshot!).toBe(false);
    expect(inheritedGetter).not.toHaveBeenCalled();
    expect(ownGetter).not.toHaveBeenCalled();
  });

  it("detaches nested object and array data without retaining functions or accessors", async () => {
    const getter = vi.fn(() => 30);
    const nested = Object.assign(Object.create({ inherited: 25 }), { percent: 25, callId: 12 });
    Object.defineProperty(nested, "accessor", { get: getter, enumerable: true });
    Object.defineProperty(nested, "hidden", { value: 25, enumerable: false });
    Object.defineProperty(nested, "callback", { value: () => 25, enumerable: true });
    const input = { discount: [nested], callId: "nested-snapshot-call" };
    const { registry, execute } = discountRegistry({
      type: "object",
      properties: { discount: { type: "array", items: {
        type: "object", properties: { percent: { type: "integer" }, callId: { type: "integer" } },
        required: ["percent", "callId"], additionalProperties: false
      } } },
      required: ["discount"], additionalProperties: false
    });

    expect(await registry.execute("set_discount", input, context)).toMatchObject({ ok: true });
    const snapshot = execute.mock.calls[0]?.[0];
    const list = snapshot?.discount as JsonObject[];
    expect(Object.is(snapshot, input)).toBe(false);
    expect(Object.is(list, input.discount)).toBe(false);
    expect(Object.is(list[0], nested)).toBe(false);
    expect(list[0]).toEqual({ percent: 25, callId: 12 });
    expect(Object.getPrototypeOf(list[0])).toBeNull();
    expect(getter).not.toHaveBeenCalled();
    nested.percent = 30;
    expect(list[0]?.percent).toBe(25);
  });

  it("accepts a frozen input without deleting or redefining its transport field", async () => {
    const input = Object.freeze({ percent: 25, callId: "frozen-call" });
    const { registry, execute } = discountRegistry();
    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      id: "frozen-call", ok: true, content: { percent: 25 }
    });
    expect(execute.mock.calls[0]?.[0]).toEqual(input);
    expect(execute.mock.calls[0]?.[0]).not.toBe(input);
    expect(Object.isFrozen(input)).toBe(true);
    expect(input.callId).toBe("frozen-call");
  });

  it("continues accepting null-prototype argument bags", async () => {
    const input: JsonObject = Object.assign(Object.create(null), { percent: 25, callId: "null-proto-call" });
    const { registry, execute } = discountRegistry();
    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      id: "null-proto-call", ok: true, content: { percent: 25 }
    });
    expect(execute.mock.calls[0]?.[0]).toEqual(input);
    expect(execute.mock.calls[0]?.[0]).not.toBe(input);
    expect(Object.getPrototypeOf(input)).toBeNull();
  });

  it("still rejects an additional own argument", async () => {
    const { registry, execute } = discountRegistry();
    expect(await registry.execute("set_discount", { percent: 25, surprise: true, callId: "extra-call" }, context)).toMatchObject({
      ok: false,
      error: expect.stringContaining("input.surprise is not an allowed property")
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("callId:{} with schema-invalid input returns the normal invalid-input ToolResult (no throw)", async () => {
    const { registry, execute } = discountRegistry();
    const input = { percent: 80, callId: {} };
    const invalid = registry.validateExecution("set_discount", input);

    expect(invalid).toMatchObject({
      id: "set_discount_invalid", name: "set_discount", ok: false, content: null,
      error: expect.stringContaining("input.percent must be <= 50")
    });
    await expect(registry.execute("set_discount", input, context)).resolves.toEqual(invalid);
    expect(execute).not.toHaveBeenCalled();
  });

  it("callId:{} with schema-valid input executes and returns a ToolResult (no throw)", async () => {
    const { registry, execute } = discountRegistry();
    const input = { percent: 25, callId: {} };

    expect(registry.validateExecution("set_discount", input)).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
    await expect(registry.execute("set_discount", input, context)).resolves.toMatchObject({
      id: expect.stringMatching(/^set_discount_[0-9a-f-]{36}$/),
      name: "set_discount", ok: true, content: { percent: 25 }
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const snapshot = execute.mock.calls[0]![0];
    expect(snapshot).not.toBe(input);
    expect(snapshot.callId).not.toBe(input.callId);
    expect(Object.getPrototypeOf(snapshot)).toBeNull();
    expect(Object.getPrototypeOf(snapshot.callId)).toBeNull();
    expect(input).toEqual({ percent: 25, callId: {} });
  });

  it("normalizes only strings and finite numbers as transport ids", async () => {
    const cases: Array<{ callId?: JsonObject[string]; expected?: string }> = [
      { callId: "transport-call", expected: "transport-call" }, { callId: "", expected: "" },
      { callId: 0, expected: "0" }, { callId: -12.5, expected: "-12.5" },
      { callId: {} }, { callId: [] }, { callId: null }, { callId: true }, { callId: false },
      { callId: Number.NaN }, { callId: Number.POSITIVE_INFINITY }, { callId: Number.NEGATIVE_INFINITY }, {}
    ];
    for (const { callId, expected } of cases) {
      const { registry, execute } = discountRegistry();
      const transport: JsonObject = callId === undefined ? {} : { callId };
      const input = { percent: 80, ...transport };
      const invalid = registry.validateExecution("set_discount", input);
      expect(invalid).toMatchObject({ id: expected ?? "set_discount_invalid", ok: false, content: null });
      await expect(registry.execute("set_discount", input, context)).resolves.toEqual(invalid);
      expect(execute).not.toHaveBeenCalled();
      const valid = { percent: 25, ...transport };
      expect(registry.validateExecution("set_discount", valid)).toBeUndefined();
      await expect(registry.execute("set_discount", valid, context)).resolves.toMatchObject({
        id: expected ?? expect.stringMatching(/^set_discount_[0-9a-f-]{36}$/), ok: true, content: { percent: 25 }
      });
      expect(execute).toHaveBeenCalledTimes(1);
    }
    const getter = vi.fn(() => "live-id");
    const get = vi.fn((target: JsonObject, key: string | symbol) => Reflect.get(target, key));
    const { registry } = discountRegistry();
    await expect(registry.execute("set_discount", { percent: 25, get callId(): string { return getter(); } }, context)).resolves.toMatchObject({
      id: expect.stringMatching(/^set_discount_[0-9a-f-]{36}$/), ok: true
    });
    await expect(registry.execute("set_discount", new Proxy({ percent: 25, callId: 42 }, { get }), context)).resolves.toMatchObject({
      id: "42", ok: true
    });
    expect(getter).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("captures a transport id once before the tool mutates its snapshot on success or error", async () => {
    for (const fail of [false, true]) {
      const failure = new Error("tool failed");
      const toolErrors = vi.fn(() => "return" as const);
      const execute = vi.fn((input: JsonObject) => {
        input.callId = {};
        if (fail) throw failure;
        return { percent: input.percent ?? null };
      });
      const registry = new ToolRegistry({ validateInput: true, toolErrors }).register({
        name: "set_discount", description: "Mutate private transport metadata.", inputSchema: discountSchema, execute
      });
      const input = { percent: 25, callId: 42 };
      const result = await registry.execute("set_discount", input, context);
      expect(result).toMatchObject({ id: "42", name: "set_discount", ok: !fail });
      if (fail) {
        expect(result.content).toBeNull();
        expect(toolErrors).toHaveBeenCalledWith(failure, {
          id: "42", name: "set_discount", arguments: { percent: 25 }
        });
      } else {
        expect(result.content).toEqual({ percent: 25 });
        expect(toolErrors).not.toHaveBeenCalled();
      }
      expect(execute).toHaveBeenCalledTimes(1);
      expect(input).toEqual({ percent: 25, callId: 42 });
    }
  });

  it("keeps one fallback transport id across retries after the snapshot is mutated", async () => {
    const failure = new Error("retry this call");
    let attempts = 0;
    const execute = vi.fn((input: JsonObject) => {
      input.callId = "changed-by-tool";
      if (++attempts === 1) throw failure;
      return { percent: input.percent ?? null };
    });
    const registry = new ToolRegistry({ validateInput: true }).register({
      name: "set_discount", description: "Retry a call with private transport metadata.", inputSchema: discountSchema, execute
    });
    const retryOn = vi.fn(() => true);
    const input = { percent: 25, callId: {} };
    const result = await registry.execute("set_discount", input, context, {
      toolRetry: { maxRetries: 1, tools: ["set_discount"], initialDelayMs: 0, sleep: async () => undefined, retryOn }
    });
    expect(result).toMatchObject({
      id: expect.stringMatching(/^set_discount_[0-9a-f-]{36}$/), ok: true, content: { percent: 25 }
    });
    expect(retryOn).toHaveBeenCalledWith(failure, {
      id: result.id, name: "set_discount", arguments: { percent: 25 }
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(input).toEqual({ percent: 25, callId: {} });
  });

  it("omits an inherited transport callId from the snapshot", async () => {
    const { registry, execute } = discountRegistry({
      ...discountSchema,
      properties: { ...discountSchema.properties as JsonObject, callId: { type: "integer" } }
    });
    const input: JsonObject = Object.assign(Object.create({ callId: "inherited-call" }), { percent: 25 });
    const result = await registry.execute("set_discount", input, context);
    expect(result).toMatchObject({ ok: true, content: { percent: 25 } });
    expect(result.id).not.toBe("inherited-call");
    expect(execute.mock.calls[0]?.[0]).toEqual({ percent: 25 });
    expect(execute.mock.calls[0]?.[0]?.callId).toBeUndefined();
  });

  it("does not let transport metadata satisfy a required callId argument", async () => {
    const { registry, execute } = discountRegistry({ ...discountSchema, required: ["callId"] });
    expect(await registry.execute("set_discount", { percent: 25, callId: "required-call" }, context)).toMatchObject({
      ok: false,
      error: expect.stringContaining("input.callId is required")
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("excludes callId only at the root, not inside a nested argument", async () => {
    const { registry, execute } = discountRegistry({
      type: "object",
      properties: {
        discount: {
          type: "object",
          properties: { callId: { type: "integer", maximum: 50 } },
          required: ["callId"],
          additionalProperties: false
        }
      },
      required: ["discount"],
      additionalProperties: false
    });
    expect(await registry.execute("set_discount", { discount: { callId: 80 }, callId: "nested-call" }, context)).toMatchObject({
      ok: false,
      error: expect.stringContaining("input.discount.callId must be <= 50")
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("still rejects a required field held only by Object.prototype", async () => {
    const { registry, execute } = discountRegistry({
      type: "object",
      properties: { toString: { type: "string" } },
      required: ["toString"],
      additionalProperties: false
    });
    expect(await registry.execute("set_discount", { callId: "required-prototype-call" }, context)).toMatchObject({
      ok: false,
      error: expect.stringContaining("input.toString is required")
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not expose Object.prototype fields in the executed snapshot", async () => {
    const { registry, execute } = discountRegistry({
      type: "object",
      properties: { toString: { type: "string" } },
      additionalProperties: false
    });
    expect(await registry.execute("set_discount", { callId: "optional-prototype-call" }, context)).toMatchObject({
      ok: true, content: { percent: null }
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]?.toString).toBeUndefined();
  });

  it("a polluted field and an inherited numeric accessor cannot reach the tool through a nested array; a hole is invalid input", async () => {
    const arraySchema: JsonObject = {
      type: "object", properties: { values: { type: "array", items: { type: "integer", maximum: 50 } } },
      required: ["values"], additionalProperties: false
    };
    const execute = vi.fn((input: JsonObject) => {
      const values = input.values as number[];
      return { polluted: Reflect.get(values, "toolSnapshotPolluted") ?? null, last: values[512] ?? null };
    });
    const registry = new ToolRegistry({ validateInput: true }).register({
      name: "array_input", description: "Inspect a nested array.", inputSchema: arraySchema, execute
    });
    const dense = Array.from({ length: 513 }, () => 25);
    const hole = dense.slice();
    delete hole[512];
    const accessor = dense.slice();
    const ownGetter = vi.fn(() => 25);
    Object.defineProperty(accessor, "512", { get: ownGetter, enumerable: true, configurable: true });
    let reads = 0;
    const inheritedGetter = vi.fn(() => ++reads === 1 ? 25 : 80);
    const previousField = Object.getOwnPropertyDescriptor(Object.prototype, "toolSnapshotPolluted");
    const previousIndex = Object.getOwnPropertyDescriptor(Array.prototype, "512");
    const validation: Array<ToolResult | undefined> = [];
    const executions: Array<Promise<ToolResult>> = [];
    try {
      Object.defineProperty(Object.prototype, "toolSnapshotPolluted", {
        value: "live pollution", enumerable: true, configurable: true
      });
      Object.defineProperty(Array.prototype, "512", { get: inheritedGetter, configurable: true });
      for (const values of [dense, hole, accessor]) {
        const input = { values, callId: "array-input-call" };
        validation.push(registry.validateExecution("array_input", input));
        executions.push(registry.execute("array_input", input, context));
      }
    } finally {
      if (previousField) Object.defineProperty(Object.prototype, "toolSnapshotPolluted", previousField);
      else Reflect.deleteProperty(Object.prototype, "toolSnapshotPolluted");
      if (previousIndex) Object.defineProperty(Array.prototype, "512", previousIndex);
      else Reflect.deleteProperty(Array.prototype, "512");
    }
    const results = await Promise.all(executions);
    expect(validation[0]).toBeUndefined();
    expect(results[0]).toMatchObject({ ok: true, content: { polluted: null, last: 25 } });
    for (const index of [1, 2]) {
      expect(validation[index]).toMatchObject({
        id: "array-input-call", ok: false, content: null,
        error: expect.stringContaining("Invalid input for array_input:")
      });
      expect(results[index]).toEqual(validation[index]);
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(ownGetter).not.toHaveBeenCalled();
    expect(inheritedGetter).not.toHaveBeenCalled();
  });

  it("a validating tool can mutate its own input (sort a nested array, set a root field) without changing the caller's object", async () => {
    const execute = vi.fn((input: JsonObject) => {
      const values = input.values as number[];
      values.sort((a, b) => a - b);
      input.processed = true;
      return { values, processed: input.processed };
    });
    const registry = new ToolRegistry({ validateInput: true }).register({
      name: "sort_input", description: "Sort the private input copy.",
      inputSchema: {
        type: "object", properties: { values: { type: "array", items: { type: "integer" } }, processed: { type: "boolean" } },
        required: ["values"], additionalProperties: false
      },
      execute
    });
    const input = { values: [2, 1], processed: false, callId: "sort-input-call" };
    expect(await registry.execute("sort_input", input, context)).toMatchObject({
      id: "sort-input-call", ok: true, content: { values: [1, 2], processed: true }
    });
    const snapshot = execute.mock.calls[0]![0];
    expect(snapshot).not.toBe(input);
    expect(snapshot.values).not.toBe(input.values);
    expect(Array.isArray(snapshot.values)).toBe(true);
    expect(Object.isFrozen(snapshot)).toBe(false);
    expect(Object.isFrozen(snapshot.values)).toBe(false);
    expect(Object.getOwnPropertyDescriptor(snapshot, "processed")).toMatchObject({ writable: true, configurable: true });
    expect(Object.getOwnPropertyDescriptor(snapshot.values, "0")).toMatchObject({ writable: true, configurable: true });
    expect(input).toEqual({ values: [2, 1], processed: false, callId: "sort-input-call" });
  });

  it("a schema-valid 100000-element JSON array still validates and executes", async () => {
    const execute = vi.fn((input: JsonObject) => ({ length: (input.values as number[]).length }));
    const registry = new ToolRegistry({ validateInput: true }).register({
      name: "large_input", description: "Accept schema-valid JSON independently of media limits.",
      inputSchema: {
        type: "object", properties: { values: { type: "array", items: { type: "integer" }, minItems: 100_000, maxItems: 100_000 } },
        required: ["values"], additionalProperties: false
      },
      execute
    });
    const input = { values: Array.from({ length: 100_000 }, () => 0), callId: "large-input-call" };
    expect(registry.validateExecution("large_input", input)).toBeUndefined();
    expect(await registry.execute("large_input", input, context)).toMatchObject({
      id: "large-input-call", ok: true, content: { length: 100_000 }
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const snapshot = execute.mock.calls[0]![0];
    expect(snapshot.values).not.toBe(input.values);
    expect(snapshot.values).toEqual(input.values);
    expect(Object.keys(snapshot.values as number[])).toHaveLength(100_000);
  });

  it("a snapshot failure (cycle) returns the normal invalid-input ToolResult and does not throw", async () => {
    const execute = vi.fn(() => null);
    const registry = new ToolRegistry({ validateInput: true, toolErrors: "raise" }).register({
      name: "cyclic_input", description: "Refuse cycles as invalid input.", inputSchema: { type: "object" }, execute
    });
    const input: JsonObject = { callId: "cycle-call" };
    input.self = input;
    const invalid = registry.validateExecution("cyclic_input", input);
    expect(invalid).toMatchObject({
      id: "cycle-call", name: "cyclic_input", ok: false, content: null,
      error: expect.stringContaining("Invalid input for cyclic_input:")
    });
    await expect(registry.execute("cyclic_input", input, context)).resolves.toEqual(invalid);
    const shared = { value: 25 };
    expect(await registry.execute("cyclic_input", { first: shared, second: shared }, context)).toMatchObject({ ok: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each(["validateExecution", "execute"] as const)(
    "a capture that fails after the root was read keeps the originally captured call id, with exactly one callId descriptor read (%s)",
    async (method) => {
      const cycle: JsonObject = { callId: "nested-call" };
      cycle.self = cycle;
      const hole = [25];
      delete hole[0];
      const accessor = [25];
      const getter = vi.fn(() => 25);
      Object.defineProperty(accessor, "0", { get: getter, enumerable: true, configurable: true });
      const ids: Array<{ callId: JsonObject[string]; expected: string }> = [
        { callId: "captured-call", expected: "captured-call" }, { callId: "", expected: "" },
        { callId: 0, expected: "0" }, { callId: -12.5, expected: "-12.5" },
        { callId: {}, expected: "set_discount_invalid" }, { callId: [], expected: "set_discount_invalid" },
        { callId: null, expected: "set_discount_invalid" }, { callId: true, expected: "set_discount_invalid" },
        { callId: Number.NaN, expected: "set_discount_invalid" },
        { callId: Number.POSITIVE_INFINITY, expected: "set_discount_invalid" }
      ];
      for (const broken of [cycle, hole, accessor]) {
        for (const { callId, expected } of ids) {
          const { registry, execute } = discountRegistry();
          let callIdReads = 0;
          const descriptor = vi.fn((target: JsonObject, key: string | symbol) => {
            const field = Object.getOwnPropertyDescriptor(target, key);
            if (key !== "callId" || !field) return field;
            return { ...field, value: ++callIdReads === 1 ? field.value : "changed-call" };
          });
          const get = vi.fn((target: JsonObject, key: string | symbol) => Reflect.get(target, key));
          // Visit the failing child before materializing callId in the detached input.
          const input = new Proxy({ broken, callId }, { getOwnPropertyDescriptor: descriptor, get });
          const result = method === "validateExecution"
            ? registry.validateExecution("set_discount", input)
            : await registry.execute("set_discount", input, context);

          expect(callIdReads).toBe(1);
          expect(descriptor.mock.calls.filter(([, key]) => key === "callId")).toHaveLength(1);
          expect(result).toMatchObject({
            id: expected, name: "set_discount", ok: false, content: null,
            error: expect.stringContaining("Invalid input for set_discount:")
          });
          expect(execute).not.toHaveBeenCalled();
          expect(get).not.toHaveBeenCalled();
        }
      }
      expect(getter).not.toHaveBeenCalled();
    }
  );

  it("leaves unchecked execution unchanged when validation is disabled", async () => {
    const { registry, execute } = discountRegistry(discountSchema, false);
    const input: JsonObject = Object.assign(Object.create({ percent: 80 }), { callId: "unchecked-call" });
    expect(await registry.execute("set_discount", input, context)).toMatchObject({
      ok: true, content: { percent: 80 }
    });
    expect(execute.mock.calls[0]?.[0]).toBe(input);
  });
});
