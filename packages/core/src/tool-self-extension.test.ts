import { describe, expect, it } from "vitest";
import {
  OMEGA_TOOL_SELF_EXTENSION_PROTOCOL,
  ReversibleToolRegistry,
  createReversibleToolRegistry,
  extendToolsetForGap,
  isToolSelfExtensionReceipt,
  type ProvenToolFactory,
  type SandboxToolValidator
} from "./tool-self-extension.js";
import { OMEGA_TOOL_FORGE_PROTOCOL } from "./tool-forge.js";
import { defineSkillArtifact } from "./skill-artifact.js";
import type { OmegaSkillArtifact } from "./skill-artifact.js";
import { createHmacSkillSigner, createHmacSkillVerifier } from "./skill-signing.js";
import { ToolRegistry } from "./tools.js";
import type {
  AgentSpec,
  JsonObject,
  LearningItem,
  LearningSignal,
  MemoryRecord,
  Sandbox,
  ToolCapabilityGap,
  ToolDefinition,
  ToolExecutionContext
} from "./types.js";

// ---------------------------------------------------------------------------
// Fakes: NO real spend / net / dep. Every port injected + deterministic.
// ---------------------------------------------------------------------------

const GAP: ToolCapabilityGap = {
  capability: "parse_csv",
  reason: "no CSV parser exists in the current toolset"
};

/** A fake Sandbox: every method throws — the loop must never run real code; the validator is injected. */
const fakeSandbox: Sandbox = {
  mode: "none",
  run: async () => {
    throw new Error("fake sandbox: run must not be called by core");
  },
  readFile: async () => {
    throw new Error("fake sandbox: readFile must not be called by core");
  },
  writeFile: async () => {
    throw new Error("fake sandbox: writeFile must not be called by core");
  },
  listFiles: async () => {
    throw new Error("fake sandbox: listFiles must not be called by core");
  }
};

/** A passing sandbox validator (deterministic). */
const passingValidator: SandboxToolValidator = (proposal) => ({
  ok: true,
  detail: { ref: proposal.implementationRef }
});

/** A failing sandbox validator (deterministic). */
const failingValidator: SandboxToolValidator = () => ({
  ok: false,
  reason: "self-test exited non-zero"
});

/** A signed artifact whose manifest allows exactly the forged tool. */
const signingKey = "fw26-public-test-fixture";
function signedArtifact(toolName: string): OmegaSkillArtifact {
  const skill = {
    name: "csv-skill", version: "1.0.0", description: "CSV parsing skill",
    tools: [{ name: toolName, description: "parse csv", inputSchema: { type: "object", properties: {} } }]
  };
  const permissions = { allowedTools: [toolName] };
  return defineSkillArtifact(skill, permissions, createHmacSkillSigner({ key: signingKey }).sign(skill, permissions));
}
const trustedVerifier = createHmacSkillVerifier({ key: signingKey });

/** Build a callable tool from the proven proposal — the injected materialization port. */
const csvToolFactory: ProvenToolFactory = (proposal): ToolDefinition => ({
  name: proposal.proposedName,
  description: proposal.proposedDescription,
  inputSchema: { type: "object", properties: { input: { type: "string" } } },
  // Deterministic callable body: splits the input on commas. Proves the tool is REAL + callable.
  execute: (input: JsonObject) => {
    const raw = typeof input.input === "string" ? input.input : "";
    return { fields: raw.split(",").map((f) => f.trim()) };
  }
});

const agent: AgentSpec = {
  id: "agent_tse",
  name: "Tool Self-Extension Test",
  instructions: "Extend the toolset.",
  model: "test"
};

function toolContext(): ToolExecutionContext {
  return {
    runId: "run_tse",
    traceId: "trace_tse",
    agent,
    sessionId: "session_tse",
    sandbox: fakeSandbox,
    remember: async (record): Promise<MemoryRecord> =>
      ({
        id: "memory_tse",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...record
      }) as MemoryRecord,
    learn: async (_signal: LearningSignal): Promise<LearningItem | undefined> => undefined
  };
}

// ---------------------------------------------------------------------------
// POSITIVE: a forged tool that PASSES sandbox + signature is registered + CALLABLE that turn.
// ---------------------------------------------------------------------------

describe("extendToolsetForGap — closed self-extension loop", () => {
  it("registers a PROVEN forged tool into the live registry and it is CALLABLE that turn (applied:true)", async () => {
    const registry = createReversibleToolRegistry();
    const artifact = signedArtifact("parse_csv");

    const receipt = await extendToolsetForGap(GAP, {
      registry,
      sandbox: fakeSandbox,
      validateInSandbox: passingValidator,
      artifact,
      verification: { verifySignature: trustedVerifier },
      toolFactory: csvToolFactory
    });

    // Receipt is an applied self-extension receipt.
    expect(isToolSelfExtensionReceipt(receipt)).toBe(true);
    expect(receipt.protocol).toBe(OMEGA_TOOL_SELF_EXTENSION_PROTOCOL);
    expect(receipt.applied).toBe(true);
    expect(receipt.blockedGate).toBeUndefined();
    expect(receipt.registeredName).toBe("parse_csv");
    expect(receipt.sandboxResult?.ok).toBe(true);
    expect(receipt.signatureVerified).toBe(true);

    // The forged proposal is the REAL forge output (composed, not reimplemented).
    expect(receipt.proposal.protocol).toBe(OMEGA_TOOL_FORGE_PROTOCOL);
    expect(receipt.proposal.applied).toBe(false); // the proposal itself is never auto-applied
    expect(receipt.proposal.verified).toBe(false);

    // The tool is genuinely IN the live registry.
    expect(registry.get("parse_csv")).toBeDefined();

    // And it is CALLABLE via the registry — assert the REAL execute result value.
    const result = await registry.execute("parse_csv", { input: "a, b, c" }, toolContext());
    expect(result.ok).toBe(true);
    expect(result.content).toEqual({ fields: ["a", "b", "c"] });
  });

  // -------------------------------------------------------------------------
  // NEGATIVE: sandbox failure ⇒ NOT registered, applied:false (fail-closed).
  // -------------------------------------------------------------------------

  it("does NOT register a tool that FAILS the sandbox (fail-closed, applied:false, sandbox gate)", async () => {
    const registry = createReversibleToolRegistry();

    const receipt = await extendToolsetForGap(GAP, {
      registry,
      sandbox: fakeSandbox,
      validateInSandbox: failingValidator,
      artifact: signedArtifact("parse_csv"),
      verification: { verifySignature: trustedVerifier },
      toolFactory: csvToolFactory
    });

    expect(receipt.applied).toBe(false);
    expect(receipt.blockedGate).toBe("sandbox");
    expect(receipt.blockedReason).toContain("self-test exited non-zero");
    expect(receipt.sandboxResult?.ok).toBe(false);
    expect(receipt.registeredName).toBeUndefined();
    expect(receipt.rollback).toBeUndefined();

    // Nothing was registered — the tool is uncallable.
    expect(registry.get("parse_csv")).toBeUndefined();
    const result = await registry.execute("parse_csv", { input: "x" }, toolContext());
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Unknown tool");
  });

  // -------------------------------------------------------------------------
  // NEGATIVE: signature failure ⇒ NOT registered (signature gate runs only after sandbox passes).
  // -------------------------------------------------------------------------

  it("does NOT register a tool that fails SIGNATURE verification (fail-closed, signature gate)", async () => {
    const registry = createReversibleToolRegistry();

    const receipt = await extendToolsetForGap(GAP, {
      registry,
      sandbox: fakeSandbox,
      validateInSandbox: passingValidator, // sandbox PASSES
      artifact: signedArtifact("parse_csv"),
      // Verifier REJECTS every signature ⇒ fail-closed at the signature gate.
      verification: { verifySignature: createHmacSkillVerifier({ key: "wrong-public-fixture" }) },
      toolFactory: csvToolFactory
    });

    expect(receipt.applied).toBe(false);
    expect(receipt.sandboxResult?.ok).toBe(true); // sandbox passed first
    expect(receipt.signatureVerified).toBe(false);
    expect(receipt.blockedGate).toBe("signature");
    expect(receipt.blockedReason).toContain("verification failed");
    expect(registry.get("parse_csv")).toBeUndefined();
  });

  it("does NOT register an UNSIGNED artifact under requireSignature default (fail-closed)", async () => {
    const registry = createReversibleToolRegistry();
    // No provenance ⇒ unsigned. Default requireSignature=true must block.
    const unsigned = defineSkillArtifact(
      { name: "csv-skill", version: "1.0.0", description: "CSV", tools: [] },
      { allowedTools: ["parse_csv"] }
    );

    const receipt = await extendToolsetForGap(GAP, {
      registry,
      sandbox: fakeSandbox,
      validateInSandbox: passingValidator,
      artifact: unsigned,
      toolFactory: csvToolFactory
    });

    expect(receipt.applied).toBe(false);
    expect(receipt.blockedGate).toBe("signature");
    expect(receipt.blockedReason).toContain("unsigned");
    expect(registry.get("parse_csv")).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // REVERSIBLE: rollback unregisters the applied tool, making it uncallable again.
  // -------------------------------------------------------------------------

  it("is REVERSIBLE: rollback unregisters the tool, restoring the pre-registration state", async () => {
    const registry = createReversibleToolRegistry();

    const receipt = await extendToolsetForGap(GAP, {
      registry,
      sandbox: fakeSandbox,
      validateInSandbox: passingValidator,
      artifact: signedArtifact("parse_csv"),
      verification: { verifySignature: trustedVerifier },
      toolFactory: csvToolFactory
    });

    expect(receipt.applied).toBe(true);
    expect(receipt.reversible).toBe(true);
    expect(registry.get("parse_csv")).toBeDefined();

    // Roll back: the tool is removed and becomes uncallable.
    const removed = receipt.rollback?.();
    expect(removed).toBe(true);
    expect(registry.get("parse_csv")).toBeUndefined();
    const afterRollback = await registry.execute("parse_csv", { input: "x" }, toolContext());
    expect(afterRollback.ok).toBe(false);
    expect(afterRollback.error).toContain("Unknown tool");

    // Rollback is idempotent: a second call is a no-op.
    expect(receipt.rollback?.()).toBe(false);

    // Re-registration after rollback succeeds (the name is genuinely free again).
    expect(() => registry.register(csvToolFactory(receipt.proposal, signedArtifact("parse_csv")))).not.toThrow();
    expect(registry.get("parse_csv")).toBeDefined();
  });

  it("reports reversible:false honestly against a registry without unregister", async () => {
    // Expose registration and lookup without exposing removal.
    const plain = new ToolRegistry();
    const registry = {
      register: (tool: ToolDefinition) => plain.register(tool),
      get: (name: string) => plain.get(name)
    };

    const receipt = await extendToolsetForGap(GAP, {
      registry,
      sandbox: fakeSandbox,
      validateInSandbox: passingValidator,
      artifact: signedArtifact("parse_csv"),
      verification: { verifySignature: trustedVerifier },
      toolFactory: csvToolFactory
    });

    expect(receipt.applied).toBe(true);
    expect(receipt.reversible).toBe(false);
    // rollback is present but a no-op (cannot reverse without unregister).
    expect(receipt.rollback?.()).toBe(false);
    expect(plain.get("parse_csv")).toBeDefined(); // still registered (irreversible)
  });

  // -------------------------------------------------------------------------
  // FAIL-CLOSED registration: a duplicate name blocks (applied:false, registration gate).
  // -------------------------------------------------------------------------

  it("fails closed at the registration gate when the tool name is already taken", async () => {
    const registry = createReversibleToolRegistry([
      { name: "parse_csv", description: "pre-existing", inputSchema: { type: "object" }, execute: () => null }
    ]);

    const receipt = await extendToolsetForGap(GAP, {
      registry,
      sandbox: fakeSandbox,
      validateInSandbox: passingValidator,
      artifact: signedArtifact("parse_csv"),
      verification: { verifySignature: trustedVerifier },
      toolFactory: csvToolFactory
    });

    expect(receipt.applied).toBe(false);
    expect(receipt.blockedGate).toBe("registration");
    expect(receipt.signatureVerified).toBe(true);
    expect(receipt.blockedReason).toContain("already registered");
  });

  // -------------------------------------------------------------------------
  // DETERMINISM: identical injected ports + inputs ⇒ identical receipt shape/values.
  // -------------------------------------------------------------------------

  it("is DETERMINISTIC: identical inputs produce identical receipt fields", async () => {
    const make = () =>
      extendToolsetForGap(GAP, {
        registry: createReversibleToolRegistry(),
        sandbox: fakeSandbox,
        validateInSandbox: passingValidator,
        artifact: signedArtifact("parse_csv"),
        verification: { verifySignature: trustedVerifier },
        toolFactory: csvToolFactory
      });

    const a = await make();
    const b = await make();

    expect(a.applied).toBe(b.applied);
    expect(a.registeredName).toBe(b.registeredName);
    expect(a.proposal.implementationRef).toBe(b.proposal.implementationRef);
    expect(a.proposal.proposedName).toBe(b.proposal.proposedName);
    expect(a.signatureVerified).toBe(b.signatureVerified);
  });

  it("exposes the reversible registry as a class for direct construction", () => {
    const registry = new ReversibleToolRegistry();
    registry.register({ name: "t", description: "d", inputSchema: { type: "object" }, execute: () => null });
    expect(registry.get("t")).toBeDefined();
    expect(registry.unregister("t")).toBe(true);
    expect(registry.get("t")).toBeUndefined();
    expect(registry.unregister("t")).toBe(false);
  });
});
