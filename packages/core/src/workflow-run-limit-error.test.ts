import { beforeAll, describe, expect, it, vi } from "vitest";

type Middleware = typeof import("./runtime-middleware.js");
type Classifier = typeof import("./workflow-run-limit-error.js");
let first: Middleware;
let second: Middleware;
let classifyFirst: Classifier["isWorkflowRunLimitError"];
let classifySecond: Classifier["isWorkflowRunLimitError"];

beforeAll(async () => {
  vi.resetModules();
  first = await import("./runtime-middleware.js");
  classifyFirst = (await import("./workflow-run-limit-error.js")).isWorkflowRunLimitError;
  vi.resetModules();
  second = await import("./runtime-middleware.js");
  classifySecond = (await import("./workflow-run-limit-error.js")).isWorkflowRunLimitError;
  expect(first.OmegaRunLimitExceededError).not.toBe(second.OmegaRunLimitExceededError);
  expect(classifyFirst).not.toBe(classifySecond);
});

describe.each(["OMEGA_MODEL_CALL_LIMIT", "OMEGA_TOOL_CALL_LIMIT"] as const)("%s nominal identity", (code) => {
  const options = { code, limit: 1, attempted: 2, turn: 0 };

  it("recognizes errors constructed by either compatible copy without sharing constructors", () => {
    const errors = [new first.OmegaRunLimitExceededError(options), new second.OmegaRunLimitExceededError(options)];
    expect(errors[0]).not.toBeInstanceOf(second.OmegaRunLimitExceededError);
    expect(errors[1]).not.toBeInstanceOf(first.OmegaRunLimitExceededError);
    for (const error of errors) {
      expect(classifyFirst(error)).toBe(true);
      expect(classifySecond(error)).toBe(true);
    }
  });

  it("rejects full shapes, copied descriptors and borrowed prototypes", () => {
    const genuine = new first.OmegaRunLimitExceededError(options);
    const shape = { ...options, name: genuine.name, message: genuine.message };
    const impostors = [
      shape,
      Object.assign(new Error(genuine.message), shape),
      Object.create(Object.getPrototypeOf(genuine), Object.getOwnPropertyDescriptors(genuine)),
      Object.create(genuine)
    ];
    for (const impostor of impostors) {
      expect(classifyFirst(impostor)).toBe(false);
      expect(classifySecond(impostor)).toBe(false);
    }
  });

  it("retains identity for subclasses that actually run the constructor", () => {
    class DerivedLimitError extends first.OmegaRunLimitExceededError {}
    const error = new DerivedLimitError(options);
    expect(classifyFirst(error)).toBe(true);
    expect(classifySecond(error)).toBe(true);
  });

  it.each([
    ["name", "BudgetExceededError"],
    ["message", "Application budget exhausted"],
    ["code", "APPLICATION_BUDGET"],
    ["limit", "one"],
    ["attempted", "two"],
    ["turn", "first"]
  ])("retains registered identity after application code changes %s", (field, value) => {
    for (const copy of [first, second]) {
      const error = Object.assign(new copy.OmegaRunLimitExceededError(options), { [field]: value });
      expect(classifyFirst(error)).toBe(true);
      expect(classifySecond(error)).toBe(true);
    }
  });

  it("recognizes registered errors without reading mutable fields or invoking their getters", () => {
    for (const copy of [first, second]) {
      const error = new copy.OmegaRunLimitExceededError(options);
      const get = vi.fn(() => { throw new Error("not readable"); });
      for (const field of ["name", "message", "code", "limit", "attempted", "turn"]) {
        Object.defineProperty(error, field, { get });
      }
      expect(classifyFirst(error)).toBe(true);
      expect(classifySecond(error)).toBe(true);
      expect(get).not.toHaveBeenCalled();
    }
  });
});
