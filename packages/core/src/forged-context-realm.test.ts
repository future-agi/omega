// The realm properties the CLI bundle's one reviewed load-site exception relies on (scripts/release/load-sites.mjs
// FORGED_CONTEXT_MODULE_DIGEST; release review of 2026-10-31): a forged body is compiled and run in a
// node:vm context created with code generation from strings and WebAssembly off, and that context holds no host
// objects. node:vm is not a security boundary; these tests pin the settings, not containment.
import { describe, expect, it } from "vitest";
import { compileForgedBody, FORGED_CONTEXT_OPTIONS, forgedContextReport } from "./forged-context-masked.js";

describe("forged-tool realm (fw53 pin)", () => {
  it("is created with exactly these options: code generation from strings and WebAssembly off, no module loader", () => {
    expect(FORGED_CONTEXT_OPTIONS).toEqual({ name: "omega forged tool", codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" });
    expect(Object.keys(FORGED_CONTEXT_OPTIONS)).not.toContain("importModuleDynamically");
    const fn = compileForgedBody("function probe(input) { return input; }");
    expect(fn).not.toBeNull();
    expect(forgedContextReport(fn)).toEqual({ codeGenerationFromStrings: false, wasmCodeGeneration: false });
  });

  it("refuses to turn a string into code inside the realm", async () => {
    const fn = compileForgedBody("function probe() { try { return new Function('return 1')(); } catch (error) { return error instanceof EvalError ? 'refused' : 'other'; } }");
    expect(fn).not.toBeNull();
    expect(await fn!({})).toBe("refused");
  });

  it("exposes no host objects: no process, require, module, Buffer, fetch, timers or global", async () => {
    const fn = compileForgedBody(
      "function probe() { const names = ['process', 'require', 'module', 'exports', 'Buffer', 'fetch', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'global', 'structuredClone', 'URL']; return names.filter((name) => typeof globalThis[name] !== 'undefined'); }"
    );
    expect(fn).not.toBeNull();
    expect(await fn!({})).toEqual([]);
  });

  it("loads no module through import() inside a forged body: the realm has no module loader", async () => {
    const fn = compileForgedBody("async function probe() { try { const fs = await import('node:fs'); return typeof fs.readFileSync === 'function' ? 'loaded' : 'other'; } catch { return 'refused'; } }");
    expect(fn).not.toBeNull();
    // The realm has no module loader, so Node rejects the import(). Whether that rejection lands inside the call
    // (afterEvaluate drains the realm's microtasks; the body returns 'refused') or after it (the call fails as a promise
    // that never settles) depends on Node's loader, so both are accepted; either way no module has loaded by the time
    // the call returns.
    const outcome = await Promise.resolve()
      .then(() => fn!({}))
      .then((value) => value, (error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(outcome).not.toBe("loaded");
    expect(outcome === "refused" || /never settles/.test(String(outcome)), String(outcome)).toBe(true);
  });

  it("does not share the host realm's globalThis", async () => {
    (globalThis as Record<string, unknown>)["__omegaFw53HostMarker"] = "host";
    try {
      const fn = compileForgedBody("function probe() { return typeof globalThis.__omegaFw53HostMarker; }");
      expect(fn).not.toBeNull();
      expect(await fn!({})).toBe("undefined");
    } finally {
      delete (globalThis as Record<string, unknown>)["__omegaFw53HostMarker"];
    }
  });
});
