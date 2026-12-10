import { afterEach, describe, expect, it } from "vitest";
import { compileImplementation } from "./forge-compile.js";
import { executeForgedToolInSandbox, type ForgeRuntimeSpec } from "./forge-sandbox-runtime.js";
import { runSocietyCapabilityTests, type SocietyCapabilityCode } from "./society-capability-code.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests, secretValueSpellingsOf } from "./provider-secret-mask.js";
import type { JsonObject, Sandbox, SandboxCommandResult } from "./types.js";

// Route B B3 census (TEM-B3-03/04/05): forged and capability code is untrusted, so the text it produces when it
// fails is masked where it re-enters Core (the in-process context's settle, the sandbox runner, the capability
// test report), not at each later exit. Synthetic values only.
const MARKER = "[redacted]";
const PYTHON: ForgeRuntimeSpec = { runtime: "sandbox", language: "python" };

afterEach(() => { resetKnownSecretValuesSourcesForTests(); });

function known(): string {
  const key = ["sk", "agentcc", "forge-producer-synthetic-0123456789"].join("-");
  expect(key.length).toBeGreaterThanOrEqual(24);
  registerKnownSecretValuesSource(() => [key]);
  return key;
}
function safe(value: unknown, key: string): void {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  for (const spelling of secretValueSpellingsOf(key)) expect(text).not.toContain(spelling);
}
async function caught(action: () => unknown): Promise<unknown> {
  try { await action(); } catch (error) { return error; }
  throw new Error("expected a failure");
}
function sandboxAnswering(...results: Partial<SandboxCommandResult>[]): Sandbox {
  let call = 0;
  return {
    writeFile: async () => {},
    run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, ...results[Math.min(call++, results.length - 1)] }) as SandboxCommandResult
  } as unknown as Sandbox;
}

describe("in-process forged bodies: the failure re-enters Core masked (TEM-B3-04)", () => {
  it("an Error keeps its class and carries only the mask", async () => {
    const key = known();
    const impl = compileImplementation("function tool(input) { throw new TypeError('bad <' + input.k + '>'); }");
    const error = await caught(() => impl!({ k: key }));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain(MARKER);
    safe((error as Error).message, key); safe(String(error), key); safe((error as Error).stack ?? "", key);
  });

  it("a thrown string carries only the mask", async () => {
    const key = known();
    const impl = compileImplementation("function tool(input) { throw 'bad <' + input.k + '>'; }");
    const error = await caught(() => impl!({ k: key }));
    expect(typeof error).toBe("string");
    expect(error).toContain(MARKER);
    safe(error, key);
  });

  it("an error name carries only the mask", async () => {
    const key = known();
    const impl = compileImplementation("function tool(input) { const e = new Error('plain'); e.name = 'N' + input.k; throw e; }");
    const error = await caught(() => impl!({ k: key }));
    safe((error as Error).name, key); safe(String(error), key);
  });

  it("negative control: an ordinary failure is unchanged", async () => {
    const impl = compileImplementation("function tool() { throw new RangeError('plain failure'); }");
    const error = await caught(() => impl!({}));
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe("plain failure");
  });
});

describe("sandboxed forged bodies: runner-built errors carry only the mask (TEM-B3-05)", () => {
  it("a non-zero exit with the value on stderr", async () => {
    const key = known();
    const error = await caught(() => executeForgedToolInSandbox(sandboxAnswering({ exitCode: 1, stderr: `Traceback <${key}>` }), PYTHON, "def tool(input):\n  return 1", {}));
    expect((error as Error).message).toContain(MARKER);
    safe((error as Error).message, key); safe(String(error), key);
  });

  it("a dependency install failure with the value on stderr", async () => {
    const key = known();
    const spec: ForgeRuntimeSpec = { ...PYTHON, deps: ["synthetic-package"] };
    const error = await caught(() => executeForgedToolInSandbox(sandboxAnswering({ exitCode: 1, stderr: `install <${key}>` }), spec, "def tool(input):\n  return 1", {}));
    expect((error as Error).message).toContain("dependency install failed");
    safe((error as Error).message, key);
  });

  it("unparseable stdout echoing the value", async () => {
    const key = known();
    const error = await caught(() => executeForgedToolInSandbox(sandboxAnswering({ exitCode: 0, stdout: `not json <${key}>` }), PYTHON, "def tool(input):\n  return 1", {}));
    safe((error as Error).message, key); safe(String(error), key);
  });

  it("negative control: an ordinary non-zero exit is unchanged", async () => {
    const error = await caught(() => executeForgedToolInSandbox(sandboxAnswering({ exitCode: 2, stderr: "plain failure" }), PYTHON, "def tool(input):\n  return 1", {}));
    expect((error as Error).message).toBe("forge-sandbox: tool exited 2: plain failure");
  });
});

describe("society capability test reports carry only the mask (TEM-B3-03)", () => {
  const capability: SocietyCapabilityCode = {
    toolName: "producer_mask_capability", description: "Synthetic capability", inputSchema: { type: "object" } as JsonObject,
    code: "function run(input) { return 1; }", tests: [{ name: "t", input: {}, expected: 1 }]
  };

  it("a runner that throws the value", async () => {
    const key = known();
    const report = await runSocietyCapabilityTests(capability, { run: async () => { throw new Error(`runner <${key}>`); } });
    expect(report.passed).toBe(false);
    expect(report.results[0]!.error).toContain(MARKER);
    safe(report, key);
  });

  it("a runner that returns the value instead of expected", async () => {
    const key = known();
    const report = await runSocietyCapabilityTests(capability, { run: async () => key });
    expect(report.passed).toBe(false);
    safe(report, key);
  });

  it("negative control: an ordinary failure is reported unchanged", async () => {
    const report = await runSocietyCapabilityTests(capability, { run: async () => { throw new Error("plain failure"); } });
    expect(report.results[0]!.error).toBe("plain failure");
  });
});
