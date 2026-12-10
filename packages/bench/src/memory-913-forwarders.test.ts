/**
 * 913 FIX7 (LENS-HEAD-r6 F2): the bench arm label and the retrieval-policy forwarder read the answer opt-in
 * as an own DATA property only. An inherited or accessor true never becomes an own true downstream.
 */
import { afterEach, describe, expect, it } from "vitest";

import { evalRetrievalPolicy, systemUnderTest, type RunOptions } from "./memory-eval-run.js";

const KEY = "answerFromRecalledEvidence";
const BASE: RunOptions = {
  datasetRoot: "", cutoffs: [1, 5, 10], graph: false, retrievalMode: "hybrid",
  judgeRuns: 1, contextK: 10, concurrency: 2, runId: "test"
};
const saved = Object.getOwnPropertyDescriptor(Object.prototype, KEY);
afterEach(() => {
  if (saved === undefined) Reflect.deleteProperty(Object.prototype, KEY);
  else Object.defineProperty(Object.prototype, KEY, saved);
});

function withSentinel(): RunOptions {
  return Object.defineProperty({ ...BASE }, KEY, { get() { throw new Error("getter sentinel read"); }, enumerable: true }) as RunOptions;
}

describe("INHERITED_OPTIN_CANNOT_CROSS_BENCH_FORWARDERS", () => {
  it("an inherited true is not forwarded and labels the arm off", () => {
    const options = Object.create({ [KEY]: true }, Object.getOwnPropertyDescriptors(BASE)) as RunOptions;
    expect(Object.hasOwn(evalRetrievalPolicy(options), KEY)).toBe(false);
    expect(systemUnderTest(options)).toContain(`${KEY}=default(off)`);
  });

  it("an Object.prototype true is not forwarded and labels the arm off", () => {
    Object.defineProperty(Object.prototype, KEY, { value: true, configurable: true, writable: true });
    const policy = evalRetrievalPolicy({ ...BASE });
    const label = systemUnderTest({ ...BASE });
    Reflect.deleteProperty(Object.prototype, KEY);
    expect(Object.hasOwn(policy, KEY)).toBe(false);
    expect(label).toContain(`${KEY}=default(off)`);
  });

  it("a getter is never invoked and never forwarded", () => {
    expect(() => evalRetrievalPolicy(withSentinel())).not.toThrow();
    expect(Object.hasOwn(evalRetrievalPolicy(withSentinel()), KEY)).toBe(false);
    expect(systemUnderTest(withSentinel())).toContain(`${KEY}=default(off)`);
  });

  it("controls: own true (even non-enumerable) and own false are the caller's own choice", () => {
    const hidden = Object.defineProperty({ ...BASE }, KEY, { value: true, enumerable: false }) as RunOptions;
    expect(Object.getOwnPropertyDescriptor(evalRetrievalPolicy(hidden), KEY)?.value).toBe(true);
    expect(systemUnderTest(hidden)).toContain(`${KEY}=on`);
    const off = { ...BASE, [KEY]: false } as RunOptions;
    expect(Object.getOwnPropertyDescriptor(evalRetrievalPolicy(off), KEY)?.value).toBe(false);
    expect(systemUnderTest(off)).toContain(`${KEY}=off`);
    expect(Object.hasOwn(evalRetrievalPolicy({ ...BASE }), KEY)).toBe(false);
  });
});
