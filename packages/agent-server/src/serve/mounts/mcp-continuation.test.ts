import { describe, expect, it, vi } from "vitest";
import { createMcpContinuationStore, type McpContinuationBinding } from "./mcp-continuation.js";

const ERROR = "Invalid MCP continuation";
const binding = (): McpContinuationBinding => ({
  caller: "authenticated-principal-A", tool: "fixture.entry", arguments: { input: { name: "Ada" } },
  context: { locale: "en", nested: [true, null, 3] }, runId: "run-A", checkpointId: "checkpoint-1",
});
const answers = () => ({ approval: { nodeId: "node-A", approved: true } });
const result = () => ({ status: "waiting", checkpointId: "checkpoint-2" });
const allow = () => true;
function fixture(capacity = 4, ttlMs = 100) {
  let time = 0;
  return { store: createMcpContinuationStore({ capacity, ttlMs, now: () => time }), setTime: (next: number) => { time = next; } };
}
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("instance-owned MCP continuation state (not endpoint wiring)", () => {
  it("binds a valid opaque handle and supplies frozen original data to both callbacks", async () => {
    const { store } = fixture();
    const original = binding();
    const token = store.mint(original);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(token).not.toContain(original.runId);
    const authorize = vi.fn((saved: McpContinuationBinding, phase: "execute" | "replay") => {
      expect(saved).toEqual(original);
      expect(saved).not.toBe(original);
      expect(Object.isFrozen(saved)).toBe(true);
      expect(Object.isFrozen(saved.arguments)).toBe(true);
      expect(phase).toBe("execute");
      return true;
    });
    const resume = vi.fn((saved: McpContinuationBinding, accepted: unknown) => {
      expect(saved).toEqual(original);
      expect(accepted).toEqual(answers());
      expect(Object.isFrozen(accepted)).toBe(true);
      expect(Object.isFrozen((accepted as ReturnType<typeof answers>).approval)).toBe(true);
      return result();
    });
    expect(await store.attempt(token, original, answers(), authorize, resume)).toEqual(result());
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it.each([
    { caller: "authenticated-principal-B" }, { tool: "other.entry" }, { arguments: { input: { name: "Other" } } },
    { context: { locale: "fr" } }, { runId: "run-B" }, { checkpointId: "checkpoint-2" },
  ])("refuses changed binding %j before callbacks", async (change) => {
    const { store } = fixture();
    const token = store.mint(binding());
    const authorize = vi.fn(allow), resume = vi.fn(result);
    await expect(store.attempt(token, { ...binding(), ...change }, answers(), authorize, resume)).rejects.toThrow(ERROR);
    expect(authorize).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(await store.attempt(token, binding(), answers(), authorize, resume)).toEqual(result());
  });

  it("refuses cross-instance handles, tampering, arbitrary run IDs and malformed tokens uniformly", async () => {
    const a = fixture().store, b = fixture().store;
    const token = a.mint(binding());
    const resume = vi.fn(result);
    await expect(b.attempt(token, binding(), answers(), allow, resume)).rejects.toThrow(ERROR);
    const altered = `${token[0] === "A" ? "B" : "A"}${token.slice(1)}`;
    for (const invalid of [altered, "run-A", "", "x".repeat(44), null]) {
      await expect(a.attempt(invalid as string, binding(), answers(), allow, resume)).rejects.toThrow(ERROR);
    }
    expect(resume).not.toHaveBeenCalled();
  });

  it("canonicalizes nested object order without losing prototype-named data", async () => {
    const { store } = fixture();
    const data = JSON.parse('{"__proto__":{"meaning":1},"constructor":"data","toString":"data","z":2,"a":1}');
    const original = { ...binding(), arguments: { input: data } };
    const token = store.mint(original);
    const reordered = JSON.parse('{"a":1,"z":2,"toString":"data","constructor":"data","__proto__":{"meaning":1}}');
    const resume = vi.fn((saved: McpContinuationBinding) => {
      expect(Object.hasOwn((saved.arguments as { input: object }).input, "__proto__")).toBe(true);
      return result();
    });
    await expect(store.attempt(token, { ...original, arguments: { input: reordered } }, answers(), allow, resume)).resolves.toEqual(result());
    await expect(store.attempt(token, { ...original, arguments: { input: { a: 1, z: 2, constructor: "data", toString: "data" } } }, answers(), allow, resume)).rejects.toThrow(ERROR);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("accepts null-prototype JSON records and distinguishes array order and absent-like context", async () => {
    const { store } = fixture();
    const context = Object.assign(Object.create(null), { flags: [1, 2] });
    const original = { ...binding(), context };
    const token = store.mint(original);
    await expect(store.attempt(token, { ...original, context: { flags: [2, 1] } }, answers(), allow, result)).rejects.toThrow(ERROR);
    await expect(store.attempt(token, { ...original, context: { flags: [1, 2] } }, answers(), allow, result)).resolves.toEqual(result());
    const absent = { ...binding(), runId: "absent-context", context: null };
    const absentToken = store.mint(absent);
    await expect(store.attempt(absentToken, { ...absent, context: {} }, answers(), allow, result)).rejects.toThrow(ERROR);
  });

  it.each([
    null, [], {}, { ...binding(), caller: "" }, { ...binding(), tool: " " }, { ...binding(), runId: 7 },
    { ...binding(), checkpointId: "" }, { ...binding(), extra: true }, { ...binding(), context: undefined },
  ])("rejects malformed binding %j", (value) => {
    expect(() => fixture().store.mint(value as McpContinuationBinding)).toThrow(ERROR);
  });

  it.each([
    [undefined], [NaN], [Infinity], [-Infinity], [1n], [() => true], [Symbol("fixture")], [new Date(0)],
    [new Map()], [new Set()], [new Number(1)], [{ hidden: undefined }], [new Array(1)],
  ])("rejects non-JSON input case %#", (value) => {
    expect(() => fixture().store.mint({ ...binding(), arguments: { input: value } })).toThrow(ERROR);
  });

  it("rejects accessors, symbols, hidden properties, exotic prototypes, cycles and array extras without invoking getters", () => {
    const getter = vi.fn(() => "not JSON data");
    const accessor = Object.defineProperty({}, "value", { enumerable: true, get: getter });
    const hidden = Object.defineProperty({}, "value", { value: 1 });
    const symbol = { [Symbol("hidden")]: true };
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    const extra = Object.assign([1], { extra: true });
    const sparse = Object.assign(new Array(1), { extra: true });
    for (const value of [accessor, hidden, symbol, cycle, extra, sparse, Object.create({ inherited: true })]) {
      expect(() => fixture().store.mint({ ...binding(), context: value })).toThrow(ERROR);
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it("bounds canonical input by bytes, nodes and depth", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = [deep];
    for (const value of ["x".repeat(65_537), "é".repeat(40_000), Array.from({ length: 4097 }, () => 0), deep]) {
      expect(() => fixture().store.mint({ ...binding(), context: value })).toThrow(ERROR);
    }
  });

  it.each([
    [0, 100], [-1, 100], [1.5, 100], [Infinity, 100], [1025, 100], [1, 0], [1, -1],
    [1, 0.5], [1, NaN], [1, Infinity], [1, 3_600_001],
  ])("validates capacity %s and ttlMs %s", (capacity, ttlMs) => {
    expect(() => createMcpContinuationStore({ capacity, ttlMs })).toThrow(ERROR);
  });

  it("rejects invalid clocks and does not revive state after clock rollback", async () => {
    const { store, setTime } = fixture();
    const token = store.mint(binding());
    setTime(100);
    await expect(store.attempt(token, binding(), answers(), allow, result)).rejects.toThrow(ERROR);
    setTime(0);
    await expect(store.attempt(token, binding(), answers(), allow, result)).rejects.toThrow(ERROR);
    for (const invalid of [NaN, Infinity, -1, Number.MAX_SAFE_INTEGER]) {
      expect(() => createMcpContinuationStore({ capacity: 1, ttlMs: 100, now: () => invalid }).mint(binding())).toThrow(ERROR);
    }
    expect(() => createMcpContinuationStore({ capacity: 1, ttlMs: 100, now: 1 as unknown as () => number })).toThrow(ERROR);
  });

  it("does not refresh expiry on repeated issuance or replay; prunes completed and unused entries", async () => {
    const { store, setTime } = fixture(2);
    const original = binding(), unused = { ...binding(), runId: "unused" };
    const token = store.mint(original), unusedToken = store.mint(unused);
    setTime(50);
    expect(store.mint(original)).toBe(token);
    const resume = vi.fn(result);
    await store.attempt(token, original, answers(), allow, resume);
    setTime(99);
    await store.attempt(token, original, answers(), allow, resume);
    setTime(100);
    for (const [handle, bound] of [[token, original], [unusedToken, unused]] as const) {
      await expect(store.attempt(handle, bound, answers(), allow, resume)).rejects.toThrow(ERROR);
    }
    expect(store.mint({ ...binding(), runId: "new" })).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("rejects capacity overflow without displacing valid state or issuing a second handle for the same checkpoint", async () => {
    const { store } = fixture(1);
    const token = store.mint(binding());
    expect(store.mint(binding())).toBe(token);
    expect(() => store.mint({ ...binding(), context: {} })).toThrow(ERROR);
    expect(() => store.mint({ ...binding(), runId: "another-run" })).toThrow(ERROR);
    await expect(store.attempt(token, binding(), answers(), allow, result)).resolves.toEqual(result());
    expect(() => store.mint({ ...binding(), runId: "another-run" })).toThrow(ERROR);
  });

  it("isolates caller mutations after mint and answer mutations before asynchronous authorization completes", async () => {
    const { store } = fixture();
    const original = binding(), expected = binding();
    const token = store.mint(original);
    (original.arguments as { input: { name: string } }).input.name = "changed";
    (original.context as { locale: string }).locale = "changed";
    await expect(store.attempt(token, original, answers(), allow, result)).rejects.toThrow(ERROR);
    const decision = deferred<boolean>(), supplied = answers();
    const resume = vi.fn((saved: McpContinuationBinding, accepted: unknown) => {
      expect(saved).toEqual(expected);
      expect(accepted).toEqual(answers());
      return result();
    });
    const pending = store.attempt(token, expected, supplied, () => decision.promise, resume);
    supplied.approval.approved = false;
    decision.resolve(true);
    await expect(pending).resolves.toEqual(result());
    await expect(store.attempt(token, expected, supplied, allow, resume)).rejects.toThrow(ERROR);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("claims synchronously and shares one operation/outcome for concurrent canonical-equivalent answers", async () => {
    const { store } = fixture();
    const token = store.mint(binding());
    const gate = deferred<unknown>(), started = deferred<void>();
    const resume = vi.fn(() => { started.resolve(); return gate.promise; });
    const authorize = vi.fn(allow);
    const first = store.attempt(token, binding(), answers(), authorize, resume);
    const second = store.attempt(token, binding(), { approval: { approved: true, nodeId: "node-A" } }, authorize, resume);
    await started.promise;
    expect(resume).toHaveBeenCalledTimes(1);
    await expect(store.attempt(token, binding(), { approval: { approved: false, nodeId: "node-A" } }, authorize, resume)).rejects.toThrow(ERROR);
    gate.resolve(result());
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(result());
    expect(b).toBe(a);
    expect(await store.attempt(token, binding(), answers(), authorize, resume)).toBe(a);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(authorize.mock.calls).toHaveLength(3);
  });

  it("claims before reentrant authorization can attempt a second write", async () => {
    const { store } = fixture();
    const token = store.mint(binding()), resume = vi.fn(result);
    let duplicate: Promise<unknown> | undefined;
    const authorize = (_saved: McpContinuationBinding, phase: "execute" | "replay") => {
      if (phase === "execute") duplicate = store.attempt(token, binding(), answers(), allow, resume);
      return true;
    };
    await expect(store.attempt(token, binding(), answers(), authorize, resume)).resolves.toEqual(result());
    expect(duplicate).toBeDefined();
    await expect(duplicate!).resolves.toEqual(result());
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("rechecks authorization on cached replay without damaging the retained outcome after refusal", async () => {
    const { store } = fixture();
    const token = store.mint(binding()), resume = vi.fn(result);
    const authorize = vi.fn((_saved: McpContinuationBinding, _phase: "execute" | "replay") => true);
    await store.attempt(token, binding(), answers(), authorize, resume);
    const deny = vi.fn(() => false);
    await expect(store.attempt(token, binding(), answers(), deny, resume)).rejects.toThrow(ERROR);
    await expect(store.attempt(token, binding(), answers(), () => { throw new Error("synthetic-private-error"); }, resume)).rejects.toThrow(ERROR);
    await store.attempt(token, binding(), answers(), authorize, resume);
    expect(authorize.mock.calls.map((call) => call[1])).toEqual(["execute", "replay"]);
    expect(deny).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("requires authorization at runtime and an explicit true, never undefined or a truthy object", async () => {
    for (const decision of [false, undefined, { allow: true }]) {
      const { store } = fixture();
      const token = store.mint(binding()), resume = vi.fn(result);
      await expect(store.attempt(token, binding(), answers(), () => decision as boolean, resume)).rejects.toThrow(ERROR);
      await expect(store.attempt(token, binding(), answers(), allow, resume)).rejects.toThrow(ERROR);
      expect(resume).not.toHaveBeenCalled();
    }
    const { store } = fixture(), resume = vi.fn(result);
    // @ts-expect-error The authorization callback is mandatory even for replays.
    await expect(store.attempt(store.mint(binding()), binding(), answers(), undefined, resume)).rejects.toThrow(ERROR);
    expect(resume).not.toHaveBeenCalled();
  });

  it("uses the mandatory callback to refuse a stale real checkpoint and latches authorization failures", async () => {
    const { store } = fixture();
    const token = store.mint(binding()), resume = vi.fn(result);
    const current = "checkpoint-2";
    const validate = vi.fn((saved: McpContinuationBinding) => saved.checkpointId === current);
    await expect(store.attempt(token, binding(), answers(), validate, resume)).rejects.toThrow(ERROR);
    await expect(store.attempt(token, binding(), answers(), allow, resume)).rejects.toThrow(ERROR);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
  });

  it.each(["throw", "reject", "unknown", "bad-result"] as const)("retains %s execution failure and never automatically retries", async (mode) => {
    const { store } = fixture();
    const token = store.mint(binding());
    const resume = vi.fn(() => {
      if (mode === "throw") throw new Error("synthetic-private-error");
      if (mode === "bad-result") return undefined;
      return Promise.reject(mode === "unknown" ? { outcome: "unknown", secret: "synthetic-only" } : new Error("synthetic-private-error"));
    });
    const first = store.attempt(token, binding(), answers(), allow, resume);
    const second = store.attempt(token, binding(), answers(), allow, resume);
    const settled = await Promise.allSettled([first, second]);
    for (const item of settled) {
      expect(item.status).toBe("rejected");
      if (item.status === "rejected") expect(item.reason.message).toBe(ERROR);
    }
    await expect(store.attempt(token, binding(), answers(), allow, resume)).rejects.toThrow(ERROR);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("keeps an in-flight expired claim at capacity until settlement and cannot execute it again", async () => {
    const { store, setTime } = fixture(1);
    const token = store.mint(binding()), gate = deferred<unknown>(), started = deferred<void>();
    const resume = vi.fn(() => { started.resolve(); return gate.promise; });
    const pending = store.attempt(token, binding(), answers(), allow, resume);
    const rejected = expect(pending).rejects.toThrow(ERROR);
    await started.promise;
    setTime(100);
    expect(() => store.mint({ ...binding(), runId: "new-run" })).toThrow(ERROR);
    await expect(store.attempt(token, binding(), answers(), allow, resume)).rejects.toThrow(ERROR);
    gate.resolve(result());
    await rejected;
    expect(store.mint({ ...binding(), runId: "new-run" })).not.toBe(token);
    await expect(store.attempt(token, binding(), answers(), allow, resume)).rejects.toThrow(ERROR);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it.each(["expire", "close"] as const)("rechecks lifetime after delayed authorization: %s", async (mode) => {
    const { store, setTime } = fixture(1);
    const token = store.mint(binding()), decision = deferred<boolean>(), entered = deferred<void>();
    const resume = vi.fn(result);
    const pending = store.attempt(token, binding(), answers(), () => { entered.resolve(); return decision.promise; }, resume);
    const rejected = expect(pending).rejects.toThrow(ERROR);
    await entered.promise;
    if (mode === "expire") {
      setTime(100);
      expect(() => store.mint({ ...binding(), runId: "new-run" })).toThrow(ERROR);
    } else store.close();
    decision.resolve(true);
    await rejected;
    expect(resume).not.toHaveBeenCalled();
  });

  it("closes idempotently, invalidates existing handles and blocks a scheduled operation before callbacks", async () => {
    const { store } = fixture();
    const token = store.mint(binding()), authorize = vi.fn(allow), resume = vi.fn(result);
    const pending = store.attempt(token, binding(), answers(), authorize, resume);
    const rejected = expect(pending).rejects.toThrow(ERROR);
    store.close(); store.close();
    await rejected;
    expect(authorize).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(() => store.mint(binding())).toThrow(ERROR);
    await expect(store.attempt(token, binding(), answers(), allow, resume)).rejects.toThrow(ERROR);
  });

  it("isolates and freezes retained results; bounds invalid results without retrying the accepted write", async () => {
    const { store } = fixture();
    const token = store.mint(binding()), output = { nested: { count: 1 } };
    const resume = vi.fn(() => output);
    const saved = await store.attempt(token, binding(), answers(), allow, resume);
    output.nested.count = 2;
    expect(Object.isFrozen(saved)).toBe(true);
    expect(Object.isFrozen((saved as typeof output).nested)).toBe(true);
    expect(await store.attempt(token, binding(), answers(), allow, resume)).toEqual({ nested: { count: 1 } });
    const next = { ...binding(), runId: "large-result" }, large = vi.fn(() => "x".repeat(65_537));
    const nextToken = store.mint(next);
    await expect(store.attempt(nextToken, next, answers(), allow, large)).rejects.toThrow(ERROR);
    await expect(store.attempt(nextToken, next, answers(), allow, large)).rejects.toThrow(ERROR);
    expect(large).toHaveBeenCalledTimes(1);
  });

  it("retains immutable caller/tool/input/context across checkpoint rounds while state is retained", async () => {
    const { store } = fixture();
    const first = binding(), token = store.mint(first);
    await store.attempt(token, first, answers(), allow, result);
    const next = { ...binding(), checkpointId: "checkpoint-2" };
    for (const change of [{ caller: "other" }, { tool: "other" }, { arguments: {} }, { context: {} }]) {
      expect(() => store.mint({ ...next, ...change })).toThrow(ERROR);
    }
    const nextToken = store.mint(next);
    expect(nextToken).not.toBe(token);
    const resume = vi.fn(() => ({ status: "succeeded" }));
    await expect(store.attempt(nextToken, next, answers(), allow, resume)).resolves.toEqual({ status: "succeeded" });
    await expect(store.attempt(token, first, answers(), allow, resume)).resolves.toEqual(result());
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid or oversized answers before claiming, then accepts valid answers", async () => {
    const { store } = fixture();
    const token = store.mint(binding()), resume = vi.fn(result), authorize = vi.fn(allow);
    for (const value of [undefined, { omitted: undefined }, { data: "x".repeat(65_537) }]) {
      await expect(store.attempt(token, binding(), value, authorize, resume)).rejects.toThrow(ERROR);
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    await expect(store.attempt(token, binding(), answers(), authorize, resume)).resolves.toEqual(result());
  });
});


describe("scoped opaque continuation resolution", () => {
  const scope = () => {
    const { runId: _run, checkpointId: _checkpoint, ...value } = binding();
    return value;
  };
  it("returns the frozen server-owned run/checkpoint only to the exact authenticated scope", () => {
    const { store } = fixture(), original = binding(), token = store.mint(original);
    const resolved = store.resolve(token, scope());
    expect(resolved).toEqual(original);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.arguments)).toBe(true);
    for (const change of [{ caller: "other" }, { tool: "other" }, { arguments: {} }, { context: null }]) {
      expect(() => store.resolve(token, { ...scope(), ...change })).toThrow(ERROR);
    }
    expect(() => store.resolve(token, { ...scope(), runId: "client-selected" } as ReturnType<typeof scope>)).toThrow(ERROR);
    expect(store.resolve(token, scope())).toBe(resolved);
  });
  it("keeps resolution non-consuming and canonical without flattening context", async () => {
    const { store } = fixture(), original = binding(), token = store.mint(original);
    const reordered = { context: { nested: [true, null, 3], locale: "en" }, arguments: original.arguments,
      tool: original.tool, caller: original.caller };
    expect(store.resolve(token, reordered)).toEqual(original);
    expect(await store.attempt(token, store.resolve(token, reordered), answers(), allow, result)).toEqual(result());
    expect(store.resolve(token, reordered)).toEqual(original); // Replay does not need a waiting checkpoint.
  });
  it("uniformly rejects missing, tampered, expired, foreign and disposed handles", () => {
    const { store, setTime } = fixture(), token = store.mint(binding());
    for (const value of ["", "run-A", "x".repeat(43), undefined, null]) {
      expect(() => store.resolve(value as string, scope())).toThrow(ERROR);
    }
    expect(() => fixture().store.resolve(token, scope())).toThrow(ERROR);
    setTime(100);
    expect(() => store.resolve(token, scope())).toThrow(ERROR);
    store.close();
    expect(() => store.resolve(token, scope())).toThrow(ERROR);
  });
});
