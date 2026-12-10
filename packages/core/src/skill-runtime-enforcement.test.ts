/**
 * End-to-end runtime proof: skill manifest leases the agent (Phase 6E)
 *
 * These tests drive `OmegaRuntime.run` with a `preActionAuthorizer` built from
 * `createSkillArtifactAuthorizer` / `createSkillSetAuthorizer`. The authorizer is NOT tested
 * in isolation — every assertion goes through a real runtime loop.
 *
 * Covered:
 *  1. Tool OUTSIDE the active skill's manifest  → blocked (side-effect flag stays false)
 *  2. Tool INSIDE the manifest                  → executes normally
 *  3. UNION case: two verified skills, a tool from each passes, a tool in neither is denied
 *  4. Fail-closed: one UNVERIFIED skill in the set → EVERY tool denied
 */

import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createSkillArtifactAuthorizer,
  createSkillSetAuthorizer,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  defineSkillArtifact,
  defineTool,
  permissionManifestFromSkill,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type OmegaSkillArtifact,
  type SkillManifest
} from "./index.js";

// ---------------------------------------------------------------------------
// Shared agent spec (sandbox:none to avoid the sandbox port)
// ---------------------------------------------------------------------------

const baseAgent: AgentSpec = {
  id: "skill_enforcement_agent",
  name: "Skill Enforcement Agent",
  instructions: "Call the requested tool.",
  model: "skill-model",
  tools: ["allowed_tool", "other_allowed_tool", "forbidden_tool"],
  sandbox: { mode: "none" }
};

// ---------------------------------------------------------------------------
// Side-effect trackers (reset before each case)
// ---------------------------------------------------------------------------

let allowed_ran = false;
let other_allowed_ran = false;
let forbidden_ran = false;

function resetFlags(): void {
  allowed_ran = false;
  other_allowed_ran = false;
  forbidden_ran = false;
}

// ---------------------------------------------------------------------------
// Tool registry factory — builds a fresh registry each call so no shared state
// ---------------------------------------------------------------------------

function makeTools(): ToolRegistry {
  return new ToolRegistry()
    .register(
      defineTool({
        name: "allowed_tool",
        description: "A tool that is inside the active skill's manifest.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true },
        execute: () => {
          allowed_ran = true;
          return { result: "allowed_tool ran" };
        }
      })
    )
    .register(
      defineTool({
        name: "other_allowed_tool",
        description: "A second tool that belongs to a different skill's manifest.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true },
        execute: () => {
          other_allowed_ran = true;
          return { result: "other_allowed_tool ran" };
        }
      })
    )
    .register(
      defineTool({
        name: "forbidden_tool",
        description: "A tool that is outside every active skill's manifest.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true },
        execute: () => {
          forbidden_ran = true;
          return { result: "forbidden_tool ran" };
        }
      })
    );
}

// ---------------------------------------------------------------------------
// Model providers — each emits exactly the tool call(s) needed for the case,
// then returns a done message on the second turn.
// ---------------------------------------------------------------------------

/** Emits a single call to `forbidden_tool` then finishes. */
class ForbiddenToolProvider implements ModelProvider {
  readonly id = "skill-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    return this.turn === 1
      ? { content: "Calling forbidden tool.", toolCalls: [{ id: "tc_forbidden", name: "forbidden_tool", arguments: {} }] }
      : { content: "Done." };
  }
}

/** Emits a single call to `allowed_tool` then finishes. */
class AllowedToolProvider implements ModelProvider {
  readonly id = "skill-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    return this.turn === 1
      ? { content: "Calling allowed tool.", toolCalls: [{ id: "tc_allowed", name: "allowed_tool", arguments: {} }] }
      : { content: "Done." };
  }
}

/**
 * Emits three tool calls in sequence: one from skill-A's manifest, one from skill-B's manifest,
 * and one that belongs to neither. Each turn emits one call, so the runtime loops three times
 * before the model finishes without a tool call.
 */
class UnionToolProvider implements ModelProvider {
  readonly id = "skill-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return { content: "Calling allowed_tool.", toolCalls: [{ id: "tc_a1", name: "allowed_tool", arguments: {} }] };
    }
    if (this.turn === 2) {
      return { content: "Calling other_allowed_tool.", toolCalls: [{ id: "tc_a2", name: "other_allowed_tool", arguments: {} }] };
    }
    if (this.turn === 3) {
      return { content: "Calling forbidden_tool.", toolCalls: [{ id: "tc_a3", name: "forbidden_tool", arguments: {} }] };
    }
    return { content: "Done." };
  }
}

// ---------------------------------------------------------------------------
// Skill manifest helpers
// ---------------------------------------------------------------------------

const skillA: SkillManifest = {
  name: "skill-a",
  version: "1.0.0",
  description: "Skill A — grants allowed_tool.",
  tools: [{ name: "allowed_tool", description: "allowed_tool", inputSchema: { type: "object", properties: {} } }]
};

const skillB: SkillManifest = {
  name: "skill-b",
  version: "1.0.0",
  description: "Skill B — grants other_allowed_tool.",
  tools: [{ name: "other_allowed_tool", description: "other_allowed_tool", inputSchema: { type: "object", properties: {} } }]
};

/** Build an artifact signed with the fixture verifier's key. */
const signingKey = "fw26-public-test-fixture";
function verifiedArtifact(skill: SkillManifest): OmegaSkillArtifact {
  const permissions = permissionManifestFromSkill(skill);
  return defineSkillArtifact(skill, permissions, createHmacSkillSigner({ key: signingKey }).sign(skill, permissions));
}

/** Build an UNVERIFIED artifact — no provenance, which will fail the default requireSignature check. */
function unverifiedArtifact(skill: SkillManifest): OmegaSkillArtifact {
  // No provenance field; default requireSignature:true → verification returns ok:false.
  return defineSkillArtifact(skill, permissionManifestFromSkill(skill));
  // Note: unverified because we pass requireSignature:true (default) to the authorizer below.
}

// ---------------------------------------------------------------------------
// 1. Tool OUTSIDE the manifest is blocked before execution
// ---------------------------------------------------------------------------

describe("skill-runtime-enforcement: tool outside manifest is denied", () => {
  it("side-effect flag stays false; toolResult.ok=false; preActionDenied=true; trace carries the denial", async () => {
    resetFlags();
    const trace = new InMemoryTraceSink();
    const artifact = verifiedArtifact(skillA); // manifest allows only "allowed_tool"
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new ForbiddenToolProvider()),
      tools: makeTools(),
      trace,
      preActionAuthorizer: createSkillArtifactAuthorizer(artifact, { requireSignature: false })
    });

    const output = await runtime.run(baseAgent, { input: "call the forbidden tool" });

    // The forbidden tool body must NEVER have executed.
    expect(forbidden_ran).toBe(false);

    // The runtime produces a tool result for the blocked call and marks it not-ok.
    const deniedResult = output.toolResults.find((r) => r.name === "forbidden_tool");
    expect(deniedResult).toBeDefined();
    expect(deniedResult?.ok).toBe(false);
    expect(deniedResult?.metadata?.preActionDenied).toBe(true);

    // The trace must carry at least one pre-action authorization event that is denied.
    const authEvents = trace.events.filter((e) => e.kind === "tool.preaction.authorized");
    expect(authEvents.length).toBeGreaterThanOrEqual(1);
    const deniedEvent = authEvents.find((e) => e.data.allowed === false);
    expect(deniedEvent).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 2. Tool INSIDE the manifest executes normally
// ---------------------------------------------------------------------------

describe("skill-runtime-enforcement: tool inside manifest executes", () => {
  it("side-effect flag is set to true; toolResult.ok=true; no preActionDenied", async () => {
    resetFlags();
    const artifact = verifiedArtifact(skillA); // manifest allows "allowed_tool"
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new AllowedToolProvider()),
      tools: makeTools(),
      preActionAuthorizer: createSkillArtifactAuthorizer(artifact, { requireSignature: false })
    });

    const output = await runtime.run(baseAgent, { input: "call the allowed tool" });

    // The allowed tool body must have executed.
    expect(allowed_ran).toBe(true);

    // The result is successful.
    const allowedResult = output.toolResults.find((r) => r.name === "allowed_tool");
    expect(allowedResult).toBeDefined();
    expect(allowedResult?.ok).toBe(true);
    expect(allowedResult?.metadata?.preActionDenied).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. UNION of two verified skills: tool from each passes; tool in neither is denied
// ---------------------------------------------------------------------------

describe("skill-runtime-enforcement: union of two verified skills", () => {
  it("tools from either skill's manifest pass; a tool absent from both is denied; all through the runtime", async () => {
    resetFlags();
    const trace = new InMemoryTraceSink();
    const artA = verifiedArtifact(skillA); // grants "allowed_tool"
    const artB = verifiedArtifact(skillB); // grants "other_allowed_tool"
    // createSkillSetAuthorizer composes the UNION of both manifests: allowed_tool + other_allowed_tool
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new UnionToolProvider()),
      tools: makeTools(),
      trace,
      preActionAuthorizer: createSkillSetAuthorizer([artA, artB], { requireSignature: false })
    });

    const output = await runtime.run(baseAgent, { input: "call all three tools" });

    // Tools from skill-A and skill-B's manifests must have executed.
    expect(allowed_ran).toBe(true);
    expect(other_allowed_ran).toBe(true);

    // The tool absent from both manifests must NOT have executed.
    expect(forbidden_ran).toBe(false);

    // Verify the result shapes.
    const allowedResult = output.toolResults.find((r) => r.name === "allowed_tool");
    expect(allowedResult?.ok).toBe(true);

    const otherResult = output.toolResults.find((r) => r.name === "other_allowed_tool");
    expect(otherResult?.ok).toBe(true);

    const deniedResult = output.toolResults.find((r) => r.name === "forbidden_tool");
    expect(deniedResult?.ok).toBe(false);
    expect(deniedResult?.metadata?.preActionDenied).toBe(true);

    // The trace must record at least one denied pre-action event.
    const deniedEvent = trace.events.find((e) => e.kind === "tool.preaction.authorized" && e.data.allowed === false);
    expect(deniedEvent).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 4. Fail-closed: one UNVERIFIED skill in the set → ALL tools denied mid-run
// ---------------------------------------------------------------------------

describe("skill-runtime-enforcement: fail-closed — unverified skill blocks everything", () => {
  it("even the sibling-verified skill's tool is denied when any artifact fails verification", async () => {
    resetFlags();
    const trace = new InMemoryTraceSink();

    // skillA verifies fine; skillB has NO provenance so requireSignature:true (default) rejects it.
    const goodArt = verifiedArtifact(skillA);
    // The unverified artifact uses the default requireSignature:true — provenance is absent so it fails.
    const badArt: OmegaSkillArtifact = defineSkillArtifact(skillB, permissionManifestFromSkill(skillB));

    // createSkillSetAuthorizer with default options (requireSignature:true) — badArt will fail.
    // That failure blocks the ENTIRE set, so even "allowed_tool" (from goodArt) is denied.
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new AllowedToolProvider()),
      tools: makeTools(),
      trace,
      preActionAuthorizer: createSkillSetAuthorizer([goodArt, badArt], { verifySignature: createHmacSkillVerifier({ key: signingKey }) })
    });

    const output = await runtime.run(baseAgent, { input: "call the allowed tool from the verified skill" });

    // FAIL-CLOSED: even "allowed_tool" (from the verified good artifact) must NOT have run.
    expect(allowed_ran).toBe(false);

    // The tool result must be a denial.
    const result = output.toolResults.find((r) => r.name === "allowed_tool");
    expect(result).toBeDefined();
    expect(result?.ok).toBe(false);
    expect(result?.metadata?.preActionDenied).toBe(true);

    // Trace must record the denial.
    const deniedEvent = trace.events.find((e) => e.kind === "tool.preaction.authorized" && e.data.allowed === false);
    expect(deniedEvent).toBeDefined();
  });
});
