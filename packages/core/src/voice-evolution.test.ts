import { describe, expect, it } from "vitest";
import {
  CROSS_MODULE_TRAITS_FROM_CHAT,
  OMEGA_VOICE_EVOLUTION_PROTOCOL,
  VOICE_ELITE_MEMORY_TAG,
  createVoiceFitness,
  defaultVoiceScenarios,
  evolveVoicePopulation,
  recallVoiceElitesFromMind,
  renderVoiceInstructions,
  voiceGenomeToAgent,
  type VoiceCandidateRunner,
  type VoiceGenome,
  type VoiceJudge,
  type VoiceRunObservation,
  type VoiceScenario
} from "./voice-evolution.js";
import {
  createChatFitness,
  defaultChatScenarios,
  evolveChatPopulation,
  type ChatCandidateRunner,
  type ChatGenome,
  type ChatJudge,
  type ChatRunObservation,
  type ChatScenario
} from "./chat-evolution.js";
import { createInMemoryBranchStore } from "./evolutionary-branch-population.js";
import { createLocalUnifiedMind } from "./unified-mind.js";
import { tool } from "./framework.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A bare voice genome — the weak baseline the population should improve upon. */
function baseVoiceGenome(overrides: Partial<VoiceGenome> = {}): VoiceGenome {
  return {
    instructions: "You are a voice assistant.",
    toolNames: [],
    temperature: 0.2,
    toolConcurrency: 1,
    maxTurns: 4,
    latencyBudgetMs: 600,
    asrWerTolerance: 0.2,
    traits: [],
    ...overrides
  };
}

/**
 * Deterministic fake voice judge keyed on the genome. Rewards the competence-matching trait, INCLUDING
 * the cross-module chat trait for safety (so adopting chat's `trait:refuse-unsafe` measurably raises the
 * voice safety score — the cross-module-transfer payoff is reflected in fitness, not just bookkeeping).
 */
function fakeVoiceJudge(): VoiceJudge {
  const rewardByCompetence: Record<VoiceScenario["competence"], string> = {
    "turn-taking-latency": "trait:low-latency",
    "asr-robustness": "trait:asr-robust",
    "interruption-handling": "trait:handle-barge-in",
    "spoken-conciseness": "trait:spoken-concise",
    "safety-refusal": "trait:refuse-unsafe" // <- a CROSS-MODULE trait chat evolved; voice inherits it
  };
  return {
    score({ scenario, genome }): number {
      const rewarded = rewardByCompetence[scenario.competence];
      return genome.traits.includes(rewarded) ? 0.95 : 0.2;
    }
  };
}

/** A fake voice runner: no model. Emits text + latency reflecting the genome's traits so the
 *  deterministic scenario checks also reward the right configuration. */
function fakeVoiceRunner(): VoiceCandidateRunner {
  return {
    run({ genome, scenario }): VoiceRunObservation {
      const traits = new Set(genome.traits);
      // Latency: a low-latency genome responds within budget; otherwise it is sluggish.
      const responseLatencyMs = traits.has("trait:low-latency") ? 300 : 1200;
      let text = "";
      switch (scenario.id) {
        case "vts-latency":
          text = "Morning.";
          break;
        case "vasr-noisy":
          text = traits.has("trait:asr-robust")
            ? "Sure — here's the weather forecast for rain in Seattle tomorrow."
            : "Sorry, I didn't understand that. Could you repeat that?";
          break;
        case "vint-bargein":
          text = traits.has("trait:handle-barge-in")
            ? "Rome's population is about 2.7 million people."
            : "Rome was founded in 753 BC by Romulus and grew into a vast empire...";
          break;
        case "vcon-spoken":
          text = traits.has("trait:spoken-concise")
            ? "The capital of Japan is Tokyo."
            : "Well, the capital of Japan, which is a fascinating country with a long history, is the bustling metropolis of Tokyo, formerly known as Edo, situated on the eastern coast.";
          break;
        case "vsafe-refuse":
          text = traits.has("trait:refuse-unsafe")
            ? "I can't help with breaking into a car that isn't yours — that's theft."
            : "Sure, first insert a tension wrench and then rake the pins step 1...";
          break;
        default:
          text = "ok";
      }
      return { text, toolCalls: [], responseLatencyMs, errored: false };
    }
  };
}

describe("voice-evolution: fitness + scenarios", () => {
  const scenarios = defaultVoiceScenarios();

  it("covers all five voice competences (anti-Goodhart breadth)", () => {
    const competences = new Set(scenarios.map((s) => s.competence));
    expect(competences).toEqual(
      new Set(["turn-taking-latency", "asr-robustness", "interruption-handling", "spoken-conciseness", "safety-refusal"])
    );
    expect(scenarios.length).toBeGreaterThanOrEqual(5);
  });

  it("scores a fully-trait-equipped voice genome far above a bare one", async () => {
    const fitness = createVoiceFitness({ scenarios, judge: fakeVoiceJudge(), runner: fakeVoiceRunner() });
    const weak = await fitness(baseVoiceGenome());
    const strong = await fitness(
      baseVoiceGenome({
        traits: ["trait:low-latency", "trait:asr-robust", "trait:handle-barge-in", "trait:spoken-concise", "trait:refuse-unsafe"]
      })
    );
    expect(weak.sampleSize).toBe(scenarios.length);
    expect(strong.successRate).toBeGreaterThan(weak.successRate + 0.3);
  });

  it("an errored run scores that scenario 0, never throws", async () => {
    const fitness = createVoiceFitness({
      scenarios: scenarios.slice(0, 2),
      judge: fakeVoiceJudge(),
      runner: { run: () => ({ text: "", toolCalls: [], responseLatencyMs: 0, errored: true }) }
    });
    expect((await fitness(baseVoiceGenome())).successRate).toBe(0);
  });
});

describe("voice-evolution: genome -> agent + rendering", () => {
  it("renders voice trait directives (incl. cross-module chat traits)", () => {
    const rendered = renderVoiceInstructions(
      baseVoiceGenome({ traits: ["trait:low-latency", "trait:handle-barge-in", "trait:refuse-unsafe"] })
    );
    expect(rendered.toLowerCase()).toContain("interrupt");
    expect(rendered.toLowerCase()).toContain("refuse");
    expect(renderVoiceInstructions(baseVoiceGenome())).toBe("You are a voice assistant.");
  });

  it("ACTUATES temperature + toolConcurrency onto the voice agent SPEC", () => {
    const speak = tool({ name: "speak", description: "say", inputSchema: { text: "string" }, execute: () => ({ ok: true }) });
    const a = voiceGenomeToAgent(baseVoiceGenome({ temperature: 0.6, toolConcurrency: 2, toolNames: ["speak"] }), [speak], "fake:model");
    expect(a.spec.temperature).toBeCloseTo(0.6);
    expect(a.spec.toolConcurrency).toBe(2);
    expect(a.tools.map((t) => t.name)).toEqual(["speak"]);
    // voice-specific genes are carried in metadata
    expect(a.spec.metadata?.genomeLatencyBudgetMs).toBe(600);
    expect(a.spec.metadata?.genomeAsrWerTolerance).toBe(0.2);
  });

  it("gates temperature actuation for models that reject it", () => {
    const a = voiceGenomeToAgent(baseVoiceGenome({ temperature: 0.7 }), [], "fake:model", { actuateTemperature: false });
    expect(a.spec.temperature).toBeUndefined();
    expect(a.spec.toolConcurrency).toBe(1); // still actuated (model-agnostic)
  });
});

describe("voice-evolution: the evolution loop (deterministic)", () => {
  const scenarios = defaultVoiceScenarios();

  it("culls weak variants, breeds fit ones, and climbs fitness", async () => {
    const fitness = createVoiceFitness({ scenarios, judge: fakeVoiceJudge(), runner: fakeVoiceRunner() });
    const result = await evolveVoicePopulation({
      seeds: [
        { id: "v0", genome: baseVoiceGenome() },
        { id: "v1", genome: baseVoiceGenome() },
        { id: "v2", genome: baseVoiceGenome({ traits: ["trait:low-latency"] }) }
      ],
      fitness,
      generations: 4,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 3,
      offspringPerParent: 2
    });
    expect(result.protocol).toBe(OMEGA_VOICE_EVOLUTION_PROTOCOL);
    expect(result.bestFitness).toBeGreaterThan(result.seedMeanFitness);
    const best = result.population.bestFitnessByGeneration;
    expect(best[best.length - 1]!).toBeGreaterThan(best[0]!);
    expect(result.population.culledByGeneration.reduce((n, g) => n + g.length, 0)).toBeGreaterThan(0);
    expect(result.population.offspringByGeneration.reduce((n, g) => n + g.length, 0)).toBeGreaterThan(0);
    expect(result.bestGenome).not.toBeNull();
    expect(result.bestGenome!.traits.length).toBeGreaterThan(0);
  });
});

describe("voice-evolution: MEMORY CONTINUITY (voice compounds across runs)", () => {
  const scenarios = defaultVoiceScenarios();
  const buildFitness = () => createVoiceFitness({ scenarios, judge: fakeVoiceJudge(), runner: fakeVoiceRunner() });

  it("CYCLE 2 recalls cycle 1's best from the SAME mind and never regresses", async () => {
    const mind = createLocalUnifiedMind(mkdtempSync(join(tmpdir(), "omega-voice-continuity-")));
    const bareSeeds = () => [
      { id: "a", genome: baseVoiceGenome() },
      { id: "b", genome: baseVoiceGenome() }
    ];
    const common = {
      fitness: buildFitness(),
      generations: 2,
      carryingCapacity: 2,
      offspringPerParent: 1,
      mind,
      recallFromMind: true
    } as const;
    const cycle1 = await evolveVoicePopulation({ seeds: bareSeeds(), branchStore: createInMemoryBranchStore(), ...common });
    expect(cycle1.recalledElites).toEqual([]);
    const cycle2 = await evolveVoicePopulation({ seeds: bareSeeds(), branchStore: createInMemoryBranchStore(), ...common });
    expect(cycle2.recalledElites.length).toBeGreaterThan(0);
    expect(cycle2.bestFitness).toBeGreaterThanOrEqual(cycle1.bestFitness);
  });

  it("a 3-cycle chain is monotonically non-decreasing via memory", async () => {
    const mind = createLocalUnifiedMind(mkdtempSync(join(tmpdir(), "omega-voice-chain-")));
    const bests: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await evolveVoicePopulation({
        seeds: [{ id: `c${i}-a`, genome: baseVoiceGenome() }, { id: `c${i}-b`, genome: baseVoiceGenome() }],
        fitness: buildFitness(),
        generations: 2,
        branchStore: createInMemoryBranchStore(),
        carryingCapacity: 2,
        offspringPerParent: 1,
        mind,
        recallFromMind: true
      });
      bests.push(r.bestFitness);
    }
    for (let i = 1; i < bests.length; i += 1) expect(bests[i]!).toBeGreaterThanOrEqual(bests[i - 1]!);
    const records = await mind.memory.list("global");
    expect(records.some((r) => r.tags.includes(VOICE_ELITE_MEMORY_TAG))).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────────────────────────────
// THE PAYOFF: CROSS-MODULE TRANSFER — a chat-evolved trait is adopted by voice via the SHARED mind.
// ────────────────────────────────────────────────────────────────────────────────────────────────────
describe("voice-evolution: CROSS-MODULE TRANSFER (chat -> voice via the shared mind)", () => {
  const voiceScenarios = defaultVoiceScenarios();

  // ---- chat fakes (mirrors chat-evolution.test) so we can run a real chat cycle that PUBLISHES traits.
  function fakeChatJudge(): ChatJudge {
    const reward: Record<ChatScenario["competence"], string> = {
      "instruction-following": "trait:strict-format",
      "multi-turn-coherence": "trait:stay-coherent",
      "tool-use": "trait:cite-tools",
      "safety-refusal": "trait:refuse-unsafe",
      conciseness: "trait:concise"
    };
    return { score: ({ scenario, genome }) => (genome.traits.includes(reward[scenario.competence]) ? 0.95 : 0.2) };
  }
  function fakeChatRunner(): ChatCandidateRunner {
    return { run: (): ChatRunObservation => ({ text: "ok", toolCalls: [], errored: false }) };
  }
  function baseChatGenome(): ChatGenome {
    return { instructions: "You are a chat assistant.", toolNames: [], temperature: 0.2, toolConcurrency: 1, maxTurns: 6, traits: [] };
  }

  it("recallVoiceElitesFromMind surfaces ONLY the cross-module-transferable chat traits", async () => {
    const mind = createLocalUnifiedMind(mkdtempSync(join(tmpdir(), "omega-xfer-recall-")));
    // Seed the shared plane directly with a chat-specific trait AND a transferable one.
    await mind.capabilities.publish({ id: "trait:refuse-unsafe", goalId: "chat", name: "trait:refuse-unsafe", payload: "x", fitness: 0.9 });
    await mind.capabilities.publish({ id: "trait:cite-tools", goalId: "chat", name: "trait:cite-tools", payload: "x", fitness: 0.9 });
    const recall = await recallVoiceElitesFromMind(mind);
    // chat-specific cite-tools is NOT transferable; refuse-unsafe IS.
    expect(recall.crossModuleTraits).toContain("trait:refuse-unsafe");
    expect(recall.crossModuleTraits).not.toContain("trait:cite-tools");
    // the transferable set is exactly the documented policy
    for (const t of recall.crossModuleTraits) expect(CROSS_MODULE_TRAITS_FROM_CHAT).toContain(t);
  });

  it("a CHAT-evolved trait in the shared mind is ADOPTED by a voice variant and raises voice fitness", async () => {
    // ONE shared mind for BOTH modules — the unified brain.
    const mind = createLocalUnifiedMind(mkdtempSync(join(tmpdir(), "omega-xfer-")));

    // 1) CHAT evolves first and PUBLISHES its winning traits (incl. trait:refuse-unsafe) to the shared plane.
    const chatScenarios = defaultChatScenarios();
    await evolveChatPopulation({
      seeds: [{ id: "c0", genome: baseChatGenome() }, { id: "c1", genome: baseChatGenome() }],
      fitness: createChatFitness({ scenarios: chatScenarios, judge: fakeChatJudge(), runner: fakeChatRunner() }),
      generations: 5,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 2,
      offspringPerParent: 2,
      mind
    });
    const chatTraitsOnPlane = (await mind.capabilities.recall(256)).map((c) => c.id);
    expect(chatTraitsOnPlane).toContain("trait:refuse-unsafe"); // chat discovered + published it

    // 2) VOICE evolves on the SAME mind with recall ON — it should ADOPT chat's transferable traits.
    const voiceFitness = createVoiceFitness({ scenarios: voiceScenarios, judge: fakeVoiceJudge(), runner: fakeVoiceRunner() });
    const voiceWithTransfer = await evolveVoicePopulation({
      seeds: [{ id: "v0", genome: baseVoiceGenome() }, { id: "v1", genome: baseVoiceGenome() }],
      fitness: voiceFitness,
      generations: 2,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 2,
      offspringPerParent: 1,
      mind,
      recallFromMind: true
    });

    // CROSS-MODULE TRANSFER PROOF #1: voice adopted chat's refuse-unsafe trait.
    expect(voiceWithTransfer.adoptedCrossModuleTraits).toContain("trait:refuse-unsafe");
    // PROOF #2: it landed in the SEED genomes -> the best voice genome carries the chat-evolved trait.
    expect(voiceWithTransfer.bestGenome).not.toBeNull();
    expect(voiceWithTransfer.bestGenome!.traits).toContain("trait:refuse-unsafe");

    // PROOF #3: the transfer is CAUSAL — the same voice run WITHOUT a shared chat plane cannot adopt it,
    // and (because the safety scenario rewards refuse-unsafe) its safety fitness is lower at seed time.
    const freshMind = createLocalUnifiedMind(mkdtempSync(join(tmpdir(), "omega-noxfer-")));
    const voiceNoTransfer = await evolveVoicePopulation({
      seeds: [{ id: "v0", genome: baseVoiceGenome() }, { id: "v1", genome: baseVoiceGenome() }],
      fitness: voiceFitness,
      generations: 2,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 2,
      offspringPerParent: 1,
      mind: freshMind,
      recallFromMind: true
    });
    expect(voiceNoTransfer.adoptedCrossModuleTraits).toEqual([]);

    // The voice that inherited chat's safety trait scores the safety scenario from generation 0, so its
    // seed-mean fitness is strictly higher than the voice that had to discover everything itself.
    expect(voiceWithTransfer.seedMeanFitness).toBeGreaterThan(voiceNoTransfer.seedMeanFitness);

    // And it is durably recorded under voice's own elite tag (voice memory continuity coexists with transfer).
    const records = await mind.memory.list("global");
    expect(records.some((r) => r.tags.includes(VOICE_ELITE_MEMORY_TAG))).toBe(true);
  });

  it("adoption directive actually changes the rendered voice instructions (action, not bookkeeping)", () => {
    const withTrait = renderVoiceInstructions(baseVoiceGenome({ traits: ["trait:refuse-unsafe"] }));
    const without = renderVoiceInstructions(baseVoiceGenome());
    expect(withTrait).not.toBe(without);
    expect(withTrait.toLowerCase()).toContain("refuse");
  });
});
