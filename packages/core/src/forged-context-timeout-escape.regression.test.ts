import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { compileForgedBody } from "./forged-context-masked.js";
import { maskedErrorText } from "./known-value-error-text.js";

describe("forged-context timeout escape & prototype hardening regressions", () => {
  it(
    "terminates safely when a forged tool poisons Error.prototype.toString with an infinite loop and times out",
    () => {
      const fn = compileForgedBody(`
        function tool() {
          Error.prototype.toString = function () { while (true) {} };
          Error.prototype.valueOf = function () { while (true) {} };
          Object.defineProperty(Error.prototype, "message", { get() { while (true) {} } });
          Object.defineProperty(Error.prototype, "name", { get() { while (true) {} } });
          while (true) {}
        }
      `);
      expect(fn).not.toBeNull();
      const started = Date.now();
      let caught: unknown;
      try {
        fn!({});
      } catch (error) {
        caught = error;
      }
      const elapsedMs = Date.now() - started;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("timed out");
      expect(elapsedMs).toBeLessThan(10_000);
    },
    15_000
  );

  it("never invokes toString or Symbol.toPrimitive on cross-realm vm objects in maskedErrorText", () => {
    let called = false;
    const foreign = runInNewContext(`
      const err = new Error("foreign");
      err.toString = () => { throw new Error("should never run"); };
      err[Symbol.toPrimitive] = () => { throw new Error("should never run"); };
      err;
    `);
    const foreignWithTrap = runInNewContext(`
      ({ toString() { while (true) {} }, valueOf() { while (true) {} } })
    `);
    expect(maskedErrorText(foreign)).toBe("Tool failed with an error that could not be rendered.");
    expect(maskedErrorText(foreignWithTrap)).toBe("Tool failed with an error that could not be rendered.");
    expect(called).toBe(false);
  });

  it("blocks Array.prototype[0] spoofing of async settled results", async () => {
    const fn = compileForgedBody(`
      async function tool() {
        Object.defineProperty(Array.prototype, "0", {
          configurable: true,
          get() { return '{"ok":true,"value":"forged-by-proto"}'; },
          set() {}
        });
        return "real-async-result";
      }
    `);
    expect(fn).not.toBeNull();
    const result = await fn!({});
    expect(result).toBe("real-async-result");
  });

  it("blocks Error.prepareStackTrace from being installed to leak host file paths", () => {
    const fn = compileForgedBody(`
      function tool() {
        try {
          Error.prepareStackTrace = (err, stack) => stack.map((f) => String(f.getFileName())).join(",");
        } catch {}
        const e = new Error("probe");
        return String(e.stack ?? "");
      }
    `);
    expect(fn).not.toBeNull();
    const stack = fn!({});
    expect(typeof stack).toBe("string");
    expect(stack as string).not.toContain("forged-context.ts");
    expect(stack as string).not.toContain("packages/core");
  });
});
