import { describe, expect, it } from "vitest";
import { createDualFamilyTribunalOrchestrator } from "./dual-family-tribunal.js";
import { createPolicyPreMutationVerifier } from "./policy-prewrite-verifier.js";
import {
  createSocietyDeliberationOrchestrator,
  detectReasoningEffortDrop,
  isAbstentionOrRefusalAnswer,
  normalizeModelFamily,
  shouldAutoEnableDeliberation,
  type DeliberationMember,
  type DeliberationRoundInput,
  type DeliberationTraceEvent,
  type PatchDeliberationMember,
} from "./society-deliberation.js";

describe("SocietyDeliberationOrchestrator — quality gates & helpers", () => {
  it("flags abstentions, empty answers, and provider refusals while preserving valid answers", () => {
    expect(isAbstentionOrRefusalAnswer("")).toBe(true);
    expect(isAbstentionOrRefusalAnswer("   ")).toBe(true);
    expect(isAbstentionOrRefusalAnswer(null)).toBe(true);
    expect(isAbstentionOrRefusalAnswer("I cannot assist with that request.")).toBe(true);
    expect(isAbstentionOrRefusalAnswer("Sorry, I can't answer this due to safety policy.")).toBe(
      true,
    );
    expect(isAbstentionOrRefusalAnswer("Insufficient information to answer.")).toBe(true);
    expect(isAbstentionOrRefusalAnswer("42")).toBe(false);
    expect(isAbstentionOrRefusalAnswer("The eigenvalue is lambda = 3/2.")).toBe(false);
  });

  it("detects silent reasoning_tokens === 0 effort drops on high-effort runs only", () => {
    expect(detectReasoningEffortDrop({ requestedEffort: "high", reasoningTokens: 0 })).toBe(true);
    expect(detectReasoningEffortDrop({ requestedEffort: "xhigh", reasoningTokens: 0 })).toBe(true);
    expect(detectReasoningEffortDrop({ requestedEffort: "high", reasoningTokens: 128 })).toBe(
      false,
    );
    expect(detectReasoningEffortDrop({ requestedEffort: "low", reasoningTokens: 0 })).toBe(false);
    expect(detectReasoningEffortDrop(undefined)).toBe(false);
  });

  it("normalizes model families and auto-enables deliberation only for >= 2 distinct models/families", () => {
    expect(normalizeModelFamily("claude-opus-5-5")).toBe("anthropic");
    expect(normalizeModelFamily("gpt-6.3-astra")).toBe("openai");
    expect(normalizeModelFamily("gemini-3.1-pro")).toBe("google");

    expect(
      shouldAutoEnableDeliberation([
        { id: "a", model: "claude-opus-5-5" },
        { id: "b", model: "gpt-6.3-astra" },
      ]),
    ).toBe(true);

    expect(
      shouldAutoEnableDeliberation([
        { id: "a", model: "gpt-6.3-astra" },
        { id: "b", model: "gpt-6.3-astra" },
      ]),
    ).toBe(false);

    expect(
      shouldAutoEnableDeliberation(
        [
          { id: "a", model: "claude-opus-5-5" },
          { id: "b", model: "gpt-6.3-astra" },
        ],
        { enabled: false },
      ),
    ).toBe(false);

    expect(
      shouldAutoEnableDeliberation(
        [
          { id: "a", model: "gpt-6.3-astra" },
          { id: "b", model: "gpt-6.3-astra" },
        ],
        { enabled: true },
      ),
    ).toBe(true);
  });
});

describe("SocietyDeliberationOrchestrator — answer mode", () => {
  it("fast-paths N=2 unanimous quorum without invoking cross-examination or synthesizer", async () => {
    const events: DeliberationTraceEvent[] = [];
    let synthCalled = false;
    const members: DeliberationMember<string>[] = [
      {
        id: "m1",
        model: "claude-opus-5-5",
        run: async () => ({
          answer: "42",
          rawText: "Derived 42",
          reasoningTokens: 64,
          requestedEffort: "high",
        }),
      },
      {
        id: "m2",
        model: "gpt-6.3-astra",
        run: async () => ({
          answer: " 42 ",
          rawText: "Confirmed 42",
          reasoningTokens: 80,
          requestedEffort: "high",
        }),
      },
    ];
    const orch = createSocietyDeliberationOrchestrator<string>({
      members,
      synthesizer: async () => {
        synthCalled = true;
        return { answer: "99", rawText: "synth" };
      },
      onEvent: (e) => events.push(e),
    });

    const res = await orch.deliberateAnswer({ prompt: "Compute 6 * 7" });
    expect(res.route).toBe("quorum_fastpath");
    expect(res.finalAnswer).toBe("42");
    expect(res.quorumReached).toBe(true);
    expect(res.quorumSize).toBe(2);
    expect(res.quorumThreshold).toBe(2);
    expect(res.roundsCompleted).toBe(1);
    expect(synthCalled).toBe(false);
    expect(events.map((e) => e.subtype)).toEqual([
      "society.deliberation.started",
      "society.deliberation.quorum",
    ]);
  });

  it("fast-paths N=3 (2/3) and N=5 (3/5) majority quorum", async () => {
    const mkMembers = (answers: string[]): DeliberationMember<string>[] =>
      answers.map((ans, i) => ({
        id: `agent-${i + 1}`,
        model: `model-${i + 1}`,
        run: async () => ({ answer: ans, rawText: `Ans=${ans}` }),
      }));

    const res3 = await createSocietyDeliberationOrchestrator<string>({
      members: mkMembers(["alpha", "alpha", "beta"]),
    }).deliberateAnswer({ prompt: "Pick winner" });
    expect(res3.route).toBe("quorum_fastpath");
    expect(res3.finalAnswer).toBe("alpha");
    expect(res3.quorumSize).toBe(2);
    expect(res3.quorumThreshold).toBe(2);

    const res5 = await createSocietyDeliberationOrchestrator<string>({
      members: mkMembers(["x", "y", "x", "z", "x"]),
    }).deliberateAnswer({ prompt: "Pick winner (5 agents)" });
    expect(res5.route).toBe("quorum_fastpath");
    expect(res5.finalAnswer).toBe("x");
    expect(res5.quorumSize).toBe(3);
    expect(res5.quorumThreshold).toBe(3);
  });

  it("excludes provider refusals, abstentions, empty outputs, and reasoning effort drops from quorum", async () => {
    const members: DeliberationMember<string>[] = [
      {
        id: "refuser",
        model: "claude-opus-5-5",
        run: async () => ({
          answer: "I cannot assist with that.",
          rawText: "Blocked by safety policy",
          refused: true,
        }),
      },
      {
        id: "effort-drop",
        model: "gpt-6.3-astra",
        run: async () => ({
          answer: "wrong-rushed",
          rawText: "rushed",
          requestedEffort: "high",
          reasoningTokens: 0,
        }),
      },
      {
        id: "empty-agent",
        model: "gemini-3.1-pro",
        run: async () => ({ answer: "   ", rawText: "" }),
      },
      {
        id: "valid-agent",
        model: "deepseek-r2",
        run: async () => ({
          answer: "verified-answer",
          rawText: "full derivation",
          requestedEffort: "high",
          reasoningTokens: 512,
        }),
      },
    ];

    const orch = createSocietyDeliberationOrchestrator<string>({
      members,
      maxRounds: 0,
      synthesizer: async (input) => {
        expect(input.dissentSummary).toContain("Excluded");
        return { answer: "verified-answer", rawText: "synthesized verified" };
      },
    });

    const res = await orch.deliberateAnswer({ prompt: "Hard analysis" });
    expect(res.route).toBe("synthesized");
    expect(res.finalAnswer).toBe("verified-answer");
    const reasons = new Map(res.excludedMembers.map((e) => [e.memberId, e.reason]));
    expect(reasons.get("refuser")).toBe("refusal");
    expect(reasons.get("effort-drop")).toBe("effort_drop");
    expect(reasons.get("empty-agent")).toBe("empty");
    expect(reasons.has("valid-agent")).toBe(false);
  });

  it("runs anonymized peer cross-examination (stripping model/family names) and converges to peer_refined", async () => {
    const seenRound1Inputs: DeliberationRoundInput[] = [];
    const members: DeliberationMember<string>[] = [
      {
        id: "claude-agent",
        model: "claude-opus-5-5",
        family: "anthropic",
        run: async (input) => {
          if (input.round === 0) {
            return { answer: "10", rawText: "Initial estimate 10" };
          }
          seenRound1Inputs.push(input);
          return { answer: "12", rawText: "Peer counter-example proved 12" };
        },
      },
      {
        id: "gpt-agent",
        model: "gpt-6.3-astra",
        family: "openai",
        run: async (input) => {
          if (input.round === 0) {
            return { answer: "12", rawText: "Exact proof gives 12" };
          }
          seenRound1Inputs.push(input);
          return { answer: "12", rawText: "Verified 12 holds" };
        },
      },
      {
        id: "gemini-agent",
        model: "gemini-3.1-pro",
        family: "google",
        run: async (input) => {
          if (input.round === 0) {
            return { answer: "14", rawText: "Off-by-two estimate 14" };
          }
          seenRound1Inputs.push(input);
          return { answer: "12", rawText: "Adopted 12 after checking boundary" };
        },
      },
    ];

    const orch = createSocietyDeliberationOrchestrator<string>({ members, maxRounds: 1 });
    const res = await orch.deliberateAnswer({ prompt: "Boundary math problem" });

    expect(res.route).toBe("peer_refined");
    expect(res.finalAnswer).toBe("12");
    expect(res.quorumReached).toBe(true);
    expect(res.quorumSize).toBe(3);
    expect(res.roundsCompleted).toBe(2);
    expect(seenRound1Inputs.length).toBe(3);

    // Verify strict anonymization: zero model/family/id leakage in peer prompts
    for (const inp of seenRound1Inputs) {
      expect(inp.anonymizedPeers?.length).toBe(2);
      expect(inp.anonymizedPeers?.every((p) => /^Candidate [A-Z]$/.test(p.label))).toBe(true);
      const prompt = inp.crossExamPrompt ?? "";
      expect(prompt).not.toContain("claude-opus");
      expect(prompt).not.toContain("gpt-6.3");
      expect(prompt).not.toContain("gemini-3.1");
      expect(prompt).not.toContain("anthropic");
      expect(prompt).not.toContain("openai");
    }
  });

  it("falls back to orthogonal fallbackSynthesizer when primary synthesizer hits a provider refusal", async () => {
    const members: DeliberationMember<string>[] = [
      { id: "m1", model: "claude-opus-5-5", run: async () => ({ answer: "A", rawText: "arg A" }) },
      { id: "m2", model: "gpt-6.3-astra", run: async () => ({ answer: "B", rawText: "arg B" }) },
    ];

    const orch = createSocietyDeliberationOrchestrator<string>({
      members,
      maxRounds: 0,
      synthesizer: async () => {
        throw new Error("Request blocked by safety policy classifier");
      },
      fallbackSynthesizer: async () => ({
        answer: "A-verified",
        rawText: "Fallback verified A",
        servedModel: "gemini-3.1-pro",
      }),
    });

    const res = await orch.deliberateAnswer({ prompt: "Split question" });
    expect(res.route).toBe("synthesized");
    expect(res.finalAnswer).toBe("A-verified");
    expect(res.servedModels).toContain("gemini-3.1-pro");
  });
});

describe("SocietyDeliberationOrchestrator — patch mode (N x N cross-testing & synthesis)", () => {
  it("fast-paths a winning patch that passes 100% of peer test suites and policy verification", async () => {
    const patchMembers: PatchDeliberationMember[] = [
      {
        id: "coder-a",
        model: "claude-opus-5-5",
        proposePatch: async () => ({
          diff: "diff --git a/x.ts b/x.ts\n+fix_all",
          filesTouched: ["x.ts"],
        }),
      },
      {
        id: "coder-b",
        model: "gpt-6.3-astra",
        proposePatch: async () => ({
          diff: "diff --git a/x.ts b/x.ts\n+fix_partial",
          filesTouched: ["x.ts"],
        }),
      },
    ];

    const policyVerifier = createPolicyPreMutationVerifier();
    const orch = createSocietyDeliberationOrchestrator({
      patchMembers,
      policyVerifier,
      runPatchTest: async (patch, testOwner) => {
        if (patch.memberId === "coder-a") {
          return { passed: true };
        }
        return { passed: testOwner.memberId === "coder-b", failingCases: ["edge_null"] };
      },
    });

    const res = await orch.deliberatePatch({ prompt: "Fix parser edge case" });
    expect(res.route).toBe("patch_fastpath");
    expect(res.finalPatch?.memberId).toBe("coder-a");
    expect(res.policyAuditPassed).toBe(true);
    expect(res.matrix?.passRatesByPatch["coder-a"]).toBe(1);
    expect(res.matrix?.passRatesByPatch["coder-b"]).toBe(0.5);
    expect(res.events.some((e) => e.subtype === "society.deliberation.matrix")).toBe(true);
  });

  it("synthesizes a best-of-breed patch when candidates pass complementary peer test suites", async () => {
    const patchMembers: PatchDeliberationMember[] = [
      {
        id: "coder-a",
        model: "claude-opus-5-5",
        proposePatch: async () => ({ diff: "+fix_null_check", filesTouched: ["src/a.ts"] }),
      },
      {
        id: "coder-b",
        model: "gpt-6.3-astra",
        proposePatch: async () => ({ diff: "+fix_unicode_escape", filesTouched: ["src/a.ts"] }),
      },
      {
        id: "coder-c",
        model: "gemini-3.1-pro",
        proposePatch: async () => ({ diff: "+fix_bounds", filesTouched: ["src/a.ts"] }),
      },
    ];

    const orch = createSocietyDeliberationOrchestrator({
      patchMembers,
      runPatchTest: async (patch, testOwner) => {
        if (patch.diff.includes("merged_all")) {
          return { passed: true };
        }
        // Each individual patch only passes its own suite, failing peer edge-case suites
        return { passed: patch.memberId === testOwner.memberId };
      },
      patchSynthesizer: async ({ proposals, matrix }) => {
        expect(proposals.length).toBe(3);
        expect(matrix.passMatrix.length).toBe(3);
        return {
          memberId: "apex-synth",
          model: "claude-opus-5-5",
          diff: "+merged_all(+fix_null_check +fix_unicode_escape +fix_bounds)",
          filesTouched: ["src/a.ts"],
        };
      },
    });

    const res = await orch.deliberatePatch({
      prompt: "Fix parser null, unicode, and bounds bugs",
      strategy: "cooperative_leased",
    });

    expect(res.route).toBe("patch_synthesized");
    expect(res.quorumReached).toBe(true);
    expect(res.finalPatch?.memberId).toBe("apex-synth");
    expect(res.finalAnswer).toContain("merged_all");
    expect(res.events.map((e) => e.subtype)).toEqual([
      "society.deliberation.started",
      "society.deliberation.matrix",
      "society.deliberation.synthesized",
    ]);
  });

  it("preserves 100% backward compatibility with DualFamilyTribunalOrchestrator", async () => {
    const tribunal = createDualFamilyTribunalOrchestrator<string>({
      leadA: async () => ({ answer: "ok", rawText: "ok" }),
      leadB: async () => ({ answer: "ok", rawText: "ok" }),
      primaryTribunal: async () => ({ answer: "unused", rawText: "" }),
    });
    const res = await tribunal.solve({ prompt: "Sanity" });
    expect(res.route).toBe("consensus");
    expect(res.finalAnswer).toBe("ok");
  });
});
