import { afterEach, describe, expect, it } from "vitest";
import { forgeInProcess, sandboxedForgeBody, sandboxedSmokeFailure } from "./agent-toolkit-forge.js";
import { failedForgedCall, ForgedToolCallError } from "./forged-call-outcome.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests, secretValueSpellingsOf } from "./provider-secret-mask.js";
import type { JsonObject, Sandbox } from "./types.js";

// Route B lens TEM-LENS-F1/F2: forge smoke-test failures travel as successful tool content, so they must carry only
// masked text; a hostile forged error object must never throw an unmasked exception. Synthetic values only.
const MARKER = "[redacted]";

afterEach(() => { resetKnownSecretValuesSourcesForTests(); });

function synthetic(): string {
  const value = ["sk", "agentcc", "forge-smoke-synthetic-0123456789"].join("-");
  expect(value.length).toBeGreaterThanOrEqual(24);
  return value;
}
function known(): string { const key = synthetic(); registerKnownSecretValuesSource(() => [key]); return key; }
function safe(value: unknown, key: string): void {
  const json = JSON.stringify(value) ?? String(value);
  for (const spelling of secretValueSpellingsOf(key)) expect(json).not.toContain(spelling);
}
const REGISTRY = {} as Parameters<typeof forgeInProcess>[0];

describe("forge smoke failures carry only masked known values", () => {
  it("F1 in-process smoke test that throws", async () => {
    const key = known();
    const code = "function tool(input) { throw new Error('upstream <' + input.k + '> rejected'); }";
    const result = await forgeInProcess(REGISTRY, undefined, "smoke_throw", code, { smokeTest: { input: { k: key } } } as JsonObject) as JsonObject;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain(MARKER);
    safe(result, key);
  });

  it("F1 in-process smoke test whose output echoes the value", async () => {
    const key = known();
    const code = "function tool(input) { return input.k; }";
    const result = await forgeInProcess(REGISTRY, undefined, "smoke_got", code, { smokeTest: { input: { k: key }, expected: "other" } } as JsonObject) as JsonObject;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("smoke test failed");
    safe(result, key);
  });

  it("F1 sandboxed smoke test that throws", async () => {
    const key = known();
    const sandbox = { writeFile: async () => {}, run: async () => { throw new Error(`sandbox <${key}> failed`); } } as unknown as Sandbox;
    const body = sandboxedForgeBody("function tool(input) { return input; }");
    expect(body).not.toBeNull();
    const failure = await sandboxedSmokeFailure(sandbox, body!, { k: key }, undefined);
    expect(failure).toBeDefined();
    expect(failure).toContain(MARKER);
    safe(failure, key);
  });

  it("F1 negative control: an ordinary smoke failure is unchanged", async () => {
    const code = "function tool(input) { throw new Error('plain failure'); }";
    const result = await forgeInProcess(REGISTRY, undefined, "smoke_plain", code, { smokeTest: { input: {} } } as JsonObject) as JsonObject;
    expect(result).toEqual({ ok: false, error: "smoke test threw: plain failure" });
  });

  it("F2 a hostile forged error never throws an unmasked exception", () => {
    const key = known();
    const hostile = Object.create(ForgedToolCallError.prototype, {
      toolName: { get() { throw new Error(`getter <${key}>`); } },
      failure: { get() { throw new Error(`getter <${key}>`); } }
    }) as unknown;
    const notes: string[] = [];
    let result: unknown;
    let escaped: unknown;
    try { result = failedForgedCall("hostile_tool", hostile, (outcome) => { notes.push(outcome); }); } catch (error) { escaped = error; }
    expect(escaped).toBeUndefined();
    expect(result).toBeInstanceOf(ForgedToolCallError);
    safe(String(result), key);
    safe((result as Error).message, key);
  });
});
