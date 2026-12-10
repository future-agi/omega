import { describe, expect, it } from "vitest";
import { createWideResearchTool } from "./harness-os/wide-research/wide-research.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import { createMockDecompositionProvider, runSociety, type SocietyCandidate } from "./society-runtime.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";
import type { ModelProvider, ModelRequest, ToolExecutionContext } from "./types.js";

/**
 * LIVE: a society and a wide-research sweep on every vendor this machine can reach. What Omega must do is
 * asserted, not the model's wording: members run on the real model and their artifacts are merged; a debate
 * records every round, shows round-2 members their peers' round-1 answers, and keeps one debater's answer;
 * wide research returns one ordered result per item with partial failures isolated.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai OPENAI_API_KEY=... \
 *     pnpm --filter @omega/core exec vitest run src/society-runtime.live.test.ts
 */

const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[society-runtime.live] ${liveMatrixSummary(matrix)}`);

const TIMEOUT = 240_000;
const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
];
const PLAN = [
  {
    id: "answer",
    objective: "What is six times seven? Reply with the number only.",
    role: "explore",
    dependsOn: [],
    successCriterion: "the number 42",
  },
  {
    id: "check",
    objective: "Check the answer to the arithmetic question: say whether it is right in one short sentence.",
    role: "review",
    dependsOn: ["answer"],
    successCriterion: "checked",
  },
];

const textOf = (request: ModelRequest): string =>
  request.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

function recording(model: ModelProvider, seen: string[]): ModelProvider {
  return {
    id: model.id,
    supports: model.supports,
    async generate(request) {
      seen.push(textOf(request));
      return model.generate(request);
    },
  };
}

/**
 * Vertex runs every scenario under its 12-call cap: society (2 subtasks, 2 calls), debate (exactly 8) and wide
 * research (2 items reach the model; the poisoned one throws first), each capped at what it needs there.
 */
const isVertex = (v: string): boolean => v === "vertex";

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    it("society: members run on the live model and the artifact is merged", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: isVertex(vendor.vendor) ? 2 : 8 });
      const result = await runSociety("Answer the arithmetic question", CANDIDATES, { societyId: `live-${vendor.vendor}` }, {
        roles: ROLES,
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider(PLAN),
        workerProvider: model,
        maxPeerRounds: 0,
      });
      expect(result.status).toBe("completed");
      expect(result.mergedArtifact).toContain("42");
      expect(model.calls).toBeGreaterThanOrEqual(1);
    });

    it("debate: two debaters, two rounds, round 2 sees the peer's round-1 answer", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: isVertex(vendor.vendor) ? 8 : 12 });
      const seen: string[] = [];
      const result = await runSociety("Answer the arithmetic question", CANDIDATES, { societyId: `live-debate-${vendor.vendor}` }, {
        roles: ROLES,
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider(PLAN),
        workerProvider: recording(model, seen),
        assignmentPolicy: "debate",
        debateFanOut: 2,
        debateRounds: 2,
        maxPeerRounds: 0,
      });
      expect(result.status).toBe("completed");
      const debate = result.debates?.find((d) => d.subtaskId === "answer");
      expect(debate).toBeDefined();
      expect(debate!.debaters).toHaveLength(2);
      expect(debate!.rounds.map((r) => r.round)).toEqual([1, 2]);
      expect(debate!.rounds.every((r) => r.answers.length === 2)).toBe(true);
      expect(debate!.decidedBy).toBe("vote");
      expect(debate!.debaters).toContain(debate!.winner.memberId);
      expect(result.mergedArtifact).toContain(debate!.winner.answer);
      // Each critique-round input carries the OTHER debater's actual round-1 answer under its own
      // "Answer from <peer>:" header (the member's own previous answer is a separate section and proves nothing).
      const round2 = seen.filter((t) => t.includes("DEBATE ROUND 2 OF 2") && t.includes("six times seven"));
      expect(round2).toHaveLength(2);
      const round1 = debate!.rounds[0]!.answers;
      expect(round1.every((a) => a.error === undefined && a.answer.trim().length > 0)).toBe(true);
      const peersShown = round2.map((text) =>
        debate!.debaters.filter((id) => {
          const peer = round1.find((a) => a.memberId === id)!;
          return text.includes(`Answer from ${id}:\n${peer.answer}`);
        })
      );
      for (const shown of peersShown) expect(shown).toHaveLength(1); // exactly one peer, not the member itself
      expect(new Set(peersShown.flat())).toEqual(new Set(debate!.debaters)); // each debater was shown to the other
      expect(model.calls).toBe(8); // 2 lanes x 2 debaters x 2 rounds
    });

    it("wide research: one ordered result per item, a failing item isolated", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: isVertex(vendor.vendor) ? 2 : 6 });
      const poisoned: ModelProvider = {
        id: model.id,
        supports: model.supports,
        async generate(request) {
          if (textOf(request).includes("Item: POISON")) throw new Error("injected failure");
          return model.generate(request);
        },
      };
      const tool = createWideResearchTool({ provider: poisoned, defaultConcurrency: 2 });
      const report = (await tool.execute(
        { items: ["France", "POISON", "Japan"], instruction: "Name the capital city of the country in the item. Reply with the city name only." },
        {} as ToolExecutionContext
      )) as { total: number; succeeded: number; failed: number; results: Array<{ item: string; ok: boolean; output?: string; error?: string }> };
      expect(report).toMatchObject({ total: 3, succeeded: 2, failed: 1 });
      expect(report.results.map((r) => r.item)).toEqual(["France", "POISON", "Japan"]);
      expect(report.results[1]).toMatchObject({ ok: false, error: "injected failure" });
      expect(report.results[0]!.output).toMatch(/paris/i);
      expect(report.results[2]!.output).toMatch(/tokyo/i);
      expect(model.calls).toBe(2);
    });
  });
}
