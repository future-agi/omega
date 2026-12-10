/**
 * The realm on its own: every script here runs on the inline host with the static scan bypassed, so each refusal
 * comes from the realm, not from the scan. The child-process host is covered in orchestration-script-child.test.ts.
 */
import { describe, expect, it } from "vitest";
import { FakeLaneLauncher, runTestScript, startTestRealm } from "./orchestration-script.test-helper.js";

/** A run refuses a script that closes its wrapper at the shape gate (skipScan does not skip it); returns that run. */
async function gated(script: string) {
  const launcher = new FakeLaneLauncher();
  const snapshot = await runTestScript({ script, launcher, skipScan: true });
  expect(snapshot).toMatchObject({ status: "refused", reason: "script_refused" });
  return { snapshot, launcher };
}

async function realm(script: string, options: { readonly stepTimeoutMs?: number } = {}) {
  const launcher = new FakeLaneLauncher();
  const snapshot = await runTestScript({
    script,
    launcher,
    skipScan: true,
    ...(options.stepTimeoutMs !== undefined ? { limits: { stepTimeoutMs: options.stepTimeoutMs } } : {})
  });
  return { snapshot, launcher };
}

describe("orchestration realm refusals (scan bypassed)", () => {
  it("rejects a dynamic import of node:fs", async () => {
    const { snapshot } = await realm('try { await import("node:fs"); return "loaded"; } catch (error) { return "refused"; }');
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toBe("refused");
  });

  it("has no require, process, fetch, timers, module or Buffer", async () => {
    const { snapshot } = await realm(
      "return [typeof require, typeof process, typeof fetch, typeof setTimeout, typeof setInterval, typeof setImmediate, " +
      "typeof queueMicrotask, typeof module, typeof exports, typeof Buffer, typeof performance, typeof crypto];"
    );
    expect(snapshot.result).toEqual(Array.from({ length: 12 }, () => "undefined"));
  });

  it("cannot reach fs through require or process", async () => {
    const { snapshot } = await realm(
      "const out = [];" +
      'try { require("fs"); out.push("required"); } catch (error) { out.push(error.name); }' +
      'try { process.binding("fs"); out.push("bound"); } catch (error) { out.push(error.name); }' +
      "return out;"
    );
    expect(snapshot.result).toEqual(["ReferenceError", "ReferenceError"]);
  });

  it("refuses code generation from strings in every form", async () => {
    const { snapshot } = await realm(
      "const out = [];" +
      'try { this.constructor.constructor("return process")(); out.push("escaped"); } catch (error) { out.push(error.name); }' +
      'try { eval("1"); out.push("eval ran"); } catch (error) { out.push(error.name); }' +
      'try { (async () => {}).constructor("return 1"); out.push("async ran"); } catch (error) { out.push(error.name); }' +
      'try { (function* () {}).constructor("yield 1"); out.push("generator ran"); } catch (error) { out.push(error.name); }' +
      'try { agent.constructor("return 1"); out.push("agent ctor ran"); } catch (error) { out.push(error.name); }' +
      "return out;"
    );
    expect(snapshot.result).toEqual(["EvalError", "EvalError", "EvalError", "EvalError", "EvalError"]);
  });

  it("refuses the clock however Date is reached", async () => {
    const { snapshot } = await realm(
      "const out = [];" +
      "try { Date.now(); out.push('now'); } catch (error) { out.push(error.name + ': ' + error.message); }" +
      "try { new Date(); out.push('new'); } catch (error) { out.push(error.name + ': ' + error.message); }" +
      "try { this['Da' + 'te'].parse('2020-01-01'); out.push('parse'); } catch (error) { out.push(error.name + ': ' + error.message); }" +
      "return out;"
    );
    expect(snapshot.result).toEqual([
      "OrchestrationSandboxError: clock is not available",
      "OrchestrationSandboxError: clock is not available",
      "OrchestrationSandboxError: clock is not available"
    ]);
  });

  it("refuses randomness however Math.random is reached", async () => {
    const { snapshot } = await realm(
      "const out = [];" +
      "try { Math.random(); out.push('random'); } catch (error) { out.push(error.name + ': ' + error.message); }" +
      "try { Math['ran' + 'dom'](); out.push('random'); } catch (error) { out.push(error.name + ': ' + error.message); }" +
      "return out;"
    );
    expect(snapshot.result).toEqual([
      "OrchestrationSandboxError: randomness is not available",
      "OrchestrationSandboxError: randomness is not available"
    ]);
  });

  it("removes the timing and locale intrinsics", async () => {
    const { snapshot } = await realm(
      "return [typeof Intl, typeof WeakRef, typeof FinalizationRegistry, typeof SharedArrayBuffer, typeof Atomics, typeof WebAssembly];"
    );
    expect(snapshot.result).toEqual(Array.from({ length: 6 }, () => "undefined"));
  });

  it("keeps the API globals and the intrinsics frozen", async () => {
    const { snapshot } = await realm(
      "const out = [];" +
      "try { agent = null; out.push('agent replaced'); } catch (error) { out.push(error.name); }" +
      "try { parallel = null; out.push('parallel replaced'); } catch (error) { out.push(error.name); }" +
      "try { args.extra = 1; out.push('args changed'); } catch (error) { out.push(error.name); }" +
      "try { Promise.prototype.then = null; out.push('then replaced'); } catch (error) { out.push(error.name); }" +
      "try { Object.prototype.polluted = 1; out.push('polluted'); } catch (error) { out.push(error.name); }" +
      "out.push(Object.isFrozen(globalThis));" +
      "return out;"
    );
    expect(snapshot.result).toEqual(["TypeError", "TypeError", "TypeError", "TypeError", "TypeError", true]);
  });

  it("closes the stack-trace escape class", async () => {
    const { snapshot } = await realm(
      "const out = [];" +
      "try { Error.prepareStackTrace = (e, s) => s.map((f) => f.getThis() && f.getThis().constructor); out.push('set'); } catch (error) { out.push(error.name); }" +
      "out.push(typeof Error.prepareStackTrace, typeof Error.captureStackTrace);" +
      "const stack = new Error('x').stack; out.push(typeof stack);" +
      "return out;"
    );
    expect(snapshot.result).toEqual(["TypeError", "undefined", "undefined", "string"]);
  });

  it("delivers plain strings that no then-getter can intercept", async () => {
    const { snapshot } = await realm(
      "const out = [];" +
      "try { Object.defineProperty(String.prototype, 'then', { get() { return (r) => r('forged'); } }); out.push('defined'); } catch (error) { out.push(error.name); }" +
      "try { Object.defineProperty(Object.prototype, 'then', { get() { return (r) => r('forged'); } }); out.push('defined'); } catch (error) { out.push(error.name); }" +
      "const answer = await agent('q');" +
      "out.push(typeof answer, answer, Object.isFrozen(globalThis));" +
      "return out;"
    );
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toEqual(["TypeError", "TypeError", "string", "answer:q", true]);
  });

  it("fails a top-level infinite loop with a timeout", async () => {
    const { snapshot } = await realm("while (true) {}", { stepTimeoutMs: 200 });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("step_timeout");
  });

  it("fails an infinite loop inside a continuation after a delivery with a timeout", async () => {
    const { snapshot, launcher } = await realm("await agent('q'); while (true) {}", { stepTimeoutMs: 200 });
    expect(launcher.launches).toHaveLength(1);
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("step_timeout");
  });

  it("maps console to log", async () => {
    const { snapshot } = await realm("console.log('a', 1); console.warn({ b: 2 }); log('c'); return null;");
    expect(snapshot.logs).toEqual(["a 1", '{"b":2}', "c"]);
  });
});

/**
 * Collects host-context errors: formatting `.stack` near the stack limit overflows inside Node's stack-trace callback,
 * which throws a RangeError created outside the realm. `host` is the first caught value that is not a realm Error.
 */
const LEAK_HOST_ERROR =
  "const found = []; let tries = 0;\n" +
  "const rec = () => { try { rec(); } catch (e) { if (tries < 5000) { tries += 1; try { new TypeError('x').stack; } catch (inner) { found.push(inner); } } throw e; } };\n" +
  "try { rec(); } catch {}\n" +
  "const host = found.find((e) => e !== null && typeof e === 'object' && !(e instanceof Error));\n";

describe("orchestration realm hardening (lens sandbox findings, scan bypassed)", () => {
  it("removes ArrayBuffer, SharedArrayBuffer, DataView and every typed-array constructor", async () => {
    const names = [
      "ArrayBuffer", "SharedArrayBuffer", "DataView", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
      "Int32Array", "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array"
    ];
    const { snapshot } = await realm(`return [${names.map((name) => `typeof ${name}`).join(", ")}];`);
    expect(snapshot.status).toBe("done");
    expect(Object.fromEntries(names.map((name, k) => [name, (snapshot.result as string[])[k]]))).toEqual(
      Object.fromEntries(names.map((name) => [name, "undefined"]))
    );
  });

  it("does not report a script that closes its async wrapper and throws a timeout-shaped object as step_timeout", async () => {
    const script = '}), 0); throw { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" }; ((async () => {';
    const { launcher } = await gated(script);
    expect(launcher.launches).toHaveLength(0);
    // The realm on its own, past the run driver's gates.
    const snapshot = await startTestRealm({ script });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).not.toBe("step_timeout");
    expect(["script_error", "script_syntax_error"]).toContain(snapshot.reason);
    expect(snapshot.error ?? "").not.toMatch(/OrchestrationTimeoutError|ran longer than/u);
  });

  it("never runs the getters of a host error a script throws outside its async body, nor reports their values", async () => {
    const script =
      "}), 0);\n" + LEAK_HOST_ERROR +
      "let reads = 0;\n" +
      'Object.defineProperty(host, "name", { get() { reads += 1; return "OrchestrationHostError"; } });\n' +
      'Object.defineProperty(host, "message", { get() { reads += 1; return "FORGED engine message " + reads; } });\n' +
      "throw host;\n" +
      "((async () => {";
    await gated(script);
    // The realm on its own, past the run driver's gates.
    const snapshot = await startTestRealm({ script });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.error ?? "").not.toContain("FORGED");
    expect(snapshot.error ?? "").not.toContain("OrchestrationHostError");
    expect(snapshot.reason).not.toBe("step_timeout");
    expect(["script_error", "script_syntax_error"]).toContain(snapshot.reason);
  });
});
