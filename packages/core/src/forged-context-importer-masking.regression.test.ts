import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { compileImplementation } from "./forge-compile.js";
import { restoreForgedToolDefinition } from "./forged-tool-restore.js";
import { makeForgedToolRecord } from "./forged-tool-persistence.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests, secretValueSpellingsOf } from "./provider-secret-mask.js";
import type { JsonObject } from "./types.js";

afterEach(() => { resetKnownSecretValuesSourcesForTests(); });
function known(): string {
  const value = ["synthetic", "forged", "importer", "0123456789abcdef"].join("-");
  registerKnownSecretValuesSource(() => [value]);
  return value;
}
function safe(value: unknown, key: string): void {
  const text = value instanceof Error ? [value.name, value.message, String(value), value.stack ?? ""].join("\n")
    : typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  for (const spelling of secretValueSpellingsOf(key)) expect(text).not.toContain(spelling);
}
async function caught(work: () => unknown): Promise<unknown> {
  try { await work(); } catch (error) { return error; }
  throw new Error("expected the named forged fixture to fail");
}
type Callable = (input: JsonObject) => unknown;
interface Boundary {
  compileForgedBody(code: string): Callable | null;
  forgedBodyParses(code: string): boolean;
  forgedBodySymbol(code: string): string | undefined;
  forgedContextsCreated(): number;
  forgedContextReport(fn: unknown): unknown;
}
// Resolve the actual import edge, so the SAME test file executes on RED without the new wrapper.
// No mock module, dynamically generated forge, arrow fixture or null-call failure can satisfy it.
async function edge(path: string): Promise<{ specifier: string; api: Boundary }> {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const specifier = /["'](\.\/forged-context(?:-masked)?\.js)["']/.exec(source)?.[1];
  if (specifier === undefined) throw new Error(`missing forged context importer: ${path}`);
  return { specifier, api: await import(specifier) as Boundary };
}
const importers = [
  "agent-toolkit-forged-approval.test.ts",
  "agent-toolkit.test.ts",
  "forge-compile.ts",
  "forge-engine-no-codegen.conformance.test.ts",
  "forged-context-realm.test.ts",
  "forged-tool-context.test.ts",
  "forged-tool-restore.ts",
  "runtime-tool-forge-restore-approval.test.ts"
] as const;

describe("forged-context importer masking census", () => {
  it.each(importers)("RED import edge %s masks before its first consumer", async (path) => {
    const key = known(), { specifier, api } = await edge(path), before = api.forgedContextsCreated();
    const fn = api.compileForgedBody("function tool(input) { if (input.kind === 'string') throw input.k; const e = new TypeError('message <' + input.k + '>'); e.name = 'name <' + input.k + '>'; throw e; }");
    expect(fn).not.toBeNull();
    expect(api.forgedContextsCreated()).toBe(before + 1);
    expect(api.forgedContextReport(fn)).toEqual({ codeGenerationFromStrings: false, wasmCodeGeneration: false });
    const thrown = await caught(() => fn!({ kind: "string", k: key }));
    expect(typeof thrown).toBe("string"); expect(thrown).toContain("[redacted]"); safe(thrown, key);
    const error = await caught(() => fn!({ kind: "error", k: key }));
    expect(error).toBeInstanceOf(Error); expect(error).not.toBeInstanceOf(TypeError);
    expect((error as Error).name).toBe("name <[redacted]>");
    expect((error as Error).message).toBe("message <[redacted]>"); safe(error, key);
    expect(api.forgedBodyParses("function tool(input) { return input; }")).toBe(true);
    // This assertion is RED even on bases already masking settle(): raw metadata consumers must move too.
    expect(specifier).toBe("./forged-context-masked.js");
  });

  it("forge-compile runtime path masks host serializer errors before the returned callable rejects", async () => {
    const key = known(), fn = compileImplementation("function tool(input) { return input; }");
    expect(fn).not.toBeNull(); let calls = 0;
    const error = await caught(() => fn!({ toJSON() { calls++; throw new TypeError(key); } } as unknown as JsonObject));
    expect(calls).toBe(1); expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("the forged tool's input is not JSON-serialisable: [redacted]"); safe(error, key);
  });

  it("forged-tool-restore runtime parse path masks a hostile source error before deferred restoration sees it", async () => {
    const key = known(); let trims = 0;
    const code = { trim() { trims++; throw new Error(key); } } as unknown as string;
    const record = makeForgedToolRecord({ name: "importer_mask_control", description: "Synthetic control", code: "function tool(input) { return input; }", inputSchemaProperties: {} });
    const error = await caught(() => restoreForgedToolDefinition({ ...record, code }, { annotations: {} }));
    expect(trims).toBe(1); expect(error).toBeInstanceOf(Error); safe(error, key);
    expect((error as Error).message).toContain("[redacted]");
  });

  it.each(["sync", "async"] as const)("%s thrown strings and every built-in error subclass are masked", async (kind) => {
    const key = known(), { api } = await edge("forge-compile.ts");
    for (const name of ["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError"] as const) {
      const fn = api.compileForgedBody(`${kind === "async" ? "async " : ""}function tool(input) { throw new ${name}(input.k); }`);
      expect(fn).not.toBeNull();
      const error = await caught(() => fn!({ k: key }));
      const constructors = { Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError };
      expect(error).toBeInstanceOf(constructors[name]); expect((error as Error).name).toBe(name);
      expect((error as Error).message).toBe("[redacted]"); safe(error, key);
    }
    const fn = api.compileForgedBody(`${kind === "async" ? "async " : ""}function tool(input) { throw input.k; }`);
    expect(fn).not.toBeNull(); expect(await caught(() => fn!({ k: key }))).toBe("[redacted]");
  });

  it("constructor selection uses the withheld name, not the raw Error subtype", async () => {
    // Registered values below 16 characters are intentionally not admitted; use an incomplete source.
    registerKnownSecretValuesSource(() => ({ values: [], complete: false }));
    const { api } = await edge("forge-compile.ts"), fn = api.compileForgedBody("function tool() { throw new TypeError('ordinary'); }");
    expect(fn).not.toBeNull(); const error = await caught(() => fn!({}));
    expect(error).toBeInstanceOf(Error); expect(error).not.toBeInstanceOf(TypeError);
    expect((error as Error).name).toBe(""); expect((error as Error).message).toBe("[redacted]");
  });

  it("hostile serializer rendering retains TypeError fallback and invokes input serialization only once", async () => {
    known(); const { api } = await edge("forge-compile.ts");
    const fn = api.compileForgedBody("function tool(input) { return input; }"); expect(fn).not.toBeNull(); let calls = 0;
    const error = await caught(() => fn!({ toJSON() { calls++; throw { toString() { throw new Error("cannot render"); } }; } } as unknown as JsonObject));
    expect(calls).toBe(1); expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("the forged tool's input is not JSON-serialisable: Tool failed with an error that could not be rendered.");
    const result = fn!({ toJSON() { calls++; return { reached: 7 }; } } as unknown as JsonObject);
    expect(result).toEqual({ reached: 7 }); expect(calls).toBe(2);
  });

  it.each(["sync", "async"] as const)("%s successful data and ordinary primitive throws retain their shape", async (kind) => {
    const key = known(), { api } = await edge("forge-compile.ts");
    const fn = api.compileForgedBody(`${kind === "async" ? "async " : ""}function tool(input) { if (input.fail) throw input.value; return input.value; }`);
    expect(fn).not.toBeNull();
    for (const value of [null, false, true, 0, 7, -9]) expect(await caught(() => fn!({ fail: true, value }))).toBe(value);
    expect(await fn!({ fail: false, value: { payload: key, ok: true } })).toEqual({ payload: key, ok: true });
  });

  it.each(["sync", "async"] as const)("%s returned failure envelope is projected before its consumer", async (kind) => {
    const key = known(), { api } = await edge("forge-compile.ts");
    const fn = api.compileForgedBody(`${kind === "async" ? "async " : ""}function tool(input) { return { ok: false, error: { name: input.k, message: input.k } }; }`);
    expect(fn).not.toBeNull(); const result = await fn!({ k: key }); safe(result, key);
    expect(result).toEqual({ ok: false, error: { name: "[redacted]", message: "[redacted]" } });
  });

  it("parse and symbol exports mask source failures, and load failures still return null", async () => {
    const key = known(), { api } = await edge("forge-compile.ts");
    const code = { trim() { throw key; } } as unknown as string;
    expect(await caught(() => api.forgedBodyParses(code))).toBe("[redacted]");
    expect(await caught(() => api.forgedBodySymbol(code))).toBe("[redacted]");
    expect(await caught(() => api.compileForgedBody(code))).toBe("[redacted]");
    expect(api.compileForgedBody("function tool() { return 1; } throw new Error('load failure');")).toBeNull();
    expect(api.forgedBodyParses("function tool( {")).toBe(false);
    expect(api.forgedContextReport(() => 1)).toBeUndefined();
  });
  it("result serialization and then-accessor errors are masked before surfacing", async () => {
    const key = known(), { api } = await edge("forge-compile.ts");
    for (const body of [
      "function tool(input) { return { [input.k]: function notJson() {} }; }",
      "function tool(input) { return Object.defineProperty({}, 'then', { get: function readThen() { throw new TypeError(input.k); } }); }"
    ]) {
      const fn = api.compileForgedBody(body); expect(fn).not.toBeNull();
      const error = await caught(() => fn!({ k: key }));
      expect(error).toBeInstanceOf(TypeError); expect((error as Error).message).toContain("[redacted]"); safe(error, key);
    }
    const fn = api.compileForgedBody("function tool(input) { return input; }"); expect(fn).not.toBeNull();
    expect(await caught(() => fn!({ toJSON() { return undefined; } } as unknown as JsonObject))).toBeInstanceOf(TypeError);
  });

  it("Route-B preserves a non-string thrown number even when its spelling is known", async () => {
    const key = ["12345678", "90123456"].join(""); registerKnownSecretValuesSource(() => [key]);
    const { api } = await edge("forge-compile.ts"), fn = api.compileForgedBody("function tool(input) { throw input.n; }");
    expect(fn).not.toBeNull(); expect(await caught(() => fn!({ n: Number(key) }))).toBe(Number(key));
  });

  it("async rejection retains values known before the callable returned", async () => {
    const key = ["synthetic", "rejection", "snapshot", "0123456789abcdef"].join("-");
    let values = [key]; registerKnownSecretValuesSource(() => values);
    const { api } = await edge("forge-compile.ts");
    const fn = api.compileForgedBody("async function tool(input) { throw input.k; }"); expect(fn).not.toBeNull();
    const pending = fn!({ k: key }); expect(pending).toBeInstanceOf(Promise);
    values = [];
    expect(await caught(() => pending)).toBe("[redacted]");
  });

  it.each(["sync", "async"] as const)("%s retains entry values across host serializer rotation", async (kind) => {
    const key = ["synthetic", "entry", "snapshot", "0123456789abcdef"].join("-");
    let values = [key]; registerKnownSecretValuesSource(() => values);
    const { api } = await edge("forge-compile.ts");
    const fn = api.compileForgedBody(`${kind === "async" ? "async " : ""}function tool(input) { throw input.k; }`); expect(fn).not.toBeNull();
    const error = await caught(() => fn!({ toJSON() { values = []; return { k: key }; } } as unknown as JsonObject));
    expect(error).toBe("[redacted]"); safe(error, key);
  });

});
