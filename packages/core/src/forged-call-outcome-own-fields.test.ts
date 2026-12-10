import { describe, expect, it } from "vitest";
import { forgedCallFailure, settleForgedCall } from "./forged-call-outcome.js";
import { EMPTY_PROBE_REASON, judgeAdmissionProbe } from "./forge-admission-probe.js";
import { admissionProbePasses } from "./runtime-tool-forge.js";
import type { ForgedTest } from "./tool-forge-loop.js";

function withInherited<T>(key: string, value: unknown, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
  try {
    Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value });
    return run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, key);
    else Object.defineProperty(Object.prototype, key, previous);
  }
}

describe("NO-PROTO-6 round 4: forged call failure fields", () => {
  // At 4b09d12ea8 both polluted cases return null: the synthetic {} results become inconclusive failures.
  it.each([["error", "inherited failure"], ["ok", false]] as const)("%s on Object.prototype cannot admit empty synthetic results", (key, value) => {
    const tests: ForgedTest[] = [{ name: "one working input", input: { n: 9 }, assertion: "equals", expected: 1 }];
    const probe = () => admissionProbePasses((input) => input["n"] === 9 ? 1 : {}, { n: { type: "number" } }, tests);
    const clean = probe();
    expect(clean).toBe(EMPTY_PROBE_REASON);
    const polluted = withInherited(key, value, probe);
    expect(polluted).toBe(clean);
    expect(withInherited(key, value, () => forgedCallFailure({}))).toBeUndefined();
  });

  it("an inherited message cannot replace a genuine failure's fallback text", () => {
    const value = { ok: false };
    const clean = forgedCallFailure(value);
    expect(clean).toBe('{"ok":false}');
    expect(withInherited("message", "not the body's message", () => forgedCallFailure(value))).toBe(clean);
  });

  it("settles an empty own result as empty, not as an inherited failure", () => {
    const outcomes: string[] = [];
    const value = {};
    const result = withInherited("error", "inherited failure", () => settleForgedCall("empty", value, (outcome) => outcomes.push(outcome)));
    expect(result).toBe(value);
    expect(outcomes).toEqual(["empty"]);
  });

  it.each([
    [{ error: "declared error" }, "declared error"],
    [{ error: { code: "bad" } }, '{"code":"bad"}'],
    [{ ok: false, message: "declared message" }, "declared message"],
    [{ ok: false, error: "preferred", message: "unused" }, "preferred"],
    [{ error: null }, undefined],
    [{ error: "" }, undefined],
    [{ error: false }, undefined],
  ] as const)("preserves declared own/base failure semantics for %j", (fields, expected) => {
    // Base declarations remain supported by the classifier; canonical admission separately refuses non-plain results.
    expect(forgedCallFailure(fields)).toBe(expected);
    expect(forgedCallFailure(Object.create(fields))).toBe(expected);
  });

  it("reads each declared getter once with its original receiver", () => {
    const reads = { error: 0, ok: 0, message: 0 };
    const receivers: unknown[] = [];
    const value = Object.create({
      get error() { reads.error += 1; receivers.push(this); return undefined; },
      get ok() { reads.ok += 1; receivers.push(this); return false; },
      get message() { reads.message += 1; receivers.push(this); return "declared message"; },
    });
    expect(forgedCallFailure(value)).toBe("declared message");
    expect(reads).toEqual({ error: 1, ok: 1, message: 1 });
    expect(receivers).toEqual([value, value, value]);
  });

  it("canonical validation still refuses accessors before the failure classifier can invoke them", () => {
    let reads = 0;
    const value = { get error() { reads += 1; return "declared error"; } };
    const verdict = judgeAdmissionProbe([{ probe: { input: { n: 1 }, source: "synthetic" }, observation: { kind: "value", value } }], undefined);
    expect(verdict).toContain("non-canonical observation:");
    expect(reads).toBe(0);
  });
});
