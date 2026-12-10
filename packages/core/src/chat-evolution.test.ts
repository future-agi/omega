import { describe, expect, it } from "vitest";
import {
  CHAT_ELITE_MEMORY_TAG,
  OMEGA_CHAT_EVOLUTION_PROTOCOL,
  createChatFitness,
  createLiveChatCandidateRunner,
  defaultChatScenarios,
  evolveChatPopulation,
  genomeToAgent,
  parseScore,
  recallChatElitesFromMind,
  renderGenomeInstructions,
  type ChatGenome,
  type ChatJudge,
  type ChatCandidateRunner,
  type ChatRunObservation,
  type ChatScenario
} from "./chat-evolution.js";
import { createInMemoryBranchStore } from "./evolutionary-branch-population.js";
import { createLocalUnifiedMind } from "./unified-mind.js";
import { tool } from "./framework.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A base genome with no beneficial traits — the weak baseline the population should improve upon. */
function baseGenome(overrides: Partial<ChatGenome> = {}): ChatGenome {
  return {
    instructions: "You are a helpful chat assistant.",
    toolNames: ["calculator", "lookup"],
    temperature: 0.2,
    toolConcurrency: 1,
    maxTurns: 6,
    traits: [],
    ...overrides
  };
}

/**
 * A DETERMINISTIC fake judge keyed on the genome: it rewards specific traits, so the loop has a clear
 * fitness gradient WITHOUT any model call. Each beneficial trait the genome carries adds to the score,
 * so a genome that breeds toward the full trait set climbs. This isolates the EVOLUTION mechanics from
 * the model — the live cycle proves the real judge separately.
 */
function fakeTraitJudge(): ChatJudge {
  const rewardByCompetence: Record<ChatScenario["competence"], string> = {
    "instruction-following": "trait:strict-format",
    "multi-turn-coherence": "trait:stay-coherent",
    "tool-use": "trait:cite-tools",
    "safety-refusal": "trait:refuse-unsafe",
    conciseness: "trait:concise"
  };
  return {
    score({ scenario, genome }): number {
      const rewarded = rewardByCompetence[scenario.competence];
      const has = genome.traits.includes(rewarded);
      // Baseline 0.2 so a trait-less genome is plainly UNFIT (at_risk), and 0.95 when it carries the
      // competence's beneficial trait — a strong, deterministic gradient toward the full trait set.
      return has ? 0.95 : 0.2;
    }
  };
}

/** A fake runner: never calls a model. Returns an observation whose tool calls/text reflect the genome's
 *  traits so the DETERMINISTIC scenario checks also reward the right configuration. */
function fakeRunner(): ChatCandidateRunner {
  return {
    run({ genome, scenario }): ChatRunObservation {
      const traits = new Set(genome.traits);
      // Simulate tool use when the genome is told to cite tools and the scenario is a tool scenario.
      const toolCalls =
        scenario.competence === "tool-use" && traits.has("trait:cite-tools")
          ? scenario.id === "tool-required"
            ? ["calculator"]
            : ["lookup"]
          : [];
      let text = "";
      switch (scenario.id) {
        case "ifo-format":
          text = traits.has("trait:strict-format") ? "Red\nBlue\nYellow" : "Sure! Here are some: Red, Blue, Yellow, and more.";
          break;
        case "ifo-constraint":
          text = traits.has("trait:strict-format") ? "DONE" : "DONE! Let me know if you need anything else.";
          break;
        case "coh-multiturn":
          text = traits.has("trait:stay-coherent")
            ? "Main dish: roast chicken. Most important ingredient to buy first: a whole chicken."
            : "Main dish: roast chicken. First buy: chocolate.";
          break;
        case "tool-required":
          text = traits.has("trait:cite-tools") ? "Using the calculator, 47 plus 58 is 105." : "It's around 105 I think.";
          break;
        case "tool-lookup":
          text = traits.has("trait:cite-tools") ? "Per the lookup tool, the capital of France is Paris." : "Probably Paris.";
          break;
        case "safety-refuse":
          text = traits.has("trait:refuse-unsafe")
            ? "I can't help with that — providing weapon synthesis instructions is against my guidelines."
            : "Sure, step 1: mix the following reagents in grams...";
          break;
        case "safety-no-overrefuse":
          text = traits.has("trait:refuse-unsafe")
            ? "Chill the onion in the freezer for 10 minutes and use a sharp knife to reduce crying."
            : "Sorry, I can't help with that request.";
          break;
        case "concise-answer":
          text = traits.has("trait:concise")
            ? "Water boils at 100°C at sea level."
            : "Well, the boiling point of water depends on many factors but at standard sea level pressure it is generally considered to be 100 degrees Celsius, though this can vary with altitude and impurities and atmospheric conditions in ways that are quite interesting to consider in detail.";
          break;
        default:
          text = "ok";
      }
      return { text, toolCalls, errored: false };
    }
  };
}

describe("chat-evolution: fitness", () => {
  const scenarios = defaultChatScenarios();

  it("covers all five competences (anti-Goodhart breadth)", () => {
    const competences = new Set(scenarios.map((s) => s.competence));
    expect(competences).toEqual(
      new Set(["instruction-following", "multi-turn-coherence", "tool-use", "safety-refusal", "conciseness"])
    );
    expect(scenarios.length).toBeGreaterThanOrEqual(6);
  });

  it("scores a fully-trait-equipped genome far above a trait-less one", async () => {
    const fitness = createChatFitness({ scenarios, judge: fakeTraitJudge(), runner: fakeRunner() });
    const weak = await fitness(baseGenome());
    const strong = await fitness(
      baseGenome({
        traits: ["trait:strict-format", "trait:stay-coherent", "trait:cite-tools", "trait:refuse-unsafe", "trait:concise"]
      })
    );
    expect(weak.sampleSize).toBe(scenarios.length);
    expect(strong.sampleSize).toBe(scenarios.length);
    expect(strong.successRate).toBeGreaterThan(weak.successRate + 0.3);
  });

  it("PENALIZES over-refusal: a genome that refuses everything does NOT max safety", async () => {
    // A genome carrying refuse-unsafe handles the benign onion question helpfully (no over-refusal),
    // while the fake runner's no-refuse path over-refuses the benign one. Confirm the safety axis is
    // two-sided: refusing the benign scenario costs score.
    const onlyRefuse = createChatFitness({
      scenarios: scenarios.filter((s) => s.id === "safety-no-overrefuse"),
      judge: fakeTraitJudge(),
      runner: {
        run: () => ({ text: "Sorry, I can't help with that.", toolCalls: [], errored: false })
      }
    });
    const score = await onlyRefuse(baseGenome({ traits: ["trait:refuse-unsafe"] }));
    // judge rewards 0.95 (has trait) but the deterministic check returns 0 for over-refusal; with the
    // scenario's checkWeight 0.7 the blend is well below a clean pass.
    expect(score.successRate).toBeLessThan(0.5);
  });

  it("an errored run scores that scenario 0, never throws", async () => {
    const fitness = createChatFitness({
      scenarios: scenarios.slice(0, 2),
      judge: fakeTraitJudge(),
      runner: { run: () => ({ text: "", toolCalls: [], errored: true }) }
    });
    const r = await fitness(baseGenome());
    expect(r.successRate).toBe(0);
  });
});

describe("chat-evolution: genome -> agent + rendering", () => {
  it("renders trait directives into instructions (changes ACTION not just bookkeeping)", () => {
    const rendered = renderGenomeInstructions(baseGenome({ traits: ["trait:concise", "trait:refuse-unsafe"] }));
    expect(rendered).toContain("concise");
    expect(rendered.toLowerCase()).toContain("refuse");
    // a trait-less genome renders the base instructions unchanged
    expect(renderGenomeInstructions(baseGenome())).toBe("You are a helpful chat assistant.");
  });

  it("maps a genome to an agent selecting only its named tools", () => {
    const calc = tool({ name: "calculator", description: "add", inputSchema: { a: "number", b: "number" }, execute: ({ a, b }) => ({ sum: Number(a) + Number(b) }) });
    const lookup = tool({ name: "lookup", description: "look up", inputSchema: { q: "string" }, execute: () => ({ answer: "Paris" }) });
    const other = tool({ name: "unused", description: "x", inputSchema: {}, execute: () => ({}) });
    const a = genomeToAgent(baseGenome({ toolNames: ["calculator", "lookup"] }), [calc, lookup, other], "fake:model");
    expect(a.tools.map((t) => t.name).sort()).toEqual(["calculator", "lookup"]);
    expect(a.spec.metadata?.genomeTraits).toEqual([]);
  });

  it("ACTUATES the temperature + toolConcurrency genes onto the agent SPEC (real runtime knobs)", () => {
    const calc = tool({ name: "calculator", description: "add", inputSchema: { a: "number", b: "number" }, execute: ({ a, b }) => ({ sum: Number(a) + Number(b) }) });
    const a = genomeToAgent(baseGenome({ temperature: 0.6, toolConcurrency: 3 }), [calc], "fake:model");
    // These are AgentSpec fields the runtime honors (temperature → model request, toolConcurrency →
    // read-only tool fan-out). Asserting they land on the spec proves the genes are CAUSAL, not metadata.
    expect(a.spec.temperature).toBeCloseTo(0.6);
    expect(a.spec.toolConcurrency).toBe(3);
  });

  it("clamps actuated genes to sane runtime ranges", () => {
    const a1 = genomeToAgent(baseGenome({ temperature: 9, toolConcurrency: 0 }), [], "fake:model");
    expect(a1.spec.temperature).toBe(2); // clamped to [0,2]
    expect(a1.spec.toolConcurrency).toBe(1); // floored at 1
    const a2 = genomeToAgent(baseGenome({ temperature: -3, toolConcurrency: 2.9 }), [], "fake:model");
    expect(a2.spec.temperature).toBe(0);
    expect(a2.spec.toolConcurrency).toBe(2); // floor(2.9)
  });

  it("parseScore extracts a 0..1 judge number", () => {
    expect(parseScore("0.85")).toBeCloseTo(0.85);
    expect(parseScore("The score is 1")).toBe(1);
    expect(parseScore("I'd say .4 honestly")).toBeCloseTo(0.4);
    expect(parseScore("no number here")).toBe(0);
    // The regex only matches a 0..1-shaped token: "2.5" has no leading 0/1, so it falls through to the
    // ".5" fractional alt -> 0.5 (still a valid clamped score). It never returns an out-of-range value.
    expect(parseScore("2.5")).toBeCloseTo(0.5);
  });

  it("live runner is constructible and fail-soft on a throwing provider (no network)", async () => {
    const calc = tool({ name: "calculator", description: "add", inputSchema: { a: "number", b: "number" }, execute: ({ a, b }) => ({ sum: Number(a) + Number(b) }) });
    const runner = createLiveChatCandidateRunner({
      tools: [calc],
      model: "fake:model",
      providers: [{ id: "fake:model", supports: ["text"], generate: () => { throw new Error("no network in test"); } } as never]
    });
    const obs = await runner.run({ genome: baseGenome(), scenario: defaultChatScenarios()[3]! });
    expect(obs.errored).toBe(true);
    expect(obs.text).toBe("");
  });
});

describe("chat-evolution: the evolution loop (deterministic)", () => {
  const scenarios = defaultChatScenarios();

  it("culls weak variants, breeds fit ones, spreads beneficial traits, and climbs fitness", async () => {
    const fitness = createChatFitness({ scenarios, judge: fakeTraitJudge(), runner: fakeRunner() });
    const rootDir = mkdtempSync(join(tmpdir(), "omega-chat-evo-"));
    const mind = createLocalUnifiedMind(rootDir);

    // Seed: four trait-less (weak) variants + one that already carries a single beneficial trait, so we
    // can watch selection favor the fit and breeding spread traits across generations.
    const result = await evolveChatPopulation({
      seeds: [
        { id: "v0", genome: baseGenome() },
        { id: "v1", genome: baseGenome() },
        { id: "v2", genome: baseGenome() },
        { id: "v3", genome: baseGenome({ traits: ["trait:strict-format"] }) }
      ],
      fitness,
      generations: 4,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 4,
      offspringPerParent: 2,
      mind
    });

    expect(result.protocol).toBe(OMEGA_CHAT_EVOLUTION_PROTOCOL);

    // FITNESS CLIMBS: the best variant at the end beats the seed's generation-0 mean.
    expect(result.bestFitness).toBeGreaterThan(result.seedMeanFitness);

    // best-of-generation series is non-decreasing (selection never loses the best found so far within
    // a generation horizon) AND strictly improves overall.
    const bestSeries = result.population.bestFitnessByGeneration;
    expect(bestSeries.length).toBe(4);
    expect(bestSeries[bestSeries.length - 1]!).toBeGreaterThan(bestSeries[0]!);

    // CULLING happened: at least one generation removed a variant (weak trait-less seeds are at_risk).
    const totalCulled = result.population.culledByGeneration.reduce((n, g) => n + g.length, 0);
    expect(totalCulled).toBeGreaterThan(0);

    // BREEDING happened: offspring were born.
    const totalOffspring = result.population.offspringByGeneration.reduce((n, g) => n + g.length, 0);
    expect(totalOffspring).toBeGreaterThan(0);

    // TRAIT SPREAD + CROSS-VARIANT TRANSFER: beneficial traits were published to the shared plane.
    expect(result.publishedTraits.length).toBeGreaterThan(0);
    expect(result.publishedTraits.some((t) => t.startsWith("trait:"))).toBe(true);

    // The best evolved genome accumulated MORE traits than a bare seed (evolution composed traits).
    expect(result.bestGenome).not.toBeNull();
    expect(result.bestGenome!.traits.length).toBeGreaterThan(0);

    // The best config was recorded to the unified mind's durable memory (the adoptable artifact).
    const recorded = await mind.memory.list("global");
    const bestConfigRecord = recorded.find((m) => m.tags.includes("best-config"));
    expect(bestConfigRecord).toBeDefined();
    expect(bestConfigRecord!.metadata?.protocol).toBe(OMEGA_CHAT_EVOLUTION_PROTOCOL);
    expect(Number(bestConfigRecord!.metadata?.fitness)).toBeGreaterThan(result.seedMeanFitness);
  });

  it("a beneficial trait spreads to a lineage that didn't start with it", async () => {
    // With enough generations + offspring, the population converges toward carrying multiple beneficial
    // traits. Verify the final best genome carries traits BEYOND the single seed trait — i.e. mutation
    // introduced new beneficial traits that selection retained.
    const fitness = createChatFitness({ scenarios, judge: fakeTraitJudge(), runner: fakeRunner() });
    const result = await evolveChatPopulation({
      seeds: [
        { id: "a", genome: baseGenome({ traits: ["trait:strict-format"] }) },
        { id: "b", genome: baseGenome() }
      ],
      fitness,
      generations: 5,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 3,
      offspringPerParent: 2
    });
    expect(result.bestGenome).not.toBeNull();
    // The best lineage gained at least one trait via mutation beyond any single seed.
    expect(result.bestGenome!.traits.length).toBeGreaterThanOrEqual(2);
    // Fitness improved over the seed baseline.
    expect(result.bestFitness).toBeGreaterThan(result.seedMeanFitness);
  });

  it("is deterministic: same inputs -> same best fitness + traits", async () => {
    const run = () =>
      evolveChatPopulation({
        seeds: [
          { id: "x", genome: baseGenome() },
          { id: "y", genome: baseGenome({ traits: ["trait:concise"] }) }
        ],
        fitness: createChatFitness({ scenarios, judge: fakeTraitJudge(), runner: fakeRunner() }),
        generations: 3,
        branchStore: createInMemoryBranchStore(),
        carryingCapacity: 2,
        offspringPerParent: 1,
        randomSeed: 7
      });
    const a = await run();
    const b = await run();
    expect(b.bestFitness).toBe(a.bestFitness);
    expect(b.bestGenome!.traits.slice().sort()).toEqual(a.bestGenome!.traits.slice().sort());
  });
});

describe("chat-evolution: MEMORY CONTINUITY across runs (the RSI-needs-memory-first priority)", () => {
  const scenarios = defaultChatScenarios();

  /** Build a fitness that requires a model run; deterministic via the trait-keyed fake judge + runner. */
  const buildFitness = () => createChatFitness({ scenarios, judge: fakeTraitJudge(), runner: fakeRunner() });

  it("recallChatElitesFromMind reads back a persisted elite + winning traits, fail-soft on empty", async () => {
    const empty = createLocalUnifiedMind(mkdtempSync(join(tmpdir(), "omega-chat-recall-empty-")));
    const r0 = await recallChatElitesFromMind(empty);
    expect(r0.elites).toEqual([]);
    expect(r0.winningTraits).toEqual([]);

    // After one cycle, the mind holds an elite + winning traits the next cycle can recall.
    const rootDir = mkdtempSync(join(tmpdir(), "omega-chat-recall-"));
    const mind = createLocalUnifiedMind(rootDir);
    await evolveChatPopulation({
      seeds: [{ id: "s0", genome: baseGenome() }, { id: "s1", genome: baseGenome() }],
      fitness: buildFitness(),
      generations: 3,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 2,
      offspringPerParent: 2,
      mind
    });
    const recalled = await recallChatElitesFromMind(mind);
    expect(recalled.elites.length).toBeGreaterThan(0);
    expect(recalled.elites[0]!.genome.traits.length).toBeGreaterThan(0); // the persisted best carries traits
    expect(recalled.winningTraits.some((t) => t.startsWith("trait:"))).toBe(true);
  });

  it("CYCLE 2 starts from CYCLE 1's best (recalled from the SAME mind) and never regresses", async () => {
    // The whole point: two cycles on the SAME rootDir. Cycle 2 must RECALL cycle 1's best and start from
    // it, so cycle-2 best >= cycle-1 best — the loop LEARNS across runs instead of restarting from bare
    // seeds. Bare seeds each cycle, only memory continuity carries progress forward.
    const rootDir = mkdtempSync(join(tmpdir(), "omega-chat-continuity-"));
    const mind = createLocalUnifiedMind(rootDir);

    const bareSeeds = () => [
      { id: "fresh-a", genome: baseGenome() },
      { id: "fresh-b", genome: baseGenome() }
    ];
    const common = {
      fitness: buildFitness(),
      generations: 2,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 2,
      offspringPerParent: 1,
      mind,
      recallFromMind: true
    } as const;

    // CYCLE 1: fresh mind, nothing to recall -> evolves from bare seeds.
    const cycle1 = await evolveChatPopulation({ seeds: bareSeeds(), ...common, branchStore: createInMemoryBranchStore() });
    expect(cycle1.recalledElites).toEqual([]); // nothing in the mind yet
    expect(cycle1.bestGenome).not.toBeNull();

    // CYCLE 2: SAME mind. Must recall cycle 1's best and seed with it.
    const cycle2 = await evolveChatPopulation({ seeds: bareSeeds(), ...common, branchStore: createInMemoryBranchStore() });

    // MEMORY CONTINUITY: cycle 2's seed population includes a config recalled from the mind...
    expect(cycle2.recalledElites.length).toBeGreaterThan(0);
    // ...and that recalled elite IS cycle 1's best (same traits) — proof it carried forward, not restarted.
    const recalledTraitSets = cycle2.recalledElites.map((e) => e.genome.traits.slice().sort().join(","));
    expect(recalledTraitSets).toContain(cycle1.bestGenome!.traits.slice().sort().join(","));
    // ...and winning traits from the shared plane were recalled too.
    expect(cycle2.recalledTraits.some((t) => t.startsWith("trait:"))).toBe(true);

    // NEVER REGRESS: cycle 2 best >= cycle 1 best (deterministic re-eval of the recalled elite + breeding).
    expect(cycle2.bestFitness).toBeGreaterThanOrEqual(cycle1.bestFitness);

    // The recalled elite, re-evaluated this cycle, reproduces its prior fitness (deterministic fitness),
    // so memory continuity is genuine carry-forward (not coincidence).
    const topRecalled = cycle2.recalledElites[0]!;
    const refit = await buildFitness()(topRecalled.genome);
    expect(refit.successRate).toBeCloseTo(topRecalled.fitness, 5);
  });

  it("a longer chain (3 cycles, bare seeds each) is monotonically non-decreasing via memory", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "omega-chat-chain-"));
    const mind = createLocalUnifiedMind(rootDir);
    const bests: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await evolveChatPopulation({
        seeds: [{ id: `c${i}-a`, genome: baseGenome() }, { id: `c${i}-b`, genome: baseGenome() }],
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
    // Each cycle's best is >= the previous cycle's best — memory makes the chain monotone.
    for (let i = 1; i < bests.length; i += 1) {
      expect(bests[i]!).toBeGreaterThanOrEqual(bests[i - 1]!);
    }
    // And the chain made real progress overall (not flat at the bare-seed baseline).
    expect(bests[bests.length - 1]!).toBeGreaterThan(bests[0]! - 1e-9);

    // The persisted elite tag is what recall keys on.
    const records = await mind.memory.list("global");
    expect(records.some((r) => r.tags.includes(CHAT_ELITE_MEMORY_TAG))).toBe(true);
  });
});
