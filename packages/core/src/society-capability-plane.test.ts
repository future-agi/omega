/**
 * Tests for `omega-society-capability-plane/v0`.
 *
 * FALSIFIABLE PROOF (zero-spend, mock ports only):
 *
 *   forge-private-not-visible:
 *     a member forges a tool → scope:'private', NOT visible to another member's adopt().
 *
 *   publish-then-adoptable:
 *     author propose() (with 'capability:publish') → entry now scope:'society'
 *     and IS adoptable by another member of the SAME society.
 *
 *   adopt-brings-tool-skill:
 *     adopt() returns BOTH the forged tool entry AND its paired OmegaToolSkillRecord
 *     (the adopter inherits usage mastery).
 *
 *   cross-society-denied:
 *     a member of a DIFFERENT society cannot adopt it (fail-closed societyId mismatch).
 *
 *   no-permission-denied:
 *     propose() WITHOUT the 'capability:publish' authority is denied fail-closed.
 *
 *   visibility-predicate-before-sort:
 *     skill-library.retrieveTopK with a visibility predicate filters BEFORE cosine sort
 *     (determinism intact — the surviving set is sorted by cosine).
 *
 *   determinism:
 *     same ops + injected clock/id ⇒ identical plane state (toEqual).
 */

import { describe, expect, it } from "vitest";
import type { MemoryEmbedder } from "@omega/memory/machinery";
import { createSkillLibrary } from "./skill-library.js";
import type { SkillLibraryAppendInput } from "./skill-library.js";
import { createToolSkillRecord } from "./tool-skill.js";
import type { OmegaToolSkillRecord } from "./tool-skill.js";
import type { AgentSociety, AgentSocietyMember } from "./agent-communication.js";
import {
  createSocietyCapabilityPlane,
  reprioritizeSkillRecord,
  CAPABILITY_PUBLISH_AUTHORITY,
  OMEGA_SOCIETY_CAPABILITY_PLANE_PROTOCOL
} from "./society-capability-plane.js";
import type { SocietyCapabilityRunner } from "./society-capability-code.js";
import type { JsonObject, JsonValue } from "./types.js";

/** The code and test every registered tool carries here: `run` returns its input's `input` field. */
const IMPL = {
  code: "function run(input){ return input.input ?? null; }",
  tests: [{ name: "echo", input: { input: "a" }, expected: "a" }]
};

/** Test-only runner: compiles the test's own code in this process (the runtime's default uses a sandbox). */
const TEST_RUNNER: SocietyCapabilityRunner = {
  async run(capability, input) {
    return (new Function("input", `${capability.code}\nreturn run(input);`) as (value: JsonObject) => JsonValue)(input);
  }
};

// ---------------------------------------------------------------------------
// Deterministic test embedder (4-dim char-code, same as skill-library.test.ts)
// ---------------------------------------------------------------------------

function makeCharCodeEmbedder(dims = 4): MemoryEmbedder {
  return {
    id: "char-code-test-embedder",
    embed(text: string): number[] {
      const v = new Array<number>(dims).fill(0);
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        v[i % dims] = (v[i % dims] ?? 0) + code * (i + 1);
      }
      return v;
    }
  };
}

function makeConstantEmbedder(vector: number[]): MemoryEmbedder {
  return {
    id: "constant-test-embedder",
    embed(_text: string): number[] {
      return [...vector];
    }
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SOCIETY_ID = "society-alpha";
const OTHER_SOCIETY_ID = "society-beta";

/** Agent A: the author/forger. Has 'capability:publish'. */
const AGENT_A_ID = "agent-a";
/** Agent B: a peer in the SAME society. Does NOT have 'capability:publish'. */
const AGENT_B_ID = "agent-b";
/** Agent C: a member of a DIFFERENT society. */
const AGENT_C_ID = "agent-c";
/** Agent D: a member of the SAME society but WITHOUT 'capability:publish'. */
const AGENT_D_ID = "agent-d";

const memberA: AgentSocietyMember = {
  endpoint: { id: AGENT_A_ID, agentId: AGENT_A_ID },
  role: "tool-forger",
  authority: [CAPABILITY_PUBLISH_AUTHORITY]
};

const memberB: AgentSocietyMember = {
  endpoint: { id: AGENT_B_ID, agentId: AGENT_B_ID },
  role: "executor"
  // No 'capability:publish'
};

const memberD: AgentSocietyMember = {
  endpoint: { id: AGENT_D_ID, agentId: AGENT_D_ID },
  role: "analyst"
  // No 'capability:publish'
};

const society: AgentSociety = {
  id: SOCIETY_ID,
  name: "Alpha Society",
  purpose: "Test society for capability plane",
  members: [memberA, memberB, memberD],
  createdAt: "2026-01-01T00:00:00Z"
};

const otherSociety: AgentSociety = {
  id: OTHER_SOCIETY_ID,
  name: "Beta Society",
  purpose: "A different society",
  members: [
    { endpoint: { id: AGENT_C_ID, agentId: AGENT_C_ID }, role: "executor" }
  ],
  createdAt: "2026-01-01T00:00:00Z"
};

/** A deterministic clock + idGen for injection. */
function makeDeterministicPorts() {
  let clockVal = 0;
  let idVal = 0;
  return {
    clock: () => ++clockVal,
    idGen: (prefix: string) => `${prefix}_${++idVal}`
  };
}

/** Create a minimal SkillLibraryAppendInput for a given tool name. */
function makeToolInput(
  toolName: string,
  overrides: Partial<SkillLibraryAppendInput> = {}
): SkillLibraryAppendInput {
  return {
    libraryKey: `${toolName}:v1`,
    toolName,
    description: `A tool for ${toolName}`,
    implementationRef: `forge:stub:${toolName}:v1`,
    inputSchema: { type: "object", properties: { input: { type: "string" } } },
    createdAtRef: "ref:0001",
    ...overrides
  };
}

/** Create a fresh tool skill record with some test hints. */
function makeToolSkillRecord(toolName: string): OmegaToolSkillRecord {
  const base = createToolSkillRecord(toolName);
  // Add a hint with non-trivial Beta posteriors to test re-prior.
  return {
    ...base,
    version: 3,
    hints: [
      {
        id: "hint-1",
        scenario: `use ${toolName} for data processing`,
        kind: "argument_prior",
        text: `Always pass 'delimiter' arg when calling ${toolName}`,
        keywords: [toolName, "delimiter"],
        confidence: { alpha: 8, beta: 2 }, // strong prior from author
        retrievedCount: 10,
        utility: 0.85,
        evidence: ["trace-fail-1", "trace-ok-1"]
      }
    ],
    recipes: [
      {
        id: "recipe-1",
        scenario: `batch ${toolName}`,
        steps: [{ tool: toolName, argTemplate: { delimiter: "," } }],
        confirmations: 5,
        confidence: { alpha: 6, beta: 1 }
      }
    ],
    argPriors: {
      delimiter: { samples: [",", ";", "\t"], constraint: "must be a single character" }
    }
  };
}

// ---------------------------------------------------------------------------
// Helper: build a plane + register a private tool for agent A
// ---------------------------------------------------------------------------

async function buildPlaneWithPrivateTool(
  ports = makeDeterministicPorts()
) {
  const lib = createSkillLibrary(makeCharCodeEmbedder());
  const plane = createSocietyCapabilityPlane({
    runner: TEST_RUNNER,
    society,
    policy: { societyId: SOCIETY_ID },
    skillLibrary: lib,
    ...ports
  });

  const toolSkillRecord = makeToolSkillRecord("parse_csv");
  const registerResult = await plane.registerPrivate(
    makeToolInput("parse_csv"),
    toolSkillRecord, plane.forMember(AGENT_A_ID), IMPL
  );

  return { lib, plane, toolSkillRecord, registerResult };
}

// ---------------------------------------------------------------------------
// Test suite 1: protocol constant
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — protocol constant", () => {
  it("the plane carries the correct protocol constant", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    expect(plane.protocol).toBe(OMEGA_SOCIETY_CAPABILITY_PLANE_PROTOCOL);
  });

  it("policy.societyId mismatch throws at construction", () => {
    const lib = createSkillLibrary(makeCharCodeEmbedder());
    expect(() =>
      createSocietyCapabilityPlane({
        runner: TEST_RUNNER,
        society,
        policy: { societyId: "wrong-id" },
        skillLibrary: lib
      })
    ).toThrow(/does not match society\.id/);
  });
});

// ---------------------------------------------------------------------------
// Test suite 2: forge-private-not-visible
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — forge-private-not-visible", () => {
  it("registerPrivate returns ok:true with the libraryKey", async () => {
    const { registerResult } = await buildPlaneWithPrivateTool();
    expect(registerResult.ok).toBe(true);
    if (registerResult.ok) {
      expect(registerResult.libraryKey).toBe("parse_csv:v1");
    }
  });

  it("private entry IS accessible from the agent's own private map", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    const privateMap = plane.getPrivateCapabilities(AGENT_A_ID);
    expect(privateMap.size).toBe(1);
    expect(privateMap.has("parse_csv:v1")).toBe(true);
  });

  it("peer agent B cannot adopt a private-only entry (adopt returns entry_not_found)", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    const adoptResult = await plane.adopt("parse_csv:v1", plane.forMember(AGENT_B_ID));
    expect(adoptResult.ok).toBe(false);
    if (!adoptResult.ok) {
      expect(adoptResult.reason).toBe("entry_not_found");
    }
  });

  it("private entry does NOT appear in plane.societyCapabilities", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    expect(plane.societyCapabilityCount).toBe(0);
    expect(plane.hasSocietyCapability("parse_csv:v1")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Test suite 3: no-permission-denied
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — no-permission-denied", () => {
  it("propose() by a member WITHOUT capability:publish is denied (fail-closed)", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    // Register a tool for agent D (no publish permission) first.
    await plane.registerPrivate(
      makeToolInput("web_scrape"),
      makeToolSkillRecord("web_scrape"), plane.forMember(AGENT_D_ID), IMPL
    );
    const proposeResult = await plane.propose("web_scrape:v1", plane.forMember(AGENT_D_ID));
    expect(proposeResult.ok).toBe(false);
    if (!proposeResult.ok) {
      expect(proposeResult.reason).toBe("permission_denied");
      expect(proposeResult.blockedReason).toContain(CAPABILITY_PUBLISH_AUTHORITY);
    }
  });

  it("an agent not in the society gets no handle, and a context naming it is refused", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    expect(() => plane.forMember("unknown-agent")).toThrow(/not a member/);
    const proposeResult = await plane.propose("parse_csv:v1", { agentId: "unknown-agent" } as never);
    expect(proposeResult.ok).toBe(false);
    if (!proposeResult.ok) {
      expect(proposeResult.reason).toBe("identity_not_issued");
    }
  });

  it("propose() for a key not in the agent's private map returns entry_not_found", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    const proposeResult = await plane.propose("nonexistent:v1", plane.forMember(AGENT_A_ID));
    expect(proposeResult.ok).toBe(false);
    if (!proposeResult.ok) {
      expect(proposeResult.reason).toBe("entry_not_found");
    }
  });
});

// ---------------------------------------------------------------------------
// Test suite 4: publish-then-adoptable
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — publish-then-adoptable", () => {
  it("propose() by the author WITH capability:publish returns ok:true", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    const proposeResult = await plane.propose("parse_csv:v1", plane.forMember(AGENT_A_ID));
    expect(proposeResult.ok).toBe(true);
    if (proposeResult.ok) {
      expect(proposeResult.originalLibraryKey).toBe("parse_csv:v1");
      expect(proposeResult.societyLibraryKey).toBeTruthy();
    }
  });

  it("after propose(), the entry appears in societyCapabilities", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    await plane.propose("parse_csv:v1", plane.forMember(AGENT_A_ID));
    expect(plane.societyCapabilityCount).toBe(1);
  });

  it("after propose(), the society-scoped entry is in the skill library with scope:'society'", async () => {
    const { lib, plane } = await buildPlaneWithPrivateTool();
    const proposeResult = await plane.propose("parse_csv:v1", plane.forMember(AGENT_A_ID));
    expect(proposeResult.ok).toBe(true);
    if (proposeResult.ok) {
      const societyEntry = lib.get(proposeResult.societyLibraryKey);
      expect(societyEntry).toBeDefined();
      expect(societyEntry?.scope).toBe("society");
      expect(societyEntry?.societyId).toBe(SOCIETY_ID);
      expect(societyEntry?.authorAgentId).toBe(AGENT_A_ID);
      expect(societyEntry?.lineageParentKey).toBe("parse_csv:v1");
    }
  });

  it("after propose(), peer agent B can adopt the capability", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    const proposeResult = await plane.propose("parse_csv:v1", plane.forMember(AGENT_A_ID));
    expect(proposeResult.ok).toBe(true);
    if (!proposeResult.ok) return;

    const adoptResult = await plane.adopt(proposeResult.societyLibraryKey, plane.forMember(AGENT_B_ID));
    expect(adoptResult.ok).toBe(true);
  });

  it("the original private entry is untouched after propose (append-only invariant)", async () => {
    const { lib, plane } = await buildPlaneWithPrivateTool();
    const originalEntry = lib.get("parse_csv:v1");
    const originalSnap = originalEntry !== undefined ? { ...originalEntry } : undefined;

    await plane.propose("parse_csv:v1", plane.forMember(AGENT_A_ID));

    const afterEntry = lib.get("parse_csv:v1");
    expect(afterEntry).toEqual(originalSnap);
    // scope is still 'private'
    expect(afterEntry?.scope).toBe("private");
  });
});

// ---------------------------------------------------------------------------
// Test suite 5: adopt-brings-tool-skill
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — adopt-brings-tool-skill", () => {
  async function buildPublishedPlane() {
    const ports = makeDeterministicPorts();
    const { lib, plane, toolSkillRecord } = await buildPlaneWithPrivateTool(ports);
    const proposeResult = await plane.propose("parse_csv:v1", plane.forMember(AGENT_A_ID));
    expect(proposeResult.ok).toBe(true);
    const societyKey = proposeResult.ok ? proposeResult.societyLibraryKey : "";
    return { lib, plane, toolSkillRecord, societyKey };
  }

  it("adopt() returns ok:true with an entry AND a toolSkillRecord", async () => {
    const { plane, societyKey } = await buildPublishedPlane();
    const adoptResult = await plane.adopt(societyKey, plane.forMember(AGENT_B_ID));
    expect(adoptResult.ok).toBe(true);
    if (adoptResult.ok) {
      expect(adoptResult.entry).toBeDefined();
      expect(adoptResult.toolSkillRecord).toBeDefined();
    }
  });

  it("adopt() returns the society-scoped entry (correct libraryKey + scope)", async () => {
    const { plane, societyKey } = await buildPublishedPlane();
    const adoptResult = await plane.adopt(societyKey, plane.forMember(AGENT_B_ID));
    expect(adoptResult.ok).toBe(true);
    if (adoptResult.ok) {
      expect(adoptResult.entry.libraryKey).toBe(societyKey);
      expect(adoptResult.entry.scope).toBe("society");
      expect(adoptResult.entry.toolName).toBe("parse_csv");
    }
  });

  it("adopt() returns a toolSkillRecord with the author's hints (mastery transfer)", async () => {
    const { plane, societyKey, toolSkillRecord } = await buildPublishedPlane();
    const adoptResult = await plane.adopt(societyKey, plane.forMember(AGENT_B_ID));
    expect(adoptResult.ok).toBe(true);
    if (adoptResult.ok) {
      // The structure (hints/recipes) is preserved.
      expect(adoptResult.toolSkillRecord.hints.length).toBe(toolSkillRecord.hints.length);
      expect(adoptResult.toolSkillRecord.recipes.length).toBe(toolSkillRecord.recipes.length);
      expect(adoptResult.toolSkillRecord.toolName).toBe(toolSkillRecord.toolName);
      // argPriors are inherited (usage mastery).
      expect(adoptResult.toolSkillRecord.argPriors).toEqual(toolSkillRecord.argPriors);
    }
  });

  it("adopt() re-primes Beta posteriors toward (1,1) — adopter's confidence starts fresh", async () => {
    const { plane, societyKey, toolSkillRecord } = await buildPublishedPlane();

    // The original hint has alpha=8, beta=2 (strong prior from author's experience).
    const originalHint = toolSkillRecord.hints[0];
    expect(originalHint?.confidence.alpha).toBe(8);
    expect(originalHint?.confidence.beta).toBe(2);

    const adoptResult = await plane.adopt(societyKey, plane.forMember(AGENT_B_ID));
    expect(adoptResult.ok).toBe(true);
    if (adoptResult.ok) {
      // After re-prior, all hints should have alpha=1, beta=1 (uniform prior).
      for (const hint of adoptResult.toolSkillRecord.hints) {
        expect(hint.confidence.alpha).toBe(1);
        expect(hint.confidence.beta).toBe(1);
        expect(hint.retrievedCount).toBe(0);
        expect(hint.utility).toBe(0);
      }
      // Recipes similarly re-primed.
      for (const recipe of adoptResult.toolSkillRecord.recipes) {
        expect(recipe.confidence.alpha).toBe(1);
        expect(recipe.confidence.beta).toBe(1);
      }
    }
  });

  it("adopt() hint scenario/text/keywords are inherited unchanged", async () => {
    const { plane, societyKey, toolSkillRecord } = await buildPublishedPlane();
    const adoptResult = await plane.adopt(societyKey, plane.forMember(AGENT_B_ID));
    expect(adoptResult.ok).toBe(true);
    if (adoptResult.ok) {
      const adoptedHint = adoptResult.toolSkillRecord.hints[0];
      const originalHint = toolSkillRecord.hints[0];
      expect(adoptedHint?.scenario).toBe(originalHint?.scenario);
      expect(adoptedHint?.text).toBe(originalHint?.text);
      expect(adoptedHint?.keywords).toEqual(originalHint?.keywords);
      expect(adoptedHint?.evidence).toEqual(originalHint?.evidence);
    }
  });

  it("adopt() bumps the version of the re-primed record (signals derivative)", async () => {
    const { plane, societyKey, toolSkillRecord } = await buildPublishedPlane();
    const adoptResult = await plane.adopt(societyKey, plane.forMember(AGENT_B_ID));
    expect(adoptResult.ok).toBe(true);
    if (adoptResult.ok) {
      expect(adoptResult.toolSkillRecord.version).toBe(toolSkillRecord.version + 1);
    }
  });
});

// ---------------------------------------------------------------------------
// Test suite 6: cross-society-denied
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — cross-society-denied", () => {
  async function buildPublishedPlane() {
    const ports = makeDeterministicPorts();
    const { plane } = await buildPlaneWithPrivateTool(ports);
    const proposeResult = await plane.propose("parse_csv:v1", plane.forMember(AGENT_A_ID));
    expect(proposeResult.ok).toBe(true);
    const societyKey = proposeResult.ok ? proposeResult.societyLibraryKey : "";
    return { plane, societyKey };
  }

  it("agent from a DIFFERENT society is denied: no handle here, and its own plane's handle is refused", async () => {
    const { plane, societyKey } = await buildPublishedPlane();
    expect(() => plane.forMember(AGENT_C_ID)).toThrow(/not a member/);
    const otherPlane = createSocietyCapabilityPlane({
      runner: TEST_RUNNER,
      society: otherSociety,
      policy: { societyId: OTHER_SOCIETY_ID },
      skillLibrary: createSkillLibrary(makeCharCodeEmbedder())
    });
    const adoptResult = await plane.adopt(societyKey, otherPlane.forMember(AGENT_C_ID));
    expect(adoptResult.ok).toBe(false);
    if (!adoptResult.ok) {
      expect(adoptResult.reason).toBe("identity_not_issued");
    }
  });

  it("cross-society plane created for other society cannot see this society's keys", async () => {
    const { societyKey } = await buildPublishedPlane();

    // Build a separate plane for the other society.
    const otherLib = createSkillLibrary(makeCharCodeEmbedder());
    const otherPlane = createSocietyCapabilityPlane({
      runner: TEST_RUNNER,
      society: otherSociety,
      policy: { societyId: OTHER_SOCIETY_ID },
      skillLibrary: otherLib
    });

    // The other plane doesn't have the entry at all.
    const adoptResult = await otherPlane.adopt(societyKey, otherPlane.forMember(AGENT_C_ID));
    expect(adoptResult.ok).toBe(false);
    if (!adoptResult.ok) {
      expect(adoptResult.reason).toBe("entry_not_found");
    }
  });
});

// ---------------------------------------------------------------------------
// Test suite 7: visibility predicate filters BEFORE cosine sort
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — visibility predicate in retrieveTopK", () => {
  it("visibility predicate filters entries before cosine sort (determinism intact)", async () => {
    const constEmbed = makeConstantEmbedder([1, 0, 0, 0]);
    const lib = createSkillLibrary(constEmbed);

    // Append three entries: two private for agent A, one private for agent B.
    await lib.append({
      ...makeToolInput("tool_alpha"),
      libraryKey: "alpha:v1",
      scope: "private",
      authorAgentId: AGENT_A_ID
    });
    await lib.append({
      ...makeToolInput("tool_beta"),
      libraryKey: "beta:v1",
      scope: "private",
      authorAgentId: AGENT_A_ID
    });
    await lib.append({
      ...makeToolInput("tool_gamma"),
      libraryKey: "gamma:v1",
      scope: "private",
      authorAgentId: AGENT_B_ID // different author
    });

    // Without visibility filter: all 3 are returned (constant embedder → same cosine → lex order).
    const allResults = await lib.retrieveTopK("any query", 5);
    expect(allResults.length).toBe(3);
    const allKeys = allResults.map((r) => r.entry.libraryKey);
    // Lexicographic order with constant embedder.
    expect(allKeys).toEqual(["alpha:v1", "beta:v1", "gamma:v1"]);

    // With visibility filter for agent A only: gamma:v1 is excluded.
    const visibilityForA = (entry: import("./skill-library.js").SkillLibraryEntry) =>
      entry.scope === "private" && entry.authorAgentId === AGENT_A_ID;

    const filteredResults = await lib.retrieveTopK("any query", 5, visibilityForA);
    expect(filteredResults.length).toBe(2);
    const filteredKeys = filteredResults.map((r) => r.entry.libraryKey);
    // Only agent A's entries, in lex order (sort is AFTER filter).
    expect(filteredKeys).toEqual(["alpha:v1", "beta:v1"]);
  });

  it("visibility predicate is applied BEFORE scoring (filter → score → sort invariant)", async () => {
    const lib = createSkillLibrary(makeCharCodeEmbedder());

    // Entry with a description that would score HIGH for the query.
    await lib.append({
      ...makeToolInput("parse_csv"),
      libraryKey: "csv:v1",
      description: "parse comma separated values exactly",
      scope: "private",
      authorAgentId: AGENT_A_ID
    });

    // Entry with a description that scores LOW for the query.
    await lib.append({
      ...makeToolInput("image_resize"),
      libraryKey: "img:v1",
      description: "resize and compress images",
      scope: "private",
      authorAgentId: AGENT_B_ID // different author
    });

    // Without filter: csv:v1 should score highest.
    const all = await lib.retrieveTopK("parse comma separated values", 5);
    expect(all[0]?.entry.libraryKey).toBe("csv:v1");

    // With filter that EXCLUDES agent A (who has csv:v1): only img:v1 survives.
    const visibilityForB = (entry: import("./skill-library.js").SkillLibraryEntry) =>
      entry.authorAgentId === AGENT_B_ID;

    const filtered = await lib.retrieveTopK("parse comma separated values", 5, visibilityForB);
    expect(filtered.length).toBe(1);
    expect(filtered[0]?.entry.libraryKey).toBe("img:v1");
    // The high-scoring csv:v1 was excluded BEFORE scoring — it does not appear.
  });

  it("retrieveForMember returns private(self) ∪ society entries (scope cascade)", async () => {
    const lib = createSkillLibrary(makeCharCodeEmbedder());
    const ports = makeDeterministicPorts();
    const plane = createSocietyCapabilityPlane({
      runner: TEST_RUNNER,
      society,
      policy: { societyId: SOCIETY_ID },
      skillLibrary: lib,
      ...ports
    });

    // Agent A has a private tool.
    await plane.registerPrivate(makeToolInput("private_tool_a"), makeToolSkillRecord("private_tool_a"), plane.forMember(AGENT_A_ID), IMPL);

    // Agent B has a private tool (invisible to A).
    await plane.registerPrivate(makeToolInput("private_tool_b"), makeToolSkillRecord("private_tool_b"), plane.forMember(AGENT_B_ID), IMPL);

    // Agent A publishes their tool.
    const proposeResult = await plane.propose("private_tool_a:v1", plane.forMember(AGENT_A_ID));
    expect(proposeResult.ok).toBe(true);

    // Agent B retrieves: should see their own private tool + A's society tool.
    const resultsForB = await plane.retrieveForMember("tool", plane.forMember(AGENT_B_ID), 10);
    const keys = resultsForB.map((r) => r.entry.libraryKey);

    // B's own private tool.
    expect(keys).toContain("private_tool_b:v1");
    // A's published (society-scoped) tool.
    expect(keys.some((k) => k.startsWith("private_tool_a:v1:society:"))).toBe(true);
    // A's private tool NOT visible to B.
    expect(keys).not.toContain("private_tool_a:v1");
  });
});

// ---------------------------------------------------------------------------
// Test suite 8: reprioritizeSkillRecord (re-prior unit tests)
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — reprioritizeSkillRecord", () => {
  it("collapses all hint Beta posteriors to (1,1)", () => {
    const record = makeToolSkillRecord("test_tool");
    const reprimed = reprioritizeSkillRecord(record);
    for (const hint of reprimed.hints) {
      expect(hint.confidence.alpha).toBe(1);
      expect(hint.confidence.beta).toBe(1);
      expect(hint.retrievedCount).toBe(0);
      expect(hint.utility).toBe(0);
    }
  });

  it("collapses all recipe Beta posteriors to (1,1)", () => {
    const record = makeToolSkillRecord("test_tool");
    const reprimed = reprioritizeSkillRecord(record);
    for (const recipe of reprimed.recipes) {
      expect(recipe.confidence.alpha).toBe(1);
      expect(recipe.confidence.beta).toBe(1);
    }
  });

  it("preserves hint structure (scenario, text, keywords, evidence)", () => {
    const record = makeToolSkillRecord("test_tool");
    const reprimed = reprioritizeSkillRecord(record);
    const originalHint = record.hints[0];
    const reprimedHint = reprimed.hints[0];
    expect(reprimedHint?.scenario).toBe(originalHint?.scenario);
    expect(reprimedHint?.text).toBe(originalHint?.text);
    expect(reprimedHint?.keywords).toEqual(originalHint?.keywords);
    expect(reprimedHint?.evidence).toEqual(originalHint?.evidence);
    expect(reprimedHint?.id).toBe(originalHint?.id);
    expect(reprimedHint?.kind).toBe(originalHint?.kind);
  });

  it("bumps the version by 1", () => {
    const record = makeToolSkillRecord("test_tool");
    const reprimed = reprioritizeSkillRecord(record);
    expect(reprimed.version).toBe(record.version + 1);
  });

  it("does NOT mutate the original record (pure / immutable)", () => {
    const record = makeToolSkillRecord("test_tool");
    const originalAlpha = record.hints[0]?.confidence.alpha;
    reprioritizeSkillRecord(record);
    expect(record.hints[0]?.confidence.alpha).toBe(originalAlpha);
    expect(record.version).toBe(3);
  });

  it("argPriors are preserved unchanged", () => {
    const record = makeToolSkillRecord("test_tool");
    const reprimed = reprioritizeSkillRecord(record);
    expect(reprimed.argPriors).toEqual(record.argPriors);
  });

  it("(1,1) re-prior: same reprimed record across two identical calls (determinism)", () => {
    const record = makeToolSkillRecord("test_tool");
    const r1 = reprioritizeSkillRecord(record);
    const r2 = reprioritizeSkillRecord(record);
    expect(r1).toEqual(r2);
  });
});

// ---------------------------------------------------------------------------
// Test suite 9: capabilityConcentration metric
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — capabilityConcentration", () => {
  it("returns 0 when no members have adopted", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    const concentration = plane.capabilityConcentration("some:key", new Set());
    expect(concentration).toBe(0);
  });

  it("returns fraction of members who adopted", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    // society has 3 members: A, B, D. If A + B adopted → 2/3.
    const adoptedBy = new Set([AGENT_A_ID, AGENT_B_ID]);
    const concentration = plane.capabilityConcentration("some:key", adoptedBy);
    expect(concentration).toBeCloseTo(2 / 3, 5);
  });

  it("returns 1 when ALL members adopted", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    const adoptedBy = new Set([AGENT_A_ID, AGENT_B_ID, AGENT_D_ID]);
    const concentration = plane.capabilityConcentration("any:key", adoptedBy);
    expect(concentration).toBe(1);
  });

  it("returns 0 for an empty society", () => {
    const lib = createSkillLibrary(makeCharCodeEmbedder());
    const emptySociety: AgentSociety = {
      id: "empty-society",
      purpose: "empty",
      members: [],
      createdAt: "2026-01-01T00:00:00Z"
    };
    const plane = createSocietyCapabilityPlane({
      runner: TEST_RUNNER,
      society: emptySociety,
      policy: { societyId: "empty-society" },
      skillLibrary: lib
    });
    expect(plane.capabilityConcentration("key", new Set(["a"]))).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Test suite 10: determinism — same ops + injected clock/id ⇒ toEqual state
// ---------------------------------------------------------------------------

describe("omega-society-capability-plane/v0 — determinism", () => {
  it("two planes built with identical injected ports produce identical societyCapabilityKeys", async () => {
    async function buildPlane() {
      let clockVal = 0;
      let idVal = 0;
      const lib = createSkillLibrary(makeCharCodeEmbedder());
      const plane = createSocietyCapabilityPlane({
        runner: TEST_RUNNER,
        society,
        policy: { societyId: SOCIETY_ID },
        skillLibrary: lib,
        clock: () => ++clockVal,
        idGen: (prefix: string) => `${prefix}_${++idVal}`
      });
      const toolSkillRecord = makeToolSkillRecord("parse_csv");
      await plane.registerPrivate(makeToolInput("parse_csv"), toolSkillRecord, plane.forMember(AGENT_A_ID), IMPL);
      await plane.propose("parse_csv:v1", plane.forMember(AGENT_A_ID));
      return { plane, lib };
    }

    const { plane: p1, lib: lib1 } = await buildPlane();
    const { plane: p2, lib: lib2 } = await buildPlane();

    // Same society capability keys.
    expect([...p1.societyCapabilityKeys]).toEqual([...p2.societyCapabilityKeys]);

    // Same library state.
    const all1 = lib1.all().map((e) => ({ libraryKey: e.libraryKey, scope: e.scope }));
    const all2 = lib2.all().map((e) => ({ libraryKey: e.libraryKey, scope: e.scope }));
    expect(all1).toEqual(all2);
  });

  it("adopt() is deterministic — same key + same re-prior → toEqual record", async () => {
    const { plane } = await buildPlaneWithPrivateTool();
    const proposeResult = await plane.propose("parse_csv:v1", plane.forMember(AGENT_A_ID));
    expect(proposeResult.ok).toBe(true);
    if (!proposeResult.ok) return;

    const r1 = await plane.adopt(proposeResult.societyLibraryKey, plane.forMember(AGENT_B_ID));
    const r2 = await plane.adopt(proposeResult.societyLibraryKey, plane.forMember(AGENT_B_ID));

    // Each adoption builds its own callable tool (a new function); everything else is equal.
    const { tool: tool1, ...rest1 } = r1.ok ? r1 : { tool: undefined };
    const { tool: tool2, ...rest2 } = r2.ok ? r2 : { tool: undefined };
    expect(rest1).toEqual(rest2);
    expect(tool1?.name).toBe(tool2?.name);
  });
});

// ---------------------------------------------------------------------------
// Test suite 11: existing skill-library tests — new fields default 'private'
// ---------------------------------------------------------------------------

describe("omega-skill-library/v0 — scope fields default to 'private' (existing callers unbroken)", () => {
  it("an entry appended WITHOUT scope defaults to scope:'private'", async () => {
    const lib = createSkillLibrary(makeCharCodeEmbedder());
    const result = await lib.append({
      libraryKey: "old_style:v1",
      toolName: "old_style",
      description: "An existing-style append without scope",
      implementationRef: "forge:stub:v1",
      inputSchema: {},
      createdAtRef: "ref:0001"
      // No scope, no authorAgentId, no societyId
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.entry.scope).toBe("private");
      expect(result.entry.authorAgentId).toBe("");
      expect(result.entry.societyId).toBeUndefined();
    }
  });

  it("an entry appended WITH scope:'society' carries that scope", async () => {
    const lib = createSkillLibrary(makeCharCodeEmbedder());
    const result = await lib.append({
      libraryKey: "society_tool:v1",
      toolName: "society_tool",
      description: "A society-scoped tool",
      implementationRef: "forge:stub:v1",
      inputSchema: {},
      createdAtRef: "ref:0001",
      scope: "society",
      authorAgentId: AGENT_A_ID,
      societyId: SOCIETY_ID
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.entry.scope).toBe("society");
      expect(result.entry.authorAgentId).toBe(AGENT_A_ID);
      expect(result.entry.societyId).toBe(SOCIETY_ID);
    }
  });

  it("retrieveTopK without visibility predicate is byte-identical to pre-scope (all entries returned)", async () => {
    const lib = createSkillLibrary(makeConstantEmbedder([1, 0, 0, 0]));
    await lib.append({
      libraryKey: "a:v1",
      toolName: "a",
      description: "tool a",
      implementationRef: "forge:a:v1",
      inputSchema: {},
      createdAtRef: "ref:1"
    });
    await lib.append({
      libraryKey: "b:v1",
      toolName: "b",
      description: "tool b",
      implementationRef: "forge:b:v1",
      inputSchema: {},
      createdAtRef: "ref:2",
      scope: "society",
      authorAgentId: "some-agent",
      societyId: SOCIETY_ID
    });

    // Without filter: both entries returned (order: lex by key for tied cosine).
    const results = await lib.retrieveTopK("any", 5);
    expect(results.length).toBe(2);
    expect(results.map((r) => r.entry.libraryKey)).toEqual(["a:v1", "b:v1"]);
  });
});
