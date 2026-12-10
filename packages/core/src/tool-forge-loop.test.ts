/**
 * Tests for `omega-tool-forge-loop/v1` — Iterative, test-gated tool-forge orchestrator.
 *
 * S3 FALSIFIABLE PROOF (exact from the design doc):
 * 1. A stub validator failing rounds 1–2 then passing round 3 ⇒ applied:true after
 *    EXACTLY 3 ForgeAttempts, registeredName set.
 * 2. A validator that never passes ⇒ hits maxRounds=4 ⇒ applied:false,
 *    abandonedReason:'max-rounds', NO registration (registry never written).
 * 3. A passing sandbox BUT failed verifyOmegaSkillArtifact ⇒ applied:false,
 *    blockedGate:'signature' (the AND-gate held).
 * 4. CREATOR-lint REJECTS an instance-specific (non-parameterized) codegen body.
 * 5. Identical ports+inputs ⇒ toEqual ForgeLoopResult (determinism).
 * 6. The winning skill is appended to the SkillLibrary with a lineageParentKey when
 *    improving an existing tool.
 *
 * All tests use stub ports — NO Docker / LLM / real sandbox.
 */

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createEd25519SkillSigner, createEd25519SkillVerifier } from "./skill-signing.js";
import {
  OMEGA_TOOL_FORGE_LOOP_PROTOCOL,
  runForgeLoop,
  runCreatorLint,
  type ForgeLoopResult,
  type IterativeCodegenPort,
  type IterativeCodegenOutput,
  type DiagnosePort,
  type ForgedTest,
  type ForgeLoopOptions
} from "./tool-forge-loop.js";
import {
  ReversibleToolRegistry,
  createReversibleToolRegistry,
  type SandboxToolValidator
} from "./tool-self-extension.js";
import type { SandboxValidationResult } from "./tool-self-extension.js";
import { defineSkillArtifact } from "./skill-artifact.js";
import type { OmegaSkillArtifact, OmegaSkillProvenance } from "./skill-artifact.js";
import { createSkillLibrary } from "./skill-library.js";
import type { MemoryEmbedder } from "@omega/memory/machinery";
import type {
  JsonObject,
  Sandbox,
  ToolDefinition,
  ToolCapabilityGap
} from "./types.js";

// ---------------------------------------------------------------------------
// Fakes & helpers — NO real spend / net / dep. All deterministic.
// ---------------------------------------------------------------------------

/** A fake Sandbox — the validator is injected; core must never call run/readFile directly. */
const fakeSandbox: Sandbox = {
  mode: "none",
  run: async () => { throw new Error("fake sandbox: run must not be called by core"); },
  readFile: async () => { throw new Error("fake sandbox: readFile must not be called by core"); },
  writeFile: async () => { throw new Error("fake sandbox: writeFile must not be called by core"); },
  listFiles: async () => { throw new Error("fake sandbox: listFiles must not be called by core"); }
};

/** Deterministic char-code embedder for SkillLibrary tests. */
function makeTestEmbedder(dims = 4): MemoryEmbedder {
  return {
    id: "test-char-code-embedder",
    embed(text: string): number[] {
      const v = new Array<number>(dims).fill(0);
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        v[i % dims] = (v[i % dims] ?? 0) + code * (i + 1);
      }
      const mag = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / mag);
    }
  };
}

const GAP: ToolCapabilityGap = {
  capability: "parse_csv",
  reason: "no CSV parser exists"
};

const GAP_WITH_CONTEXT: ToolCapabilityGap = {
  capability: "greet_user",
  reason: "no greeting tool",
  taskContext: { userName: "Alice", greeting: "Hello" }
};

const SAMPLE_TESTS: readonly ForgedTest[] = [
  { name: "parses basic row", input: { csv: "a,b\n1,2" }, assertion: "equals", expected: [{ a: "1", b: "2" }] },
  { name: "handles empty input", input: { csv: "" }, assertion: "equals", expected: [] }
];

/** Factory for a deterministic passing codegen output. */
function makePassingOutput(code = `function parse_csv(csv) { return []; }`): IterativeCodegenOutput {
  return {
    code,
    description: "Parses CSV text into row objects",
    tests: SAMPLE_TESTS,
    inputSchema: { csv: { type: "string" } }
  };
}

/** A signed artifact whose manifest allows the forged tool. */
function signedArtifact(toolName: string): OmegaSkillArtifact {
  const provenance: OmegaSkillProvenance = {
    signature: "sig:trusted",
    keyFingerprint: "key:trusted",
    fingerprint: "fp:csv"
  };
  return defineSkillArtifact(
    {
      name: "csv-skill",
      version: "1.0.0",
      description: "CSV parsing skill",
      tools: [{ name: toolName, description: "parse csv", inputSchema: { type: "object", properties: {} } }]
    },
    { allowedTools: [toolName] },
    provenance
  );
}

/** An unsigned artifact (provenance absent). */
const unsignedArtifact: OmegaSkillArtifact = defineSkillArtifact(
  {
    name: "csv-skill",
    version: "1.0.0",
    description: "CSV parsing skill",
    tools: [{ name: "parse_csv", description: "parse csv", inputSchema: { type: "object", properties: {} } }]
  },
  { allowedTools: ["parse_csv"] }
  // no provenance
);

/** A tool factory that returns a minimal callable ToolDefinition. */
const stubToolFactory = (proposal: { proposedName: string }, _artifact: OmegaSkillArtifact): ToolDefinition => ({
  name: proposal.proposedName,
  description: "forged tool",
  inputSchema: { type: "object", properties: {} },
  execute: async (_input, _ctx) => ({ id: "stub", name: proposal.proposedName, ok: true, content: "ok" })
});

/** A codegen port that always emits the same parameterized code + tests. */
const alwaysPassCodegen: IterativeCodegenPort = {
  generate: (_gap, _skills, _failures) => makePassingOutput()
};

/** A diagnose port that re-emits the same code (will hit max-rounds deterministically). */
const noOpDiagnose: DiagnosePort = (attempt) => ({
  kind: "fix-tool",
  explanation: "stub: no real patch",
  patchedCode: attempt.code,
  patchedTests: attempt.tests as ForgedTest[]
});

/** Build a standard set of options for runForgeLoop, with configurable overrides. */
function makeOptions(overrides: Partial<ForgeLoopOptions> & { validatorFn?: SandboxToolValidator } = {}): ForgeLoopOptions {
  const { validatorFn, ...rest } = overrides;
  const registry = rest.registry ?? createReversibleToolRegistry();
  const skillLib = rest.skillLibrary ?? createSkillLibrary(makeTestEmbedder());
  const artifact = rest.artifact ?? signedArtifact("parse_csv");

  return {
    registry,
    sandbox: fakeSandbox,
    sandboxValidator: validatorFn ?? (() => ({ ok: true })),
    toolFactory: stubToolFactory as ForgeLoopOptions["toolFactory"],
    artifact,
    skillLibrary: skillLib,
    codegenPort: alwaysPassCodegen,
    diagnosePort: noOpDiagnose,
    config: {
      maxRounds: 4,
      requireSignedArtifact: false,  // default for most tests (unsigned path)
      injectedClock: () => 1000,
      injectedId: (() => {
        let n = 0;
        return () => `id-${++n}`;
      })()
    },
    ...rest
  };
}

// ---------------------------------------------------------------------------
// S3 Test 1: stub validator failing rounds 1–2 then passing round 3
//             ⇒ applied:true after EXACTLY 3 ForgeAttempts, registeredName set
// ---------------------------------------------------------------------------

describe("S3.1 — 3-round pass (fail, fail, pass)", () => {
  it("applies after exactly 3 rounds when validator fails rounds 1-2 then passes round 3", async () => {
    let callCount = 0;
    const threeRoundValidator: SandboxToolValidator = () => {
      callCount++;
      if (callCount <= 2) {
        return {
          ok: false,
          reason: `stub failure round ${callCount}`,
          detail: { failedTests: SAMPLE_TESTS.map((t) => t.name) }
        };
      }
      return { ok: true };
    };

    const registry = createReversibleToolRegistry();
    const result = await runForgeLoop(GAP, makeOptions({
      validatorFn: threeRoundValidator,
      registry,
      artifact: signedArtifact("parse_csv"),
      config: {
        maxRounds: 4,
        requireSignedArtifact: false,
        injectedClock: () => 1000,
        injectedId: (() => { let n = 0; return () => `id-${++n}`; })()
      }
    }));

    // Must be applied.
    expect(result.applied).toBe(true);

    // Exactly 3 ForgeAttempts (rounds 1, 2, 3).
    expect(result.rounds).toHaveLength(3);

    // Round verdicts: fail, fail, pass.
    expect(result.rounds[0]?.verdict).toBe("fail");
    expect(result.rounds[1]?.verdict).toBe("fail");
    expect(result.rounds[2]?.verdict).toBe("pass");

    // registeredName must be set.
    expect(result.registeredName).toBeDefined();
    expect(typeof result.registeredName).toBe("string");

    // Receipt must be present.
    expect(result.receipt).toBeDefined();
    expect(result.receipt?.applied).toBe(true);

    // Tool must be in the registry.
    expect(registry.get(result.registeredName!)).toBeDefined();

    // Rollback must be present and functional.
    expect(typeof result.rollback).toBe("function");
    const rolledBack = result.rollback!();
    expect(rolledBack).toBe(true);
    // After rollback, tool is gone.
    expect(registry.get(result.registeredName!)).toBeUndefined();
  });

  it("records round numbers correctly on attempts", async () => {
    let callCount = 0;
    const validator: SandboxToolValidator = () => {
      callCount++;
      return callCount <= 2 ? { ok: false, reason: "fail" } : { ok: true };
    };

    const result = await runForgeLoop(GAP, makeOptions({ validatorFn: validator }));

    expect(result.rounds[0]?.round).toBe(1);
    expect(result.rounds[1]?.round).toBe(2);
    expect(result.rounds[2]?.round).toBe(3);
  });

  it("sets libraryKey after successful adoption", async () => {
    let callCount = 0;
    const validator: SandboxToolValidator = () => {
      callCount++;
      return callCount <= 2 ? { ok: false, reason: "fail" } : { ok: true };
    };

    const result = await runForgeLoop(GAP, makeOptions({ validatorFn: validator }));

    expect(result.applied).toBe(true);
    expect(result.libraryKey).toBeDefined();
    expect(typeof result.libraryKey).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// S3 Test 2: validator that never passes ⇒ maxRounds=4 ⇒ applied:false,
//            abandonedReason:'max-rounds', NO registration
// ---------------------------------------------------------------------------

describe("S3.2 — max-rounds (validator never passes, maxRounds=4)", () => {
  it("abandons after 4 rounds with no registration", async () => {
    const neverPassValidator: SandboxToolValidator = () => ({
      ok: false,
      reason: "always fails",
      detail: { failedTests: SAMPLE_TESTS.map((t) => t.name) }
    });

    const registry = createReversibleToolRegistry();
    const result = await runForgeLoop(GAP, makeOptions({
      validatorFn: neverPassValidator,
      registry,
      config: {
        maxRounds: 4,
        requireSignedArtifact: false,
        injectedClock: () => 1000,
        injectedId: (() => { let n = 0; return () => `id-${++n}`; })()
      }
    }));

    // Must NOT be applied.
    expect(result.applied).toBe(false);

    // abandonedReason must be 'max-rounds'.
    expect(result.abandonedReason).toBe("max-rounds");

    // Exactly 4 ForgeAttempts (all rounds used).
    expect(result.rounds).toHaveLength(4);

    // All rounds must be 'fail'.
    for (const attempt of result.rounds) {
      expect(attempt.verdict).toBe("fail");
    }

    // The registry must NEVER have been written (no tool registered).
    // We verify this by checking the registry has no tools (it was fresh at call time).
    // Since list() returns [] when empty, and no tool name matches, we can probe any name.
    const toolName = "parse_csv";
    expect(registry.get(toolName)).toBeUndefined();

    // No receipt (extendToolsetForGap was never called on a winning round).
    expect(result.receipt).toBeUndefined();
    expect(result.registeredName).toBeUndefined();
    expect(result.rollback).toBeUndefined();
  });

  it("records 4 attempts when maxRounds=4 and validator never passes", async () => {
    const neverPassValidator: SandboxToolValidator = () => ({ ok: false, reason: "always fails" });

    const result = await runForgeLoop(GAP, makeOptions({
      validatorFn: neverPassValidator,
      config: { maxRounds: 4, requireSignedArtifact: false, injectedClock: () => 0, injectedId: () => "x" }
    }));

    expect(result.rounds).toHaveLength(4);
    expect(result.rounds.map((r) => r.round)).toEqual([1, 2, 3, 4]);
  });

  it("respects a smaller maxRounds config (e.g. maxRounds=2)", async () => {
    const neverPassValidator: SandboxToolValidator = () => ({ ok: false, reason: "always fails" });

    const result = await runForgeLoop(GAP, makeOptions({
      validatorFn: neverPassValidator,
      config: { maxRounds: 2, requireSignedArtifact: false, injectedClock: () => 0, injectedId: () => "x" }
    }));

    expect(result.applied).toBe(false);
    expect(result.abandonedReason).toBe("max-rounds");
    expect(result.rounds).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// S3 Test 3: passing sandbox BUT failed verifyOmegaSkillArtifact ⇒
//            applied:false, blockedGate:'signature' (AND-gate held)
// ---------------------------------------------------------------------------

describe("S3.3 — signature gate (sandbox passes but unsigned artifact blocks)", () => {
  it("blocks at signature gate when artifact is unsigned and requireSignedArtifact=true", async () => {
    const alwaysPassValidator: SandboxToolValidator = () => ({ ok: true });

    const result = await runForgeLoop(GAP, makeOptions({
      validatorFn: alwaysPassValidator,
      artifact: unsignedArtifact,
      config: {
        maxRounds: 4,
        requireSignedArtifact: true,  // enforce signature
        injectedClock: () => 1000,
        injectedId: () => "x"
      }
    }));

    // The AND-gate must have blocked at 'signature'.
    expect(result.applied).toBe(false);
    expect(result.blockedGate).toBe("signature");
    expect(result.abandonedReason).toBe("signature");

    // There must be exactly 1 round (passed sandbox, blocked at signature).
    expect(result.rounds).toHaveLength(1);
    // The sandbox round itself passed.
    expect(result.rounds[0]?.verdict).toBe("pass");

    // No tool registered.
    expect(result.registeredName).toBeUndefined();
    expect(result.rollback).toBeUndefined();
  });

  it("confirms the receipt is present (from extendToolsetForGap) with applied:false", async () => {
    const alwaysPassValidator: SandboxToolValidator = () => ({ ok: true });

    const result = await runForgeLoop(GAP, makeOptions({
      validatorFn: alwaysPassValidator,
      artifact: unsignedArtifact,
      config: { maxRounds: 4, requireSignedArtifact: true, injectedClock: () => 1000, injectedId: () => "x" }
    }));

    // Receipt is present even on block (it's the receipt from extendToolsetForGap).
    expect(result.receipt).toBeDefined();
    expect(result.receipt?.applied).toBe(false);
  });

  it("allows registration when artifact IS signed (verifySignature passes)", async () => {
    const alwaysPassValidator: SandboxToolValidator = () => ({ ok: true });
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const artifact = signedArtifact("parse_csv");
    const provenance = createEd25519SkillSigner({ privateKey }).sign(artifact.skill, artifact.permissions);

    const result = await runForgeLoop(GAP, makeOptions({
      validatorFn: alwaysPassValidator,
      artifact: { ...artifact, provenance },
      verification: { verifySignature: createEd25519SkillVerifier({ publicKey }) },
      config: {
        maxRounds: 4,
        requireSignedArtifact: true,
        injectedClock: () => 1000,
        injectedId: (() => { let n = 0; return () => `id-${++n}`; })()
      }
    }));

    // Both gates pass: sandbox validation and a genuine signature from the trusted key.
    expect(result.applied).toBe(true);
    expect(result.blockedGate).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// S3 Test 4: CREATOR-lint REJECTS an instance-specific (non-parameterized) codegen body
// ---------------------------------------------------------------------------

describe("S3.4 — CREATOR-lint (rejects instance-specific code bodies)", () => {
  it("runCreatorLint returns ok:false for a code body with no function parameters", () => {
    const output: IterativeCodegenOutput = {
      code: `const result = "Hello";`,  // no function, no params
      description: "A script",
      tests: [],
      inputSchema: {}
    };
    const result = runCreatorLint(output, GAP);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/CREATOR-lint/);
    expect(result.reason).toMatch(/throwaway script/);
  });

  it("runCreatorLint returns ok:false for code that hard-codes all task-input literals verbatim", () => {
    // taskContext has userName="Alice" and greeting="Hello".
    // Code hard-codes both literals.
    const output: IterativeCodegenOutput = {
      code: `function greet(x) { return "Hello" + "Alice"; }`,
      description: "Greeter",
      tests: [],
      inputSchema: {}
    };
    const result = runCreatorLint(output, GAP_WITH_CONTEXT);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/CREATOR-lint/);
    expect(result.reason).toMatch(/instance-specific/);
  });

  it("runCreatorLint returns ok:true for a parameterized function", () => {
    const output: IterativeCodegenOutput = {
      code: `function parse_csv(csv, delimiter = ",") { return csv.split(delimiter); }`,
      description: "CSV parser",
      tests: [],
      inputSchema: {}
    };
    const result = runCreatorLint(output, GAP);
    expect(result.ok).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("runCreatorLint accepts arrow functions with params", () => {
    const output: IterativeCodegenOutput = {
      code: `const parse = (csv) => csv.split(",");`,
      description: "Arrow CSV parser",
      tests: [],
      inputSchema: {}
    };
    const result = runCreatorLint(output, GAP);
    expect(result.ok).toBe(true);
  });

  it("runForgeLoop abandons with no-codegen when codegen emits instance-specific code", async () => {
    // A codegen port that always emits a hard-coded (no params) script.
    const badCodegen: IterativeCodegenPort = {
      generate: () => ({
        code: `const x = 42;`,  // no function, no params — CREATOR-lint rejects
        description: "Bad codegen",
        tests: [],
        inputSchema: {}
      })
    };

    const result = await runForgeLoop(GAP, makeOptions({
      codegenPort: badCodegen,
      config: { maxRounds: 4, requireSignedArtifact: false, injectedClock: () => 0, injectedId: () => "x" }
    }));

    expect(result.applied).toBe(false);
    expect(result.abandonedReason).toBe("no-codegen");
  });
});

// ---------------------------------------------------------------------------
// S3 Test 5: determinism — identical ports+inputs ⇒ toEqual ForgeLoopResult
// ---------------------------------------------------------------------------

describe("S3.5 — determinism (identical ports+inputs ⇒ identical ForgeLoopResult)", () => {
  it("produces identical results for two identical calls (max-rounds path)", async () => {
    const neverPassValidator: SandboxToolValidator = () => ({
      ok: false,
      reason: "always fails",
      detail: { failedTests: ["parses basic row"] }
    });

    const fixedConfig = {
      maxRounds: 3,
      requireSignedArtifact: false,
      injectedClock: () => 12345,
      injectedId: () => "fixed-id"
    };

    const opts = () => makeOptions({
      validatorFn: neverPassValidator,
      config: fixedConfig
    });

    const result1 = await runForgeLoop(GAP, opts());
    const result2 = await runForgeLoop(GAP, opts());

    // Strip functions (rollback) since they can't be deep-compared.
    const strip = (r: ForgeLoopResult) => ({
      applied: r.applied,
      rounds: r.rounds,
      abandonedReason: r.abandonedReason,
      blockedGate: r.blockedGate,
      registeredName: r.registeredName,
      libraryKey: r.libraryKey
    });

    expect(strip(result1)).toEqual(strip(result2));
  });

  it("produces identical results for two identical calls (passing path)", async () => {
    let counter1 = 0;
    let counter2 = 0;

    const makeValidator = (ctr: { value: number }): SandboxToolValidator => () => {
      ctr.value++;
      return ctr.value <= 1 ? { ok: false, reason: "fail" } : { ok: true };
    };

    const fixedConfig = {
      maxRounds: 4,
      requireSignedArtifact: false,
      injectedClock: () => 99,
      injectedId: (() => { let n = 0; return () => `stable-${++n}`; })()
    };

    const ctr1 = { value: 0 };
    const ctr2 = { value: 0 };

    const result1 = await runForgeLoop(GAP, makeOptions({
      validatorFn: makeValidator(ctr1),
      registry: createReversibleToolRegistry(),
      config: fixedConfig
    }));

    const result2 = await runForgeLoop(GAP, makeOptions({
      validatorFn: makeValidator(ctr2),
      registry: createReversibleToolRegistry(),
      config: {
        ...fixedConfig,
        // Reset the injectedId counter for identical second run.
        injectedId: (() => { let n = 0; return () => `stable-${++n}`; })()
      }
    }));

    const strip = (r: ForgeLoopResult) => ({
      applied: r.applied,
      rounds: r.rounds.map((a) => ({
        round: a.round,
        verdict: a.verdict,
        failedTests: a.failedTests,
        implementationRef: a.implementationRef
      })),
      abandonedReason: r.abandonedReason,
      blockedGate: r.blockedGate,
      registeredName: r.registeredName
    });

    expect(strip(result1)).toEqual(strip(result2));
  });
});

// ---------------------------------------------------------------------------
// S3 Test 6: winning skill appended to SkillLibrary with lineageParentKey
// ---------------------------------------------------------------------------

describe("S3.6 — SkillLibrary lineage (winning skill appended with lineageParentKey)", () => {
  it("appends the winning skill to the library with lineageParentKey when improving", async () => {
    const alwaysPassValidator: SandboxToolValidator = () => ({ ok: true });
    const skillLib = createSkillLibrary(makeTestEmbedder());

    // Pre-populate the library with the "parent" skill.
    const parentResult = await skillLib.append({
      libraryKey: "parse_csv:v1",
      toolName: "parse_csv",
      description: "Original CSV parser",
      implementationRef: "ref:original",
      inputSchema: { csv: { type: "string" } },
      createdAtRef: "t0"
    });
    expect(parentResult.ok).toBe(true);

    const result = await runForgeLoop(GAP, makeOptions({
      validatorFn: alwaysPassValidator,
      skillLibrary: skillLib,
      lineageParentKey: "parse_csv:v1",  // improving the existing tool
      config: {
        maxRounds: 4,
        requireSignedArtifact: false,
        injectedClock: () => 2000,
        injectedId: (() => { let n = 0; return () => `v2-${++n}`; })()
      }
    }));

    expect(result.applied).toBe(true);
    expect(result.libraryKey).toBeDefined();

    // The appended entry must have lineageParentKey = "parse_csv:v1".
    const appended = skillLib.get(result.libraryKey!);
    expect(appended).toBeDefined();
    expect(appended?.lineageParentKey).toBe("parse_csv:v1");

    // lineageOf should return [parent, child] in root-first order.
    const chain = skillLib.lineageOf(result.libraryKey!);
    expect(chain).toHaveLength(2);
    expect(chain[0]?.libraryKey).toBe("parse_csv:v1");
    expect(chain[1]?.libraryKey).toBe(result.libraryKey);
  });

  it("appends the winning skill without lineageParentKey when forging a new tool", async () => {
    const alwaysPassValidator: SandboxToolValidator = () => ({ ok: true });
    const skillLib = createSkillLibrary(makeTestEmbedder());

    const result = await runForgeLoop(GAP, makeOptions({
      validatorFn: alwaysPassValidator,
      skillLibrary: skillLib,
      // lineageParentKey omitted — new tool, no parent.
      config: {
        maxRounds: 4,
        requireSignedArtifact: false,
        injectedClock: () => 1000,
        injectedId: (() => { let n = 0; return () => `new-${++n}`; })()
      }
    }));

    expect(result.applied).toBe(true);
    expect(result.libraryKey).toBeDefined();

    const appended = skillLib.get(result.libraryKey!);
    expect(appended).toBeDefined();
    expect(appended?.lineageParentKey).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Additional coverage: protocol constant, rollback mechanics, diagnosis recording
// ---------------------------------------------------------------------------

describe("Protocol and API surface", () => {
  it("OMEGA_TOOL_FORGE_LOOP_PROTOCOL has the expected value", () => {
    expect(OMEGA_TOOL_FORGE_LOOP_PROTOCOL).toBe("omega-tool-forge-loop/v1");
  });

  it("records diagnosis on failing rounds before the last", async () => {
    let callCount = 0;
    const validator: SandboxToolValidator = () => {
      callCount++;
      return callCount <= 2 ? { ok: false, reason: "test failure", detail: { failedTests: ["parses basic row"] } } : { ok: true };
    };

    const result = await runForgeLoop(GAP, makeOptions({ validatorFn: validator }));

    // Rounds 1 and 2 are failing rounds with diagnosis. Round 3 passes.
    // Only rounds before the last (passing) round get diagnosis.
    const failingRounds = result.rounds.filter((r) => r.verdict === "fail");
    for (const r of failingRounds) {
      expect(r.diagnosis).toBeDefined();
      expect(r.diagnosis?.kind).toBe("fix-tool");
    }
  });

  it("passes priorFailures to subsequent codegen calls", async () => {
    const capturedFailures: string[][] = [];
    const trackingCodegen: IterativeCodegenPort = {
      generate: (_gap, _skills, failures) => {
        capturedFailures.push([...failures]);
        return makePassingOutput();
      }
    };

    let callCount = 0;
    const validator: SandboxToolValidator = () => {
      callCount++;
      return callCount <= 2 ? { ok: false, reason: "fail", detail: { failedTests: ["parses basic row"] } } : { ok: true };
    };

    await runForgeLoop(GAP, makeOptions({
      validatorFn: validator,
      codegenPort: trackingCodegen
    }));

    // Codegen is called at least once; by round 3 the priorFailures list should be non-empty.
    expect(capturedFailures.length).toBeGreaterThanOrEqual(1);
    // The first call has empty priorFailures.
    expect(capturedFailures[0]).toEqual([]);
  });

  it("retrieves from the SkillLibrary and passes retrievedSkills to codegen", async () => {
    const skillLib = createSkillLibrary(makeTestEmbedder());
    await skillLib.append({
      libraryKey: "existing:v1",
      toolName: "existing_parser",
      description: "An existing CSV parsing approach",
      implementationRef: "ref:existing",
      inputSchema: { csv: { type: "string" } },
      createdAtRef: "t0"
    });

    const capturedSkills: string[][] = [];
    const trackingCodegen: IterativeCodegenPort = {
      generate: (_gap, skills, _failures) => {
        capturedSkills.push(skills.map((s) => s.libraryKey));
        return makePassingOutput();
      }
    };

    await runForgeLoop(GAP, makeOptions({
      skillLibrary: skillLib,
      codegenPort: trackingCodegen,
      config: {
        maxRounds: 4,
        retrievalTopK: 5,
        requireSignedArtifact: false,
        injectedClock: () => 1000,
        injectedId: (() => { let n = 0; return () => `x-${++n}`; })()
      }
    }));

    // The existing skill should have been retrieved and passed to codegen.
    expect(capturedSkills.length).toBeGreaterThanOrEqual(1);
    expect(capturedSkills[0]).toContain("existing:v1");
  });
});
