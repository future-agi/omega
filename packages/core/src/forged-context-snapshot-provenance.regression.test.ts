import { afterEach, describe, expect, it, vi } from "vitest";
import { compileForgedBody } from "./forged-context-masked.js";
// Exercise the actual public package-root re-export, not only its leaf implementation.
import { compileImplementation } from "./index.js";
import {
  registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests, secretValueSpellingsOf
} from "./provider-secret-mask.js";
import type { JsonObject } from "./types.js";

const ENV = ["OMEGA", "FCTX", "R2", "SYNTHETIC", "API", "KEY"].join("_");
const CURRENT_ENV = ["OMEGA", "FCTX", "R2", "CURRENT", "SYNTHETIC", "API", "KEY"].join("_");
afterEach(() => { vi.unstubAllEnvs(); resetKnownSecretValuesSourcesForTests(); });
const shortValue = (length: number): string => ["R2", "Env", "A93", "Q6X7M8Z"].join("").slice(0, length);
const longValue = (): string => ["R2", "registered", "B64P8N7Q2Z", "control"].join("-");
const bodies = {
  string: "async function tool(input) { throw input.k; }",
  error: "async function tool(input) { const error = new TypeError('message <' + input.k + '>'); error.name = 'name <' + input.k + '>'; throw error; }"
} as const;
type Callable = (input: JsonObject) => unknown;
const compilers: readonly { name: string; compile: (code: string) => Callable | null }[] = [
  { name: "importer wrapper", compile: compileForgedBody },
  { name: "@omega/core index compileImplementation", compile: compileImplementation }
];
function required(compile: (code: string) => Callable | null, body: string): Callable {
  const fn = compile(body);
  expect(fn).not.toBeNull();
  if (fn === null) throw new Error("the named function-declaration fixture must compile");
  return fn;
}
async function rejected(pending: unknown): Promise<unknown> {
  expect(pending).toBeInstanceOf(Promise);
  try { await pending; } catch (error) { return error; }
  throw new Error("the fixture must reject");
}
function safe(error: unknown, key: string): void {
  const text = error instanceof Error
    ? [error.name, error.message, String(error), error.stack ?? ""].join("\n") : String(error);
  for (const spelling of secretValueSpellingsOf(key)) expect(text).not.toContain(spelling);
}
function assertFailure(error: unknown, kind: keyof typeof bodies, key: string): void {
  safe(error, key);
  if (kind === "string") expect(error).toBe("[redacted]");
  else {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("name <[redacted]>");
    expect((error as Error).message).toBe("message <[redacted]>");
  }
}

describe.each(compilers)("snapshot provenance: $name", ({ compile }) => {
  for (const kind of ["string", "error"] as const) {
    it.each([8, 12, 15])(`retains %i-character environment admission for async ${kind}`, async (length) => {
      const key = shortValue(length);
      expect(key.length).toBe(length);
      const fn = required(compile, bodies[kind]);
      vi.stubEnv(ENV, key);
      const pending = fn({ k: key });
      vi.stubEnv(ENV, undefined); // Same synchronous turn, before the rejection observer can run.
      assertFailure(await rejected(pending), kind, key);
    });

    it.each(["environment", "registered-source"] as const)(`captures %s admission during toJSON for async ${kind}`, async (provenance) => {
      const key = provenance === "environment" ? shortValue(12) : longValue();
      let values: string[] = [];
      registerKnownSecretValuesSource(() => values);
      const fn = required(compile, bodies[kind]);
      let calls = 0;
      const pending = fn({ toJSON() {
        calls++;
        if (provenance === "environment") vi.stubEnv(ENV, key);
        else values = [key];
        return { k: key };
      } } as unknown as JsonObject);
      expect(calls).toBe(1);
      values = [];
      vi.stubEnv(ENV, undefined);
      assertFailure(await rejected(pending), kind, key);
    });
  }

  it("unions entry, synchronous return and current admissions", async () => {
    const entry = shortValue(8), late = longValue(), current = ["C93", "Live", "N7QZ"].join("");
    let values: string[] = [];
    registerKnownSecretValuesSource(() => values);
    const fn = required(compile, "async function tool(input) { throw input.entry + '|' + input.late + '|' + input.current; }");
    vi.stubEnv(ENV, entry);
    const pending = fn({ toJSON() {
      vi.stubEnv(ENV, undefined);
      values = [late];
      return { entry, late, current };
    } } as unknown as JsonObject);
    values = [];
    vi.stubEnv(CURRENT_ENV, current);
    const error = await rejected(pending);
    expect(error).toBe("[redacted]|[redacted]|[redacted]");
    for (const key of [entry, late, current]) safe(error, key);
  });

  it.each(["entry", "return", "current"] as const)("fails closed for an incomplete %s source", async (phase) => {
    const fn = required(compile, bodies.string);
    let complete = phase !== "entry";
    registerKnownSecretValuesSource(() => ({ values: [], complete }));
    const pending = fn({ toJSON() {
      complete = phase !== "return";
      return { k: "ordinary diagnostic" };
    } } as unknown as JsonObject);
    complete = phase !== "current";
    expect(await rejected(pending)).toBe("[redacted]");
  });

  it("does not lower the ordinary registered-source floor", async () => {
    const key = shortValue(12);
    registerKnownSecretValuesSource(() => [key]);
    const fn = required(compile, bodies.string);
    expect(await rejected(fn({ k: key }))).toBe(key);
  });

  it("keeps concurrent caller scopes separate and releases completed call snapshots", async () => {
    const key = shortValue(12), fn = required(compile, bodies.string);
    vi.stubEnv(ENV, key);
    const retained = fn({ k: key });
    vi.stubEnv(ENV, undefined);
    const unrelated = fn({ k: key });
    expect(await rejected(retained)).toBe("[redacted]");
    expect(await rejected(unrelated)).toBe(key);
    expect(await rejected(fn({ k: key }))).toBe(key);
  });

  it("retains failure-envelope masking without masking successful authored payloads", async () => {
    const key = shortValue(12);
    const fn = required(compile, "async function tool(input) { return input; }");
    vi.stubEnv(ENV, key);
    const failure = fn({ ok: false, error: key });
    const success = fn({ ok: true, payload: key });
    vi.stubEnv(ENV, undefined);
    expect(await failure).toEqual({ ok: false, error: "[redacted]" });
    expect(await success).toEqual({ ok: true, payload: key });
  });

  it("preserves the Route B non-string primitive throw contract", async () => {
    const key = ["12345678", "9012"].join("");
    const fn = required(compile, "async function tool(input) { throw input.value; }");
    vi.stubEnv(ENV, key);
    const pending = fn({ value: Number(key) });
    vi.stubEnv(ENV, undefined);
    expect(await rejected(pending)).toBe(Number(key));
    for (const value of [null, false, true, 7]) expect(await rejected(fn({ value }))).toBe(value);
  });
});
