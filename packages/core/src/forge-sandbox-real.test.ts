import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeForgedToolInSandbox, runForgedTestInSandbox, type ForgeRuntimeSpec } from "./forge-sandbox-runtime.js";
import { LocalSandbox } from "./sandbox.js";

/** The forge harness against a REAL LocalSandbox and real node child processes, not a mock. */
const SPEC: ForgeRuntimeSpec = { runtime: "sandbox", language: "node" };
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "omega-forge-real-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const sbx = (extra: Record<string, unknown> = {}): LocalSandbox =>
  new LocalSandbox({ mode: "local", root, inheritEnv: false, commandAllowlist: [path.basename(process.execPath), "node"], ...extra } as never);

// The harness calls the interpreter by name (`node`); make the allowlist and PATH both cover it.
const withNode = async <T>(fn: () => Promise<T>): Promise<T> => {
  const prev = process.env["PATH"];
  process.env["PATH"] = `${path.dirname(process.execPath)}${path.delimiter}${prev ?? ""}`;
  try { return await fn(); } finally { process.env["PATH"] = prev; }
};

describe("forged tool in a real sandbox", () => {
  const body = "function tool(input) { return { sum: input.a + input.b, echo: input.s }; }";

  it("executes the body with the input and returns the parsed result", async () => withNode(async () => {
    expect(await executeForgedToolInSandbox(sbx({ inheritEnv: false }), SPEC, body, { a: 2, b: 3, s: "x" })).toEqual({ sum: 5, echo: "x" });
  }));

  it("an input full of shell and quote metacharacters arrives intact and runs nothing", async () => withNode(async () => {
    const nasty = "'; touch pwned; echo \"$(id)\" `id` \\ \n $HOME";
    const out = await executeForgedToolInSandbox(sbx({ inheritEnv: false }), SPEC, body, { a: 1, b: 1, s: nasty });
    expect(out).toEqual({ sum: 2, echo: nasty });
    expect(await sbx().listFiles(".")).not.toContain("pwned");
  }));

  it("equals / throws / matches judge the real output; a thrown error is a pass only for throws", async () => withNode(async () => {
    const s = sbx({ inheritEnv: false });
    const t = (assertion: "equals" | "throws" | "matches", expected: unknown, input = { a: 1, b: 2, s: "hi" }) =>
      runForgedTestInSandbox(s, SPEC, body, { name: "t", input, assertion, expected: expected as never });
    expect(await t("equals", { sum: 3, echo: "hi" })).toBe(true);
    expect(await t("equals", { sum: 4, echo: "hi" })).toBe(false);
    expect(await t("matches", "hi")).toBe(true);
    expect(await t("matches", "zzz")).toBe(false);
    expect(await t("throws", null)).toBe(false);
    const boom = "function tool() { throw new Error('boom'); }";
    expect(await runForgedTestInSandbox(s, SPEC, boom, { name: "b", input: {}, assertion: "throws", expected: null })).toBe(true);
    expect(await runForgedTestInSandbox(s, SPEC, boom, { name: "b", input: {}, assertion: "equals", expected: 1 })).toBe(false);
  }));

  it("a body that prints noise before its result still parses (last line wins); one that prints nothing fails closed", async () => withNode(async () => {
    const s = sbx({ inheritEnv: false });
    const noisy = "function tool(){ console.log('debug line'); return 7; }";
    expect(await executeForgedToolInSandbox(s, SPEC, noisy, {})).toBe(7);
    await expect(executeForgedToolInSandbox(s, SPEC, "function tool(){ process.exit(0); }", {})).rejects.toThrow();
  }));

  it("a runaway body is killed at the timeout and reported, not hung", async () => withNode(async () => {
    const t0 = Date.now();
    await expect(executeForgedToolInSandbox(sbx({ inheritEnv: false }), SPEC, "function tool(){ for(;;){} }", {}, 400)).rejects.toThrow(/timed out|exited/);
    expect(Date.now() - t0).toBeLessThan(8000);
  }));

  it("a spec with no or an unknown language is refused; an unsupported test never passes", async () => {
    await expect(executeForgedToolInSandbox(sbx(), { runtime: "sandbox" }, body, {})).rejects.toThrow(/supported language/);
    await expect(executeForgedToolInSandbox(sbx(), { runtime: "sandbox", language: "ruby" as never }, body, {})).rejects.toThrow(/supported language/);
    expect(await runForgedTestInSandbox(sbx(), { runtime: "sandbox", language: "ruby" as never }, body, { name: "x", input: {}, assertion: "equals", expected: 1 })).toBe(false);
  });

  it("a `throws` test passes only when the body really ran and failed, never when the body could not run", async () => withNode(async () => {
    const throwsT = { name: "t", input: {}, assertion: "throws" as const, expected: null };
    // unsupported language: nothing ran
    expect(await runForgedTestInSandbox(sbx(), { runtime: "sandbox", language: "ruby" as never }, "x", throwsT)).toBe(false);
    // interpreter refused by the sandbox allowlist: nothing ran
    expect(await runForgedTestInSandbox(sbx({ commandAllowlist: ["echo"] }), SPEC, "function tool(){ throw new Error('x'); }", throwsT)).toBe(false);
    // control: the same throwing body in a permitting sandbox does pass
    expect(await runForgedTestInSandbox(sbx(), SPEC, "function tool(){ throw new Error('x'); }", throwsT)).toBe(true);
  }));

  it("equals and matches fail when the body printed the expected value and then exited non-zero", async () => withNode(async () => {
    const s = sbx();
    const bad = "function tool(){ console.log(JSON.stringify(3)); process.exit(1); }";
    for (const assertion of ["equals", "matches"] as const) {
      expect(await runForgedTestInSandbox(s, SPEC, bad, { name: "t", input: {}, assertion, expected: 3 })).toBe(false);
    }
  }));

  it("the body cannot reach the host secrets when the sandbox does not inherit env", async () => withNode(async () => {
    process.env["OMEGA_FORGE_HOST_SECRET"] = "leak-me";
    try {
      const probe = "function tool(){ return process.env.OMEGA_FORGE_HOST_SECRET ?? 'absent'; }";
      expect(await executeForgedToolInSandbox(sbx({ inheritEnv: false }), SPEC, probe, {})).toBe("absent");
    } finally { delete process.env["OMEGA_FORGE_HOST_SECRET"]; }
  }));

  it("20 concurrent executions of different bodies in one sandbox each return their own result", async () => withNode(async () => {
    const s = sbx({ inheritEnv: false });
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => executeForgedToolInSandbox(s, SPEC, `function tool(){ return ${i}; }`, {})));
    expect(out).toEqual(Array.from({ length: 20 }, (_, i) => i));
  }));
});
