// NOT_RUN by the writer. At 83aa8b5e1c the first repair assertion fails, not import/setup.
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryForgedToolStore, ToolHealthLedger, makeForgedToolRecord } from "./forged-tool-persistence.js";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import { verifyOmegaSkillArtifact, type OmegaSkillArtifact } from "./skill-artifact.js";
import { createEd25519SkillSigner, isBuiltinSkillSignatureVerifier } from "./skill-signing.js";
import { runForgeLoop, type ForgeLoopOptions, type IterativeCodegenPort } from "./tool-forge-loop.js";

// Observe the boundary while retaining the real loop, generated-code tests and admission gate.
vi.mock("./tool-forge-loop.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tool-forge-loop.js")>();
  return { ...actual, runForgeLoop: vi.fn(actual.runForgeLoop) };
});
afterEach(async () => {
  const actual = await vi.importActual<typeof import("./tool-forge-loop.js")>("./tool-forge-loop.js");
  vi.mocked(runForgeLoop).mockReset().mockImplementation(actual.runForgeLoop);
});

const codegen: IterativeCodegenPort = {
  generate: () => ({
    code: "function add_numbers(input) { return { sum: input.a + input.b }; }",
    description: "Adds two numbers",
    tests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: { sum: 3 } }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};

function markUnhealthy(health: ToolHealthLedger): void {
  for (let i = 0; i < 6; i += 1) health.recordCall("add_numbers", "empty");
}

function repairFixture() {
  const original = makeForgedToolRecord({
    name: "add_numbers", description: "Adds two numbers", capability: "add_numbers",
    inputSchemaProperties: { a: { type: "number" }, b: { type: "number" } },
    code: "function add_numbers(input) { return undefined; }"
  });
  const store = new InMemoryForgedToolStore([original]);
  const health = new ToolHealthLedger();
  markUnhealthy(health);
  const forge = new RuntimeToolForge({ codegen, store, health, selfHeal: true, maxIterations: 1 });
  return { original, store, health, forge };
}

function lastOptions(): ForgeLoopOptions {
  const call = vi.mocked(runForgeLoop).mock.calls.at(-1);
  expect(call).toBeDefined();
  return call![1];
}

function expectRequiredSignature(options: ForgeLoopOptions): void {
  expect(options.config?.requireSignedArtifact).toBe(true);
  expect(options.verification?.requireSignature).toBe(true);
  expect(isBuiltinSkillSignatureVerifier(options.verification?.verifySignature)).toBe(true);
  expect(options.artifact.provenance?.algorithm).toBe("ed25519");
  expect(verifyOmegaSkillArtifact(options.artifact, options.verification).ok).toBe(true);
}

describe("RuntimeToolForge signed repair", () => {
  it("adopts a passing repair on the first health pass and persists the executable replacement", async () => {
    const { forge, store, health, original } = repairFixture();
    const before = forge.getRegisteredTool("add_numbers");
    const pass = await forge.runHealthPass();

    // Missing signer is caught by runHealthPass at the red revision, leaving this list empty.
    // Fixing only that argument still leaves this assertion red at the signature gate.
    expect(pass.repaired).toEqual(["add_numbers"]);
    expect(pass.failed).toEqual([]);
    expect(pass.skipped).toEqual([]);
    expect(pass.retired).toEqual([]);
    expect(health.get("add_numbers").repairAttempts).toBe(1);
    expectRequiredSignature(lastOptions());

    const saved = store.load().find((record) => record.name === "add_numbers")!;
    expect(saved.version).toBeGreaterThan(original.version);
    expect(saved.retired).not.toBe(true);
    expect(saved.code).toContain("input.a + input.b");
    const repaired = forge.getRegisteredTool("add_numbers");
    expect(repaired).toBeDefined();
    expect(repaired).not.toBe(before);
    expect(await repaired!.execute({ a: 20, b: 22 } as never, {} as never)).toEqual({ sum: 42 });
  });

  it("uses the same instance signing identity for initial forging and later repair", async () => {
    const health = new ToolHealthLedger();
    const forge = new RuntimeToolForge({ codegen, health, store: new InMemoryForgedToolStore(), selfHeal: true });
    expect((await forge.forge({ capability: "add_numbers", reason: "no adder", turn: 1 })).adopted).toBe(true);
    const initial = lastOptions();
    markUnhealthy(health);

    expect((await forge.runHealthPass()).repaired).toEqual(["add_numbers"]);
    const repair = lastOptions();
    expectRequiredSignature(repair);
    expect(repair.verification?.verifySignature).toBe(initial.verification?.verifySignature);
    expect(repair.artifact.provenance?.keyFingerprint).toBe(initial.artifact.provenance?.keyFingerprint);
    expect(verifyOmegaSkillArtifact(repair.artifact, initial.verification).ok).toBe(true);
  });

  const invalidArtifacts: [string, (artifact: OmegaSkillArtifact) => OmegaSkillArtifact][] = [
    ["placeholder provenance", (artifact) => ({
      ...artifact,
      provenance: { signature: "sig:runtime-forge", keyFingerprint: "key:runtime-forge", fingerprint: "fp:add_numbers" }
    })],
    ["a foreign signing key", (artifact) => ({
      ...artifact,
      provenance: createEd25519SkillSigner({ privateKey: generateKeyPairSync("ed25519").privateKey })
        .sign(artifact.skill, artifact.permissions)
    })],
    ["tampered skill content", (artifact) => ({
      ...artifact, skill: { ...artifact.skill, description: "Changed after signing" }
    })],
    ["tampered permissions", (artifact) => ({
      ...artifact, permissions: { ...artifact.permissions, allowExec: true }
    })]
  ];

  it.each(invalidArtifacts)("refuses a repair with %s and restores the prior tool", async (_name, corrupt) => {
    const actual = await vi.importActual<typeof import("./tool-forge-loop.js")>("./tool-forge-loop.js");
    let rejected: OmegaSkillArtifact | undefined;
    vi.mocked(runForgeLoop).mockImplementationOnce((gap, options) => {
      rejected = corrupt(options.artifact);
      return actual.runForgeLoop(gap, { ...options, artifact: rejected });
    });
    const { forge, store, original } = repairFixture();
    const before = forge.getRegisteredTool("add_numbers");
    const pass = await forge.runHealthPass();

    expect(pass.repaired).toEqual([]);
    expect(pass.retired).toEqual([]);
    expect(pass.failed).toEqual([{ name: "add_numbers", reason: "the skill-artifact check refused it" }]);
    expectRequiredSignature(lastOptions());
    expect(rejected).toBeDefined();
    expect(verifyOmegaSkillArtifact(rejected!, lastOptions().verification).ok).toBe(false);
    const loopResult = await vi.mocked(runForgeLoop).mock.results.at(-1)!.value;
    expect(loopResult.rounds.map((round: { verdict: string }) => round.verdict)).toEqual(["pass"]);
    expect(loopResult).toMatchObject({ applied: false, blockedGate: "signature", abandonedReason: "signature" });
    expect(store.load()[0]!.code).toBe(original.code);
    expect(store.load()[0]!.version).toBe(original.version);
    const restored = forge.getRegisteredTool("add_numbers");
    expect(restored).toBeDefined();
    expect(restored).not.toBe(before);
    expect(await restored!.execute({ a: 20, b: 22 } as never, {} as never)).toBeNull();
  });
});
