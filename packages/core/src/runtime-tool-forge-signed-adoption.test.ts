// NOT_RUN by the writer. All imports exist at f3577def1d; the red failure is an adoption assertion.
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import { verifyOmegaSkillArtifact, type OmegaSkillArtifact } from "./skill-artifact.js";
import { createEd25519SkillSigner, isBuiltinSkillSignatureVerifier } from "./skill-signing.js";
import {
  runForgeLoop,
  type ForgeLoopOptions,
  type ForgeLoopResult,
  type IterativeCodegenPort
} from "./tool-forge-loop.js";

// Observe the runtime/loop boundary without replacing the real loop, validators or admission gate.
vi.mock("./tool-forge-loop.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tool-forge-loop.js")>();
  return { ...actual, runForgeLoop: vi.fn(actual.runForgeLoop) };
});
afterEach(() => { vi.mocked(runForgeLoop).mockClear(); });

const codegen: IterativeCodegenPort = {
  generate: () => ({
    code: "function add_numbers(input) { return { sum: input.a + input.b }; }",
    description: "Adds two numbers",
    tests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: { sum: 3 } }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};
const input = { capability: "add_numbers", reason: "no adder tool exists", turn: 1 };

function lastOptions(): ForgeLoopOptions {
  const call = vi.mocked(runForgeLoop).mock.calls.at(-1);
  expect(call).toBeDefined();
  return call![1];
}

describe("RuntimeToolForge signed adoption", () => {
  it("adopts and executes a test-passing tool with required built-in signature verification", async () => {
    const forge = new RuntimeToolForge({ codegen });
    const result = await forge.forge(input);

    // At f3577def1d the generated tests pass, but missing verification refuses adoption here.
    expect((result.result as ForgeLoopResult).rounds.map((round) => round.verdict)).toEqual(["pass"]);
    expect(result.adopted).toBe(true);
    const options = lastOptions();
    expect(options.config?.requireSignedArtifact).toBe(true);
    expect(options.verification?.requireSignature).toBe(true);
    expect(isBuiltinSkillSignatureVerifier(options.verification?.verifySignature)).toBe(true);
    expect(options.artifact.provenance?.algorithm).toBe("ed25519");
    expect(verifyOmegaSkillArtifact(options.artifact, options.verification).ok).toBe(true);

    const tool = forge.getRegisteredTool("add_numbers");
    expect(tool).toBeDefined();
    const output = await tool!.execute(
      { a: 20, b: 22, callId: "signed-adoption" } as Parameters<NonNullable<typeof tool>["execute"]>[0],
      {} as Parameters<NonNullable<typeof tool>["execute"]>[1]
    );
    expect(output).toEqual({ sum: 42 });
  });

  it("reuses one signing identity across runs but does not trust another forge instance", async () => {
    const forge = new RuntimeToolForge({ codegen });
    expect((await forge.forge(input)).adopted).toBe(true);
    const first = lastOptions();
    forge.beginRun();
    expect((await forge.forge({ ...input, capability: "add_more", turn: 2 })).adopted).toBe(true);
    const second = lastOptions();
    expect(second.verification?.verifySignature).toBe(first.verification?.verifySignature);
    expect(second.artifact.provenance?.keyFingerprint).toBe(first.artifact.provenance?.keyFingerprint);
    expect(verifyOmegaSkillArtifact(second.artifact, first.verification).ok).toBe(true);

    const otherForge = new RuntimeToolForge({ codegen });
    expect((await otherForge.forge(input)).adopted).toBe(true);
    const other = lastOptions();
    expect(other.artifact.provenance?.keyFingerprint).not.toBe(first.artifact.provenance?.keyFingerprint);
    expect(verifyOmegaSkillArtifact(other.artifact, first.verification).ok).toBe(false);
    expect(verifyOmegaSkillArtifact(first.artifact, other.verification).ok).toBe(false);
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

  it.each(invalidArtifacts)("refuses %s even when the forged code passes its tests", async (_name, corrupt) => {
    const actual = await vi.importActual<typeof import("./tool-forge-loop.js")>("./tool-forge-loop.js");
    let rejected: OmegaSkillArtifact | undefined;
    let verification: ForgeLoopOptions["verification"];
    vi.mocked(runForgeLoop).mockImplementationOnce((gap, options) => {
      rejected = corrupt(options.artifact);
      verification = options.verification;
      // Change only the artifact; the runtime's verifier and the real AND-gate remain in place.
      return actual.runForgeLoop(gap, { ...options, artifact: rejected });
    });
    const forge = new RuntimeToolForge({ codegen });
    const result = await forge.forge(input);
    expect(result.adopted).toBe(false);
    expect((result.result as ForgeLoopResult).rounds.map((round) => round.verdict)).toEqual(["pass"]);
    expect(result.result).toMatchObject({ applied: false, blockedGate: "signature", abandonedReason: "signature" });
    expect(forge.registeredTools()).toEqual([]);
    expect(rejected).toBeDefined();
    expect(verifyOmegaSkillArtifact(rejected!, { requireSignature: true, ...verification }).ok).toBe(false);
  });
});
